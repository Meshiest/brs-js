// Migration of worlds from older save formats to the current one.
//
// Brickadia's breaking updates rename component types, data structs, fields
// and gate bricks, and change how some values are stored. Each update is a
// MigrationStep in the brdb crate's migrations.json (synced into
// migrations.ts), oldest first. toLatest() runs every step a world needs, the
// same way the game upgrades an old world when it loads it, so the rest of
// brs-js only has to understand the current vocabulary. Mirrors the crate's
// `migrate` module.
//
// A world runs the first step that recognises it and every step after it.
// The steps rename names and reshape values; the result is then encoded once,
// file by file. Files whose meaning did not change keep their original
// encoding (every game build reads the older formats):
// - GlobalData.mps: component type, data struct and brick asset names are
//   renamed; gates that became procedural bricks add their PB_Gate_* asset.
// - ComponentsShared.schema and the component chunks: data is re-encoded
//   into the current structs.
// - brick chunks: only those holding a brick whose asset changed index.
// - metadata and game mode files: moved to their current paths, and
//   bundle.json written again in the current form.
//
// Embedded prefabs (Prefabs/Uploads/*.brz) are kept as they are; the game
// upgrades them when they are placed.
import { writeBrzContainer } from './brz';
import { ByteWriter } from './bytes';
import {
  COMPONENT_CHUNK_FORMAT_VERSION,
  componentVersion,
} from './componentVersion';
import {
  COMPONENT_STRUCT_DEFAULTS,
  COMPONENT_TYPE_STRUCTS,
} from './componentDb';
import { PROCEDURAL_GATES } from './gateVariants';
import { MIGRATION_STEPS } from './migrations';
import { file, folder, PendingEntry, PendingNode } from './pending';
import { WorldReader } from './reader';
import { BrdbSchema, BrdbValue, embeddedSchema } from './schema';
import { BundleLayout, parseBundleJson, serializeBundleJson } from './world';

/** One breaking game update: how to recognise a save written before it, and
 * what to rename and reshape to bring the save past it. */
export interface MigrationStep {
  /** Short identifier, e.g. "ea3". */
  readonly name: string;
  readonly description: string;
  readonly detect: MigrationDetect;
  readonly componentTypes?: {
    /** [from, to] prefix replacements, tried in order after `renames`. */
    readonly prefixes?: readonly (readonly [string, string])[];
    readonly renames?: Readonly<Record<string, string>>;
  };
  readonly bricks?: {
    /** Renamed brick assets (basic or procedural). */
    readonly renames?: Readonly<Record<string, string>>;
    /** Basic gate bricks replaced by a procedural gate brick. */
    readonly toGate?: Readonly<Record<string, string>>;
    /** Basic bricks replaced by a procedural brick of a given size (half
     * extents). */
    readonly toProcedural?: Readonly<
      Record<
        string,
        {
          readonly asset: string;
          readonly size: readonly [number, number, number];
        }
      >
    >;
  };
  /** Renamed data fields; `component` is the type's name after the step. */
  readonly fields?: readonly {
    readonly component: string;
    readonly from: string;
    readonly to: string;
  }[];
  /** Named value conversions (see VALUE_RULES). */
  readonly values?: readonly string[];
  /** Files the step moves, by path prefix. */
  readonly files?: {
    /** [from, to] path prefix replacements; a file takes the first match. */
    readonly moves?: readonly (readonly [string, string])[];
    /** Lower-case the paths of moved files. */
    readonly lowercase?: boolean;
    /** Write bundle.json again in the current form. */
    readonly rewriteBundleJson?: boolean;
  };
  /** Renamed external assets (the GlobalData asset table), by asset type
   * then old name. null marks an asset the game removed; it keeps its name,
   * and the game drops references to it when it loads the world. */
  readonly externalAssets?: Readonly<
    Record<string, Readonly<Record<string, string | null>>>
  >;
  /** Renamed enum values, by enum then old value name (without the
   * `Enum::` prefix). Every enum value is matched to the current schema by
   * name, as the game does, so values whose name did not change need no
   * entry even when their number did. */
  readonly enumValues?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  /** The version the step brings component types to, by type name. Types no
   * step names are at version 1. */
  readonly componentVersions?: Readonly<Record<string, number>>;
  /** The factors of the `textLineHeight` value conversion. */
  readonly textLineHeight?: {
    /** The font of a text display with no font set, or one the table does
     * not have. */
    readonly defaultFont: string;
    /** The typeface names (EBRTextTypeface values) in the order of each
     * font's factors. */
    readonly typefaces: readonly string[];
    /** Factors by font asset name, one per typeface. */
    readonly fonts: Readonly<Record<string, readonly number[]>>;
  };
  /** The fields the `assetDefaults` value conversion fills, by data struct
   * then field: the [asset type, asset name] a field the stored data lacks
   * takes. */
  readonly assetDefaults?: Readonly<
    Record<string, Readonly<Record<string, readonly [string, string]>>>
  >;
}

/** How to recognise a save from before a step: every condition given must
 * hold. */
export interface MigrationDetect {
  /** The ComponentsShared.schema container format. */
  readonly componentSchemaFormat?: 'EA3' | 'Latest';
  /** A struct only saves from before the step declare. */
  readonly componentSchemaHasStruct?: string;
  /** A `Struct.Field` that only saves from the step on declare. */
  readonly componentSchemaLacksField?: string;
  /** An `Enum::Value` only saves from before the step declare. */
  readonly componentSchemaHasEnumValue?: string;
  /** Where the save keeps its metadata files. */
  readonly bundleLayout?: BundleLayout;
  /** Detections of which at least one must hold, when given. Saves the game
   * writes declare every struct and enum, but brdb and brs-js write only the
   * ones a world uses, so one condition may not show in them. */
  readonly anyOf?: readonly MigrationDetect[];
}

/** What an older brick asset becomes. */
export type BrickMigration =
  | { kind: 'basic'; asset: string }
  | {
      kind: 'procedural';
      asset: string;
      /** A gate's largest size, which exposes every port, or the size the
       * step gives any other brick. */
      size: { x: number; y: number; z: number };
    };

/** Whether a save was written before `step`, from its component schema
 * (null for a bundle without a world, such as a mod) and the layout of its
 * metadata files. */
export function stepDetects(
  step: MigrationStep,
  components: BrdbSchema | null,
  layout: BundleLayout
): boolean {
  return detectHolds(step.detect, components, layout);
}

function detectHolds(
  detect: MigrationDetect,
  components: BrdbSchema | null,
  layout: BundleLayout
): boolean {
  const {
    componentSchemaFormat,
    componentSchemaHasStruct,
    componentSchemaLacksField,
    componentSchemaHasEnumValue,
    bundleLayout,
    anyOf,
  } = detect;
  if (
    componentSchemaFormat !== undefined &&
    components?.sourceFormat !== componentSchemaFormat
  )
    return false;
  if (
    componentSchemaHasStruct !== undefined &&
    !components?.structs.has(componentSchemaHasStruct)
  )
    return false;
  if (componentSchemaLacksField !== undefined) {
    const dot = componentSchemaLacksField.indexOf('.');
    const struct = components?.structs.get(
      componentSchemaLacksField.slice(0, dot)
    );
    const field = componentSchemaLacksField.slice(dot + 1);
    if (dot === -1 || !struct || struct.has(field)) return false;
  }
  if (componentSchemaHasEnumValue !== undefined) {
    const sep = componentSchemaHasEnumValue.indexOf('::');
    const values = components?.enums.get(
      componentSchemaHasEnumValue.slice(0, sep)
    );
    if (sep === -1 || !values?.has(componentSchemaHasEnumValue)) return false;
  }
  if (bundleLayout !== undefined && bundleLayout !== layout) return false;
  if (
    anyOf !== undefined &&
    anyOf.length > 0 &&
    !anyOf.some(d => detectHolds(d, components, layout))
  )
    return false;
  return true;
}

/** The steps a world needs: the first step that recognises it and every
 * step after it. Empty for a world in the current format. */
export function pendingSteps(
  reader: WorldReader,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): readonly MigrationStep[] {
  const path = `World/${reader.worldId}/Bricks/ComponentsShared.schema`;
  const components = reader.fs.findFileByPath(path)
    ? reader.schema(path)
    : null;
  const layout = reader.bundleLayout();
  const i = steps.findIndex(s => stepDetects(s, components, layout));
  return i === -1 ? [] : steps.slice(i);
}

/** Whether a world is in an older save format. */
export function needsMigration(reader: WorldReader): boolean {
  return pendingSteps(reader).length > 0;
}

/** The current name of an external asset (an entry of the GlobalData asset
 * table, such as BRItemBase Weapon_Pistol) from any older format: null when
 * the game removed it. Names that did not change are returned as they are. */
export function migrateExternalAsset(
  assetType: string,
  name: string,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): string | null {
  let current = name;
  for (const step of steps) {
    const table = step.externalAssets?.[assetType];
    if (!table || !Object.prototype.hasOwnProperty.call(table, current))
      continue;
    const to = table[current];
    if (to === null) return null;
    current = to;
  }
  return current;
}

/** Where `step` moves the file at `path`, or undefined when it stays. */
export function migrateFilePath(
  step: MigrationStep,
  path: string
): string | undefined {
  for (const [from, to] of step.files?.moves ?? []) {
    if (!path.startsWith(from)) continue;
    const moved = to + path.slice(from.length);
    return step.files?.lowercase ? moved.toLowerCase() : moved;
  }
  return undefined;
}

/** Move the files the steps move (metadata and game mode files) and write
 * bundle.json again when a step asks for it. */
function migrateFiles(
  tree: PendingEntry[],
  steps: readonly MigrationStep[]
): PendingEntry[] {
  // Only root entries a step could move are taken apart.
  const touched = (name: string) =>
    steps.some(s =>
      (s.files?.moves ?? []).some(
        ([from]) =>
          from.startsWith(name) &&
          (from.length === name.length || from[name.length] === '/')
      )
    );
  const files: [string, PendingNode][] = [];
  const flatten = (path: string, node: PendingNode) => {
    if (node.type === 'folder')
      for (const [n, c] of node.children) flatten(`${path}/${n}`, c);
    else files.push([path, node]);
  };
  const kept: PendingEntry[] = [];
  for (const [name, node] of tree) {
    if (touched(name)) flatten(name, node);
    else kept.push([name, node]);
  }
  const root: PendingEntry[] = [];
  const insert = (
    children: PendingEntry[],
    path: string,
    node: PendingNode
  ) => {
    const slash = path.indexOf('/');
    if (slash === -1) {
      children.push([path, node]);
      return;
    }
    const name = path.slice(0, slash);
    let entry = children.find(([n]) => n === name);
    if (!entry) children.push((entry = [name, folder([])]));
    const dir = entry[1];
    if (dir.type === 'folder')
      insert(dir.children, path.slice(slash + 1), node);
  };
  for (const [path, node] of files) {
    let at = path;
    for (const step of steps) at = migrateFilePath(step, at) ?? at;
    insert(root, at, node);
  }
  root.push(...kept);

  if (steps.some(s => s.files?.rewriteBundleJson)) {
    const entry = root.find(([n]) => n === 'bundle.json');
    if (entry && entry[1].type === 'file' && entry[1].content) {
      const bundle = parseBundleJson(
        JSON.parse(new TextDecoder().decode(entry[1].content))
      );
      entry[1] = file(new TextEncoder().encode(serializeBundleJson(bundle)));
    }
  }
  return root;
}

/** The current name of a component type from any older format. Names that
 * did not change are returned as they are. */
export function migrateComponentType(
  name: string,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): string {
  for (const step of steps) {
    const renamed = step.componentTypes?.renames?.[name];
    if (renamed !== undefined) {
      name = renamed;
      continue;
    }
    for (const [from, to] of step.componentTypes?.prefixes ?? [])
      if (name.startsWith(from)) {
        name = to + name.slice(from.length);
        break;
      }
  }
  return name;
}

/** What a brick asset from any older format becomes, or undefined when it
 * is unchanged. */
export function migrateBrickAsset(
  name: string,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): BrickMigration | undefined {
  let current = name;
  let changed = false;
  // Set once the brick became procedural: null for a gate (placed at its
  // largest size), else the step's size.
  let procedural: readonly [number, number, number] | null | undefined;
  for (const step of steps) {
    const toGate = step.bricks?.toGate?.[current];
    const toProcedural = step.bricks?.toProcedural?.[current];
    const renamed = step.bricks?.renames?.[current];
    if (toGate !== undefined) {
      current = toGate;
      procedural = null;
    } else if (toProcedural !== undefined) {
      current = toProcedural.asset;
      procedural = toProcedural.size;
    } else if (renamed !== undefined) current = renamed;
    else continue;
    changed = true;
  }
  if (!changed) return undefined;
  if (procedural === undefined) return { kind: 'basic', asset: current };
  const variants = PROCEDURAL_GATES.get(current)?.variants;
  const [x, y, z] = procedural ??
    variants?.[variants.length - 1]?.halfSize ?? [10, 5, 2];
  return { kind: 'procedural', asset: current, size: { x, y, z } };
}

/** The fields of a component's data renamed by `steps`, as current field
 * name -> field name in the stored data. `type` is the stored type name. */
export function fieldAliases(
  type: string,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [i, step] of steps.entries()) {
    type = migrateComponentType(type, steps.slice(i, i + 1));
    for (const f of step.fields ?? []) {
      if (f.component !== type) continue;
      const stored = aliases.get(f.from) ?? f.from;
      aliases.delete(f.from);
      aliases.set(f.to, stored);
    }
  }
  return aliases;
}

/** The current types entry for an EA3 wire graph element type name (from a
 * `WireGraph<T>Array` or `WireGraphMap_<K>_<V>` struct name). */
function elementType(ea3: string): string {
  switch (ea3) {
    case 'Double':
    case 'double':
      return 'f64';
    case 'Int64':
    case 'int64':
      return 'i64';
    case 'Bool':
    case 'bool':
      return 'Bool';
    case 'Object':
    case 'FWeakObjectPtr':
      return 'weak_object';
    case 'Vector':
    case 'FVector':
      return 'Vector';
    case 'Rotator':
    case 'FRotator':
      return 'Rotator';
    case 'Quat':
    case 'FQuat':
      return 'Quat';
    case 'String':
    case 'FWireGraphString':
      return 'str';
    case 'LinearColor':
    case 'FLinearColor':
      return 'LinearColor';
    default:
      return ea3; // an enum name
  }
}

const isObject = (v: BrdbValue): v is { [k: string]: BrdbValue } =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** `ea3WireGraph`: wire graph arrays become dynamic arrays, wire graph maps
 * become dynamic maps and wrapped enums become dynamic enums. Everything
 * else is kept. */
function ea3WireGraph(value: BrdbValue): BrdbValue {
  if (Array.isArray(value)) return value.map(ea3WireGraph);
  if (!isObject(value) || '$bigint' in value) return value;
  if (typeof value.$variant === 'string') {
    const member = value.$variant;
    const inner = value.value as BrdbValue;
    const array =
      /^WireGraphEnumArray_(.+)$/.exec(member) ??
      /^WireGraph(.+)Array$/.exec(member);
    if (array && isObject(inner)) {
      return {
        $elementType: elementType(array[1]),
        $array: (inner.Values as BrdbValue[]).map(ea3WireGraph),
      } as unknown as BrdbValue;
    }
    if (member.startsWith('WireGraphMapKeyWrapper_') && isObject(inner)) {
      const map = inner.Map as { $variant: string; value: BrdbValue };
      const kv =
        /^WireGraphMap_(int64|FWireGraphString|FWeakObjectPtr)_(.+)$/.exec(
          map.$variant
        );
      if (!kv) throw new Error(`brdb: unknown wire graph map ${map.$variant}`);
      const entries = ((
        map.value as { Values: { $map: [BrdbValue, BrdbValue][] } }
      ).Values.$map ?? []) as [BrdbValue, BrdbValue][];
      return {
        $keyType: elementType(kv[1]),
        $valueType: elementType(kv[2]),
        $map: entries.map(([k, v]) => [ea3WireGraph(k), ea3WireGraph(v)]),
      } as unknown as BrdbValue;
    }
    if (member === 'WireGraphEnumWrapper' && isObject(inner)) {
      // The enum value itself, written as a dynamic_enum.
      const e = inner.Enum as { $variant: string; value: BrdbValue };
      return {
        $variant: 'dynamic_enum',
        value: { $enum: e.$variant, value: e.value } as unknown as BrdbValue,
      } as unknown as BrdbValue;
    }
    return { $variant: member, value: ea3WireGraph(inner) } as BrdbValue;
  }
  const out: { [k: string]: BrdbValue } = {};
  for (const [k, v] of Object.entries(value)) out[k] = ea3WireGraph(v);
  return out;
}

/** Slots in an item's mesh color array. */
const ITEM_MESH_COLORS = 16;

/** `itemMeshColors16`: the item mesh color arrays (`MeshColors`,
 * `PickupMeshColors`) are padded with opaque white to 16 slots, as the game
 * does when it loads an older save. Empty arrays are kept. */
function itemMeshColors16(value: BrdbValue): BrdbValue {
  if (Array.isArray(value)) return value.map(itemMeshColors16);
  if (!isObject(value) || '$bigint' in value) return value;
  const out: { [k: string]: BrdbValue } = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] =
      (k === 'MeshColors' || k === 'PickupMeshColors') &&
      Array.isArray(v) &&
      v.length > 0 &&
      v.length < ITEM_MESH_COLORS
        ? [
            ...v,
            ...Array.from({ length: ITEM_MESH_COLORS - v.length }, () => ({
              R: 255,
              G: 255,
              B: 255,
              A: 255,
            })),
          ]
        : itemMeshColors16(v);
  }
  return out;
}

/** What a value conversion knows about the component it converts. */
export interface ValueContext {
  /** The step whose conversion runs. */
  readonly step: MigrationStep;
  /** The data struct the value was stored as, when it is a component's. */
  readonly struct?: string | null;
  /** The schema the value was decoded with. */
  readonly schema?: BrdbSchema;
  /** The world's external asset table, which asset fields index. */
  readonly assets?: readonly ExternalAssetRef[];
  /** The migrated world's external asset table, for conversions that fill
   * in an asset (absent outside a world: they leave the value). */
  readonly currentAssets?: readonly ExternalAssetRef[];
}

/** An entry of a world's external asset table. */
interface ExternalAssetRef {
  readonly PrimaryAssetType: string;
  readonly PrimaryAssetName: string;
}

/** `assetDefaults`: a component data struct named in the step's table that
 * lacks one of its fields takes that field's asset, as the game fills it on
 * load. */
function assetDefaults(value: BrdbValue, ctx: ValueContext): BrdbValue {
  const fields = ctx.struct ? ctx.step.assetDefaults?.[ctx.struct] : undefined;
  if (!fields || !ctx.currentAssets || !isObject(value)) return value;
  let out: { [k: string]: BrdbValue } | undefined;
  for (const field of Object.keys(fields).sort()) {
    if (field in value) continue;
    const [type, name] = fields[field];
    const index = ctx.currentAssets.findIndex(
      a => a.PrimaryAssetType === type && a.PrimaryAssetName === name
    );
    if (index === -1) continue;
    out ??= { ...value };
    out[field] = index;
  }
  return out ?? value;
}

/** The external assets `step`'s `assetDefaults` can fill into components of
 * the data structs `structs`, which the world's asset table must hold before
 * its components are migrated. */
function defaultAssets(
  step: MigrationStep,
  structs: readonly string[]
): [string, string][] {
  if (!step.values?.includes('assetDefaults')) return [];
  return Object.keys(step.assetDefaults ?? {})
    .sort()
    .filter(st => structs.includes(st))
    .flatMap(st => {
      const fields = step.assetDefaults![st];
      return Object.keys(fields)
        .sort()
        .map(f => [fields[f][0], fields[f][1]] as [string, string]);
    });
}

/** `textLineHeight`: a text display's LineHeight is multiplied (in f32, as
 * the game does) by the factor for its font and typeface; a display with no
 * font or an unknown one takes the default font's factor. */
function textLineHeight(value: BrdbValue, ctx: ValueContext): BrdbValue {
  const table = ctx.step.textLineHeight;
  if (
    !table ||
    ctx.struct !== 'BrickComponentData_TextDisplay' ||
    !isObject(value) ||
    typeof value.LineHeight !== 'number'
  )
    return value;
  let font: string | undefined;
  if (typeof value.Font === 'number') {
    const asset = ctx.assets?.[value.Font];
    if (asset?.PrimaryAssetType !== 'BrickFontDescriptor') return value;
    font = asset.PrimaryAssetName;
  }
  const typefaceNames = [
    ...(ctx.schema?.enums.get('EBRTextTypeface')?.keys() ?? []),
  ].map(n => n.slice(n.indexOf('::') + 2));
  const typeface =
    typeof value.Typeface === 'number'
      ? typefaceNames[value.Typeface]
      : table.typefaces[0];
  const column = table.typefaces.indexOf(typeface ?? '');
  const factors =
    (font !== undefined ? table.fonts[font] : undefined) ??
    table.fonts[table.defaultFont];
  const factor = factors?.[column];
  if (column === -1 || factor === undefined) return value;
  return {
    ...value,
    LineHeight: Math.fround(
      Math.fround(value.LineHeight) * Math.fround(factor)
    ),
  };
}

/** The value conversions a step can name in its `values` list. */
const VALUE_RULES: Readonly<
  Record<string, (value: BrdbValue, ctx: ValueContext) => BrdbValue>
> = {
  ea3WireGraph,
  itemMeshColors16,
  textLineHeight,
  assetDefaults,
};

/** Reshape a value decoded with an older schema into the form the current
 * schema encodes, applying every step's value conversions. Values that did
 * not change shape are returned as they are. `context` describes the
 * component the value belongs to, for conversions that depend on it. */
export function migrateValue(
  value: BrdbValue,
  steps: readonly MigrationStep[] = MIGRATION_STEPS,
  context: Omit<ValueContext, 'step'> = {}
): BrdbValue {
  for (const step of steps)
    for (const rule of step.values ?? []) {
      const apply = VALUE_RULES[rule];
      if (!apply) throw new Error(`brdb: unknown value rule ${rule}`);
      value = apply(value, { ...context, step });
    }
  return value;
}

/** The index in `schema`'s enum `to` of the value stored as `value` of the
 * enum `from` in `oldSchema`, matched by name after the steps' renames, or
 * undefined when the current enum does not name it. */
function currentEnumValue(
  schema: BrdbSchema,
  oldSchema: BrdbSchema,
  from: string,
  to: string,
  value: number,
  steps: readonly MigrationStep[]
): number | undefined {
  const oldNames = oldSchema.enums.get(from);
  const names = schema.enums.get(to);
  if (!oldNames || !names) return undefined;
  const full = [...oldNames.keys()][value];
  if (full === undefined || !full.startsWith(`${from}::`)) return undefined;
  let name = full.slice(from.length + 2);
  for (const step of steps) name = step.enumValues?.[from]?.[name] ?? name;
  const i = [...names.keys()].indexOf(`${to}::${name}`);
  return i === -1 ? undefined : i;
}

/** Every file of the world (its latest revision) as a pending tree. */
function pendingTree(reader: WorldReader, path = ''): PendingEntry[] {
  const fs = reader.fs;
  const at = (name: string) => (path ? `${path}/${name}` : name);
  return [
    ...fs
      .childFolders(path)
      .map(
        (name): PendingEntry => [name, folder(pendingTree(reader, at(name)))]
      ),
    ...fs
      .childFiles(path)
      .map((name): PendingEntry => [name, file(fs.readFile(at(name)))]),
  ];
}

/** Replace the file at `path` in a pending tree. */
function setFile(tree: PendingEntry[], path: string, content: Uint8Array) {
  const parts = path.split('/');
  let children = tree;
  for (const part of parts.slice(0, -1)) {
    const next = children.find(([n]) => n === part)?.[1];
    if (!next || next.type !== 'folder')
      throw new Error(`brdb: no folder ${part} in ${path}`);
    children = next.children;
  }
  const name = parts[parts.length - 1];
  const entry = children.find(([n]) => n === name);
  const node: PendingNode = file(content);
  if (entry) entry[1] = node;
  else children.push([name, node]);
}

/** Rename the entries of a name table, keeping every index. When a new name
 * is already taken (by an unrenamed entry, or by an earlier entry renamed to
 * the same name), the entry keeps its old name and `remap` sends its index
 * to the entry holding the new name. */
export function renameTable(
  table: readonly string[],
  rename: (name: string) => string | undefined
): { names: string[]; remap: Map<number, number> } {
  const names = [...table];
  const remap = new Map<number, number>();
  // Entries that keep their name own it.
  const owner = new Map<string, number>();
  table.forEach((name, i) => {
    if (rename(name) === undefined) owner.set(name, i);
  });
  table.forEach((name, i) => {
    const to = rename(name);
    if (to === undefined) return;
    const at = owner.get(to);
    if (at !== undefined) {
      remap.set(i, at);
      return;
    }
    owner.set(to, i);
    names[i] = to;
  });
  // A remapped entry's old name can collide with another entry's new name.
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name))
      throw new Error(`brdb: migration renames two table entries to ${name}`);
    seen.add(name);
  }
  return { names, remap };
}

type BrickSizeValue = { X: number; Y: number; Z: number };

/** Rewrite a brick chunk's columns for renamed and procedural assets:
 * procedural counters follow `proceduralRemap`, basic bricks follow
 * `basicRemap`, and basic bricks in `toProcedural` become procedural bricks.
 * Returns whether anything changed. Mutates `types`, `counters` and
 * `sizes`. */
export function migrateBrickColumns(
  start: number,
  types: number[],
  counters: { AssetIndex: number; NumSizes: number }[],
  sizes: BrickSizeValue[],
  basicRemap: ReadonlyMap<number, number>,
  proceduralRemap: ReadonlyMap<number, number>,
  toProcedural: ReadonlyMap<number, { asset: number; size: BrickSizeValue }>
): boolean {
  const counted = counters.reduce((n, c) => n + c.NumSizes, 0);
  if (counted > sizes.length)
    throw new Error(
      `brdb: brick size counters cover ${counted} slots but the chunk has ${sizes.length} sizes`
    );
  let changed = false;
  for (const c of counters) {
    const target = proceduralRemap.get(c.AssetIndex);
    if (target === undefined) continue;
    c.AssetIndex = target;
    changed = true;
  }
  // The slot holding (asset, size): an existing one, else a new slot at the
  // end of the asset's run (or a new run). Slots map one to one onto
  // BrickSizes; sizes past the counted slots are unreferenced and stay so.
  const slotOf = (asset: number, size: BrickSizeValue): number => {
    let end = 0;
    for (const c of counters) {
      const begin = end;
      end += c.NumSizes;
      if (c.AssetIndex !== asset) continue;
      for (let s = begin; s < end; s++) {
        const have = sizes[s];
        if (have.X === size.X && have.Y === size.Y && have.Z === size.Z)
          return s;
      }
      c.NumSizes += 1;
      sizes.splice(end, 0, size);
      for (let i = 0; i < types.length; i++)
        if (types[i] >= start + end) types[i] += 1;
      return end;
    }
    counters.push({ AssetIndex: asset, NumSizes: 1 });
    sizes.splice(end, 0, size);
    return end;
  };
  for (let i = 0; i < types.length; i++) {
    const ty = types[i];
    if (ty >= start) continue;
    const proc = toProcedural.get(ty);
    if (proc) {
      types[i] = start + slotOf(proc.asset, proc.size);
      changed = true;
    } else if (basicRemap.has(ty)) {
      types[i] = basicRemap.get(ty)!;
      changed = true;
    }
  }
  return changed;
}

/** Component data in the shape the current `struct` encodes. Fields the
 * struct no longer has are dropped (the game drops them on load too),
 * missing fields take `defaults` or their zero value, and older enum values
 * whose field became a dynamic_enum are tagged with their enum type, at any
 * depth. `oldStruct` is the struct the data was stored as, in `oldSchema`. */
export function conformStruct(
  schema: BrdbSchema,
  oldSchema: BrdbSchema,
  oldStruct: string | null,
  struct: string,
  data: Readonly<Record<string, BrdbValue>>,
  defaults?: Readonly<Record<string, BrdbValue>>,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): Record<string, BrdbValue> {
  const oldProps = oldStruct ? oldSchema.structs.get(oldStruct) : undefined;
  const kept: Record<string, BrdbValue> = {};
  for (const [field, prop] of schema.structs.get(struct) ?? []) {
    const value = data[field];
    if (value === undefined) continue;
    if (prop.kind === 'map') {
      kept[field] = value;
      continue;
    }
    const oldProp = oldProps?.get(field);
    const oldType = oldProp && oldProp.kind !== 'map' ? oldProp.type : null;
    const one = (v: BrdbValue) =>
      conformValue(schema, oldSchema, prop.type, oldType, v, steps);
    kept[field] =
      prop.kind === 'type'
        ? one(value)
        : Array.isArray(value)
        ? value.map(one)
        : value;
  }
  return schema.fillStruct(struct, kept, defaults);
}

function conformValue(
  schema: BrdbSchema,
  oldSchema: BrdbSchema,
  ty: string,
  oldTy: string | null,
  value: BrdbValue,
  steps: readonly MigrationStep[]
): BrdbValue {
  // Enum values are matched to the current schema by name: the stored
  // number of a value can change between builds, and the game reads enums
  // by name. Values the current schema does not name are kept.
  const byName = (enumName: string, v: number) =>
    currentEnumValue(schema, oldSchema, enumName, enumName, v, steps) ?? v;
  if (ty === 'dynamic_enum') {
    // A variant over enum types (`{ $variant: EnumName, value }`), a plain
    // enum (decoded to its ordinal, so tagged with the stored type), or a
    // dynamic enum (`{ $enum, value }`).
    if (isObject(value) && typeof value.$variant === 'string')
      return oldSchema.enums.has(value.$variant)
        ? ({
            $enum: value.$variant,
            value:
              typeof value.value === 'number'
                ? byName(value.$variant, value.value)
                : value.value,
          } as BrdbValue)
        : value;
    if (
      isObject(value) &&
      typeof value.$enum === 'string' &&
      typeof value.value === 'number'
    )
      return {
        ...value,
        value: byName(value.$enum, value.value),
      } as unknown as BrdbValue;
    if (
      typeof value === 'number' &&
      oldTy !== null &&
      oldSchema.enums.has(oldTy)
    )
      return {
        $enum: oldTy,
        value: byName(oldTy, value),
      } as unknown as BrdbValue;
    return value;
  }
  if (
    typeof value === 'number' &&
    schema.enums.has(ty) &&
    oldTy !== null &&
    oldSchema.enums.has(oldTy)
  )
    return (
      currentEnumValue(schema, oldSchema, oldTy, ty, value, steps) ?? value
    );
  if (schema.structs.has(ty) && isObject(value) && !('$variant' in value))
    return conformStruct(
      schema,
      oldSchema,
      oldTy !== null && oldSchema.structs.has(oldTy) ? oldTy : null,
      ty,
      value,
      undefined,
      steps
    );
  return value;
}

/** Upgrade a world to the current save format, returning its latest
 * revision as a pending tree. A world already in the current format is
 * returned unchanged. */
export function toLatest(
  reader: WorldReader,
  steps: readonly MigrationStep[] = pendingSteps(reader)
): PendingEntry[] {
  if (steps.length === 0) return pendingTree(reader);
  const tree = migrateFiles(pendingTree(reader), steps);
  const world = `World/${reader.worldId}`;
  // A bundle without a world (a mod) has nothing else to migrate.
  if (!reader.fs.findFileByPath(`${world}/GlobalData.mps`)) return tree;
  const renamedBrick = (name: string) => {
    const to = migrateBrickAsset(name, steps);
    return to?.kind === 'basic' ? to.asset : undefined;
  };

  // The current component schema every component chunk is re-encoded with.
  const schema = embeddedSchema('BRSavedComponentChunkSoA_max');

  // --- GlobalData: rename names, keeping indices.
  const old = reader.globalData();
  const gd = { ...old };
  const oldTypes: string[] = old.ComponentTypeNames;
  const oldStructs: string[] = old.ComponentDataStructNames;
  const types = renameTable(oldTypes, n => {
    const to = migrateComponentType(n, steps);
    return to !== n ? to : undefined;
  });
  // Merging two component types would mean rewriting every reference to a
  // type index (component and wire chunks, component refs in data); no step
  // does that.
  for (const [from, to] of types.remap)
    throw new Error(
      `brdb: migration renames component type ${oldTypes[from]} to ${oldTypes[to]}, which the world already has`
    );
  gd.ComponentTypeNames = types.names;
  // A type with no current data struct (removed from the game) keeps its
  // instances without data, as there is no current struct to encode it in.
  gd.ComponentDataStructNames = gd.ComponentTypeNames.map(
    (ty: string, i: number) => {
      const struct = COMPONENT_TYPE_STRUCTS.get(ty) ?? oldStructs[i];
      return struct === 'None' || schema.structs.has(struct) ? struct : 'None';
    }
  );
  const basic = renameTable(old.BasicBrickAssetNames, renamedBrick);
  gd.BasicBrickAssetNames = basic.names;
  const procedural = renameTable(old.ProceduralBrickAssetNames, renamedBrick);
  gd.ProceduralBrickAssetNames = procedural.names;
  // External assets: renamed in place, keeping every index. A removed asset
  // keeps its old name; the game drops references to it on load.
  const seenAssets = new Set<string>();
  gd.ExternalAssetReferences = old.ExternalAssetReferences.map(
    (r: { PrimaryAssetType: string; PrimaryAssetName: string }) => {
      const name =
        migrateExternalAsset(r.PrimaryAssetType, r.PrimaryAssetName, steps) ??
        r.PrimaryAssetName;
      const key = `${r.PrimaryAssetType}/${name}`;
      if (seenAssets.has(key))
        throw new Error(`brdb: migration renames two table entries to ${key}`);
      seenAssets.add(key);
      return { ...r, PrimaryAssetName: name };
    }
  );
  // Assets a step fills into components' new fields join the table, after
  // every existing entry.
  for (const step of steps)
    for (const [type, name] of defaultAssets(
      step,
      gd.ComponentDataStructNames
    )) {
      const key = `${type}/${name}`;
      if (seenAssets.has(key)) continue;
      seenAssets.add(key);
      gd.ExternalAssetReferences.push({
        PrimaryAssetType: type,
        PrimaryAssetName: name,
      });
    }
  // Basic bricks that become procedural: old basic index -> asset + size.
  const toProcedural = new Map<
    number,
    { asset: number; size: BrickSizeValue }
  >();
  gd.BasicBrickAssetNames.forEach((name: string, i: number) => {
    const to = migrateBrickAsset(name, steps);
    if (to?.kind !== 'procedural') return;
    let asset = gd.ProceduralBrickAssetNames.indexOf(to.asset);
    if (asset === -1) asset = gd.ProceduralBrickAssetNames.push(to.asset) - 1;
    toProcedural.set(i, {
      asset,
      size: { X: to.size.x, Y: to.size.y, Z: to.size.z },
    });
  });

  // --- Brick chunks whose asset indices changed.
  const grids = reader
    .gridIds()
    .map(gid => [gid, reader.brickChunkIndex(gid)] as const);
  if (
    basic.remap.size > 0 ||
    procedural.remap.size > 0 ||
    toProcedural.size > 0
  ) {
    const bricksSchema = reader.schema(`${world}/Bricks/ChunksShared.schema`);
    for (const [gid, chunks] of grids) {
      for (const chunk of chunks) {
        const soa = reader.brickChunkSoa(gid, chunk.index);
        const types: number[] = [...soa.BrickTypeIndices];
        const counters = soa.BrickSizeCounters.map((c: any) => ({ ...c }));
        const sizes: BrickSizeValue[] = [...soa.BrickSizes];
        if (
          migrateBrickColumns(
            soa.ProceduralBrickStartingIndex,
            types,
            counters,
            sizes,
            basic.remap,
            procedural.remap,
            toProcedural
          )
        )
          setFile(
            tree,
            `${world}/Bricks/Grids/${gid}/Chunks/${chunk.index.x}_${chunk.index.y}_${chunk.index.z}.mps`,
            bricksSchema.encode('BRSavedBrickChunkSoA', {
              ...soa,
              BrickTypeIndices: types,
              BrickSizeCounters: counters,
              BrickSizes: sizes,
            })
          );
      }
    }
  }

  // --- Components: re-encode every chunk with the current schema.
  const oldSchema = reader.schema(`${world}/Bricks/ComponentsShared.schema`);
  const aliases = oldTypes.map(ty => fieldAliases(ty, steps));
  for (const [gid, chunks] of grids) {
    for (const chunk of chunks) {
      if (chunk.numComponents === 0) continue;
      const { soa, components } = reader.componentChunk(gid, chunk.index);
      const w = new ByteWriter();
      // Every type's data is now in its current version.
      schema.writeValue(
        w,
        'BRSavedComponentChunkSoA',
        schema.fillStruct('BRSavedComponentChunkSoA', {
          ...soa,
          ComponentTypeVersions: soa.ComponentTypeCounters.map(
            (c: { TypeIndex: number }) =>
              componentVersion(gd.ComponentTypeNames[c.TypeIndex])
          ),
          FormatVersion: COMPONENT_CHUNK_FORMAT_VERSION,
        })
      );
      let i = 0;
      for (const counter of soa.ComponentTypeCounters) {
        const struct: string | undefined =
          gd.ComponentDataStructNames[counter.TypeIndex];
        for (let n = 0; n < counter.NumInstances; n++) {
          const c = components[i++];
          if (!struct || struct === 'None') continue;
          const data = (
            c.data
              ? migrateValue(c.data, steps, {
                  struct: c.structName,
                  schema: oldSchema,
                  assets: old.ExternalAssetReferences,
                  currentAssets: gd.ExternalAssetReferences,
                })
              : {}
          ) as Record<string, BrdbValue>;
          for (const [to, from] of aliases[counter.TypeIndex] ?? []) {
            if (!(from in data)) continue;
            data[to] = data[from];
            delete data[from];
          }
          try {
            schema.writeValue(
              w,
              struct,
              conformStruct(
                schema,
                oldSchema,
                c.structName,
                struct,
                data,
                COMPONENT_STRUCT_DEFAULTS.get(struct),
                steps
              )
            );
          } catch (err) {
            throw new Error(
              `brdb: migrate ${c.typeName} (${struct}) in grid ${gid}: ${
                (err as Error).message
              }`
            );
          }
        }
      }
      setFile(
        tree,
        `${world}/Bricks/Grids/${gid}/Components/${chunk.index.x}_${chunk.index.y}_${chunk.index.z}.mps`,
        w.toBytes()
      );
    }
  }
  setFile(tree, `${world}/Bricks/ComponentsShared.schema`, schema.toBinary());

  // --- GlobalData, written with the world's own GlobalData schema.
  setFile(
    tree,
    `${world}/GlobalData.mps`,
    reader
      .schema(`${world}/GlobalData.schema`)
      .encode('BRSavedGlobalDataSoA', gd)
  );
  return tree;
}

/** Upgrade a world through the steps it needs up to and including the step
 * named `last`, stopping there. Checks a step against a save the game
 * upgraded before a later step existed. */
export function toStep(reader: WorldReader, last: string): PendingEntry[] {
  const pending = pendingSteps(reader);
  const end = pending.findIndex(s => s.name === last) + 1;
  return toLatest(reader, pending.slice(0, end));
}

/** Open a world in the current save format: an older world is upgraded with
 * toLatest() into an in-memory .brz that the returned reader reads. A world
 * already in the current format is copied as is. */
export function openLatest(reader: WorldReader): WorldReader {
  return WorldReader.from(writeBrzContainer(toLatest(reader)));
}
