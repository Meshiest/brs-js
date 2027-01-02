// Worlds with component chunks from before an update: writing them back,
// upgrading them, and what a copy needs from their schemas.
import Database from 'better-sqlite3';
import { describe, expect, test, vi } from 'vitest';
import { Brdb } from '../../src/brdb/brdb';
import { BrzReader, writeBrzContainer } from '../../src/brdb/brz';
import { ByteReader, ByteWriter } from '../../src/brdb/bytes';
import { filesBefore, WorldFs } from '../../src/brdb/fs';
import {
  MigrationLoss,
  needsMigration,
  openLatest,
  toLatest,
} from '../../src/brdb/migrate';
import {
  file,
  folder,
  PendingEntry,
  setPendingNode,
} from '../../src/brdb/pending';
import { WorldReader } from '../../src/brdb/reader';
import { BrdbSchema, BrdbValue, PropDesc } from '../../src/brdb/schema';
import { World } from '../../src/brdb/world';

const BRICKS = 'World/0/Bricks';
const SCHEMA = `${BRICKS}/ComponentsShared.schema`;
const GLOBALS = 'World/0/GlobalData';
const NEAR = `${BRICKS}/Grids/1/Components/0_0_0.mps`;
const FAR = `${BRICKS}/Grids/1/Components/2_0_0.mps`;
const SOA = 'BRSavedComponentChunkSoA';
const LIGHT = 'BrickComponentData_PointLight';
const at = { x: 0, y: 0, z: 0 };
const far = { x: 2, y: 0, z: 0 };
const type = (t: string): PropDesc => ({ kind: 'type', type: t });

const contentAt = (tree: PendingEntry[], path: string): Uint8Array => {
  let children = tree;
  const parts = path.split('/');
  const name = parts.pop()!;
  for (const part of parts) {
    const node = children.find(([n]) => n === part)![1];
    if (node.type !== 'folder') throw new Error(`${part} is a file`);
    children = node.children;
  }
  const node = children.find(([n]) => n === name)![1];
  if (node.type !== 'file') throw new Error(`${path} is a folder`);
  return node.content;
};
const schemaIn = (tree: PendingEntry[], path = SCHEMA) =>
  BrdbSchema.fromBinary(contentAt(tree, path));

const light = (x: number, data: Record<string, unknown> = {}) => ({
  position: [x, 0, 6] as [number, number, number],
  components: [{ type: 'Component_PointLight', data }],
});

const world = () => {
  const w = new World();
  w.addBrick(light(0, { Brightness: 40, Radius: 70 }));
  w.addBrick(light(4096, { Brightness: 50, Radius: 80 }));
  return w;
};

/** Encode the component chunk at `path` again with a changed schema. */
function reencode(
  tree: PendingEntry[],
  path: string,
  struct: string,
  schema: (schema: BrdbSchema) => void,
  values: (data: any, soa: any) => void = () => {}
): { schema: Uint8Array; chunk: Uint8Array } {
  const newest = schemaIn(tree);
  const old = schemaIn(tree);
  schema(old);
  const r = new ByteReader(contentAt(tree, path));
  const soa = newest.readValue(r, SOA) as any;
  const data = newest.readValue(r, struct) as any;
  expect(r.remaining).toBe(0);
  values(data, soa);
  const w = new ByteWriter();
  old.writeValue(w, SOA, soa as BrdbValue);
  old.writeValue(w, struct, data as BrdbValue);
  return { schema: old.toBinary(), chunk: w.toBytes() };
}

/** `tree` as a database whose chunk at `path` is from before an update. */
function acrossUpdate(
  tree: PendingEntry[],
  path: string,
  older: { schema: Uint8Array; chunk: Uint8Array }
): Brdb {
  const before: PendingEntry[] = [];
  setPendingNode(before, SCHEMA, file(older.schema));
  setPendingNode(before, path, file(older.chunk));
  setPendingNode(tree, path, file(older.chunk));
  const db = Brdb.init(new Database(':memory:'), 50);
  db.writePending('before', before, { createdAt: 100 });
  db.writePending('after', tree, { createdAt: 200 });
  expect(db.findFileByPath(path)!.createdAt).toBe(100);
  return db;
}

const withoutRadius = (s: BrdbSchema) =>
  void s.structs.get(LIGHT)!.delete('Radius');
/** Removes a field and leaves a value that a copy would lose. */
const withLoss = (s: BrdbSchema) =>
  void s.structs.get(LIGHT)!.set('Gone', type('u8'));

const dataAt = (reader: WorldReader, index = at) =>
  reader.componentChunk(1, index).components.map(c => c.data as any);

const rowsOf = (db: Brdb) =>
  db.db
    .prepare('SELECT file_id, name, deleted_at FROM files ORDER BY file_id')
    .all() as { file_id: number; name: string; deleted_at: number | null }[];
/** The names of the files that `write` gives a new row. */
const written = (db: Brdb, write: () => void) => {
  const before = rowsOf(db).length;
  write();
  return rowsOf(db)
    .slice(before)
    .map(r => r.name);
};

describe('writing a tree back to the database it came from', () => {
  test('files under an older schema keep their rows', () => {
    const tree = world().toPendingFs();
    const older = reencode(tree, NEAR, LIGHT, withoutRadius);
    const db = acrossUpdate(tree, NEAR, older);
    const before = [dataAt(db.worldReader()), dataAt(db.worldReader(), far)];
    expect(
      written(db, () =>
        db.writePending('same', db.toPending(), { createdAt: 300 })
      )
    ).toEqual([]);
    // reading the content changes nothing either
    const read = db.toPending();
    contentAt(read, NEAR);
    expect(
      written(db, () => db.writePending('read', read, { createdAt: 400 }))
    ).toEqual([]);
    expect(db.findFileByPath(NEAR)!.createdAt).toBe(100);
    const reader = db.worldReader();
    expect([dataAt(reader), dataAt(reader, far)]).toEqual(before);
    db.close();
  });

  test('a file that a copy could not hold is no obstacle', () => {
    const tree = world().toPendingFs();
    const older = reencode(tree, NEAR, LIGHT, withLoss, d => (d.Gone = 7));
    const db = acrossUpdate(tree, NEAR, older);
    const pending = db.toPending();
    setPendingNode(pending, 'notes.txt', file(new Uint8Array([1, 2])));
    db.writePending('notes', pending, { createdAt: 300 });
    expect(dataAt(db.worldReader())[0].Gone).toBe(7);
    expect(db.readBlob(db.findFileByPath('notes.txt')!.contentId)).toEqual(
      new Uint8Array([1, 2])
    );
    // a copy to another file would lose the value
    expect(() => writeBrzContainer(db.toPending())).toThrow(
      /Components\/0_0_0\.mps .*Gone.*toLatest/
    );
    db.close();
  });

  test('a changed file is written', () => {
    const tree = world().toPendingFs();
    const older = reencode(tree, NEAR, LIGHT, withoutRadius);
    const db = acrossUpdate(tree, NEAR, older);
    // replaced, and changed in place
    const replaced = db.toPending();
    const newest = contentAt(world().toPendingFs(), NEAR);
    setPendingNode(replaced, NEAR, file(newest));
    db.writePending('replaced', replaced, { createdAt: 300 });
    expect(dataAt(db.worldReader())[0]).toMatchObject({ Radius: 70 });
    db.close();

    const again = acrossUpdate(world().toPendingFs(), NEAR, older);
    const changed = again.toPending();
    contentAt(changed, NEAR).set(contentAt(changed, NEAR).map(b => b ^ 1));
    expect(
      written(again, () =>
        again.writePending('changed', changed, { createdAt: 300 })
      )
    ).toEqual(expect.arrayContaining(['0_0_0.mps']));
    again.close();
  });

  test('a tree can be copied after the database is closed', () => {
    const tree = world().toPendingFs();
    const older = reencode(tree, NEAR, LIGHT, withoutRadius);
    const db = acrossUpdate(tree, NEAR, older);
    const pending = db.toPending();
    db.close();
    const copy = WorldReader.from(writeBrzContainer(pending));
    expect(dataAt(copy)[0].Brightness).toBe(40);
  });
});

describe('a copy with one revision', () => {
  test('gets the structs that only older files use', () => {
    // the game writes only the structs in use into a schema
    const tree = world().toPendingFs();
    const older = {
      schema: contentAt(tree, SCHEMA),
      chunk: contentAt(tree, NEAR),
    };
    const newest = schemaIn(tree);
    newest.structs.delete(LIGHT);
    setPendingNode(tree, SCHEMA, file(newest.toBinary()));
    setPendingNode(tree, `${BRICKS}/Grids/1/Components`, folder([]));
    const db = acrossUpdate(tree, NEAR, older);
    const expected = dataAt(db.worldReader());
    expect(expected[0]).toMatchObject({ Brightness: 40, Radius: 70 });
    const copy = WorldReader.from(writeBrzContainer(db.toPending()));
    expect(dataAt(copy)).toEqual(expected);
    // the database already reads it, and is left as it is
    expect(
      written(db, () =>
        db.writePending('same', db.toPending(), { createdAt: 300 })
      )
    ).toEqual([]);
    // once the chunk is written, it needs the struct
    const pending = db.toPending();
    const edited = reencode(
      pending,
      NEAR,
      LIGHT,
      () => {},
      d => (d.Brightness = 41)
    );
    setPendingNode(pending, NEAR, file(edited.chunk));
    db.writePending('written', pending, { createdAt: 400 });
    expect(db.findFileByPath(NEAR)!.createdAt).toBe(400);
    expect(dataAt(db.worldReader())).toEqual([
      { ...expected[0], Brightness: 41 },
    ]);
    db.close();
  });

  test('lists the assets that new fields start with', () => {
    const SPAWN = 'BrickComponentData_BotSpawn';
    const w = new World();
    w.addBrick({
      position: [0, 0, 6],
      components: [{ type: 'Component_BotSpawn' }],
    });
    const fresh = WorldReader.from(w.toBrz());
    const botAI = { type: 'BRBotAI', name: 'base:bot_ai/default' };
    expect(fresh.externalAssets()).toContainEqual(botAI);

    const tree = w.toPendingFs();
    const older = reencode(
      tree,
      NEAR,
      SPAWN,
      s => void s.structs.get(SPAWN)!.delete('BotAI')
    );
    // a world from before the field doesn't list the asset
    const globals = schemaIn(tree, `${GLOBALS}.schema`);
    const data = globals.decode(
      contentAt(tree, `${GLOBALS}.mps`),
      'BRSavedGlobalDataSoA'
    ) as any;
    data.ExternalAssetReferences = data.ExternalAssetReferences.filter(
      (a: any) => a.PrimaryAssetName !== botAI.name
    );
    setPendingNode(
      tree,
      `${GLOBALS}.mps`,
      file(globals.encode('BRSavedGlobalDataSoA', data))
    );
    const db = acrossUpdate(tree, NEAR, older);
    expect(db.worldReader().externalAssets()).not.toContainEqual(botAI);
    for (const copy of [
      WorldReader.from(writeBrzContainer(db.toPending())),
      openLatest(db.worldReader()),
    ]) {
      const [spawn] = dataAt(copy);
      expect(copy.externalAssets()[spawn.BotAI]).toEqual(botAI);
    }
    // the world itself doesn't need it while its chunk is left alone
    expect(
      written(db, () =>
        db.writePending('same', db.toPending(), { createdAt: 300 })
      )
    ).toEqual([]);
    db.close();
  });
});

describe('fields the game reads in its own way', () => {
  /** What the component of an older chunk holds in a copy, and upgraded. */
  const converted = (
    component: string,
    struct: string,
    schema: (schema: BrdbSchema) => void,
    values?: (data: any) => void
  ) => {
    const w = new World();
    w.addBrick({ position: [0, 0, 6], components: [{ type: component }] });
    const tree = w.toPendingFs();
    const fresh = dataAt(WorldReader.from(w.toBrz()))[0];
    const db = acrossUpdate(
      tree,
      NEAR,
      reencode(tree, NEAR, struct, schema, values)
    );
    const copy = WorldReader.from(writeBrzContainer(db.toPending()));
    const out = {
      fresh,
      toPending: dataAt(copy)[0],
      toLatest: dataAt(openLatest(db.worldReader()))[0],
    };
    db.close();
    return out;
  };

  test('a color from 0 to 255 becomes one from 0 to 1', () => {
    const struct = 'BCSComponentVertex_Expr_SplitColor';
    const { toPending, toLatest } = converted(
      'BrickComponentType_Expr_SplitColor',
      struct,
      s => {
        s.structs.set(
          'Color',
          new Map(['B', 'G', 'R', 'A'].map(c => [c, type('u8')]))
        );
        s.structs.get(struct)!.set('Input', type('Color'));
      },
      d => (d.Input = { R: 200, G: 100, B: 0, A: 255 })
    );
    expect(toPending.Input.R).toBeCloseTo(0.5776, 4);
    expect(toPending.Input.G).toBeCloseTo(0.1274, 4);
    expect(toPending.Input).toMatchObject({ B: 0, A: 1 });
    expect(toLatest).toEqual(toPending);
  });

  test('a whole number that became a fraction starts over', () => {
    const struct = 'BCSComponentVertex_Expr_MakeColor';
    // the second is past what a fraction can hold exactly
    for (const [whole, R] of [
      ['i32', 200],
      ['i64', { $bigint: '9007199254740993' }],
    ] as const) {
      const { fresh, toPending, toLatest } = converted(
        'BrickComponentType_Expr_MakeColor',
        struct,
        s => {
          for (const c of ['R', 'G', 'B', 'A'])
            s.structs.get(struct)!.set(c, type(whole));
        },
        d => Object.assign(d, { R, G: 100, B: 7, A: 255 })
      );
      expect(toPending).toEqual(fresh);
      expect(toLatest).toEqual(fresh);
    }
  });

  test('a wheel engine keeps driving as it did', () => {
    const struct = 'BrickComponentData_WheelEngine_V2';
    const had = {
      MassDistribution: 1,
      LiftMultiplier: 1,
      VerticalLiftMultiplier: 1,
      ThrustMultiplier: 1,
    };
    const { fresh, toPending, toLatest } = converted(
      'Component_Internal_WheelEngine',
      struct,
      s => {
        for (const field of ['MigrationVersion', ...Object.keys(had)])
          s.structs.get(struct)!.delete(field);
      }
    );
    expect(fresh).not.toMatchObject(had);
    expect(toPending).toMatchObject(had);
    expect(toLatest).toMatchObject(had);
  });
});

describe('upgrading a world that was saved across an update', () => {
  test('converts older chunks when the newest schema is current', () => {
    // no step recognizes the older schema: it only has other fields
    const tree = world().toPendingFs();
    const older = reencode(tree, NEAR, LIGHT, withLoss, d => (d.Gone = 7));
    const db = acrossUpdate(tree, NEAR, older);
    expect(needsMigration(db.worldReader())).toBe(false);
    const latest = openLatest(db.worldReader());
    expect(dataAt(latest)[0]).toMatchObject({ Brightness: 40, Radius: 70 });
    expect(dataAt(latest)[0]).not.toHaveProperty('Gone');
    // the rest is as it was
    const copy = toLatest(db.worldReader());
    for (const path of [FAR, SCHEMA, `${GLOBALS}.mps`])
      expect(contentAt(copy, path), path).toEqual(contentAt(tree, path));
    db.close();
  });

  test('is done after it was written back', () => {
    // the update changed only a struct that the chunk doesn't use, so only the
    // date of its row tells which schema it goes with
    const SPAWN = 'BrickComponentData_BotSpawn';
    const w = world();
    w.addBrick({
      position: [4100, 0, 6],
      components: [{ type: 'Component_BotSpawn' }],
    });
    const tree = w.toPendingFs();
    const older = reencode(
      tree,
      NEAR,
      LIGHT,
      s => void s.structs.get(SPAWN)!.delete('BotAI')
    );
    expect(older.chunk).toEqual(contentAt(tree, NEAR));
    const db = acrossUpdate(tree, NEAR, older);
    expect(needsMigration(db.worldReader())).toBe(true);
    const before = dataAt(db.worldReader());
    db.writePending('up', toLatest(db.worldReader()), { createdAt: 300 });
    expect(needsMigration(db.worldReader())).toBe(false);
    expect(dataAt(db.worldReader())).toEqual(before);
    expect(db.findFileByPath(NEAR)!.createdAt).toBe(300);
    // files that read the same with the newest schema keep their rows
    expect(db.findFileByPath(FAR)!.createdAt).toBe(200);
    db.close();
  });

  test('ignores the files of chunks without components', () => {
    const tree = world().toPendingFs();
    const older = reencode(tree, NEAR, LIGHT, s => void s.setFormat('EA3'));
    const stale = `${BRICKS}/Grids/1/Components/5_5_5.mps`;
    const db = acrossUpdate(tree, stale, older);
    expect(db.findFileByPath(stale)).not.toBeNull();
    expect(needsMigration(db.worldReader())).toBe(false);
    const latest = toLatest(db.worldReader());
    expect(() => contentAt(latest, stale)).toThrow();
    db.writePending('up', latest, { createdAt: 300 });
    expect(db.findFileByPath(stale)).toBeNull();
    db.close();
  });

  test('reads the chunk indexes only of grids it has to', () => {
    const w = world();
    for (let i = 0; i < 20; i++)
      w.addBrick(
        light(0),
        w.addBrickGrid({ location: { X: i * 100, Y: 0, Z: 0 } })
      );
    const tree = w.toPendingFs();
    const older = reencode(tree, NEAR, LIGHT, s => void s.setFormat('EA3'));
    const db = acrossUpdate(tree, NEAR, older);
    const reader = db.worldReader();
    const index = vi.spyOn(reader, 'brickChunkIndex');
    expect(needsMigration(reader)).toBe(true);
    expect(index).toHaveBeenCalledTimes(1);
    const { fs } = reader;
    const walked: WorldFs = {
      readBlob: id => fs.readBlob(id),
      findFileByPath: path => fs.findFileByPath(path),
      findFileByPathAtRevision: (path, date) =>
        fs.findFileByPathAtRevision(path, date),
      childFolders: path => fs.childFolders(path),
      childFiles: path => fs.childFiles(path),
    };
    const sorted = (files: { path: string }[]) =>
      files.sort((a, b) => (a.path < b.path ? -1 : 1));
    for (const [path, date, count] of [
      ['World/0', 200, 1],
      ['World/0/Bricks/Grids', Infinity, undefined],
      ['', 1000, undefined],
      ['Nowhere', 1000, 0],
    ] as const) {
      const files = sorted(filesBefore(fs, path, date));
      if (path !== '')
        expect(files).toEqual(sorted(filesBefore(walked, path, date)));
      if (count !== undefined) expect(files).toHaveLength(count);
    }
    expect(reader.gridIds()).toHaveLength(21);
    expect(new WorldReader(walked).gridIds()).toEqual(reader.gridIds());
    db.close();
  });

  describe('keeps the rows of bricks in a chunk without components', () => {
    const NO_COMPONENTS = {
      ComponentTypeCounters: [],
      ComponentBrickIndices: [],
      ComponentTypeVersions: [],
    };
    const rows: Record<string, Record<string, unknown>> = {
      joint: {
        JointBrickIndices: [0],
        JointEntityReferences: [1],
        JointInitialRelativeOffsets: [{ X: 1, Y: 2, Z: 3 }],
        JointInitialRelativeRotations: [{ X: 0, Y: 0, Z: 0, W: 1 }],
      },
      microchip: {
        MicrochipBrickIndices: [0],
        MicrochipBrickGridReferences: [2],
      },
      'wire label': {
        WirePortLabelBrickIndices: [0],
        WirePortLabelComponentTypeIndices: [0],
        WirePortLabelPortIndices: [0],
        WirePortLabels: ['a'],
        WirePortLabelColors: [{ R: 1, G: 2, B: 3, A: 4 }],
      },
      none: {},
    };
    /** The near chunk has no components, but the file `soa` describes. The
     * far one has a bot spawn, whose struct an older schema gives away. */
    const setup = (soa: Record<string, unknown>) => {
      const w = new World();
      w.addBrick({ position: [0, 0, 6] });
      w.addBrick({
        position: [4096, 0, 6],
        components: [{ type: 'Component_BotSpawn' }],
      });
      const tree = w.toPendingFs();
      const newest = schemaIn(tree);
      const encode = (schema: BrdbSchema) =>
        schema.encode(
          SOA,
          schema.fillStruct(SOA, { ...NO_COMPONENTS, ...soa } as any)
        );
      const SPAWN = 'BrickComponentData_BotSpawn';
      const older = reencode(
        tree,
        FAR,
        SPAWN,
        s => void s.structs.get(SPAWN)!.delete('BotAI')
      );
      const old = BrdbSchema.fromBinary(older.schema);
      return { tree, older, near: encode(newest), oldNear: encode(old) };
    };
    const check = (db: Brdb, name: string) => {
      const expected = db.worldReader().componentChunk(1, at).soa;
      expect(expected).toMatchObject(rows[name]);
      const latest = toLatest(db.worldReader());
      const reader = WorldReader.from(writeBrzContainer(latest));
      expect(needsMigration(reader)).toBe(false);
      expect(reader.componentChunk(1, far).components).toHaveLength(1);
      if (name === 'none') expect(() => contentAt(latest, NEAR)).toThrow();
      else expect(reader.componentChunk(1, at).soa).toMatchObject(rows[name]);
      db.close();
    };

    for (const name of Object.keys(rows)) {
      test(`${name}, in a world from an older version`, () => {
        const { tree, older, oldNear } = setup(rows[name]);
        setPendingNode(tree, SCHEMA, file(older.schema));
        setPendingNode(tree, FAR, file(older.chunk));
        setPendingNode(tree, NEAR, file(oldNear));
        const db = Brdb.init(new Database(':memory:'), 50);
        db.writePending('old', tree, { createdAt: 100 });
        expect(db.worldReader().brickChunkIndex(1)[0].numComponents).toBe(0);
        expect(needsMigration(db.worldReader())).toBe(true);
        check(db, name);
      });

      test(`${name}, in a chunk from before an update`, () => {
        const { tree, older, oldNear } = setup(rows[name]);
        const db = acrossUpdate(tree, NEAR, {
          schema: older.schema,
          chunk: oldNear,
        });
        expect(needsMigration(db.worldReader())).toBe(name !== 'none');
        check(db, name);
      });
    }

    test('but not of files that no chunk index lists', () => {
      const { tree, older, oldNear } = setup(rows['wire label']);
      const grids = `${BRICKS}/Grids`;
      const extra = [
        `${grids}/1/Components/-1_-1_0.mps`,
        `${grids}/9/Components/0_0_0.mps`,
      ];
      setPendingNode(tree, SCHEMA, file(older.schema));
      setPendingNode(tree, FAR, file(older.chunk));
      setPendingNode(tree, NEAR, file(oldNear));
      for (const path of extra) setPendingNode(tree, path, file(older.chunk));
      const latest = toLatest(WorldReader.from(writeBrzContainer(tree)));
      for (const path of extra) expect(() => contentAt(latest, path)).toThrow();
      const reader = WorldReader.from(writeBrzContainer(latest));
      expect(reader.componentChunk(1, far).components).toHaveLength(1);
      expect(reader.componentChunk(1, at).soa.WirePortLabels).toEqual(['a']);
    });

    test('but not of a file that can not be decoded', () => {
      for (const bytes of [new Uint8Array([1, 2, 3, 4]), new Uint8Array(0)]) {
        const { tree, older } = setup({});
        setPendingNode(tree, SCHEMA, file(older.schema));
        setPendingNode(tree, FAR, file(older.chunk));
        setPendingNode(tree, NEAR, file(bytes));
        const old = WorldReader.from(writeBrzContainer(tree));
        expect(needsMigration(old)).toBe(true);
        const latest = toLatest(old);
        expect(() => contentAt(latest, NEAR)).toThrow();
        const reader = WorldReader.from(writeBrzContainer(latest));
        expect(reader.componentChunk(1, far).components).toHaveLength(1);

        const mixed = setup({});
        const db = acrossUpdate(mixed.tree, NEAR, {
          schema: mixed.older.schema,
          chunk: bytes,
        });
        expect(needsMigration(db.worldReader())).toBe(false);
        expect(() => contentAt(toLatest(db.worldReader()), NEAR)).toThrow();
        db.close();
      }
    });

    test('joints that addJoint made', () => {
      const w = new World();
      const slider = w.addBrick({ position: [0, 0, 6] });
      const grid = w.addBrickGrid({ location: { X: 40, Y: 0, Z: 20 } });
      w.addBrick({ position: [0, 0, 3] }, grid);
      w.addJoint(slider, grid, {});
      const tree = w.toPendingFs();
      const reader = () => WorldReader.from(writeBrzContainer(tree));
      expect(reader().brickChunkIndex(1)[0].numComponents).toBe(0);
      setPendingNode(tree, SCHEMA, file(schemaIn(tree).toBinary('EA3')));
      expect(needsMigration(reader())).toBe(true);
      const joints = (r: WorldReader) =>
        r.componentChunk(1, at).soa.JointBrickIndices;
      expect(joints(openLatest(reader()))).toEqual([0]);
    });
  });

  test('tells which settings the game has no place for', () => {
    const NOT = 'BrickComponentType_Expr_LogicalNOT';
    const w = new World();
    for (const x of [0, 10, 20])
      w.addBrick({
        position: [x, 0, 6],
        components: [{ type: NOT, data: { bInput: x > 0 } }],
      });
    const tree = w.toPendingFs();
    const globals = schemaIn(tree, `${GLOBALS}.schema`);
    const data = globals.decode(
      contentAt(tree, `${GLOBALS}.mps`),
      'BRSavedGlobalDataSoA'
    ) as any;
    const i = data.ComponentTypeNames.indexOf(NOT);
    const component = 'BrickComponentType_Expr_NoLongerThere';
    data.ComponentTypeNames[i] = component;
    const struct = (data.ComponentDataStructNames[i] = 'CompData_Gone');
    setPendingNode(
      tree,
      `${GLOBALS}.mps`,
      file(globals.encode('BRSavedGlobalDataSoA', data))
    );
    const schema = schemaIn(tree);
    schema.structs.set(
      struct,
      schema.structs.get('BCSComponentVertex_Expr_Bool_Bool')!
    );
    setPendingNode(tree, SCHEMA, file(schema.toBinary('EA3')));
    const reader = () => WorldReader.from(writeBrzContainer(tree));
    const lost: MigrationLoss[] = [];
    const latest = openLatest(reader(), { onLoss: l => lost.push(l) });
    // the one with only zeros loses nothing
    expect(lost).toEqual([{ component, struct, count: 2 }]);
    expect(latest.componentChunk(1, at).components).toHaveLength(3);
    expect(() => openLatest(reader())).not.toThrow();
  });
});

test('a .brz lists the entries of each folder in order', () => {
  const brz = BrzReader.from(
    writeBrzContainer([
      [
        'a',
        folder([
          ['y', file(new Uint8Array(1))],
          ['b', folder([])],
        ]),
      ],
      ['c', folder([['x', file(new Uint8Array(1))]])],
      ['z', file(new Uint8Array(1))],
    ])
  );
  expect(brz.childFolders('')).toEqual(['a', 'c']);
  expect(brz.childFolders('a')).toEqual(['b']);
  expect(brz.childFiles('')).toEqual(['z']);
  expect(brz.childFiles('a')).toEqual(['y']);
  expect(brz.childFiles('a/b')).toEqual([]);
  expect(brz.childFiles('nowhere')).toEqual([]);
});

describe('wire values from before the schemas named their types', () => {
  /** A world whose one light holds `bytes`: a wire value, then an integer. */
  const withData = (...bytes: number[]) => {
    const w = new World();
    w.addBrick(light(0));
    const tree = w.toPendingFs();
    const newest = schemaIn(tree);
    const structs = new Map(
      [...newest.structs].filter(
        ([, props]) => !JSON.stringify([...props]).includes('dynamic_')
      )
    );
    structs.set(
      LIGHT,
      new Map([
        ['Wire', type('wire_graph_variant')],
        ['After', type('i64')],
      ])
    );
    const old = new BrdbSchema(newest.enums, new Map(), structs);
    const soa = newest.readValue(new ByteReader(contentAt(tree, NEAR)), SOA);
    const out = new ByteWriter();
    old.writeValue(out, SOA, soa);
    for (const byte of bytes) out.u8(byte);
    setPendingNode(tree, SCHEMA, file(old.toBinary()));
    setPendingNode(tree, NEAR, file(out.toBytes()));
    const reader = WorldReader.from(writeBrzContainer(tree));
    expect(reader.schema(SCHEMA).format()).toBe('EA3');
    return dataAt(reader)[0];
  };

  test.each([
    ['an object with its asset index', [3, 5, 7], 'weak_object', 5],
    ['an object without one', [3, 7], 'weak_object', null],
    ['a bool', [2, 0xc3, 7], 'bool', true],
    ['a bool stored as an integer', [2, 1, 7], 'bool', true],
    ['a bool stored as a zero', [2, 0, 7], 'bool', false],
    ['a value that was never set', [5, 7], 'weak_object', null],
  ])('%s', (_name, bytes, $variant, value) => {
    expect(withData(...bytes)).toEqual({
      Wire: { $variant, value },
      After: 7,
    });
  });
});
