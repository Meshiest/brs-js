import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { COMPONENT_TYPE_STRUCTS } from '../../src/brdb/componentDb';
import { PROCEDURAL_GATES } from '../../src/brdb/gateVariants';
import {
  COMPONENT_CHUNK_FORMAT_VERSION,
  componentVersion,
} from '../../src/brdb/componentVersion';
import {
  conformStruct,
  fieldAliases,
  migrateBrickAsset,
  migrateBrickColumns,
  raiseProceduralStart,
  migrateComponentType,
  migrateExternalAsset,
  migrateFilePath,
  migrateValue,
  migrateWirePort,
  MigrationStep,
  needsMigration,
  openLatest,
  pendingSteps,
  renameTable,
  stepDetects,
  toLatest,
  toStep,
} from '../../src/brdb/migrate';
import { MIGRATION_STEPS } from '../../src/brdb/migrations';
import { WorldReader } from '../../src/brdb/reader';
import { olderDataValues } from '../../src/brdb/recode';
import { BrdbSchema, BrdbValue, embeddedSchema } from '../../src/brdb/schema';
import { writeBrzContainer } from '../../src/brdb/brz';
import {
  file,
  folder,
  PendingEntry,
  setPendingNode,
} from '../../src/brdb/pending';
import { saveToPendingFs, World, writeBrzLegacy } from '../../src/brdb/world';

/** Two synthetic steps: `old` renames types by prefix and bricks, `new`
 * renames one of the results again and renames a field of its data. */
const CHAINED_STEPS: MigrationStep[] = [
  {
    name: 'old',
    description: '',
    detect: { componentSchemaFormat: 'EA3' },
    componentTypes: { prefixes: [['Old_', 'Mid_']] },
    bricks: {
      renames: { B_A: 'B_B' },
      toGate: { B_Gate: 'PB_Gate_QueueTicks' },
    },
  },
  {
    name: 'new',
    description: '',
    detect: { componentSchemaHasStruct: 'OnlyBeforeNew' },
    componentTypes: { renames: { Mid_Thing: 'New_Thing' } },
    bricks: { renames: { B_B: 'B_C' } },
    fields: [
      { component: 'New_Thing', from: 'Value', to: 'Amount' },
      { component: 'New_Thing', from: 'Amount', to: 'Total' },
    ],
  },
];

describe('migration steps', () => {
  test('the shared steps start with ea3 and name real targets', () => {
    expect(MIGRATION_STEPS[0].name).toBe('ea3');
    for (const step of MIGRATION_STEPS) {
      for (const to of Object.values(step.componentTypes?.renames ?? {}))
        expect(COMPONENT_TYPE_STRUCTS.has(to), to).toBe(true);
      for (const to of Object.values(step.bricks?.toGate ?? {}))
        expect(PROCEDURAL_GATES.has(to), to).toBe(true);
    }
  });

  test('steps chain renames', () => {
    expect(migrateComponentType('Old_Thing', CHAINED_STEPS)).toBe('New_Thing');
    expect(migrateComponentType('Old_Other', CHAINED_STEPS)).toBe('Mid_Other');
    // A save from between the steps only runs the second one.
    expect(migrateComponentType('Mid_Thing', CHAINED_STEPS.slice(1))).toBe(
      'New_Thing'
    );
    expect(migrateBrickAsset('B_A', CHAINED_STEPS)).toEqual({
      kind: 'basic',
      asset: 'B_C',
    });
    expect(migrateBrickAsset('B_Gate', CHAINED_STEPS)?.asset).toBe(
      'PB_Gate_QueueTicks'
    );
    expect(migrateBrickAsset('B_Other', CHAINED_STEPS)).toBeUndefined();
    // Field renames compose: Total <- Amount <- Value.
    expect(fieldAliases('Old_Thing', CHAINED_STEPS)).toEqual(
      new Map([['Total', 'Value']])
    );
    expect(fieldAliases('Old_Other', CHAINED_STEPS).size).toBe(0);
  });

  test('steps detect saves by container and struct', () => {
    const readBack = (text: string, format: 'EA3' | 'Latest') =>
      BrdbSchema.fromBinary(BrdbSchema.fromText(text).toBinary(format));
    const ea3 = readBack('struct S { A: i64 }', 'EA3');
    expect(stepDetects(CHAINED_STEPS[0], ea3, 'Root')).toBe(true);
    expect(stepDetects(CHAINED_STEPS[1], ea3, 'Root')).toBe(false);
    const between = readBack('struct OnlyBeforeNew { A: i64 }', 'Latest');
    expect(stepDetects(CHAINED_STEPS[0], between, 'Root')).toBe(false);
    expect(stepDetects(CHAINED_STEPS[1], between, 'Root')).toBe(true);
    // Schema conditions never hold for a bundle without a world.
    expect(stepDetects(CHAINED_STEPS[0], null, 'Root')).toBe(false);

    // builds that had the new container and still the old components
    const [first] = MIGRATION_STEPS;
    const early = readBack(
      'struct BrickComponentData_WireGraph_DeltaTime { A: i64 }',
      'Latest'
    );
    expect(stepDetects(first, early, 'Meta')).toBe(true);
    expect(
      stepDetects(first, embeddedSchema('BRSavedComponentChunkSoA_max'), 'Meta')
    ).toBe(false);
  });
});

const hasFixtures = existsSync(new URL('../fixtures/brdb/', import.meta.url));
const fixture = (name: string) =>
  new Uint8Array(
    readFileSync(new URL(`../fixtures/brdb/${name}`, import.meta.url))
  );

/** A small EA3 component schema with every reshaped wire graph form. */
const EA3_SCHEMA = `
  enum EBrickAxis { EBrickAxis::X = 0, EBrickAxis::Y = 1, EBrickAxis::Z = 2 }
  variant WireGraphEnumVariant { EBrickAxis }
  struct WireGraphEnumWrapper { Enum: WireGraphEnumVariant }
  variant WireGraphVariant { f64, i64, bool, WireGraphEnumWrapper }
  struct WireGraphDoubleArray { Values: f64[] }
  struct WireGraphStringArray { Values: str[] }
  struct WireGraphEnumArray_EBrickAxis { Values: EBrickAxis[] }
  variant WireGraphEnumArrayVariant { WireGraphEnumArray_EBrickAxis }
  struct WireGraphEnumArrayWrapper { Enum: WireGraphEnumArrayVariant }
  variant WireGraphArrayVariant { WireGraphDoubleArray, WireGraphStringArray, WireGraphEnumArrayWrapper }
  struct WireGraphMap_int64_double { Values: {i64: f64} }
  struct WireGraphMap_int64_EBrickAxis { Values: {i64: EBrickAxis} }
  variant WireGraphEnumMapVariant_int64 { WireGraphMap_int64_EBrickAxis }
  struct WireGraphEnumMapWrapper_int64 { Enum: WireGraphEnumMapVariant_int64 }
  variant WireGraphMapVariant_int64 { WireGraphMap_int64_double, WireGraphEnumMapWrapper_int64 }
  struct WireGraphMapKeyWrapper_int64 { Map: WireGraphMapVariant_int64 }
  struct WireGraphMap_FWeakObjectPtr_double {}
  variant WireGraphMapVariant_FWeakObjectPtr { WireGraphMap_FWeakObjectPtr_double }
  struct WireGraphMapKeyWrapper_FWeakObjectPtr { Map: WireGraphMapVariant_FWeakObjectPtr }
  variant WireGraphMapVariant { WireGraphMapKeyWrapper_int64, WireGraphMapKeyWrapper_FWeakObjectPtr }
  struct BrickComponentData_WireGraphPseudo_Var { Value: WireGraphVariant }
  struct BrickComponentData_WireGraphPseudo_ArrayVar { Value: WireGraphArrayVariant }
  struct BrickComponentData_WireGraphPseudo_MapVar { Value: WireGraphMapVariant }
`;

/** Encode `value` as EA3 `ea3Ty`, decode it, migrate it, encode it as Latest
 * `latestTy` and decode the result. */
function migrateThrough(ea3Ty: string, value: BrdbValue, latestTy: string) {
  const ea3 = BrdbSchema.fromText(EA3_SCHEMA);
  ea3.setFormat('EA3');
  const decoded = ea3.decode(ea3.encode(ea3Ty, value), ea3Ty);
  const latest = embeddedSchema('BRSavedComponentChunkSoA_max');
  return latest.decode(
    latest.encode(latestTy, migrateValue(decoded)),
    latestTy
  ) as Record<string, BrdbValue>;
}

describe('migration names', () => {
  test('component types follow the prefix rule and exceptions', () => {
    expect(
      migrateComponentType('BrickComponentType_WireGraph_Expr_LogicalAND')
    ).toBe('BrickComponentType_Expr_LogicalAND');
    expect(
      migrateComponentType('BrickComponentType_WireGraphPseudo_BufferTicks')
    ).toBe('BrickComponentType_BufferTicks');
    expect(
      migrateComponentType('BrickComponentType_WireGraphPseudo_Timer')
    ).toBe('BrickComponentType_Stopwatch');
    expect(
      migrateComponentType(
        'BrickComponentType_WireGraph_Fake_Gamemode_RoundEndEvent'
      )
    ).toBe('BrickComponentType_Event_Gamemode_RoundEnd');
    expect(migrateComponentType('Component_Internal_Seat')).toBe(
      'Component_Internal_Seat'
    );
  });

  test('every renamed component type is a current component type', () => {
    for (const name of [
      'BrickComponentType_Internal_AerodynamicSurface',
      'BrickComponentType_WireGraphPseudo_CustomEvent_Global',
      'BrickComponentType_WireGraph_Exec_WholeGridTargeted',
      'BrickComponentType_WireGraph_ServerUptime',
    ])
      expect(COMPONENT_TYPE_STRUCTS.has(migrateComponentType(name))).toBe(true);
  });

  test('removed gate bricks become their largest procedural gate', () => {
    expect(migrateBrickAsset('B_1x1_Gate_Pseudo_QueueTicks')).toEqual({
      kind: 'procedural',
      asset: 'PB_Gate_QueueTicks',
      size: { x: 10, y: 5, z: 2 },
    });
    expect(migrateBrickAsset('B_1x1_Gate_Pseudo_Timer')).toEqual({
      kind: 'basic',
      asset: 'B_1x1_Gate_Stopwatch',
    });
    expect(migrateBrickAsset('PB_DefaultBrick')).toBeUndefined();
    for (const name of [
      'B_1x1_Gate_FunctionCall',
      'B_1x1_Gate_Pseudo_SendCustomEvent_Global',
      'B_1x1_Gate_Exec_ArrayVar_SortMultiple',
    ]) {
      const to = migrateBrickAsset(name);
      expect(to?.kind).toBe('procedural');
      expect(PROCEDURAL_GATES.has(to!.asset)).toBe(true);
    }
  });
});

describe('migrateValue', () => {
  test('item mesh colors are padded to sixteen with white', () => {
    const red = { R: 200, G: 0, B: 0, A: 255 };
    const white = { R: 255, G: 255, B: 255, A: 255 };
    const out = migrateValue({
      PickupMeshColors: Array(8).fill(red),
      Nested: { MeshColors: [red] },
    }) as { PickupMeshColors: unknown[]; Nested: { MeshColors: unknown[] } };
    expect(out.PickupMeshColors).toEqual([
      ...Array(8).fill(red),
      ...Array(8).fill(white),
    ]);
    expect(out.Nested.MeshColors).toEqual([red, ...Array(15).fill(white)]);
    expect(migrateValue({ MeshColors: [] })).toEqual({ MeshColors: [] });
  });

  test('wire graph arrays become dynamic arrays', () => {
    const out = migrateThrough(
      'BrickComponentData_WireGraphPseudo_ArrayVar',
      {
        Value: {
          $variant: 'WireGraphDoubleArray',
          value: { Values: [1.5, -2] },
        },
      },
      'BrickComponentData_ArrayVar'
    );
    expect(out.Value).toEqual({ $elementType: 'f64', $array: [1.5, -2] });
  });

  test('empty string arrays keep their element type', () => {
    const out = migrateThrough(
      'BrickComponentData_WireGraphPseudo_ArrayVar',
      { Value: { $variant: 'WireGraphStringArray', value: { Values: [] } } },
      'BrickComponentData_ArrayVar'
    );
    expect(out.Value).toEqual({ $elementType: 'str', $array: [] });
  });

  test('wrapped enum arrays and maps keep their enum', () => {
    const enums = (member: string, value: BrdbValue) =>
      ({ Enum: { $variant: member, value } } as unknown as BrdbValue);
    expect(
      migrateThrough(
        'BrickComponentData_WireGraphPseudo_ArrayVar',
        {
          Value: {
            $variant: 'WireGraphEnumArrayWrapper',
            value: enums('WireGraphEnumArray_EBrickAxis', { Values: [2, 0] }),
          },
        } as unknown as BrdbValue,
        'BrickComponentData_ArrayVar'
      ).Value
    ).toEqual({ $elementType: 'EBrickAxis', $array: [2, 0] });
    expect(
      migrateThrough(
        'BrickComponentData_WireGraphPseudo_MapVar',
        {
          Value: {
            $variant: 'WireGraphMapKeyWrapper_int64',
            value: {
              Map: {
                $variant: 'WireGraphEnumMapWrapper_int64',
                value: enums('WireGraphMap_int64_EBrickAxis', {
                  Values: { $map: [[7, 1]] },
                } as unknown as BrdbValue),
              },
            },
          },
        } as unknown as BrdbValue,
        'BrickComponentData_MapVar'
      ).Value
    ).toEqual({
      $keyType: 'i64',
      $valueType: 'EBrickAxis',
      $map: [[7, 1]],
    });
  });

  test('a map saved without its entries is empty', () => {
    const out = migrateThrough(
      'BrickComponentData_WireGraphPseudo_MapVar',
      {
        Value: {
          $variant: 'WireGraphMapKeyWrapper_FWeakObjectPtr',
          value: {
            Map: { $variant: 'WireGraphMap_FWeakObjectPtr_double', value: {} },
          },
        },
      } as unknown as BrdbValue,
      'BrickComponentData_MapVar'
    );
    expect(out.Value).toMatchObject({ $valueType: 'f64', $map: [] });
  });

  test('wire graph maps become dynamic maps', () => {
    const out = migrateThrough(
      'BrickComponentData_WireGraphPseudo_MapVar',
      {
        Value: {
          $variant: 'WireGraphMapKeyWrapper_int64',
          value: {
            Map: {
              $variant: 'WireGraphMap_int64_double',
              value: { Values: { $map: [[7, 0.25]] } },
            },
          },
        },
      } as unknown as BrdbValue,
      'BrickComponentData_MapVar'
    );
    expect(out.Value).toEqual({
      $keyType: 'i64',
      $valueType: 'f64',
      $map: [[7, 0.25]],
    });
  });

  test('wrapped enums become dynamic enums', () => {
    const out = migrateThrough(
      'BrickComponentData_WireGraphPseudo_Var',
      {
        Value: {
          $variant: 'WireGraphEnumWrapper',
          value: { Enum: { $variant: 'EBrickAxis', value: 2 } },
        },
      },
      'BrickComponentData_Var'
    );
    expect(out.Value).toEqual({
      $variant: 'dynamic_enum',
      value: { $enum: 'EBrickAxis', value: 2 },
    });
  });

  test('plain wire values pass through', () => {
    const out = migrateThrough(
      'BrickComponentData_WireGraphPseudo_Var',
      { Value: { $variant: 'i64', value: -9 } },
      'BrickComponentData_Var'
    );
    expect(out.Value).toEqual({ $variant: 'i64', value: -9 });
  });
});

describe.skipIf(!hasFixtures)('openLatest', () => {
  test('a world already in the current format reads the same', () => {
    const original = WorldReader.from(fixture('components_latest_raw.brz'));
    const latest = openLatest(original);
    expect(latest.globalData()).toEqual(original.globalData());
    for (const gid of original.gridIds())
      for (const ref of original.brickChunkIndex(gid))
        if (ref.numComponents > 0)
          expect(latest.componentChunk(gid, ref.index)).toEqual(
            original.componentChunk(gid, ref.index)
          );
  });
});

describe('needsMigration', () => {
  const save = {
    bricks: [{ size: [5, 5, 6], position: [0, 0, 6], color: [255, 0, 0] }],
  } as const;

  test('a world brs-js writes without components is current', () => {
    const reader = WorldReader.from(writeBrzLegacy(save as any));
    expect(needsMigration(reader)).toBe(false);
  });

  test("'Auto' keeps the EA3 container, which reads as EA3", () => {
    const reader = WorldReader.from(
      writeBrzLegacy(save as any, { schemaFormat: 'Auto' })
    );
    expect(needsMigration(reader)).toBe(true);
  });
});

describe('renameTable', () => {
  const rename = (map: Record<string, string>) => (n: string) => map[n];

  test('renames in place, keeping indices', () => {
    expect(renameTable(['A', 'B', 'C'], rename({ B: 'X' }))).toEqual({
      names: ['A', 'X', 'C'],
      remap: new Map(),
    });
  });

  test('a new name the table already has remaps to its entry', () => {
    const { names, remap } = renameTable(['P', 'U'], rename({ P: 'U' }));
    expect(names).toEqual(['P', 'U']);
    expect(remap).toEqual(new Map([[0, 1]]));
  });

  test('two entries renamed to one new name share the first', () => {
    const { names, remap } = renameTable(
      ['A', 'B', 'C'],
      rename({ A: 'X', C: 'X' })
    );
    expect(names).toEqual(['X', 'B', 'C']);
    expect(remap).toEqual(new Map([[2, 0]]));
  });

  test('chained renames keep every name unique', () => {
    expect(renameTable(['A', 'B'], rename({ A: 'B', B: 'C' })).names).toEqual([
      'B',
      'C',
    ]);
  });

  test('names that were already the same stay the same', () => {
    expect(renameTable(['A', 'B', 'A'], rename({ A: 'X' }))).toEqual({
      names: ['X', 'B', 'X'],
      remap: new Map(),
    });
    expect(renameTable(['A', 'A'], rename({})).names).toEqual(['A', 'A']);
  });

  test('a duplicate name throws', () => {
    // C stays (remapped onto X's entry) while D is renamed to C.
    expect(() =>
      renameTable(['A', 'C', 'D'], rename({ A: 'X', C: 'X', D: 'C' }))
    ).toThrow(/two table entries to C/);
  });
});

describe('raiseProceduralStart', () => {
  test('makes room for a basic brick that moves past the start', () => {
    // two basic bricks and two procedural slots; the first moves to entry 6
    const types = [0, 1, 2, 3];
    const remap = new Map([[0, 6]]);
    expect(raiseProceduralStart(2, types, remap)).toBe(7);
    expect(types).toEqual([0, 1, 7, 8]);
    migrateBrickColumns(7, types, [], [], remap, new Map(), new Map());
    expect(types).toEqual([6, 1, 7, 8]);
  });

  test('leaves a chunk alone that has the room', () => {
    const types = [0, 1, 7, 2];
    expect(raiseProceduralStart(7, types, new Map([[0, 6]]))).toBe(7);
    expect(raiseProceduralStart(3, [1, 3], new Map([[0, 6]]))).toBe(3);
    expect(types).toEqual([0, 1, 7, 2]);
  });
});

describe('migrateBrickColumns', () => {
  const size = (X: number, Y: number, Z: number) => ({ X, Y, Z });
  const gate = { asset: 7, size: size(10, 5, 2) };

  test('a new procedural asset starts a run after the counted slots', () => {
    // Two basic assets (start 2); one procedural slot, plus an unreferenced
    // trailing size.
    const types = [0, 2, 1];
    const counters = [{ AssetIndex: 3, NumSizes: 1 }];
    const sizes = [size(1, 1, 1), size(9, 9, 9)];
    const changed = migrateBrickColumns(
      2,
      types,
      counters,
      sizes,
      new Map(),
      new Map(),
      new Map([[0, gate]])
    );
    expect(changed).toBe(true);
    expect(types).toEqual([3, 2, 1]);
    expect(counters).toEqual([
      { AssetIndex: 3, NumSizes: 1 },
      { AssetIndex: 7, NumSizes: 1 },
    ]);
    expect(sizes).toEqual([size(1, 1, 1), gate.size, size(9, 9, 9)]);
  });

  test('an asset the chunk has extends its run and shifts later slots', () => {
    const types = [0, 2, 3];
    const counters = [
      { AssetIndex: 7, NumSizes: 1 },
      { AssetIndex: 3, NumSizes: 1 },
    ];
    const sizes = [size(4, 4, 4), size(1, 1, 1)];
    migrateBrickColumns(
      2,
      types,
      counters,
      sizes,
      new Map(),
      new Map(),
      new Map([[0, gate]])
    );
    expect(counters).toEqual([
      { AssetIndex: 7, NumSizes: 2 },
      { AssetIndex: 3, NumSizes: 1 },
    ]);
    expect(sizes).toEqual([size(4, 4, 4), gate.size, size(1, 1, 1)]);
    // the new brick at slot 1; the old slot 1 (asset 3) moved to slot 2
    expect(types).toEqual([3, 2, 4]);
  });

  test('an existing (asset, size) slot is reused', () => {
    const types = [0, 0, 2];
    const counters = [{ AssetIndex: 7, NumSizes: 1 }];
    const sizes = [gate.size];
    migrateBrickColumns(
      2,
      types,
      counters,
      sizes,
      new Map(),
      new Map(),
      new Map([[0, gate]])
    );
    expect(types).toEqual([2, 2, 2]);
    expect(counters).toEqual([{ AssetIndex: 7, NumSizes: 1 }]);
    expect(sizes).toEqual([gate.size]);
  });

  test('counters past the size table throw', () => {
    expect(() =>
      migrateBrickColumns(
        0,
        [],
        [{ AssetIndex: 0, NumSizes: 2 }],
        [size(1, 1, 1)],
        new Map(),
        new Map(),
        new Map()
      )
    ).toThrow(/cover 2 slots/);
  });
});

describe('conformStruct', () => {
  const oldSchema = BrdbSchema.fromText(`
enum EColor {
    EColor::Red = 0,
    EColor::Blue = 1,
}
struct InnerOld {
    Mode: EColor,
    Gone: bool,
}
struct DataOld {
    Inner: InnerOld,
    Items: InnerOld[],
    Kept: f64,
    Removed: str,
}
`);
  const schema = BrdbSchema.fromText(`
enum EColor {
    EColor::Red = 0,
    EColor::Blue = 1,
}
struct Inner {
    Mode: dynamic_enum,
    Added: i32,
}
struct Data {
    Inner: Inner,
    Items: Inner[],
    Kept: f64,
}
types {
    EColor,
}
`);

  test('drops removed fields, fills new ones and tags nested enums', () => {
    const data = conformStruct(schema, oldSchema, 'DataOld', 'Data', {
      Inner: { Mode: 1, Gone: true },
      Items: [{ Mode: 0, Gone: false }],
      Kept: 2.5,
      Removed: 'x',
    });
    expect(data).toEqual({
      Inner: { Mode: { $enum: 'EColor', value: 1 }, Added: 0 },
      Items: [{ Mode: { $enum: 'EColor', value: 0 }, Added: 0 }],
      Kept: 2.5,
    });
    expect(() => schema.encode('Data', data)).not.toThrow();
  });

  test('matches the values of enums stored with their type by name', () => {
    const old = BrdbSchema.fromText(`
enum EBrickMaterial {
    EBrickMaterial::Plastic = 0,
    EBrickMaterial::Unlit = 1,
    EBrickMaterial::Metallic = 2,
}
struct Data { Plain: EBrickMaterial, Typed: dynamic_enum, List: dynamic_array }
`);
    const now = BrdbSchema.fromText(`
types { EBrickMaterial }
enum EBrickMaterial {
    EBrickMaterial::Glow = 0,
    EBrickMaterial::Metallic = 1,
    EBrickMaterial::Plastic = 2,
}
struct Data { Plain: dynamic_enum, Typed: dynamic_enum, List: dynamic_array }
`);
    const convert = (value: number) => {
      const $enum = 'EBrickMaterial';
      const data = conformStruct(now, old, 'Data', 'Data', {
        Plain: value,
        Typed: { $enum, value } as any,
        List: { $elementType: $enum, $array: [value] } as any,
      }) as any;
      const variant = conformStruct(now, old, null, 'Data', {
        Typed: { $variant: $enum, value },
      }) as any;
      expect(data.Plain.$enum).toBe($enum);
      expect(data.Typed.$enum).toBe($enum);
      expect(variant.Typed.$enum).toBe($enum);
      return [
        data.Plain.value,
        data.Typed.value,
        data.List.$array[0],
        variant.Typed.value,
      ];
    };
    expect(convert(0)).toEqual([2, 2, 2, 2]);
    // renamed to Glow
    expect(convert(1)).toEqual([0, 0, 0, 0]);
    expect(convert(2)).toEqual([1, 1, 1, 1]);
  });

  test('fills variants and dynamic containers from before they held values', () => {
    const old = BrdbSchema.fromText(`
struct Nothing {}
enum EColor {
    EColor::Blue = 0,
    EColor::Red = 1,
}
struct Item {
    Name: str,
}
variant Entry {
    Item,
}
struct Data {
    Plain: f64,
    Flag: bool,
    None: Nothing,
    List: Nothing,
    Entry: Entry,
    Colors: dynamic_array,
}
types {
    EColor,
}
`);
    const now = BrdbSchema.fromText(`
enum EColor {
    EColor::Red = 0,
    EColor::Blue = 1,
}
struct Item {
    Name: str,
    Count: i32,
}
variant Entry {
    Item,
}
variant Wire {
    f64,
    Bool,
}
struct Data {
    Plain: Wire,
    Flag: Wire,
    None: Entry,
    List: dynamic_array,
    Entry: Entry,
    Colors: dynamic_array,
}
types {
    EColor,
    f64,
}
`);
    const data = conformStruct(now, old, 'Data', 'Data', {
      Plain: 2.5,
      Flag: true,
      None: {},
      List: {},
      Entry: { $variant: 'Item', value: { Name: 'a' } },
      Colors: { $elementType: 'EColor', $array: [0, 1] },
    } as unknown as Record<string, BrdbValue>);
    expect(data).toEqual({
      Plain: { $variant: 'f64', value: 2.5 },
      Flag: { $variant: 'Bool', value: true },
      None: { $variant: 'Item', value: { Name: '', Count: 0 } },
      List: { $elementType: 'f64', $array: [] },
      Entry: { $variant: 'Item', value: { Name: 'a', Count: 0 } },
      Colors: { $elementType: 'EColor', $array: [1, 0] },
    });
    expect(() => now.encode('Data', data)).not.toThrow();
  });
});

describe('ea4', () => {
  const ea4 = MIGRATION_STEPS.find(s => s.name === 'ea4')!;

  test('is followed only by the versions and botai steps', () => {
    expect(MIGRATION_STEPS.slice(-3).map(s => s.name)).toEqual([
      'ea4',
      'versions',
      'botai',
    ]);
  });

  test('renames assets to content ids', () => {
    expect(migrateExternalAsset('BRItemBase', 'Weapon_Pistol')).toBe(
      'base:weapons/pistol'
    );
    // Renames the game made that are not spelled out by the old name.
    expect(migrateExternalAsset('BRItemBase', 'Weapon_Shotgun')).toBe(
      'base:weapons/pump_shotgun'
    );
    expect(
      migrateExternalAsset('BRPickupBase', 'BP_ItemPickup_BasicClaws')
    ).toBe('base:pickups/claws');
    // An asset of a package the game does not ship (it drops references to it).
    expect(
      migrateExternalAsset(
        'BRWeaponResource',
        'WeaponResource_ExamplePistolAmmo'
      )
    ).toBe('dev:resources/example_pistol_ammo');
    // Names it does not know, and current names, stay.
    expect(migrateExternalAsset('BRItemBase', 'base:weapons/pistol')).toBe(
      'base:weapons/pistol'
    );
    expect(migrateExternalAsset('Other', 'Weapon_Pistol')).toBe(
      'Weapon_Pistol'
    );
    expect(migrateExternalAsset('BRItemBase', 'constructor')).toBe(
      'constructor'
    );
  });

  test('moves metadata and game mode files', () => {
    const moved = (p: string) => migrateFilePath(ea4, p);
    expect(moved('Meta/Bundle.json')).toBe('bundle.json');
    expect(moved('Meta/Screenshot.jpg')).toBe('screenshot.jpg');
    expect(moved('GameMode/GameMode/Manifest.json')).toBe(
      'gamemode/manifest.json'
    );
    expect(moved('GameMode/Rules/GameMode.json')).toBe(
      'gamemode/rules/gamemode.json'
    );
    expect(moved('GameMode/Teams/Unaffiliated.json')).toBe(
      'gamemode/teams/unaffiliated.json'
    );
    expect(moved('World/0/GlobalData.mps')).toBeUndefined();
    expect(stepDetects(ea4, null, 'Meta')).toBe(true);
    expect(stepDetects(ea4, null, 'Root')).toBe(false);
  });

  // A world with the EA3 file layout: metadata in Meta/ with iD keys and the
  // game mode in GameMode/.
  const ea3LayoutWorld = () => {
    const tree = saveToPendingFs({
      bricks: [{ position: [0, 0, 6], size: [5, 5, 6] }],
    } as any).filter(([n]) => n === 'World');
    const enc = (s: string) => new TextEncoder().encode(s);
    const bundle =
      '{"type":"World","iD":"00000000-0000-0000-0000-000000000000","name":"old","version":"","tags":[],"authors":[{"iD":"12345678-9abc-4def-8123-456789abcdef","name":"author"}],"createdAt":"0001.01.01-00.00.00","updatedAt":"0001.01.01-00.00.00","description":"","dependencies":[],"gameVersion":"CL0"}';
    const old: PendingEntry[] = [
      [
        'Meta',
        folder([
          ['Bundle.json', file(enc(bundle))],
          ['World.json', file(enc('{"environment":"Space"}'))],
        ]),
      ],
      [
        'GameMode',
        folder([
          ['GameMode', folder([['Manifest.json', file(enc('{}'))]])],
          ['Teams', folder([['Unaffiliated.json', file(enc('{}'))]])],
        ]),
      ],
      ...tree,
    ];
    return WorldReader.from(writeBrzContainer(old));
  };

  test('an EA3-layout world moves to the root layout', () => {
    const old = ea3LayoutWorld();
    expect(old.bundleLayout()).toBe('Meta');
    expect(pendingSteps(old).map(s => s.name)).toEqual([
      'ea4',
      'versions',
      'botai',
    ]);

    const now = openLatest(old);
    expect(now.bundleLayout()).toBe('Root');
    expect(needsMigration(now)).toBe(false);
    expect(now.fs.findFileByPath('Meta/Bundle.json')).toBeNull();
    expect(
      now.fs.findFileByPath('GameMode/Teams/Unaffiliated.json')
    ).toBeNull();
    for (const path of [
      'gamemode/manifest.json',
      'gamemode/teams/unaffiliated.json',
    ])
      expect(new TextDecoder().decode(now.fs.readFile(path))).toBe('{}');
    const raw = new TextDecoder().decode(now.fs.readFile('bundle.json'));
    expect(raw).toContain('"id":"12345678-9abc-4def-8123-456789abcdef"');
    expect(raw).not.toContain('iD');
    expect(now.environment()).toEqual({ environment: 'Space' });
    expect(now.bundle().name).toBe('old');

    // Stopping before ea4 leaves the layout alone.
    expect(toStep(old, 'pickups')[0][0]).toBe('Meta');
    expect(toLatest(old)[0][0]).toBe('bundle.json');
  });
});

describe('versions', () => {
  const versions = MIGRATION_STEPS.find(s => s.name === 'versions')!;
  const max = embeddedSchema('BRSavedComponentChunkSoA_max');

  test('octagonal bricks become the procedural octagon at their size', () => {
    for (const [old, [x, y, z]] of [
      ['B_1x1F_Octo', [5, 5, 2]],
      ['B_1x_Octo', [5, 5, 5]],
      ['B_2x2F_Octo', [10, 10, 2]],
      ['B_2x_Octo', [10, 10, 10]],
    ] as const)
      expect(migrateBrickAsset(old)).toEqual({
        kind: 'procedural',
        asset: 'PB_DefaultOcto',
        size: { x, y, z },
      });
  });

  test('detects saves without component versions', () => {
    const old = BrdbSchema.fromText(`
struct BRSavedComponentChunkSoA {
    FormatVersion: u32,
}
`);
    expect(stepDetects(versions, old, 'Root')).toBe(true);
    expect(
      stepDetects(versions, embeddedSchema('BRSavedComponentChunkSoA'), 'Root')
    ).toBe(false);
    expect(stepDetects(versions, max, 'Root')).toBe(false);
    expect(stepDetects(versions, null, 'Root')).toBe(false);
  });

  test('text line heights scale by font and typeface', () => {
    const assets = ['Roboto', 'Cinzel', 'NoSuchFont'].map(name => ({
      PrimaryAssetType: 'BrickFontDescriptor',
      PrimaryAssetName: name,
    }));
    const scaled = (font: number | null, typeface: number, height: number) =>
      (
        migrateValue(
          { Font: font, Typeface: typeface, LineHeight: height, Kerning: 1.5 },
          [versions],
          { struct: 'BrickComponentData_TextDisplay', schema: max, assets }
        ) as Record<string, number>
      ).LineHeight;
    const f = Math.fround;
    // The factor is multiplied in f32, as the game does.
    expect(scaled(0, 0, 10)).toBe(f(10 * f(0.939793)));
    expect(scaled(1, 1, 7.3)).toBe(f(f(7.3) * f(0.950672)));
    expect(scaled(1, 2, 7.3)).toBe(f(f(7.3) * f(0.952)));
    // No font, or one the table lacks: the default font's factors.
    expect(scaled(null, 0, 10)).toBe(f(9.53726));
    expect(scaled(null, 3, 10)).toBe(f(10 * f(0.954182)));
    expect(scaled(2, 1, 10)).toBe(f(10 * f(0.954182)));
    // Other components are left alone.
    expect(
      migrateValue({ LineHeight: 10 }, [versions], {
        struct: 'BrickComponentData_DisplayText',
        schema: max,
        assets,
      })
    ).toEqual({ LineHeight: 10 });
  });

  test('enum values are matched by name', () => {
    const old = BrdbSchema.fromText(`
enum EBrickMaterial {
    EBrickMaterial::Plastic = 0,
    EBrickMaterial::Glass = 1,
    EBrickMaterial::TranslucentPlastic = 2,
    EBrickMaterial::Glow = 3,
    EBrickMaterial::Metal = 4,
    EBrickMaterial::Hologram = 5,
}
struct BrickComponentData_BrickPropertyChanger {
    Material: EBrickMaterial,
}
`);
    const material = (value: number) =>
      conformStruct(
        max,
        old,
        'BrickComponentData_BrickPropertyChanger',
        'BrickComponentData_BrickPropertyChanger',
        { Material: value },
        undefined,
        MIGRATION_STEPS.slice(MIGRATION_STEPS.indexOf(versions))
      ).Material;
    // Glow became Unlit, and Unlit became Glow again (both 3).
    expect([1, 3, 4, 5].map(material)).toEqual([1, 3, 5, 6]);
  });

  test('written component chunks record each type version', () => {
    const bytes = writeBrzLegacy({
      bricks: [
        {
          size: [5, 5, 6],
          position: [0, 0, 6],
          components: [
            { type: 'Component_TextDisplay', data: {} },
            { type: 'Component_Internal_Rerouter', data: {} },
          ],
        },
      ],
    } as any);
    const { soa } = WorldReader.from(bytes).componentChunk(1, {
      x: 0,
      y: 0,
      z: 0,
    });
    const names = WorldReader.from(bytes).globalData().ComponentTypeNames;
    expect(
      soa.ComponentTypeCounters.map((c: { TypeIndex: number }, i: number) => [
        names[c.TypeIndex],
        soa.ComponentTypeVersions[i],
      ])
    ).toEqual(
      expect.arrayContaining([
        ['Component_TextDisplay', 2],
        ['Component_Internal_Rerouter', 1],
      ])
    );
    expect(soa.FormatVersion).toBe(COMPONENT_CHUNK_FORMAT_VERSION);
    expect(componentVersion('Component_TextDisplay')).toBe(2);
    expect(needsMigration(WorldReader.from(bytes))).toBe(false);
  });

  test('the removed music tracks are marked removed', () => {
    expect(
      migrateExternalAsset('BrickAudioDescriptor', 'MUS_APX_Apogee')
    ).toBeNull();
  });
});

describe('botai', () => {
  const botai = MIGRATION_STEPS.find(s => s.name === 'botai')!;
  const max = embeddedSchema('BRSavedComponentChunkSoA_max');

  test('detects saves from before bot AI', () => {
    // The game's saves declare both; brdb and brs-js saves only what they use.
    const spawner = BrdbSchema.fromText(`
struct BrickComponentData_BotSpawn {
    RespawnTime: f32,
}
`);
    const unlit = BrdbSchema.fromText(`
enum EBrickMaterial {
    EBrickMaterial::Plastic = 0,
    EBrickMaterial::Unlit = 3,
}
`);
    const neither = BrdbSchema.fromText(`
struct BrickComponentData_PointLight {
    Radius: f32,
}
`);
    expect(stepDetects(botai, spawner, 'Root')).toBe(true);
    expect(stepDetects(botai, unlit, 'Root')).toBe(true);
    expect(stepDetects(botai, neither, 'Root')).toBe(false);
    expect(stepDetects(botai, max, 'Root')).toBe(false);
    expect(stepDetects(botai, null, 'Root')).toBe(false);
  });

  test('Unlit is named Glow again', () => {
    const old = BrdbSchema.fromText(`
enum EBrickMaterial {
    EBrickMaterial::Plastic = 0,
    EBrickMaterial::Glass = 1,
    EBrickMaterial::TranslucentPlastic = 2,
    EBrickMaterial::Unlit = 3,
    EBrickMaterial::Lantern = 4,
    EBrickMaterial::Metal = 5,
    EBrickMaterial::Hologram = 6,
}
struct BrickComponentData_BrickPropertyChanger {
    Material: EBrickMaterial,
}
`);
    const material = (value: number) =>
      conformStruct(
        max,
        old,
        'BrickComponentData_BrickPropertyChanger',
        'BrickComponentData_BrickPropertyChanger',
        { Material: value },
        undefined,
        [botai]
      ).Material;
    expect([3, 4, 6].map(material)).toEqual([3, 4, 6]);
    expect([...max.enums.get('EBrickMaterial')!.keys()][3]).toBe(
      'EBrickMaterial::Glow'
    );
  });

  test('bot spawns take the default bot AI', () => {
    const assets = [
      { PrimaryAssetType: 'BrickFontDescriptor', PrimaryAssetName: 'Roboto' },
      {
        PrimaryAssetType: 'BRBotAI',
        PrimaryAssetName: 'base:bot_ai/default',
      },
    ];
    const ctx = {
      struct: 'BrickComponentData_BotSpawn',
      currentAssets: assets,
    };
    expect(migrateValue({ RespawnTime: 5 }, [botai], ctx)).toEqual({
      RespawnTime: 5,
      BotAI: 1,
    });
    // A value already set, another struct, or no world: left alone.
    expect(migrateValue({ BotAI: null }, [botai], ctx)).toEqual({
      BotAI: null,
    });
    expect(
      migrateValue({ Radius: 1 }, [botai], {
        ...ctx,
        struct: 'BrickComponentData_PointLight',
      })
    ).toEqual({ Radius: 1 });
    expect(
      migrateValue({ RespawnTime: 5 }, [botai], {
        struct: 'BrickComponentData_BotSpawn',
      })
    ).toEqual({ RespawnTime: 5 });
  });
});

describe('gates from the first builds', () => {
  const EA3 = MIGRATION_STEPS.slice(0, 1);

  test('types and bricks take their current names', () => {
    for (const [from, to] of [
      ['Component_GateAddFloat', 'BrickComponentType_Expr_MathAdd'],
      ['Component_ConstantBool', 'BrickComponentType_Var'],
      ['Component_GateTimer', 'BrickComponentType_BufferSeconds'],
      [
        'BrickComponent_WireGraph_Expr_EdgeDetector',
        'BrickComponentType_Expr_EdgeDetector',
      ],
      [
        'BrickComponentType_WireGraph_Exec_Controller_DisplayText',
        'BrickComponentType_Exec_PlayerState_DisplayText',
      ],
    ])
      expect(migrateComponentType(from)).toBe(to);
    expect(migrateBrickAsset('B_1x1_Gate_Timer')).toEqual({
      kind: 'basic',
      asset: 'B_1x1_Gate_BufferSeconds',
    });
  });

  test('ports are renamed for the gates that have them', () => {
    const text = 'BrickComponentType_WireGraph_Exec_Controller_DisplayText';
    expect(migrateWirePort(text, 'Controller')).toBe('PlayerState');
    expect(migrateWirePort(text, 'AnchorX')).toBe('Anchor.X');
    expect(migrateWirePort(text, 'Exec')).toBe('Exec');
    expect(migrateWirePort('Component_GateTimer', 'bOutput')).toBe('Output');
    const splitter = 'Component_Internal_InputSplitter';
    expect(migrateWirePort(splitter, 'PlayerInput')).toBe('Character');
    expect(migrateWirePort('Component_GateNotBool', 'bOutput')).toBe('bOutput');
  });

  test('wires follow the renamed ports', () => {
    const w = new World();
    const brick = (x: number, type: string) =>
      w.addBrick({ position: [x, 0, 6], components: [{ type, data: {} }] });
    const timer = 'BrickComponentType_BufferSeconds';
    const not = 'BrickComponentType_Expr_LogicalNOT';
    const [a, b] = [brick(0, timer), brick(20, not)];
    w.addWire(
      { brick: b, component_type: not, port: 'bOutput' },
      { brick: a, component_type: timer, port: 'Input' }
    );
    w.addWire(
      { brick: a, component_type: timer, port: 'Output' },
      { brick: b, component_type: not, port: 'bInput' }
    );
    // the same world under the first names: the two gates share port names
    const tree = w.toPendingFs();
    const world = (tree.find(([n]) => n === 'World')![1] as any).children[0][1];
    const data = world.children.find(
      ([n]: PendingEntry) => n === 'GlobalData.mps'
    )[1];
    const schema = embeddedSchema('BRSavedGlobalDataSoA');
    const gd = schema.decode(data.content, 'BRSavedGlobalDataSoA') as any;
    const rename = (names: string[], to: Record<string, string>) =>
      names.map(n => to[n] ?? n);
    gd.ComponentTypeNames = rename(gd.ComponentTypeNames, {
      [timer]: 'Component_GateTimer',
      [not]: 'Component_GateNotBool',
    });
    gd.ComponentWirePortNames = ['bInput', 'bOutput'];
    data.content = schema.encode('BRSavedGlobalDataSoA', gd);
    const wiresPath = 'World/0/Bricks/WiresShared.schema';
    const reader = WorldReader.from(writeBrzContainer(tree));
    const wires = world.children
      .find(([n]: PendingEntry) => n === 'Bricks')[1]
      .children.find(([n]: PendingEntry) => n === 'Grids')[1]
      .children[0][1].children.find(([n]: PendingEntry) => n === 'Wires')[1]
      .children[0][1];
    const soa = reader.wireChunkSoa(1, { x: 0, y: 0, z: 0 });
    for (const row of soa.LocalWireSources) row.PortIndex = 1;
    for (const row of soa.LocalWireTargets) row.PortIndex = 0;
    wires.content = reader.schema(wiresPath).encode('BRSavedWireChunkSoA', soa);

    const old = WorldReader.from(writeBrzContainer(tree));
    const latest = WorldReader.from(writeBrzContainer(toLatest(old, EA3)));
    const ends = latest
      .wireChunk(1, { x: 0, y: 0, z: 0 })
      .local.map(({ source: s, target: t }) =>
        [s.componentType, s.port, t.componentType, t.port].join(' ')
      );
    expect(ends.sort()).toEqual([
      `${timer} Output ${not} bInput`,
      `${not} bOutput ${timer} Input`,
    ]);
  });

  test('settings that changed shape are kept', () => {
    const type = 'BrickComponentType_WireGraph_Exec_Controller_DisplayText';
    const struct = 'BrickComponentData_WireGraph_Exec_Controller_DisplayText';
    const old = embeddedSchema('BRSavedComponentChunkSoA_max');
    old.structs.set(
      struct,
      new Map(
        Object.entries({
          AnchorX: 'f32',
          AnchorY: 'f32',
          FontColor: 'Color',
        }).map(([name, type]) => [name, { kind: 'type', type }])
      )
    );
    const value = {
      AnchorX: 0.5,
      AnchorY: 1,
      FontColor: { R: 24, G: 20, B: 255, A: 255 },
    };
    const now = COMPONENT_TYPE_STRUCTS.get(migrateComponentType(type))!;
    const data = conformStruct(
      embeddedSchema('BRSavedComponentChunkSoA_max'),
      old,
      struct,
      now,
      migrateValue(value, EA3, { struct }) as Record<string, BrdbValue>
    );
    expect(data.Anchor).toEqual({ X: 0.5, Y: 1 });
    expect(data.FontColor).toEqual({
      R: Math.fround(0.009134058840572834),
      G: Math.fround(0.006995410192757845),
      B: 1,
      A: 1,
    });
  });

  test('wheel engines from before their tuning get the values they had', () => {
    const schema = embeddedSchema('BRSavedComponentChunkSoA_max');
    const values = (fields: string[]) =>
      olderDataValues(schema, 'BrickComponentData_WheelEngine_V2', {
        has: f => fields.includes(f),
      });
    expect(values([])).toEqual({
      MassDistribution: 1,
      LiftMultiplier: 1,
      VerticalLiftMultiplier: 1,
      ThrustMultiplier: 1,
    });
    expect(values(['MigrationVersion'])).toBeUndefined();
  });
});

describe('steps for a whole world', () => {
  const step = (rest: Partial<MigrationStep>): MigrationStep => ({
    name: 'made_up',
    description: '',
    detect: {},
    ...rest,
  });
  const upgrade = (world: World | PendingEntry[], s: MigrationStep) => {
    const tree = world instanceof World ? world.toPendingFs() : world;
    const reader = WorldReader.from(writeBrzContainer(tree));
    return WorldReader.from(writeBrzContainer(toLatest(reader, [s])));
  };
  const at = { x: 0, y: 0, z: 0 };

  test('a renamed port takes its wires and its label along', () => {
    const w = new World();
    const type = 'BrickComponentType_Expr_LogicalNOT';
    const [a, b] = [0, 20].map(x =>
      w.addBrick({ position: [x, 0, 6], components: [{ type }] })
    );
    const port = (brick: any, name: string) => ({
      brick,
      component_type: type,
      port: name,
    });
    w.addWire(port(a, 'OldOutput'), port(b, 'bInput'));
    w.addWireLabel(port(a, 'OldOutput'), 'hi');
    w.addWireLabel(port(b, 'bOutput'), 'there');
    const latest = upgrade(
      w,
      step({ ports: [{ component: type, from: 'OldOutput', to: 'NewOutput' }] })
    );
    const names = latest.globalData().ComponentWirePortNames;
    const { soa } = latest.componentChunk(1, at);
    expect(latest.wireChunk(1, at).local[0].source.port).toBe('NewOutput');
    expect(soa.WirePortLabelPortIndices.map((i: number) => names[i])).toEqual([
      'NewOutput',
      'bOutput',
    ]);
    expect(soa.WirePortLabels).toEqual(['hi', 'there']);
  });

  test('a basic brick can become one the chunk did not count', () => {
    const w = new World();
    w.addBrick({ asset: 'B_1x1F_Round', position: [0, 0, 2] });
    w.addBrick({
      asset: 'PB_DefaultBrick',
      size: [5, 5, 6],
      position: [20, 0, 6],
    });
    w.addBrick({ asset: 'B_2x2F_Round', position: [4096, 0, 2] });
    const tree = w.toPendingFs();
    const reader = WorldReader.from(writeBrzContainer(tree));
    // as if the far chunk's asset was added to the table in a later save
    const chunk = reader.brickChunkSoa(1, at);
    expect(chunk.ProceduralBrickStartingIndex).toBe(2);
    expect(chunk.BrickTypeIndices).toEqual([0, 2]);
    chunk.ProceduralBrickStartingIndex = 1;
    chunk.BrickTypeIndices = [0, 1];
    setPendingNode(
      tree,
      'World/0/Bricks/Grids/1/Chunks/0_0_0.mps',
      file(
        reader
          .schema('World/0/Bricks/ChunksShared.schema')
          .encode('BRSavedBrickChunkSoA', chunk)
      )
    );
    const latest = upgrade(
      tree,
      step({ bricks: { renames: { B_1x1F_Round: 'B_2x2F_Round' } } })
    );
    const assets = latest.brickAssets();
    expect(
      [...latest.bricks()].map(b => [assets[b.asset_name_index], b.position[0]])
    ).toEqual([
      ['B_2x2F_Round', 0],
      ['PB_DefaultBrick', 20],
      ['B_2x2F_Round', 4096],
    ]);
  });
});
