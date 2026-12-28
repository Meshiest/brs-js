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
import { BrzReader, writeBrzContainer } from './brz';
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
import type { FoundFile } from './fs';
import {
  file,
  folder,
  markCurrent,
  PendingEntry,
  PendingNode,
} from './pending';
import { srgbToLinear, WorldReader } from './reader';
import {
  carryType,
  completeDefault,
  extensible,
  holdsNothing,
  newestFiles,
  olderDataValues,
  olderFiles,
  retyped,
  startsOver,
} from './recode';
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
  /** Renamed wire ports; `component` is the type's name after the step. */
  readonly ports?: readonly {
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

/** The values the game gives to fields that data from before the field
 * `without` lacks, where they differ from a new brick's. Enum values are
 * given by name. */
export interface OlderDataValues {
  readonly struct: string;
  readonly without: string;
  readonly values: Readonly<Record<string, unknown>>;
}

/** How to recognise a save from before a step: every condition given must
 * hold. */
export interface MigrationDetect {
  /** The ComponentsShared.schema container format. */
  readonly componentSchemaFormat?: 'EA3' | 'Latest';
  /** A struct only saves from before the step declare. */
  readonly componentSchemaHasStruct?: string;
  /** What the names of some structs start with that only saves from before
   * the step declare. */
  readonly componentSchemaHasStructPrefix?: string;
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
    componentSchemaHasStructPrefix,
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
  if (
    componentSchemaHasStructPrefix !== undefined &&
    ![...(components?.structs.keys() ?? [])].some(name =>
      name.startsWith(componentSchemaHasStructPrefix)
    )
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

/** The steps from the first one that recognises a component schema on. */
function stepsFrom(
  steps: readonly MigrationStep[],
  components: BrdbSchema | null,
  layout: BundleLayout
): readonly MigrationStep[] {
  const i = steps.findIndex(s => stepDetects(s, components, layout));
  return i === -1 ? [] : steps.slice(i);
}

const COMPONENT_CHUNK =
  /\/Grids\/(\d+)\/Components\/(-?\d+)_(-?\d+)_(-?\d+)\.mps$/;

/** Whether a component chunk has rows that belong to bricks rather than to
 * components: joints, microchips, and wire labels. The chunk index counts
 * only the components. */
const hasBrickRows = (soa: any): boolean =>
  [
    soa.JointBrickIndices,
    soa.MicrochipBrickIndices,
    soa.WirePortLabelBrickIndices,
  ].some(rows => rows?.length > 0);

/** Tells whether a component chunk file is part of the world. A stopped save
 * leaves behind files that the chunk index doesn't list, or lists without
 * components, and those count only if they have other rows (one that can't be
 * decoded has none). Each grid's index is read when a file of it comes up. */
function usedChunks(reader: WorldReader): (path: string) => boolean {
  let grids: Set<number> | undefined;
  /** per grid, the number of components in each chunk */
  const counts = new Map<number, Map<string, number>>();
  return path => {
    const [grid, x, y, z] = COMPONENT_CHUNK.exec(path)!.slice(1).map(Number);
    let chunks = counts.get(grid);
    if (!chunks) {
      grids ??= new Set(reader.gridIds());
      const index = grids.has(grid) ? reader.brickChunkIndex(grid) : [];
      chunks = new Map(
        index.map(c => [
          String([c.index.x, c.index.y, c.index.z]),
          c.numComponents,
        ])
      );
      counts.set(grid, chunks);
    }
    const count = chunks.get(String([x, y, z]));
    if (count !== 0) return count !== undefined;
    try {
      return hasBrickRows(reader.componentChunk(grid, { x, y, z }).soa);
    } catch {
      return false;
    }
  };
}

/** The component chunk files that were last saved under another schema than
 * the world's newest, by path, the newest first. The game rewrites only the
 * chunks that change, so a world can hold some from before an update. */
const olderChunks = (reader: WorldReader) =>
  olderFiles(reader, ['Bricks/ComponentsShared.schema']);

/** The steps a world needs: the first step that recognises it, or a component
 * chunk in it that is older, and every step after it. Empty for a world in
 * the current format. */
export function pendingSteps(
  reader: WorldReader,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): readonly MigrationStep[] {
  const path = `World/${reader.worldId}/Bricks/ComponentsShared.schema`;
  const components = reader.fs.findFileByPath(path)
    ? reader.schema(path)
    : null;
  const layout = reader.bundleLayout();
  let pending = stepsFrom(steps, components, layout);
  // One chunk that is used is enough for its schema to count.
  const isUsed = usedChunks(reader);
  const neededBy = new Map<BrdbSchema, readonly MigrationStep[]>();
  for (const [path, { schema }] of olderChunks(reader)) {
    let needed = neededBy.get(schema);
    if (!needed)
      neededBy.set(schema, (needed = stepsFrom(steps, schema, layout)));
    if (needed.length > pending.length && isUsed(path)) pending = needed;
  }
  return pending;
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

/** The current name of a wire port. `type` is the stored name of the
 * component type that has it. */
export function migrateWirePort(
  type: string,
  port: string,
  steps: readonly MigrationStep[] = MIGRATION_STEPS
): string {
  for (const [i, step] of steps.entries()) {
    type = migrateComponentType(type, steps.slice(i, i + 1));
    const renamed = step.ports?.find(
      p => p.component === type && p.from === port
    );
    if (renamed) port = renamed.to;
  }
  return port;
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
    if (member === 'WireGraphEnumArrayWrapper' && isObject(inner))
      return ea3WireGraph(inner.Enum);
    const array =
      /^WireGraphEnumArray_(.+)$/.exec(member) ??
      /^WireGraph(.+)Array$/.exec(member);
    if (array && isObject(inner)) {
      return {
        $elementType: elementType(array[1]),
        $array: ((inner.Values ?? []) as BrdbValue[]).map(ea3WireGraph),
      } as unknown as BrdbValue;
    }
    if (member.startsWith('WireGraphMapKeyWrapper_') && isObject(inner)) {
      let map = inner.Map as { $variant: string; value: BrdbValue };
      if (map.$variant.startsWith('WireGraphEnumMapWrapper_'))
        map = (map.value as { Enum: typeof map }).Enum;
      const kv =
        /^WireGraphMap_(int64|FWireGraphString|FWeakObjectPtr)_(.+)$/.exec(
          map.$variant
        );
      if (!kv) throw new Error(`brdb: unknown wire graph map ${map.$variant}`);
      // Maps the game could not save (objects as keys) have no fields.
      const { Values } = map.value as {
        Values?: { $map: [BrdbValue, BrdbValue][] };
      };
      const entries = Values?.$map ?? [];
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

/** `splitVectors`: a text display's anchor, position, and scale were two
 * numbers each (`AnchorX`, `AnchorY`) and are vectors now. */
function splitVectors(value: BrdbValue, ctx: ValueContext): BrdbValue {
  if (
    ctx.struct !== 'BrickComponentData_WireGraph_Exec_Controller_DisplayText' ||
    !isObject(value)
  )
    return value;
  const out = { ...value };
  for (const field of ['Anchor', 'Position', 'Scale']) {
    const { [`${field}X`]: X, [`${field}Y`]: Y } = value;
    if (typeof X === 'number' && typeof Y === 'number') out[field] = { X, Y };
  }
  return out;
}

/** The value conversions a step can name in its `values` list. */
const VALUE_RULES: Readonly<
  Record<string, (value: BrdbValue, ctx: ValueContext) => BrdbValue>
> = {
  ea3WireGraph,
  splitVectors,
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

/** Every file of the world (its latest revision) as a pending tree, all but
 * its component chunks encoded with the newest schemas. `recoded` tells
 * whether any file had been saved under an older one. */
function pendingTree(reader: WorldReader): {
  tree: PendingEntry[];
  recoded: boolean;
} {
  const fs = reader.fs;
  let recoded = false;
  const newest = newestFiles(reader, false);
  const read = (path: string, found: FoundFile) => {
    const copied = newest(path, found);
    if ('bytes' in copied) return copied.bytes;
    recoded = true;
    return copied.convert();
  };
  const walk = (path: string): PendingEntry[] => {
    const at = (name: string) => (path ? `${path}/${name}` : name);
    return [
      ...fs
        .childFolders(path)
        .map((name): PendingEntry => [name, folder(walk(at(name)))]),
      ...fs
        .childFiles(path)
        .map(
          (name): PendingEntry => [
            name,
            file(read(at(name), fs.findFileByPath(at(name))!)),
          ]
        ),
    ];
  };
  return { tree: walk(''), recoded };
}

/** Read a pending tree back, as the same world and with the same limits as
 * `source`. */
const readTree = (tree: PendingEntry[], source: WorldReader) =>
  new WorldReader(
    BrzReader.from(writeBrzContainer(tree), source.limits),
    source.worldId,
    source.limits
  );

const entriesByName = new WeakMap<PendingEntry[], Map<string, PendingEntry>>();

/** The entry of a folder with this name. Folders can have thousands of
 * entries, and only setFile changes them here. */
function entryOf(
  children: PendingEntry[],
  name: string
): PendingEntry | undefined {
  let byName = entriesByName.get(children);
  if (!byName) {
    byName = new Map(children.map(entry => [entry[0], entry]));
    entriesByName.set(children, byName);
  }
  return byName.get(name);
}

const hasFile = (tree: PendingEntry[], path: string): boolean => {
  let children = tree;
  for (const part of path.split('/')) {
    const node = entryOf(children, part)?.[1];
    if (!node) return false;
    if (node.type === 'file') return true;
    children = node.children;
  }
  return false;
};

/** The component chunk files in a pending tree, by path. */
function componentFiles(tree: PendingEntry[], world: string): string[] {
  const childrenOf = (entries: PendingEntry[], name: string) => {
    const node = entryOf(entries, name)?.[1];
    return node?.type === 'folder' ? node.children : [];
  };
  const grids = `${world}/Bricks/Grids`;
  return grids
    .split('/')
    .reduce(childrenOf, tree)
    .flatMap(([grid], _, all) =>
      childrenOf(childrenOf(all, grid), 'Components').map(
        ([name]) => `${grids}/${grid}/Components/${name}`
      )
    );
}

/** Replace the file at `path` in a pending tree, or remove it with null. */
function setFile(
  tree: PendingEntry[],
  path: string,
  content: Uint8Array | null
) {
  const parts = path.split('/');
  let children = tree;
  for (const part of parts.slice(0, -1)) {
    const next = entryOf(children, part)?.[1];
    if (!next || next.type !== 'folder') {
      if (content === null) return;
      throw new Error(`brdb: no folder ${part} in ${path}`);
    }
    children = next.children;
  }
  const name = parts[parts.length - 1];
  let entry = entryOf(children, name);
  if (content === null) {
    if (!entry) return;
    children.splice(children.indexOf(entry), 1);
    entriesByName.get(children)!.delete(name);
  } else if (entry) {
    entry[1] = file(content);
  } else {
    children.push((entry = [name, file(content)]));
    entriesByName.get(children)!.set(name, entry);
  }
}

/** Rename the entries of a name table, keeping every index. When a new name
 * is already taken (by an unrenamed entry, or by an earlier entry renamed to
 * the same name), the entry keeps its old name and `remap` sends its index
 * to the entry holding the new name. Entries that already shared a name still
 * do afterwards. */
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
    if (at !== undefined && table[at] !== name) {
      remap.set(i, at);
      return;
    }
    owner.set(to, i);
    names[i] = to;
  });
  // A remapped entry's old name can collide with another entry's new name.
  const seen = new Map<string, string>();
  names.forEach((name, i) => {
    if ((seen.get(name) ?? table[i]) !== table[i])
      throw new Error(`brdb: migration renames two table entries to ${name}`);
    seen.set(name, table[i]);
  });
  return { names, remap };
}

type BrickSizeValue = { X: number; Y: number; Z: number };

/** Where a chunk's procedural bricks have to start for `basicRemap` to fit
 * below them. A chunk counts only the basic bricks the table had when it was
 * saved, and the entry a brick moves to can be newer. Raises the procedural
 * types in `types` along with it. */
export function raiseProceduralStart(
  start: number,
  types: number[],
  basicRemap: ReadonlyMap<number, number>
): number {
  let raised = start;
  for (const ty of types)
    if (ty < start) raised = Math.max(raised, (basicRemap.get(ty) ?? ty) + 1);
  if (raised > start)
    for (let i = 0; i < types.length; i++)
      if (types[i] >= start) types[i] += raised - start;
  return raised;
}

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
 * depth. `oldStruct` is the struct the data was stored as, in `oldSchema`;
 * `aliases` are the fields `data` has under a new name (see fieldAliases). */
export function conformStruct(
  schema: BrdbSchema,
  oldSchema: BrdbSchema,
  oldStruct: string | null,
  struct: string,
  data: Readonly<Record<string, BrdbValue>>,
  defaults?: Readonly<Record<string, BrdbValue>>,
  steps: readonly MigrationStep[] = MIGRATION_STEPS,
  aliases?: ReadonlyMap<string, string>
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
    const oldProp =
      oldProps?.get(field) ?? oldProps?.get(aliases?.get(field) ?? '');
    if (startsOver(oldProp, prop)) continue;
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
  if (isObject(value) && (ty === 'dynamic_array' || ty === 'dynamic_map')) {
    const element = (type: BrdbValue) => (v: BrdbValue) =>
      conformValue(schema, oldSchema, type as string, type as string, v, steps);
    if (Array.isArray(value.$array))
      return {
        ...value,
        $array: value.$array.map(element(value.$elementType)),
      };
    if (Array.isArray(value.$map)) {
      const key = element(value.$keyType);
      const val = element(value.$valueType);
      return {
        ...value,
        $map: (value.$map as [BrdbValue, BrdbValue][]).map(([k, v]) => [
          key(k),
          val(v),
        ]),
      };
    }
    // A variant with no alternatives yet was saved as an empty struct.
    return Object.keys(value).length === 0 ? schema.zeroValue(ty) : value;
  }
  if (
    oldTy !== null &&
    value !== null &&
    !oldSchema.variants.has(oldTy) &&
    !(isObject(value) && '$variant' in value)
  ) {
    const converted = retyped(oldTy, ty, schema.variants.get(ty), value);
    if (converted !== undefined) return converted;
  }
  if (schema.variants.has(ty) && isObject(value)) {
    if (Object.keys(value).length === 0) return schema.zeroValue(ty);
    if (typeof value.$variant !== 'string') return value;
    const member = value.$variant;
    return {
      ...value,
      value: conformValue(
        schema,
        oldSchema,
        member,
        member,
        value.value,
        steps
      ),
    };
  }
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

/** Whether a component type comes from a mod: those are named
 * `<mod>-<gate>`, and the game's own are plain identifiers. */
const isModType = (name: string) => name.includes('-');

/** The settings of gates that a migration can't keep. */
export interface MigrationLoss {
  /** the component type, as the world stored it */
  component: string;
  /** the struct its settings were stored as */
  struct: string;
  /** how many components lost settings that weren't zero or empty */
  count: number;
}

export interface MigrateOptions {
  /** Called for each component type whose settings are left out because the
   * game no longer has the type. The components themselves stay. */
  onLoss?: (loss: MigrationLoss) => void;
}

/** Upgrade a world to the current save format, returning its latest
 * revision as a pending tree. A world already in the current format is
 * returned unchanged, but for files that were last saved under an older
 * schema than the newest: those are encoded with the newest. */
export function toLatest(
  reader: WorldReader,
  steps: readonly MigrationStep[] = pendingSteps(reader),
  options: MigrateOptions = {}
): PendingEntry[] {
  return markCurrent(migrateWorld(reader, steps, options));
}

function migrateWorld(
  reader: WorldReader,
  steps: readonly MigrationStep[],
  { onLoss }: MigrateOptions
): PendingEntry[] {
  // The steps below take one schema per kind of file, except for component
  // chunks, which are read from the source and converted from their own.
  const source = reader;
  const chunkSchemas = new Map<string, BrdbSchema>();
  const unused: string[] = [];
  const isUsed = usedChunks(source);
  for (const [path, { schema }] of olderChunks(source))
    if (isUsed(path)) chunkSchemas.set(path, schema);
    else unused.push(path);
  const current = pendingTree(source);
  for (const path of unused) setFile(current.tree, path, null);
  if (steps.length === 0 && chunkSchemas.size === 0) return current.tree;
  if (current.recoded) reader = readTree(current.tree, reader);
  const tree = migrateFiles(current.tree, steps);
  const world = `World/${reader.worldId}`;
  // A bundle without a world (a mod) has nothing else to migrate.
  if (!reader.fs.findFileByPath(`${world}/GlobalData.mps`)) return tree;
  const renamedBrick = (name: string) => {
    const to = migrateBrickAsset(name, steps);
    return to?.kind === 'basic' ? to.asset : undefined;
  };

  // The schema component chunks are encoded again with: the current one, or
  // the world's own when that is current and only some chunks are older.
  const layout = reader.bundleLayout();
  const newestSchema = reader.schema(`${world}/Bricks/ComponentsShared.schema`);
  const onlyOlder =
    chunkSchemas.size > 0 &&
    stepsFrom(steps, newestSchema, layout).length === 0;
  const game = embeddedSchema('BRSavedComponentChunkSoA_max');
  const schema = extensible(onlyOlder ? newestSchema : game);

  // --- GlobalData: rename names, keeping indices.
  const old = reader.globalData();
  const gd = { ...old };
  const oldTypes: string[] = old.ComponentTypeNames;
  const oldStructs: string[] = old.ComponentDataStructNames;
  // Only the world itself describes the data of components from mods. The
  // newest schema that does counts, as for the chunks of a mod's own update.
  const ownSchemas = [...new Set([newestSchema, ...chunkSchemas.values()])];
  oldTypes.forEach((ty, i) => {
    if (!isModType(ty)) return;
    const own = ownSchemas.find(s => s.structs.has(oldStructs[i]));
    if (own) carryType(own, schema, oldStructs[i]);
  });
  const types = renameTable(oldTypes, n => {
    const to = migrateComponentType(n, steps);
    return to !== n ? to : undefined;
  });
  // A world saved across an update lists a type under both of its names.
  // Merging the entries would mean rewriting every reference to a type index
  // (component and wire chunks, component refs in data), so both stay.
  for (const [from, to] of types.remap) types.names[from] = types.names[to];
  gd.ComponentTypeNames = types.names;
  // A type with no current data struct (removed from the game) keeps its
  // instances without data, as there is no current struct to encode it in.
  gd.ComponentDataStructNames = gd.ComponentTypeNames.map(
    (ty: string, i: number) => {
      if (
        onlyOlder &&
        ty === oldTypes[i] &&
        newestSchema.structs.has(oldStructs[i])
      )
        return oldStructs[i];
      const struct = COMPONENT_TYPE_STRUCTS.get(ty) ?? oldStructs[i];
      // the world's own schema has only the structs that were in use
      if (onlyOlder) carryType(game, schema, struct);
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
      // as with types, an asset listed under both of its names stays twice
      seenAssets.add(`${r.PrimaryAssetType}/${name}`);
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
        const start = raiseProceduralStart(
          soa.ProceduralBrickStartingIndex,
          types,
          basic.remap
        );
        if (
          migrateBrickColumns(
            start,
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
              ProceduralBrickStartingIndex: start,
              BrickSizeCounters: counters,
              BrickSizes: sizes,
            })
          );
      }
    }
  }

  // --- Renamed wire ports. Types share the port names, so a new name joins the
  // table, and only the wires and labels of the type that has it follow.
  const ports: string[] = [...old.ComponentWirePortNames];
  const renamed = new Map<number, number>();
  const portOf = (type: number, port: number): number => {
    const key = type * 0x10000 + port;
    let index = renamed.get(key);
    if (index === undefined) {
      index = port;
      const from = old.ComponentWirePortNames[port];
      if (from !== undefined && oldTypes[type] !== undefined) {
        const to = migrateWirePort(oldTypes[type], from, steps);
        if (to !== from) index = ports.indexOf(to);
        if (index === -1) index = ports.push(to) - 1;
      }
      renamed.set(key, index);
    }
    return index;
  };

  // --- Components: re-encode every chunk with the current schema.
  const defaults = new Map<string, Record<string, BrdbValue>>();
  const defaultsOf = (struct: string) => {
    let complete = defaults.get(struct);
    if (!complete) {
      complete = {};
      const given = COMPONENT_STRUCT_DEFAULTS.get(struct) ?? {};
      for (const [field, prop] of schema.structs.get(struct) ?? [])
        if (given[field] !== undefined)
          complete[field] = completeDefault(schema, prop, given[field]);
      defaults.set(struct, complete);
    }
    return complete;
  };
  // With chunks of several ages, each takes only the steps its schema needs.
  const conversions = new Map(
    [newestSchema, ...chunkSchemas.values()].map(own => {
      const needed =
        chunkSchemas.size === 0 ? steps : stepsFrom(steps, own, layout);
      return [
        own,
        {
          steps: needed,
          aliases: oldTypes.map(ty => fieldAliases(ty, needed)),
        },
      ];
    })
  );
  const lost = new Map<number, MigrationLoss>();
  const written = new Set<string>();
  for (const [gid, chunks] of grids) {
    for (const chunk of chunks) {
      const { x, y, z } = chunk.index;
      const path = `${world}/Bricks/Grids/${gid}/Components/${x}_${y}_${z}.mps`;
      if (onlyOlder && !chunkSchemas.has(path)) continue;
      if (chunk.numComponents === 0 && !(hasFile(tree, path) && isUsed(path)))
        continue;
      const { soa, components } = source.componentChunk(gid, chunk.index);
      const oldSchema = chunkSchemas.get(path) ?? newestSchema;
      const { steps, aliases } = conversions.get(oldSchema)!;
      const w = new ByteWriter();
      // Every type's data is now in its current version.
      schema.writeValue(
        w,
        'BRSavedComponentChunkSoA',
        schema.fillStruct('BRSavedComponentChunkSoA', {
          ...soa,
          WirePortLabelPortIndices: (soa.WirePortLabelPortIndices ?? []).map(
            (port: number, i: number) =>
              portOf(soa.WirePortLabelComponentTypeIndices[i], port)
          ),
          ComponentTypeVersions: soa.ComponentTypeCounters.map(
            (c: { TypeIndex: number }, i: number) => {
              const type = gd.ComponentTypeNames[c.TypeIndex];
              // a mod counts its own versions
              const own =
                (isModType(type) || steps.length === 0) &&
                soa.ComponentTypeVersions?.[i];
              return own || componentVersion(type);
            }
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
          if (!struct || struct === 'None') {
            if (onLoss && !holdsNothing(c.data ?? undefined)) {
              const loss = lost.get(counter.TypeIndex);
              if (loss) loss.count += 1;
              else
                lost.set(counter.TypeIndex, {
                  component: c.typeName,
                  struct: c.structName!,
                  count: 1,
                });
            }
            continue;
          }
          const data = (
            c.data
              ? migrateValue(c.data, isModType(c.typeName) ? [] : steps, {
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
                {
                  ...defaultsOf(struct),
                  ...olderDataValues(
                    schema,
                    struct,
                    oldSchema.structs.get(c.structName ?? '')
                  ),
                },
                steps,
                aliases[counter.TypeIndex]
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
      setFile(tree, path, w.toBytes());
      written.add(path);
    }
  }
  // What is left was written by a stopped save. It is no part of the world, and
  // the new schema doesn't describe it.
  if (!onlyOlder)
    for (const path of componentFiles(tree, world))
      if (!written.has(path)) setFile(tree, path, null);
  for (const loss of lost.values()) onLoss?.(loss);
  setFile(tree, `${world}/Bricks/ComponentsShared.schema`, schema.toBinary());

  // --- Wire chunks with renamed ports.
  if (steps.some(s => s.ports?.length)) {
    for (const [gid, chunks] of grids) {
      for (const { index, numWires } of chunks) {
        if (numWires === 0) continue;
        const wires = reader.wireChunkSoa(gid, index);
        let changed = false;
        for (const rows of [
          wires.RemoteWireSources,
          wires.LocalWireSources,
          wires.RemoteWireTargets,
          wires.LocalWireTargets,
        ])
          for (const row of rows) {
            const port = portOf(row.ComponentTypeIndex, row.PortIndex);
            changed ||= port !== row.PortIndex;
            row.PortIndex = port;
          }
        if (changed)
          setFile(
            tree,
            `${world}/Bricks/Grids/${gid}/Wires/${index.x}_${index.y}_${index.z}.mps`,
            reader
              .schema(`${world}/Bricks/WiresShared.schema`)
              .encode('BRSavedWireChunkSoA', wires)
          );
      }
    }
    gd.ComponentWirePortNames = ports;
  }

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
export function openLatest(
  reader: WorldReader,
  options?: MigrateOptions
): WorldReader {
  return readTree(toLatest(reader, undefined, options), reader);
}
