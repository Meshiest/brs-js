// Copies of a .brdb whose schemas changed between saves. A chunk that no
// save has rewritten since is still encoded with the older schema.
import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';
import { Brdb } from '../../src/brdb/brdb';
import { writeBrzContainer } from '../../src/brdb/brz';
import { ByteReader, ByteWriter } from '../../src/brdb/bytes';
import { needsMigration, openLatest, toLatest } from '../../src/brdb/migrate';
import { MIGRATION_STEPS } from '../../src/brdb/migrations';
import {
  file,
  folder,
  PendingEntry,
  setPendingNode,
} from '../../src/brdb/pending';
import { linearToSrgb, WorldReader } from '../../src/brdb/reader';
import {
  BrdbSchema,
  BrdbValue,
  embeddedSchema,
  PropDesc,
} from '../../src/brdb/schema';
import { World } from '../../src/brdb/world';

const BRICKS = 'World/0/Bricks';
const CHUNK = `${BRICKS}/Grids/1/Chunks/0_0_0.mps`;
const COMPONENTS = `${BRICKS}/Grids/1/Components/0_0_0.mps`;
const type = (t: string): PropDesc => ({ kind: 'type', type: t });

const contentAt = (tree: PendingEntry[], path: string): Uint8Array => {
  let children = tree;
  const parts = path.split('/');
  for (const part of parts.slice(0, -1)) {
    const node = children.find(([n]) => n === part)![1];
    if (node.type !== 'folder') throw new Error(`${part} is a file`);
    children = node.children;
  }
  const node = children.find(([n]) => n === parts[parts.length - 1])![1];
  if (node.type !== 'file') throw new Error(`${path} is a folder`);
  return node.content;
};

const schemaIn = (tree: PendingEntry[], path: string) =>
  BrdbSchema.fromBinary(contentAt(tree, path));

/** The value of a chunk with the data structs after it, `structs` naming
 * them in order. */
const decodeAll = (
  schema: BrdbSchema,
  bytes: Uint8Array,
  structs: readonly string[]
) => {
  const r = new ByteReader(bytes);
  const values = structs.map(s => schema.readValue(r, s) as any);
  expect(r.remaining).toBe(0);
  return values;
};
const encodeAll = (
  schema: BrdbSchema,
  values: BrdbValue[],
  structs: readonly string[]
) => {
  const w = new ByteWriter();
  structs.forEach((s, i) => schema.writeValue(w, s, values[i]));
  return w.toBytes();
};

interface Edit {
  schemaPath: string;
  dataPath: string;
  /** the structs of the data file, in order */
  structs: readonly string[];
  /** turns the newest schema into the older one */
  schema: (schema: BrdbSchema) => void;
  /** turns the newest values into the older ones */
  values?: (values: any[]) => void;
}

/** A database holding `world` in two revisions: the first has only the
 * files of `edits`, with the older schemas, and the owner table; the second
 * adds the rest of the world and the newest schemas. */
function twoRevisions(world: World | PendingEntry[], edits: Edit[]): Brdb {
  const newer = world instanceof World ? world.toPendingFs() : world;
  const older: PendingEntry[] = [];
  for (const path of ['World/0/Owners.schema', 'World/0/Owners.mps'])
    setPendingNode(older, path, file(contentAt(newer, path)));
  for (const edit of edits) {
    const newest = schemaIn(newer, edit.schemaPath);
    const old = schemaIn(newer, edit.schemaPath);
    edit.schema(old);
    const values = decodeAll(
      newest,
      contentAt(newer, edit.dataPath),
      edit.structs
    );
    edit.values?.(values);
    const bytes = encodeAll(old, values, edit.structs);
    setPendingNode(older, edit.schemaPath, file(old.toBinary()));
    setPendingNode(older, edit.dataPath, file(bytes));
    setPendingNode(newer, edit.dataPath, file(bytes));
  }
  const db = Brdb.init(new Database(':memory:'), 50);
  db.writePending('older', older, { createdAt: 100 });
  db.writePending('newer', newer, { createdAt: 200 });
  for (const edit of edits)
    expect(db.findFileByPath(edit.dataPath)!.createdAt).toBe(100);
  return db;
}

const withoutFields =
  (struct: string, ...fields: string[]) =>
  (schema: BrdbSchema) => {
    for (const f of fields)
      if (!schema.structs.get(struct)!.delete(f))
        throw new Error(`${struct} has no ${f}`);
  };

const brickChunk = (schema: Edit['schema'], values?: Edit['values']): Edit => ({
  schemaPath: `${BRICKS}/ChunksShared.schema`,
  dataPath: CHUNK,
  structs: ['BRSavedBrickChunkSoA'],
  schema,
  values,
});

/** Every way to copy a database into one revision. */
const copies = (db: Brdb): [string, WorldReader][] => {
  const copy = Brdb.init(new Database(':memory:'), 1);
  copy.writePending('copy', db.toPending(), { createdAt: 300 });
  return [
    ['toPending to .brz', WorldReader.from(writeBrzContainer(db.toPending()))],
    ['toPending to .brdb', copy.worldReader()],
    [
      'toLatest',
      WorldReader.from(writeBrzContainer(toLatest(db.worldReader()))),
    ],
    ['openLatest', openLatest(db.worldReader())],
  ];
};

const contents = (reader: WorldReader) => ({
  bricks: reader.gridIds().map(id => [...reader.bricks(id)]),
  offsets: reader
    .gridIds()
    .map(id => reader.brickChunkIndex(id).map(c => [c.offset, c.size])),
  components: reader.gridIds().map(id =>
    reader
      .brickChunkIndex(id)
      .filter(c => c.numComponents > 0)
      .map(c => reader.componentChunk(id, c.index).components)
  ),
  entities: [...reader.entities()],
  owners: reader.brickOwners(),
});

const world = () => {
  const w = new World();
  const owner = w.addOwner({ name: 'alice' });
  w.addBrick({ position: [0, 0, 6], color: [1, 2, 3], owner_index: owner });
  w.addBrick({
    position: [20, 0, 6],
    color: [200, 100, 50],
    components: [
      { type: 'Component_PointLight', data: { Brightness: 40, Radius: 70 } },
    ],
  });
  w.addBrick({ position: [4000, 0, 6], color: [9, 9, 9] });
  const grid = w.addBrickGrid({ location: { X: 5, Y: 6, Z: 7 } });
  w.addBrick({ position: [-10, 0, 6] }, grid);
  return w;
};

describe('a chunk last written under an older schema', () => {
  test('every copy reads the same as the database', () => {
    const db = twoRevisions(world(), [
      brickChunk(
        withoutFields(
          'BRSavedBrickChunkSoA',
          'FormatVersion',
          'AssemblyIds',
          'IndestructibleFlags',
          'OriginalOwnerIndices'
        )
      ),
      {
        schemaPath: `${BRICKS}/ChunkIndexShared.schema`,
        dataPath: `${BRICKS}/Grids/2/ChunkIndex.mps`,
        structs: ['BRSavedBrickChunkIndexSoA'],
        schema: withoutFields(
          'BRSavedBrickChunkIndexSoA',
          'ChunkOffsets',
          'ChunkSizes'
        ),
      },
      {
        schemaPath: 'World/0/Entities/ChunksShared.schema',
        dataPath: 'World/0/Entities/Chunks/0_0_0.mps',
        structs: ['BRSavedEntityChunkSoA', 'BrickGridDynamicActor'],
        schema: withoutFields(
          'BRSavedEntityChunkSoA',
          'FormatVersion',
          'AssemblyIds',
          'UpperColorsAndAlphas',
          'TypeVersions'
        ),
      },
    ]);
    const expected = contents(db.worldReader());
    expect(expected.bricks[0]).toHaveLength(3);
    expect(expected.bricks[1][0].position).toEqual([-10, 0, 6]);
    expect(needsMigration(db.worldReader())).toBe(false);
    for (const [name, copy] of copies(db))
      expect(contents(copy), name).toEqual(expected);

    // the columns the newest schema adds hold what the reader assumes
    const soa = openLatest(db.worldReader()).brickChunkSoa(1, {
      x: 0,
      y: 0,
      z: 0,
    });
    expect(soa).toMatchObject({
      OriginalOwnerIndices: soa.OwnerIndices,
      AssemblyIds: [],
      IndestructibleFlags: { Flags: [] },
      FormatVersion: 0,
    });
    db.close();
  });

  test('files whose schema did not change keep their bytes', () => {
    const w = world();
    const db = twoRevisions(w, [
      brickChunk(withoutFields('BRSavedBrickChunkSoA', 'FormatVersion')),
    ]);
    const before = w.toPendingFs();
    const after = db.toPending();
    const walk = (tree: PendingEntry[], path = ''): string[] =>
      tree.flatMap(([name, node]) =>
        node.type === 'folder'
          ? walk(node.children, `${path}${name}/`)
          : [path + name]
      );
    expect(walk(after).sort()).toEqual(walk(before).sort());
    // bundle.json holds the time it was written
    for (const path of walk(after))
      if (path !== CHUNK && path !== 'bundle.json')
        expect(contentAt(after, path), path).toEqual(contentAt(before, path));
    db.close();
  });

  test('new component fields take the struct default', () => {
    const LIGHT = 'BrickComponentData_PointLight';
    const db = twoRevisions(world(), [
      {
        schemaPath: `${BRICKS}/ComponentsShared.schema`,
        dataPath: COMPONENTS,
        structs: ['BRSavedComponentChunkSoA', LIGHT],
        schema: withoutFields(LIGHT, 'Radius', 'bMatchBrickShape'),
      },
    ]);
    for (const [name, copy] of copies(db)) {
      const [light] = copy.componentChunk(1, { x: 0, y: 0, z: 0 }).components;
      const fresh = new World();
      fresh.addBrick({
        position: [0, 0, 6],
        components: [
          { type: 'Component_PointLight', data: { Brightness: 40 } },
        ],
      });
      const [expected] = WorldReader.from(fresh.toBrz()).componentChunk(1, {
        x: 0,
        y: 0,
        z: 0,
      }).components;
      expect(light.data, name).toEqual(expected.data);
    }
    db.close();
  });

  test('linear colors stay linear when the newest schema can say so', () => {
    const db = twoRevisions(world(), [
      brickChunk(withoutFields('BRSavedBrickChunkSoA', 'bColorsAreLinear')),
    ]);
    const expected = [200, 100, 50].map(linearToSrgb);
    expect([...db.worldReader().bricks()][1].color).toEqual(expected);
    for (const [name, copy] of copies(db))
      expect([...copy.bricks()][1].color, name).toEqual(expected);
    db.close();
  });
});

describe('migration', () => {
  const LIGHT = 'BrickComponentData_PointLight';
  const at = { x: 0, y: 0, z: 0 };

  /** A world from before component versions and the procedural octagon, whose
   * brick schema lacks `fields`. */
  const oldWorld = (...fields: string[]) => {
    const w = new World();
    w.addBrick({
      asset: 'B_2x_Octo',
      position: [0, 0, 10],
      color: [200, 100, 50],
      components: [{ type: 'Component_PointLight', data: { Radius: 70 } }],
    });
    w.addBrick({
      asset: 'B_2x_Octo',
      position: [4000, 0, 10],
      color: [1, 60, 255],
    });
    const tree = w.toPendingFs();
    const rewrite = (
      schemaPath: string,
      files: string[],
      structs: string[],
      edit: Edit['schema']
    ) => {
      const newest = schemaIn(tree, schemaPath);
      const old = schemaIn(tree, schemaPath);
      edit(old);
      for (const path of files)
        setPendingNode(
          tree,
          path,
          file(
            encodeAll(
              old,
              decodeAll(newest, contentAt(tree, path), structs),
              structs
            )
          )
        );
      setPendingNode(tree, schemaPath, file(old.toBinary()));
    };
    rewrite(
      `${BRICKS}/ComponentsShared.schema`,
      [COMPONENTS],
      ['BRSavedComponentChunkSoA', LIGHT],
      withoutFields('BRSavedComponentChunkSoA', 'ComponentTypeVersions')
    );
    rewrite(
      `${BRICKS}/ChunksShared.schema`,
      [CHUNK, CHUNK.replace('0_0_0', '1_0_0')],
      ['BRSavedBrickChunkSoA'],
      withoutFields('BRSavedBrickChunkSoA', ...fields)
    );
    return tree;
  };
  const migrated = (reader: WorldReader) => {
    expect(needsMigration(reader)).toBe(true);
    const latest = openLatest(reader);
    expect(needsMigration(latest)).toBe(false);
    expect(latest.brickAssets()).toContain('PB_DefaultOcto');
    const bricks = [...latest.bricks()];
    expect(bricks.map(b => b.size)).toEqual([
      [10, 10, 10],
      [10, 10, 10],
    ]);
    return { latest, colors: bricks.map(b => b.color) };
  };

  test('colors survive when the brick schema has no color flag', () => {
    const reader = WorldReader.from(
      writeBrzContainer(oldWorld('bColorsAreLinear'))
    );
    const before = [...reader.bricks()].map(b => b.color);
    expect(before[0]).toEqual([200, 100, 50].map(linearToSrgb));
    expect(migrated(reader).colors).toEqual(before);
  });

  test('a chunk under an older schema goes through the steps', () => {
    const db = twoRevisions(oldWorld(), [
      brickChunk(
        withoutFields('BRSavedBrickChunkSoA', 'bColorsAreLinear', 'AssemblyIds')
      ),
      {
        schemaPath: `${BRICKS}/ComponentsShared.schema`,
        dataPath: COMPONENTS,
        structs: ['BRSavedComponentChunkSoA', LIGHT],
        schema: withoutFields(LIGHT, 'bMatchBrickShape'),
      },
    ]);
    const before = [...db.worldReader().bricks()].map(b => b.color);
    const { latest, colors } = migrated(db.worldReader());
    expect(colors).toEqual(before);
    expect(colors[1]).toEqual([1, 60, 255]);
    const [light] = latest.componentChunk(1, at).components;
    expect(light.data).toMatchObject({ Radius: 70, bMatchBrickShape: true });
    db.close();
  });
});

describe('a world saved across an update', () => {
  test('each component chunk takes the steps its own schema needs', () => {
    const NOT = 'BrickComponentType_Expr_LogicalNOT';
    const w = new World();
    for (const x of [0, 5000])
      w.addBrick({
        position: [x, 0, 10],
        components: [{ type: NOT, data: { bInput: x === 0 } }],
      });
    const tree = w.toPendingFs();
    // the table lists the type under its new name and its old one
    const globals = 'World/0/GlobalData';
    const schema = schemaIn(tree, `${globals}.schema`);
    const data = schema.decode(
      contentAt(tree, `${globals}.mps`),
      'BRSavedGlobalDataSoA'
    ) as any;
    const at = data.ComponentTypeNames.indexOf(NOT);
    const old = data.ComponentTypeNames.push(
      'BrickComponentType_WireGraph_Expr_LogicalNOT'
    );
    data.ComponentDataStructNames.push(data.ComponentDataStructNames[at]);
    setPendingNode(
      tree,
      `${globals}.mps`,
      file(schema.encode('BRSavedGlobalDataSoA', data))
    );
    const db = twoRevisions(tree, [
      {
        schemaPath: `${BRICKS}/ComponentsShared.schema`,
        dataPath: COMPONENTS,
        structs: [
          'BRSavedComponentChunkSoA',
          'BCSComponentVertex_Expr_Bool_Bool',
        ],
        schema: s => s.setFormat('EA3'),
        values: ([soa]) => (soa.ComponentTypeCounters[0].TypeIndex = old - 1),
      },
    ]);
    const reader = db.worldReader();
    expect(needsMigration(reader)).toBe(true);
    const latest = openLatest(reader);
    expect(needsMigration(latest)).toBe(false);
    expect(
      latest.globalData().ComponentTypeNames.filter((n: string) => n === NOT)
    ).toHaveLength(2);
    const gates = latest
      .brickChunkIndex(1)
      .flatMap(c => latest.componentChunk(1, c.index).components);
    expect(gates.map(g => [g.typeName, g.data!.bInput])).toEqual([
      [NOT, true],
      [NOT, false],
    ]);
    db.close();
  });
});

describe('a world with gates from a mod', () => {
  test('keeps their data and versions when it is migrated', () => {
    const NOT = 'BrickComponentType_Expr_LogicalNOT';
    const w = new World();
    w.addBrick({
      position: [0, 0, 10],
      components: [{ type: NOT, data: { bInput: true } }],
    });
    const tree = w.toPendingFs();
    // only the world's own schema has the struct of a mod's gate, and the
    // types that one uses
    const type = 'fruit_mod-basket';
    const globals = 'World/0/GlobalData';
    const schema = schemaIn(tree, `${globals}.schema`);
    const data = schema.decode(
      contentAt(tree, `${globals}.mps`),
      'BRSavedGlobalDataSoA'
    ) as any;
    const at = data.ComponentTypeNames.indexOf(NOT);
    data.ComponentTypeNames[at] = type;
    data.ComponentDataStructNames[at] = `CompData_${type}`;
    setPendingNode(
      tree,
      `${globals}.mps`,
      file(schema.encode('BRSavedGlobalDataSoA', data))
    );
    const components = schemaIn(tree, `${BRICKS}/ComponentsShared.schema`);
    const mod = BrdbSchema.fromText(`
      enum EFruit { Apple = 0, Pear = 1 }
      struct Fruit { Kind: EFruit, Sizes: f32[] }
      struct CompData_ { Named: { str: Fruit }, bFull: bool }
    `);
    components.enums.set('EFruit', mod.enums.get('EFruit')!);
    components.structs.set('Fruit', mod.structs.get('Fruit')!);
    components.structs.set(`CompData_${type}`, mod.structs.get('CompData_')!);
    const [soa] = decodeAll(components, contentAt(tree, COMPONENTS), [
      'BRSavedComponentChunkSoA',
      'BCSComponentVertex_Expr_Bool_Bool',
    ]);
    soa.ComponentTypeVersions = [3];
    const basket = {
      Named: { $map: [['a', { Kind: 1, Sizes: [1, 2.5] }]] },
      bFull: true,
    };
    const structs = ['BRSavedComponentChunkSoA', `CompData_${type}`];
    const bytes = encodeAll(components, [soa, basket], structs);
    setPendingNode(tree, COMPONENTS, file(bytes));
    setPendingNode(
      tree,
      `${BRICKS}/ComponentsShared.schema`,
      file(components.toBinary())
    );

    const reader = WorldReader.from(writeBrzContainer(tree));
    const latest = WorldReader.from(
      writeBrzContainer(toLatest(reader, MIGRATION_STEPS))
    );
    const [{ index }] = latest.brickChunkIndex(1);
    const chunk = latest.componentChunk(1, index);
    expect(chunk.soa.ComponentTypeVersions).toEqual([3]);
    expect(chunk.components).toMatchObject([
      { typeName: type, structName: `CompData_${type}`, data: basket },
    ]);
    // the schema all worlds share is left as it was
    expect(
      embeddedSchema('BRSavedComponentChunkSoA_max').structs.has('Fruit')
    ).toBe(false);
  });
});

describe('what a stopped save leaves behind', () => {
  const parentOf = (db: Brdb, path: string) =>
    path
      .split('/')
      .slice(0, -1)
      .reduce<number | null>((id, name) => db.findFolder(id, name), null);
  const insertFile = (db: Brdb, path: string, from: string, at: number) => {
    const name = path.split('/').pop()!;
    const parent = parentOf(db, path);
    const { contentId } = db.findFileByPath(from)!;
    db.db
      .prepare(
        'INSERT INTO files (parent_id, name, content_id, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(parent, name, contentId, at);
  };

  test('the newest of two files with one name counts', () => {
    const db = twoRevisions(world(), []);
    const index = `${BRICKS}/Grids/1/ChunkIndex.mps`;
    insertFile(db, index, 'World/0/Owners.mps', 50);
    expect(db.childFiles(`${BRICKS}/Grids/1`)).toEqual(['ChunkIndex.mps']);
    const bricks = [...db.worldReader().bricks()];
    expect(bricks.length).toBeGreaterThan(0);
    for (const [name, copy] of copies(db))
      expect([...copy.bricks()], name).toEqual(bricks);
    // writing the world again leaves one
    db.writePending('again', db.toPending(), { createdAt: 300 });
    const live = db.db
      .prepare(
        "SELECT count(*) AS n FROM files WHERE name = 'ChunkIndex.mps' AND deleted_at IS NULL AND parent_id = ?"
      )
      .get(parentOf(db, index)) as { n: number };
    expect(live.n).toBe(1);
    db.close();
  });

  test('a grid whose chunks are gone is left out', () => {
    const tree = world().toPendingFs();
    const grid = `${BRICKS}/Grids/7`;
    setPendingNode(
      tree,
      `${grid}/ChunkIndex.mps`,
      file(contentAt(tree, `${BRICKS}/Grids/1/ChunkIndex.mps`))
    );
    const read = () => WorldReader.from(writeBrzContainer(tree));
    expect(read().gridIds()).toEqual([1, 2]);
    setPendingNode(
      tree,
      `${grid}/Chunks/0_0_0.mps`,
      file(contentAt(tree, CHUNK))
    );
    expect(read().gridIds()).toEqual([1, 2, 7]);
  });
});

describe('type changes', () => {
  /** Copy a chunk whose older schema differs by `schema` and `values`. */
  const convert = (schema: Edit['schema'], values?: Edit['values']) => {
    const db = twoRevisions(world(), [brickChunk(schema, values)]);
    try {
      const tree = db.toPending();
      return schemaIn(tree, `${BRICKS}/ChunksShared.schema`).decode(
        contentAt(tree, CHUNK),
        'BRSavedBrickChunkSoA'
      ) as any;
    } finally {
      db.close();
    }
  };
  const set =
    (struct: string, field: string, prop: PropDesc) => (s: BrdbSchema) =>
      void s.structs.get(struct)!.set(field, prop);

  test('numbers convert when the new type holds them', () => {
    const asFloat = set('BRSavedBrickSize', 'X', type('f64'));
    expect(convert(asFloat).BrickSizes[0]).toEqual({ X: 5, Y: 5, Z: 6 });
    for (const X of [70_000, -1, 2.5])
      expect(() =>
        convert(asFloat, ([soa]) => (soa.BrickSizes[0].X = X))
      ).toThrow(
        /Chunks\/0_0_0\.mps .*BRSavedBrickChunkSoA\.BrickSizes\.X: .*u16/
      );
  });

  test('an array may become a flat array', () => {
    const plain = set('BRSavedBrickChunkSoA', 'ColorsAndAlphas', {
      kind: 'array',
      type: 'BRSavedBrickColor',
    });
    expect(convert(plain).ColorsAndAlphas[1]).toMatchObject({ R: 200, G: 100 });
  });

  test('a removed field that holds nothing is left out', () => {
    for (const value of [0, null]) {
      const out = convert(
        set(
          'BRSavedBrickChunkSoA',
          'Gone',
          type(value === 0 ? 'u8' : 'object')
        ),
        ([soa]) => (soa.Gone = value)
      );
      expect(out).not.toHaveProperty('Gone');
    }
    const empty = convert(
      set('BRSavedBrickChunkSoA', 'Gone', type('BRSavedBitFlags')),
      ([soa]) => (soa.Gone = { Flags: [0, 0] })
    );
    expect(empty).not.toHaveProperty('Gone');
  });

  test('the tool collision flags are left out whatever they hold', () => {
    const out = convert(
      set(
        'BRSavedBrickChunkSoA',
        'CollisionFlags_Tool',
        type('BRSavedBitFlags')
      ),
      ([soa]) => (soa.CollisionFlags_Tool = { Flags: [3] })
    );
    expect(out).not.toHaveProperty('CollisionFlags_Tool');
  });

  test('bricks from before physics collision have it on', () => {
    const db = twoRevisions(world(), [
      brickChunk(
        withoutFields('BRSavedBrickChunkSoA', 'CollisionFlags_Physics')
      ),
    ]);
    for (const [name, copy] of [
      ['database', db.worldReader()] as const,
      ...copies(db),
    ])
      for (const brick of copy.bricks())
        expect(brick.collision.physics, name).toBe(true);
    // two bricks in the chunk, and no flags past them
    const soa = openLatest(db.worldReader()).brickChunkSoa(1, {
      x: 0,
      y: 0,
      z: 0,
    });
    expect(soa.CollisionFlags_Physics).toEqual({ Flags: [0b11] });
    db.close();
  });

  test('bricks from before player collision had channels keep it', () => {
    const w = new World();
    for (const [x, player] of [true, false, true].entries())
      w.addBrick({ position: [x * 10, 0, 6], collision: { player } as any });
    const channels = [1, 2, 3].map(n => `CollisionFlags_Player${n}`);
    const db = twoRevisions(w, [
      brickChunk(withoutFields('BRSavedBrickChunkSoA', ...channels)),
    ]);
    for (const [name, copy] of copies(db)) {
      const soa = copy.brickChunkSoa(1, { x: 0, y: 0, z: 0 });
      expect(soa.CollisionFlags_Player, name).toEqual({ Flags: [0b101] });
      for (const channel of channels)
        expect(soa[channel], `${name} ${channel}`).toEqual({ Flags: [0b101] });
    }
    db.close();
  });

  test('entities and names from before their newer columns', () => {
    const w = new World();
    w.addBrickGrid({ colors: [{ R: 200, G: 100, B: 50, A: 255 }] });
    const db = twoRevisions(w, [
      {
        schemaPath: 'World/0/Entities/ChunksShared.schema',
        dataPath: 'World/0/Entities/Chunks/0_0_0.mps',
        structs: ['BRSavedEntityChunkSoA', 'BrickGridDynamicActor'],
        schema: withoutFields(
          'BRSavedEntityChunkSoA',
          'bColorsAreLinear',
          'TypeVersions'
        ),
      },
      {
        schemaPath: 'World/0/GlobalData.schema',
        dataPath: 'World/0/GlobalData.mps',
        structs: ['BRSavedGlobalDataSoA'],
        schema: withoutFields(
          'BRSavedGlobalDataSoA',
          'GlobalGridEntityTypeIndex'
        ),
      },
    ]);
    const entities = [...db.worldReader().entities()];
    for (const [name, copy] of copies(db)) {
      expect([...copy.entities()], name).toEqual(entities);
      const { soa } = copy.entityChunkSoa({ x: 0, y: 0, z: 0 });
      expect(soa.TypeVersions, name).toEqual([1]);
      expect(copy.globalData().GlobalGridEntityTypeIndex, name).toBe(-1);
    }
    db.close();
  });

  test('worlds from before entity classes were named keep their entity data', () => {
    const db = twoRevisions(world(), [
      {
        schemaPath: 'World/0/GlobalData.schema',
        dataPath: 'World/0/GlobalData.mps',
        structs: ['BRSavedGlobalDataSoA'],
        schema: withoutFields('BRSavedGlobalDataSoA', 'EntityDataClassNames'),
      },
    ]);
    const entities = [...db.worldReader().entities()];
    expect(entities).toHaveLength(1);
    expect(entities[0].data).toBeTruthy();
    for (const [name, copy] of copies(db))
      expect([...copy.entities()], name).toEqual(entities);
    db.close();
  });

  test('a removed field is an error that names it', () => {
    expect(() =>
      convert(
        set('BRSavedBrickChunkSoA', 'Gone', type('u8')),
        ([soa]) => (soa.Gone = 1)
      )
    ).toThrow(
      /World\/0\/Bricks\/Grids\/1\/Chunks\/0_0_0\.mps .*BRSavedBrickChunkSoA\.Gone/
    );
  });

  test('a type that cannot be converted is an error that names it', () => {
    expect(() =>
      convert(
        set('BRSavedBrickChunkSoA', 'FormatVersion', type('str')),
        ([soa]) => (soa.FormatVersion = '1')
      )
    ).toThrow(/BRSavedBrickChunkSoA\.FormatVersion: cannot convert str to u32/);
  });
});

describe('values matched by name', () => {
  // The brick chunk has no enums or variants, so the newest schema is given
  // a field with one.
  const copy = (
    define: (s: BrdbSchema, older: boolean) => void,
    ty: string,
    value: BrdbValue
  ) => {
    const path = `${BRICKS}/ChunksShared.schema`;
    const newer = world().toPendingFs();
    const trees: PendingEntry[][] = [[], newer];
    const newest = contentAt(newer, path);
    const chunk = BrdbSchema.fromBinary(newest).decode(
      contentAt(newer, CHUNK),
      'BRSavedBrickChunkSoA'
    ) as any;
    // the far chunk would need the field too
    setPendingNode(newer, `${BRICKS}/Grids/1/Chunks`, folder([]));
    setPendingNode(newer, `${BRICKS}/Grids/2/Chunks`, folder([]));
    const schemas = trees.map((tree, i) => {
      const schema = BrdbSchema.fromBinary(newest);
      schema.structs.get('BRSavedBrickChunkSoA')!.set('Extra', type(ty));
      define(schema, i === 0);
      setPendingNode(tree, path, file(schema.toBinary('Latest')));
      return schema;
    });
    const bytes = schemas[0]
      .withFormat('Latest')
      .encode('BRSavedBrickChunkSoA', { ...chunk, Extra: value });
    for (const tree of trees) setPendingNode(tree, CHUNK, file(bytes));
    const db = Brdb.init(new Database(':memory:'), 50);
    trees.forEach((tree, i) =>
      db.writePending(`${i}`, tree, { createdAt: 100 + i })
    );
    try {
      const tree = db.toPending();
      return (
        schemaIn(tree, path).decode(
          contentAt(tree, CHUNK),
          'BRSavedBrickChunkSoA'
        ) as any
      ).Extra;
    } finally {
      db.close();
    }
  };
  const names = (...list: string[]) =>
    new Map(list.map((n, i) => [`EKind::${n}`, i]));

  test('enum values', () => {
    const define = (s: BrdbSchema, older: boolean) =>
      void s.enums.set(
        'EKind',
        older ? names('A', 'B', 'C') : names('C', 'A', 'New')
      );
    expect(copy(define, 'EKind', 0)).toBe(1);
    expect(copy(define, 'EKind', 2)).toBe(0);
    expect(() => copy(define, 'EKind', 1)).toThrow(/Extra: .*value B/);
  });

  test('enum flags', () => {
    const flags = (values: Record<string, number>) =>
      new Map(Object.entries(values).map(([k, v]) => [`EKind::${k}`, v]));
    const define = (s: BrdbSchema, older: boolean) =>
      void s.enums.set(
        'EKind',
        older ? flags({ A: 1, B: 2, C: 4 }) : flags({ C: 1, A: 8 })
      );
    expect(copy(define, 'EKind', 5)).toBe(9);
    expect(() => copy(define, 'EKind', 2)).toThrow(/value B/);
  });

  test('enum values the game renamed', () => {
    // renamed twice, back to its first name
    for (const [from, to] of [
      ['Glow', 'Unlit'],
      ['Unlit', 'Glow'],
    ]) {
      const values = (...list: string[]) =>
        new Map(list.map((n, i) => [`EBrickMaterial::${n}`, i]));
      const define = (s: BrdbSchema, older: boolean) =>
        void s.enums.set(
          'EBrickMaterial',
          older ? values('A', from) : values(to, 'A')
        );
      expect(copy(define, 'EBrickMaterial', 1)).toBe(0);
      expect(copy(define, 'EBrickMaterial', 0)).toBe(1);
    }
  });

  test('a plain value in a field that takes several types now', () => {
    const define = (s: BrdbSchema, older: boolean) => {
      s.variants.set('Value', ['str', 'f64', 'i64', 'Bool']);
      if (older)
        s.structs.get('BRSavedBrickChunkSoA')!.set('Extra', type(plain));
    };
    let plain = 'f64';
    expect(copy(define, 'Value', 2.5)).toEqual({ $variant: 'f64', value: 2.5 });
    plain = 'f32';
    expect(copy(define, 'Value', 2.5)).toEqual({ $variant: 'f64', value: 2.5 });
    plain = 'i32';
    expect(copy(define, 'Value', 7)).toEqual({ $variant: 'i64', value: 7 });
    plain = 'str';
    expect(copy(define, 'Value', 'a')).toEqual({ $variant: 'str', value: 'a' });
    plain = 'object';
    expect(() => copy(define, 'Value', null)).toThrow(/Extra: cannot convert/);
  });

  test('variant alternatives and dynamic containers', () => {
    const define = (s: BrdbSchema, older: boolean) => {
      s.enums.set('EKind', older ? names('A', 'B') : names('B', 'A'));
      s.variants.set(
        'Value',
        older ? ['f64', 'EKind', 'bool'] : ['str', 'EKind', 'f64']
      );
      s.types.push(...(older ? ['f64', 'EKind'] : ['EKind', 'str']));
    };
    expect(copy(define, 'Value', { $variant: 'f64', value: 2.5 })).toEqual({
      $variant: 'f64',
      value: 2.5,
    });
    expect(copy(define, 'Value', { $variant: 'EKind', value: 0 })).toEqual({
      $variant: 'EKind',
      value: 1,
    });
    expect(() =>
      copy(define, 'Value', { $variant: 'bool', value: true })
    ).toThrow(/Extra: Value no longer holds bool/);
    const array = ($elementType: string, $array: number[]) =>
      ({ $elementType, $array } as unknown as BrdbValue);
    expect(copy(define, 'dynamic_array', array('EKind', [0, 1]))).toEqual(
      array('EKind', [1, 0])
    );
    expect(() => copy(define, 'dynamic_array', array('f64', [1]))).toThrow(
      /Extra: .*f64/
    );
  });
});
