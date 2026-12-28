// Copying a .brdb whose schemas changed between saves.
//
// A save only rewrites the files that changed, so a world can hold a chunk
// that was last written under an older schema than the newest one. A reader
// pairs them by date, but a copy has a single revision, and there the old
// bytes would sit beside a schema that doesn't describe them. Such a file is
// decoded with its own schema and encoded again with the newest when it is
// copied (written back to the same database, it keeps its row):
//
// - Fields are matched by name. One the newest schema adds takes its default:
//   what the reader assumes for a chunk column that is missing, the struct's
//   default, or its zero or empty value.
// - Numbers may change type when the new type holds the value exactly, enum
//   values are matched by name, variant alternatives by type, and a plain
//   value may become a variant that can hold it.
// - A field the newest schema no longer has is left out when it holds nothing
//   (zero, false, null, or empty), or when nothing uses it any more.
// - Anything else (another removed field, a removed enum value or alternative,
//   or another type change) is an error that names the file and the field.
//
// A struct the newest schema no longer has is added to it, and so are assets
// that new fields refer to to the world's table. Files whose schema did not
// change keep their bytes.
import { ByteWriter, DEFAULT_MAX_VALUES } from './bytes';
import {
  COMPONENT_ASSET_DEFAULTS,
  COMPONENT_STRUCT_DEFAULTS,
} from './componentDb';
import { filesBefore, FoundFile } from './fs';
import { MIGRATION_STEPS, OLDER_DATA_VALUES } from './migrations';
import {
  legacyEntityClass,
  MAIN_GRID,
  srgbToLinear,
  WorldReader,
} from './reader';
import {
  alternativeIndex,
  BrdbSchema,
  BrdbValue,
  enumFlagMask,
  handleStruct,
  PropDesc,
  sameType,
  variantMembers,
} from './schema';
import { CHUNK_HALF, CHUNK_SIZE, entityStructDefaults } from './world';

type Struct = Record<string, BrdbValue>;

/** Every schema-encoded file of a world: its path, schema, and root struct. */
const DATA_FILES: readonly (readonly [RegExp, string, string])[] = [
  [/^SchemaIndex\.mps$/, 'SchemaIndex.schema', 'BRWorldSchemaIndex'],
  [/^GlobalData\.mps$/, 'GlobalData.schema', 'BRSavedGlobalDataSoA'],
  [/^Owners\.mps$/, 'Owners.schema', 'BRSavedOwnerTableSoA'],
  [
    /^Bricks\/Grids\/(\d+)\/ChunkIndex\.mps$/,
    'Bricks/ChunkIndexShared.schema',
    'BRSavedBrickChunkIndexSoA',
  ],
  [
    /^Bricks\/Grids\/(\d+)\/Chunks\/[^/]+\.mps$/,
    'Bricks/ChunksShared.schema',
    'BRSavedBrickChunkSoA',
  ],
  [
    /^Bricks\/Grids\/(\d+)\/Components\/(-?\d+)_(-?\d+)_(-?\d+)\.mps$/,
    'Bricks/ComponentsShared.schema',
    'BRSavedComponentChunkSoA',
  ],
  [
    /^Bricks\/Grids\/(\d+)\/Wires\/[^/]+\.mps$/,
    'Bricks/WiresShared.schema',
    'BRSavedWireChunkSoA',
  ],
  [
    /^Entities\/ChunkIndex\.mps$/,
    'Entities/ChunkIndex.schema',
    'BRSavedEntityChunkIndexSoA',
  ],
  [
    /^Entities\/Chunks\/(-?\d+)_(-?\d+)_(-?\d+)\.mps$/,
    'Entities/ChunksShared.schema',
    'BRSavedEntityChunkSoA',
  ],
];

/** The range of each integer type. */
const INTEGERS: ReadonlyMap<string, readonly [bigint, bigint]> = new Map(
  [8n, 16n, 32n, 64n].flatMap(bits => [
    [`u${bits}`, [0n, (1n << bits) - 1n]] as const,
    [`i${bits}`, [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n]] as const,
  ])
);
const isNumber = (ty: string) =>
  INTEGERS.has(ty) || ty === 'f32' || ty === 'f64';
const isText = (ty: string) => sameType(ty, 'str') || ty === 'bundle_path_ref';
const isAsset = (ty: string) =>
  ty === 'class' || ty === 'object' || ty === 'weak_object';

/** `value` as number type `ty`, or undefined when it can't hold it exactly. */
function convertNumber(value: BrdbValue, ty: string): BrdbValue | undefined {
  const wrapped =
    typeof value === 'object' && value !== null && '$bigint' in value;
  const range = INTEGERS.get(ty);
  if (range) {
    if (!wrapped && !Number.isInteger(value)) return undefined;
    const n = BigInt(wrapped ? (value.$bigint as string) : (value as number));
    return n >= range[0] && n <= range[1] ? value : undefined;
  }
  // A wrapped integer is past the range where every integer has a float.
  if (wrapped) return undefined;
  const n = value as number;
  return ty === 'f64' || Object.is(Math.fround(n), n) ? n : undefined;
}

// What the game does with a field whose type changed. SchemaConverter below and
// conformStruct (migrate.ts) both go by these two functions.

/** Whether a field starts over with its default: the game doesn't carry a
 * whole number over to a fraction, as for a color gate's channels. Those
 * counted to 255, and go to 1 now. */
export const startsOver = (
  oldProp: PropDesc | undefined,
  prop: PropDesc
): boolean =>
  oldProp !== undefined &&
  oldProp.kind !== 'map' &&
  prop.kind !== 'map' &&
  prop.type === 'f64' &&
  (oldProp.type === 'i64' || oldProp.type === 'i32');

/** A value of type `oldTy` as the type its field has now, or undefined when
 * the game has no rule for the two. `members` are the alternatives of the
 * new type if it is a variant, and `value` isn't one yet. */
export function retyped(
  oldTy: string,
  ty: string,
  members: readonly string[] | undefined,
  value: BrdbValue
): BrdbValue | undefined {
  if (members) {
    const member = [VARIANT_OF[oldTy], oldTy].find(m => members.includes(m));
    return member === undefined ? undefined : { $variant: member, value };
  }
  if (oldTy !== 'Color' || ty !== 'LinearColor') return undefined;
  const { R, G, B, A } = value as Record<string, number>;
  return {
    R: srgbToLinear(R),
    G: srgbToLinear(G),
    B: srgbToLinear(B),
    A: Math.fround(A / 255),
  };
}

/** The variant alternative that holds a plain type, where it isn't the type. */
const VARIANT_OF: { readonly [type: string]: string } = {
  bool: 'Bool',
  f32: 'f64',
  i32: 'i64',
};

/** Fields the game removed because nothing uses them, whatever they hold. */
const UNUSED_FIELDS = new Set(['BRSavedBrickChunkSoA.CollisionFlags_Tool']);

/** Whether a value says no more than the field not being there. */
export const holdsNothing = (value: BrdbValue | undefined): boolean =>
  !value ||
  (typeof value === 'object' &&
    (Array.isArray(value) ? value : Object.values(value)).every(holdsNothing));

/** What the game gives to fields of `struct` that older data lacks, where
 * that differs from a new brick's value. */
export function olderDataValues(
  schema: BrdbSchema,
  struct: string,
  oldFields: { has(field: string): boolean } | undefined
): Struct | undefined {
  let out: Struct | undefined;
  for (const older of OLDER_DATA_VALUES) {
    if (older.struct !== struct || oldFields?.has(older.without)) continue;
    out ??= {};
    for (const [field, prop] of schema.structs.get(struct) ?? []) {
      const value = older.values[field];
      if (value === undefined) continue;
      const names = prop.kind === 'type' && schema.enums.get(prop.type);
      out[field] = names
        ? names.get(`${prop.type}::${value}`)!
        : (value as BrdbValue);
    }
  }
  return out;
}

/** A default with the nested fields it leaves out at their zero value. */
export function completeDefault(
  schema: BrdbSchema,
  prop: PropDesc,
  given: BrdbValue | undefined,
  budget?: { left: number }
): BrdbValue {
  if (prop.kind === 'map') return given ?? { $map: [] };
  if (prop.kind !== 'type') {
    const element = { kind: 'type', type: prop.type } as const;
    return ((given ?? []) as BrdbValue[]).map(v =>
      completeDefault(schema, element, v, budget)
    );
  }
  const props = schema.structs.get(prop.type);
  if (given === undefined) return schema.zeroValue(prop.type, budget);
  if (!props || given === null || typeof given !== 'object') return given;
  const out: Struct = {};
  for (const [field, p] of props)
    out[field] = completeDefault(schema, p, (given as Struct)[field], budget);
  return out;
}

/** Converts values from one revision of a schema to another. */
class SchemaConverter {
  private same = new Map<string, boolean>();
  private defaults = new Map<string, { value: BrdbValue; size: number }>();
  private enumValues = new Map<string, number>();

  constructor(
    readonly from: BrdbSchema,
    readonly to: BrdbSchema,
    /** the newest index of an external asset, or -1 */
    private assetIndex: (type: string, name: string) => number
  ) {}

  /** how many more values defaults may add */
  valuesLeft = DEFAULT_MAX_VALUES;

  /** Whether `ty` means the same in both schemas, so its values carry over
   * as they are. */
  private unchanged(ty: string): boolean {
    let same = this.same.get(ty);
    if (same === undefined) {
      // A type that contains itself counts as changed: converting an
      // unchanged value gives the same value, only slower.
      this.same.set(ty, false);
      this.same.set(ty, (same = this.compare(ty)));
    }
    return same;
  }

  private compare(ty: string): boolean {
    const { from, to } = this;
    if (ty.startsWith('dynamic_')) return false; // depends on the value
    if (ty === 'weak_object') return from.isLatest() || !to.isLatest();
    const members = variantMembers(from, ty);
    const newMembers = variantMembers(to, ty);
    if (members || newMembers)
      return (
        members?.length === newMembers?.length &&
        members!.every((m, i) => m === newMembers![i] && this.unchanged(m))
      );
    const values = from.enums.get(ty);
    const newValues = to.enums.get(ty);
    if (values || newValues)
      return (
        values?.size === newValues?.size &&
        String([...values!]) === String([...newValues!])
      );
    const props = from.structs.get(ty);
    const newProps = to.structs.get(ty);
    if (props || newProps)
      return (
        props?.size === newProps?.size &&
        [...props!].every(([field, prop]) => {
          const other = newProps!.get(field);
          return other !== undefined && this.sameProp(prop, other);
        })
      );
    const handle = handleStruct(ty);
    return handle === undefined || this.unchanged(handle);
  }

  private sameProp(a: PropDesc, b: PropDesc): boolean {
    if (a.kind === 'map' || b.kind === 'map')
      return (
        a.kind === 'map' &&
        b.kind === 'map' &&
        a.key === b.key &&
        a.value === b.value &&
        this.unchanged(a.key) &&
        this.unchanged(a.value)
      );
    return a.kind === b.kind && a.type === b.type && this.unchanged(a.type);
  }

  /** Convert `value` from `oldName` in the old schema to `name` in the new.
   * `at` is the field path, for errors. */
  struct(
    oldName: string,
    name: string,
    value: Struct,
    at: string = name,
    defaults?: Readonly<Struct>
  ): Struct {
    if (oldName === name && this.unchanged(name)) return value;
    const oldProps = this.from.structs.get(oldName);
    const props = this.to.structs.get(name);
    if (!oldProps || !props)
      throw new Error(
        `${at}: the ${props ? 'older' : 'newest'} schema has no struct ${
          props ? oldName : name
        }`
      );
    defaults ??= olderDataValues(this.to, name, oldProps);
    const out: Struct = {};
    for (const [field, oldProp] of oldProps) {
      const prop = props.get(field);
      if (!prop) {
        if (UNUSED_FIELDS.has(`${name}.${field}`) || holdsNothing(value[field]))
          continue;
        throw new Error(`${at}.${field}: the newest schema has no such field`);
      }
      if (startsOver(oldProp, prop)) continue;
      out[field] = this.prop(oldProp, prop, value[field], `${at}.${field}`);
    }
    for (const [field, prop] of props)
      if (!oldProps.has(field) || startsOver(oldProps.get(field), prop))
        out[field] = defaults?.[field] ?? this.default(name, field, prop);
    return out;
  }

  /** The value of a field the older schema lacks. */
  private default(struct: string, field: string, prop: PropDesc): BrdbValue {
    const key = `${struct}.${field}`;
    let entry = this.defaults.get(key);
    if (!entry) {
      const budget = { left: this.valuesLeft };
      const given = (COMPONENT_STRUCT_DEFAULTS.get(struct) ??
        entityStructDefaults(struct))?.[field];
      const asset = COMPONENT_ASSET_DEFAULTS.get(struct)?.[field];
      const index = asset ? this.assetIndex(asset.type, asset.name) : -1;
      const value =
        index !== -1 ? index : completeDefault(this.to, prop, given, budget);
      entry = { value, size: this.valuesLeft - budget.left + 1 };
      this.defaults.set(key, entry);
    }
    this.valuesLeft -= entry.size;
    if (this.valuesLeft < 0)
      throw new Error(`${key}: the defaults hold too many values`);
    return entry.value;
  }

  private prop(
    oldProp: PropDesc,
    prop: PropDesc,
    value: BrdbValue,
    at: string
  ): BrdbValue {
    if (oldProp.kind === 'map' && prop.kind === 'map')
      return {
        $map: (value as { $map: [BrdbValue, BrdbValue][] }).$map.map(
          ([k, v]) => [
            this.value(oldProp.key, prop.key, k, at),
            this.value(oldProp.value, prop.value, v, at),
          ]
        ),
      };
    if (oldProp.kind === 'map' || prop.kind === 'map')
      throw new Error(`${at}: cannot convert between a map and another type`);
    if (oldProp.kind === 'type' && prop.kind === 'type')
      return this.value(oldProp.type, prop.type, value, at);
    // Arrays and flat arrays decode to the same thing.
    if (oldProp.kind === 'type' || prop.kind === 'type')
      throw new Error(`${at}: cannot convert between an array and one value`);
    return this.array(oldProp.type, prop.type, value as BrdbValue[], at);
  }

  private array(oldTy: string, ty: string, values: BrdbValue[], at: string) {
    return oldTy === ty && this.unchanged(ty)
      ? values
      : values.map(v => this.value(oldTy, ty, v, at));
  }

  private value(
    oldTy: string,
    ty: string,
    value: BrdbValue,
    at: string
  ): BrdbValue {
    const { from, to } = this;
    if (oldTy === ty && this.unchanged(ty)) return value;
    if (isNumber(oldTy) && isNumber(ty)) {
      const converted = convertNumber(value, ty);
      if (converted !== undefined) return converted;
      const shown = (value as { $bigint?: string })?.$bigint ?? value;
      throw new Error(`${at}: ${shown} does not fit the newest type, ${ty}`);
    }
    if (isAsset(oldTy) && isAsset(ty)) {
      if (value !== null && ty === 'weak_object' && to.isLatest())
        throw new Error(`${at}: the newest format can't store this reference`);
      return value;
    }
    if (isText(oldTy) && isText(ty)) return value;
    if (oldTy === ty) {
      if (ty === 'dynamic_array') {
        const v = value as { $elementType: string; $array: BrdbValue[] };
        const type = this.dynamicType(v.$elementType, at);
        return { ...v, $array: this.array(type, type, v.$array, at) };
      }
      if (ty === 'dynamic_map') {
        const v = value as any;
        this.dynamicType(v.$keyType, at);
        this.dynamicType(v.$valueType, at);
        const $map = v.$map.map(([k, x]: [BrdbValue, BrdbValue]) => [
          this.value(v.$keyType, v.$keyType, k, at),
          this.value(v.$valueType, v.$valueType, x, at),
        ]);
        return { ...v, $map };
      }
      if (ty === 'dynamic_enum') {
        const v = value as { $enum: string; value: number };
        this.dynamicType(v.$enum, at);
        return { ...v, value: this.enum(v.$enum, v.$enum, v.value, at) };
      }
    }
    const members = variantMembers(to, ty);
    if (!variantMembers(from, oldTy)) {
      const converted = retyped(oldTy, ty, members, value);
      if (converted !== undefined) return converted;
    } else if (members) {
      const v = value as { $variant: string; value: BrdbValue };
      const member = members[alternativeIndex(members, v.$variant)];
      if (member === undefined)
        throw new Error(`${at}: ${ty} no longer holds ${v.$variant} values`);
      return {
        $variant: member,
        value: this.value(v.$variant, member, v.value, at),
      };
    }
    if (from.enums.has(oldTy) && to.enums.has(ty))
      return this.enum(oldTy, ty, value as number, at);
    if (from.structs.has(oldTy) && to.structs.has(ty))
      return this.struct(oldTy, ty, value as Struct, at);
    const handle = handleStruct(ty);
    if (oldTy === ty && handle)
      return this.struct(handle, handle, value as Struct, at);
    if (sameType(oldTy, ty)) return value;
    throw new Error(`${at}: cannot convert ${oldTy} to ${ty}`);
  }

  /** Check that a dynamic container can still hold `type`. */
  private dynamicType(type: string, at: string): string {
    if (this.to.typeIndex(type) === -1)
      throw new Error(`${at}: the newest schema can't store ${type} here`);
    return type;
  }

  /** The stored value of the same-named enum entry (or of each flag). */
  private enum(oldTy: string, ty: string, value: number, at: string): number {
    const key = `${oldTy} ${ty} ${value}`;
    let converted = this.enumValues.get(key);
    if (converted === undefined)
      this.enumValues.set(
        key,
        (converted = this.convertEnum(oldTy, ty, value, at))
      );
    return converted;
  }

  private convertEnum(
    oldTy: string,
    ty: string,
    value: number,
    at: string
  ): number {
    const oldValues = this.from.enums.get(oldTy)!;
    const values = this.to.enums.get(ty);
    if (!values)
      throw new Error(`${at}: the newest schema has no enum ${oldTy}`);
    const short = (name: string) => name.slice(name.lastIndexOf(':') + 1);
    const names = [...values.keys()].map(short);
    const missing = (name: string) =>
      new Error(`${at}: ${ty} no longer has the value ${short(name)}`);
    const flags = enumFlagMask(oldValues) !== null;
    if (flags !== (enumFlagMask(values) !== null))
      throw new Error(
        `${at}: cannot convert ${oldTy} between flags and values`
      );
    if (!flags) {
      const name = [...oldValues.keys()][value];
      if (name === undefined) throw missing(String(value));
      let index = names.indexOf(short(name));
      let renamed = short(name);
      for (const step of MIGRATION_STEPS) {
        if (index !== -1) break;
        renamed = step.enumValues?.[oldTy]?.[renamed] ?? renamed;
        index = names.indexOf(renamed);
      }
      if (index === -1) throw missing(name);
      return index;
    }
    let out = 0;
    for (const [name, flag] of oldValues) {
      if ((value & flag) === 0 || name.endsWith('_MAX')) continue;
      const index = names.indexOf(short(name));
      if (index === -1) throw missing(name);
      out |= [...values.values()][index];
    }
    return out;
  }
}

/** The first `n` flags set. */
const allSet = (n: number): BrdbValue => ({
  Flags: Array.from({ length: Math.ceil(n / 8) }, (_, i) =>
    i < n >> 3 ? 0xff : (1 << (n & 7)) - 1
  ),
});

/** What the reader assumes for the columns a chunk's own schema lacks, where
 * that isn't zero or empty. */
function columnDefaults(struct: string, soa: Struct, gridId: number): Struct {
  switch (struct) {
    case 'BRSavedBrickChunkSoA':
      return {
        bColorsAreLinear: true,
        OriginalOwnerIndices: soa.OwnerIndices,
        CollisionFlags_Player1: soa.CollisionFlags_Player,
        CollisionFlags_Player2: soa.CollisionFlags_Player,
        CollisionFlags_Player3: soa.CollisionFlags_Player,
        CollisionFlags_Physics: allSet(
          (soa.BrickTypeIndices as BrdbValue[]).length
        ),
      };
    case 'BRSavedEntityChunkSoA':
      return {
        bColorsAreLinear: true,
        OriginalOwnerIndices: soa.OwnerIndices,
        TypeVersions: (soa.TypeCounters as BrdbValue[]).map(() => 1),
      };
    case 'BRSavedComponentChunkSoA':
      return {
        ComponentTypeVersions: (soa.ComponentTypeCounters as BrdbValue[]).map(
          () => 1
        ),
      };
    case 'BRSavedGlobalDataSoA':
      return {
        EntityDataClassNames: (soa.EntityTypeNames as string[]).map(
          legacyEntityClass
        ),
        GlobalGridEntityTypeIndex: -1,
      };
    case 'BRSavedBrickChunkIndexSoA': {
      const chunks = soa.Chunk3DIndices as BrdbValue[];
      const off = gridId === MAIN_GRID ? 0 : CHUNK_HALF;
      return {
        ChunkOffsets: chunks.map(() => ({ X: off, Y: off, Z: off })),
        ChunkSizes: chunks.map(() => CHUNK_SIZE),
      };
    }
  }
  return {};
}

const COMPONENT_SCHEMA = 'Bricks/ComponentsShared.schema';
const ENTITY_SCHEMA = 'Entities/ChunksShared.schema';
const GLOBAL_DATA = 'GlobalData.mps';

/** Whether `path` is a component chunk of world `worldId`. */
export const isComponentChunk = (path: string, worldId: number): boolean =>
  /^World\/(\d+)\/Bricks\/Grids\/\d+\/Components\//.exec(path)?.[1] ===
  String(worldId);

const kindOf = (rel: string) =>
  DATA_FILES.find(([pattern]) => pattern.test(rel));

/** The path of the schema that the data file at `path` is encoded with, or
 * null for a file without one. */
export function schemaPathOf(path: string): string | null {
  const [, world, rel] = /^(World\/\d+)\/(.+\.mps)$/.exec(path) ?? [];
  const kind = rel === undefined ? undefined : kindOf(rel);
  return kind ? `${world}/${kind[1]}` : null;
}

export interface OlderFile {
  createdAt: number;
  /** the schema it was saved with */
  schema: BrdbSchema;
}

/** The data files of a world that were last saved under another schema than
 * the newest one of their kind, by path, the newest files first. The game
 * rewrites only the files that change, so a world can hold some from before
 * an update. `schemaFiles` limits them to the ones with these schemas. */
export function olderFiles(
  reader: WorldReader,
  schemaFiles: readonly string[] = DATA_FILES.map(kind => kind[1])
): Map<string, OlderFile> {
  const { fs } = reader;
  const root = `World/${reader.worldId}`;
  const out = new Map<string, OlderFile>();

  // Files from before this date can have another schema. Most worlds have no
  // such date, and then no file needs a look.
  const since = new Map<string, number>();
  const newest = new Map<string, FoundFile>();
  for (const schemaFile of new Set(schemaFiles)) {
    const path = `${root}/${schemaFile}`;
    let first = fs.findFileByPath(path);
    if (!first) continue;
    newest.set(schemaFile, first);
    for (;;) {
      const before = fs.findFileByPathAtRevision(path, first.createdAt - 1);
      if (!before || before.createdAt >= first.createdAt) break;
      if (before.contentId !== first.contentId) {
        since.set(schemaFile, first.createdAt);
        break;
      }
      first = before;
    }
  }
  if (since.size === 0) return out;

  const schemas = new Map<string, BrdbSchema | null>();
  const schemaOf = (schemaFile: string, date: number) => {
    const key = `${schemaFile}@${date}`;
    let schema = schemas.get(key);
    if (schema === undefined) {
      const path = `${root}/${schemaFile}`;
      // No schema at the file's date (the clock went back between saves): the
      // newest is the best there is, as it is for a copy.
      const own = fs.findFileByPathAtRevision(path, date);
      schema =
        own && own.contentId !== newest.get(schemaFile)!.contentId
          ? reader.schemaAt(path, date)
          : null;
      schemas.set(key, schema);
    }
    return schema;
  };
  const older: [string, OlderFile][] = [];
  const last = Math.max(...since.values());
  for (const { path, contentId, createdAt } of filesBefore(fs, root, last)) {
    const kind = kindOf(path.slice(root.length + 1));
    if (!kind || contentId === -1) continue;
    if (createdAt >= (since.get(kind[1]) ?? -Infinity)) continue;
    const schema = schemaOf(kind[1], createdAt);
    if (schema) older.push([path, { createdAt, schema }]);
  }
  older.sort(([, a], [, b]) => b.createdAt - a.createdAt);
  for (const [path, file] of older) out.set(path, file);
  return out;
}

/** Define `name` in `to` as `from` does, with every type it refers to that
 * `to` doesn't have. */
export function carryType(from: BrdbSchema, to: BrdbSchema, name: string) {
  if (to.structs.has(name) || to.variants.has(name) || to.enums.has(name))
    return;
  const values = from.enums.get(name);
  if (values) to.enums.set(name, values);
  const members = from.variants.get(name);
  if (members) {
    to.variants.set(name, members);
    for (const member of members) carryType(from, to, member);
  }
  const props = from.structs.get(name);
  if (props) {
    to.structs.set(name, props);
    for (const prop of props.values())
      for (const ty of prop.kind === 'map'
        ? [prop.key, prop.value]
        : [prop.type])
        carryType(from, to, ty);
  }
}

/** Whether `to` has every type of `from`, unchanged, so that data encoded with
 * it reads the same with either. */
export function includesSchema(to: BrdbSchema, from: BrdbSchema): boolean {
  if (to.isLatest() !== from.isLatest()) return false;
  if (from.types.some((type, i) => to.types[i] !== type)) return false;
  const text = (types: ReadonlyMap<string, unknown>, name: string) => {
    const type = types.get(name);
    return JSON.stringify(type instanceof Map ? [...type] : type);
  };
  return (['enums', 'variants', 'structs'] as const).every(kind =>
    [...from[kind].keys()].every(
      name => text(from[kind], name) === text(to[kind], name)
    )
  );
}

/** A copy of `schema` that types can be added to. */
export const extensible = (schema: BrdbSchema): BrdbSchema =>
  new BrdbSchema(
    new Map(schema.enums),
    new Map(schema.variants),
    new Map(schema.structs),
    [...schema.types]
  ).withFormat(schema.format());

/** How a copy with one revision holds a file: as it is, or converted. */
export type CopiedFile =
  | { bytes: Uint8Array }
  | {
      convert: () => Uint8Array;
      /** For a schema or name table with entries added for converted files:
       * whether the file at a path can use them. */
      usedBy?: (path: string) => boolean;
    };

/** What a copy of one world needs to convert its older files. Everything is
 * read up front, so files can be converted after the database is closed. */
class WorldCopy {
  private readonly older: Map<string, OlderFile>;
  /** the newest schemas, by path below the world */
  private readonly schemas = new Map<string, BrdbSchema>();
  /** the ones among them that had to take on types of older files */
  private readonly extended = new Set<string>();
  private readonly converters = new Map<BrdbSchema, SchemaConverter>();
  private assets: { type: string; name: string }[] = [];
  /** assets that converted files refer to and the world doesn't list */
  private readonly newAssets: { type: string; name: string }[] = [];
  private readonly maxValues: number;

  constructor(private readonly reader: WorldReader, components: boolean) {
    this.maxValues = reader.limits.maxValues ?? DEFAULT_MAX_VALUES;
    const schemaFiles = DATA_FILES.map(kind => kind[1]).filter(
      name => components || name !== COMPONENT_SCHEMA
    );
    this.older = olderFiles(reader, schemaFiles);
    if (this.older.size === 0) return;
    const root = `World/${reader.worldId}`;
    for (const name of new Set(schemaFiles))
      if (reader.fs.findFileByPath(`${root}/${name}`))
        this.schemas.set(name, reader.schema(`${root}/${name}`));
    if (!reader.fs.findFileByPath(`${root}/${GLOBAL_DATA}`)) return;
    const globalData = reader.globalData();
    this.assets = [...reader.externalAssets()];
    this.carry(COMPONENT_SCHEMA, globalData.ComponentDataStructNames ?? []);
    this.carry(
      ENTITY_SCHEMA,
      globalData.EntityDataClassNames ??
        (globalData.EntityTypeNames ?? []).map(legacyEntityClass)
    );
    this.addAssets(new Set(globalData.ComponentDataStructNames ?? []));
  }

  /** The schemas that older files of one kind have, the newest first. */
  private olderSchemas(schemaFile: string): Set<BrdbSchema> {
    const out = new Set<BrdbSchema>();
    for (const [path, { schema }] of this.older)
      if (schemaPathOf(path)!.endsWith(schemaFile)) out.add(schema);
    return out;
  }

  /** The newest schema has only the structs in use when it was written. Give
   * it the others that older files have. */
  private carry(schemaFile: string, structs: readonly string[]) {
    const newest = this.schemas.get(schemaFile);
    if (!newest) return;
    const older = this.olderSchemas(schemaFile);
    let schema = newest;
    for (const struct of new Set(structs)) {
      if (schema.structs.has(struct)) continue;
      const own = [...older].find(s => s.structs.has(struct));
      if (!own) continue;
      if (schema === newest) schema = extensible(newest);
      carryType(own, schema, struct);
    }
    if (schema === newest) return;
    this.schemas.set(schemaFile, schema);
    this.extended.add(schemaFile);
  }

  /** The assets that fields older component chunks lack start with. */
  private addAssets(structs: ReadonlySet<string>) {
    const newest = this.schemas.get(COMPONENT_SCHEMA);
    for (const schema of this.olderSchemas(COMPONENT_SCHEMA))
      for (const [struct, fields] of COMPONENT_ASSET_DEFAULTS) {
        const old = schema.structs.get(struct);
        if (!structs.has(struct) || !old) continue;
        for (const [field, asset] of Object.entries(fields)) {
          if (old.has(field) || !newest?.structs.get(struct)?.has(field))
            continue;
          if (this.assetIndex(asset.type, asset.name) !== -1) continue;
          this.assets.push(asset);
          this.newAssets.push(asset);
        }
      }
  }

  private assetIndex(type: string, name: string): number {
    return this.assets.findIndex(a => a.type === type && a.name === name);
  }

  file(path: string, bytes: Uint8Array): CopiedFile {
    const rel = path.slice(`World/${this.reader.worldId}/`.length);
    const older = this.older.get(path);
    if (this.extended.has(rel))
      return {
        convert: () => this.schemas.get(rel)!.toBinary(),
        usedBy: other => schemaPathOf(other) === path,
      };
    if (rel === GLOBAL_DATA && this.newAssets.length > 0)
      return {
        convert: () =>
          this.withNewAssets(older ? this.convert(path, older, bytes) : bytes),
        usedBy: other => isComponentChunk(other, this.reader.worldId),
      };
    return older
      ? { convert: () => this.convert(path, older, bytes) }
      : { bytes };
  }

  private withNewAssets(bytes: Uint8Array): Uint8Array {
    const schema = this.schemas.get('GlobalData.schema')!;
    const struct = 'BRSavedGlobalDataSoA';
    const data = schema.decode(bytes, struct, this.maxValues) as any;
    for (const { type, name } of this.newAssets)
      data.ExternalAssetReferences.push({
        PrimaryAssetType: type,
        PrimaryAssetName: name,
      });
    return schema.encode(struct, data);
  }

  private convert(
    path: string,
    { schema: from }: OlderFile,
    bytes: Uint8Array
  ): Uint8Array {
    const { reader } = this;
    const rel = path.slice(`World/${reader.worldId}/`.length);
    const [pattern, schemaFile, struct] = kindOf(rel)!;
    const to = this.schemas.get(schemaFile)!;
    let converter = this.converters.get(from);
    if (!converter) {
      converter = new SchemaConverter(from, to, (type, name) =>
        this.assetIndex(type, name)
      );
      this.converters.set(from, converter);
    }
    converter.valuesLeft = this.maxValues;
    try {
      const gridId = Number(pattern.exec(rel)![1] ?? MAIN_GRID);
      return this.recode(converter, bytes, struct, gridId);
    } catch (err) {
      const message =
        (err as Error).message.replace(/^brdb: /, '') +
        (schemaFile === COMPONENT_SCHEMA
          ? ' (toLatest and openLatest can convert component chunks)'
          : '');
      throw new Error(
        `brdb: ${path} was saved with an older schema and can't be converted to the newest: ${message}`
      );
    }
  }

  private recode(
    converter: SchemaConverter,
    bytes: Uint8Array,
    struct: string,
    gridId: number
  ): Uint8Array {
    const { from, to } = converter;
    let soa: Struct;
    // The data structs that follow the SoA in component and entity chunks.
    let trailing: { struct: string | null; data: Struct | null }[] = [];
    if (struct === 'BRSavedComponentChunkSoA') {
      const chunk = this.reader.decodeComponentChunk(from, bytes);
      soa = chunk.soa;
      trailing = chunk.components.map(c => ({
        struct: c.structName,
        data: c.data,
      }));
    } else if (struct === 'BRSavedEntityChunkSoA') {
      const chunk = this.reader.decodeEntityChunk(from, bytes);
      soa = chunk.soa;
      trailing = chunk.entities.map(e => ({
        struct: e.className,
        data: e.data,
      }));
    } else {
      soa = from.decode(bytes, struct, this.maxValues) as Struct;
    }

    const w = new ByteWriter(bytes.length + 256);
    to.writeValue(
      w,
      struct,
      converter.struct(
        struct,
        struct,
        soa,
        struct,
        columnDefaults(struct, soa, gridId)
      )
    );
    for (const t of trailing)
      if (t.struct && t.data)
        to.writeValue(
          w,
          t.struct,
          converter.struct(t.struct, t.struct, t.data)
        );
    return w.toBytes();
  }
}

/** A function that gives the files of `reader`'s bundle as a copy with one
 * revision must hold them: encoded with the newest schemas. `components`
 * tells whether that goes for the component chunks of its world too. */
export function newestFiles(
  reader: WorldReader,
  components = true
): (path: string, found: FoundFile) => CopiedFile {
  const { fs, limits } = reader;
  const worlds = new Map<number, WorldCopy>();
  return (path, found) => {
    if (found.contentId === -1) return { bytes: new Uint8Array(0) };
    const bytes = fs.readBlob(found.contentId);
    const world = /^World\/(\d+)\//.exec(path)?.[1];
    if (world === undefined) return { bytes };
    const id = Number(world);
    let copy = worlds.get(id);
    if (!copy) {
      copy =
        id === reader.worldId
          ? new WorldCopy(reader, components)
          : new WorldCopy(new WorldReader(fs, id, limits), true);
      worlds.set(id, copy);
    }
    return copy.file(path, bytes);
  };
}
