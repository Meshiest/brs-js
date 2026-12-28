import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { Brdb } from '../../src/brdb/brdb';
import {
  PendingEntry,
  PendingNode,
  setPendingNode,
} from '../../src/brdb/pending';
import {
  defaultTerrainSettings,
  EnvironmentPreset,
  formatNumber,
  formatUeJson,
  parsePreset,
  PresetValue,
  terrainSettingsToValue,
} from '../../src/brdb/preset';
import {
  BitWriter,
  chunkFileName,
  compandValue,
  cubeMorton,
  expandValue,
  isValidVoxelExtra,
  RemovedFoliage,
  sampleFromDistance,
  Terrain,
  TerrainChunk,
  TerrainChunkIndex,
  TerrainVoxels,
  unpackCubePos,
  voxelChunk,
  voxelCube,
  voxelLocal,
  VoxelSample,
} from '../../src/brdb/terrain';
import { World } from '../../src/brdb/world';

Brdb.engineLoader = async () => Database;

const sample = (
  value: number,
  channels: [number, number, number]
): VoxelSample => ({ value, channels });

/** Encode, decode and encode again; the decoded voxels and both encodings
 * must match. */
function roundTrip(voxels: TerrainVoxels, hasExtra: boolean) {
  const first = voxels.encode(hasExtra);
  const decoded = TerrainVoxels.decode(first.data, first.numBits, hasExtra);
  expect(decoded).toEqual(voxels);
  expect(decoded.encode(hasExtra)).toEqual(first);
  return first;
}

const fileOf = (node: PendingNode | undefined): Uint8Array => {
  if (node?.type !== 'file') throw new Error('expected a file');
  return node.content;
};

const childOf = (node: PendingNode, name: string) => {
  if (node.type !== 'folder') throw new Error('expected a folder');
  return node.children.find(([n]) => n === name)?.[1];
};

/** Write terrain to its folder and read it back. */
function readBack(terrain: Terrain): Terrain {
  const dir = terrain.toPending();
  const chunks = childOf(dir, 'Chunks');
  return Terrain.fromFiles(
    fileOf(childOf(dir, 'ChunkIndex.bin')),
    coord => fileOf(chunks && childOf(chunks, chunkFileName(coord))),
    fileOf(childOf(dir, 'Foliage.bin'))
  );
}

describe('terrain values and coordinates', () => {
  test('compand inverts expand for every code', () => {
    for (let code = -0x880; code <= 0x880; code++)
      expect(compandValue(expandValue(code))).toBe(code);
    expect(expandValue(256)).toBe(256);
    expect(expandValue(257)).toBe(258);
    expect(expandValue(0x880)).toBe(1 << 23);
    expect(compandValue(Number.MAX_SAFE_INTEGER)).toBe(0x880);
    expect(compandValue(-300)).toBe(-278);
  });

  test('voxel coordinates split into chunk, cube and local', () => {
    const v = { x: -1, y: 512 + 33, z: 1023 };
    expect(voxelChunk(v)).toEqual({ x: -1, y: 1, z: 1 });
    expect(voxelCube(v)).toEqual({ x: 15, y: 1, z: 15 });
    expect(voxelLocal(v)).toEqual([31, 1, 31]);
    expect(cubeMorton({ x: 1, y: 0, z: 0 })).toBe(1);
    expect(cubeMorton({ x: 0, y: 1, z: 0 })).toBe(2);
    expect(cubeMorton({ x: 0, y: 0, z: 1 })).toBe(4);
    expect(cubeMorton({ x: 2, y: 0, z: 0 })).toBe(8);
    expect(unpackCubePos(0x0abc)).toEqual({ x: 10, y: 11, z: 12 });
    expect(() => unpackCubePos(0x1000)).toThrow(/outside a chunk/);
    // Non-integer or out-of-range coordinates would alias another voxel.
    for (const bad of [
      { x: 0.5, y: 0, z: 3 },
      { x: 0, y: NaN, z: 0 },
      { x: 0, y: 0, z: 2 ** 31 },
    ]) {
      expect(() => voxelChunk(bad)).toThrow(/not an integer coordinate/);
      expect(() => voxelLocal(bad)).toThrow(/not an integer coordinate/);
      expect(() =>
        new Terrain().setVoxel(bad, { value: 1, channels: [0, 0, 0] })
      ).toThrow(/not an integer coordinate/);
    }
    expect(() => new Terrain().addChunk({ x: 1.5, y: 0, z: 0 })).toThrow(
      /not an integer coordinate/
    );
  });
});

describe('terrain cube codec', () => {
  test('decodes a hand-written stream', () => {
    const w = new BitWriter();
    // Column 0: mode 3 with only voxel 5 stored, predictor 0, k 3 (the
    // cheapest for one code of 20), all channel flags set; the value 10
    // codes as zigzag(10) = 20.
    w.bits(3, 2);
    w.bits(1 << 5, 32);
    w.bits(0, 2);
    w.bits(3, 2);
    w.bits(0b111, 3);
    w.expGolomb(20, 3);
    // Column 1: mode 2 copies column 0's mask; predictor 0, k 1, channel a
    // coded. The neighbor's voxel predicts 10, so -3 codes as 5, and
    // channel a (predicted 63 from the neighbor) codes 60 as delta -3 = 5.
    w.bits(2, 2);
    w.bits(0, 2);
    w.bits(1, 2);
    w.bits(0b110, 3);
    w.expGolomb(5, 1);
    w.expGolomb(5, 0);
    for (let e = 2; e < 1024; e++) w.bits(0, 2);
    const { data, numBits } = w.finish();
    const voxels = TerrainVoxels.decode(data, numBits, false);
    expect(voxels.numSamples()).toBe(2);
    expect(voxels.sample(0, 0, 5)).toEqual(sample(10, [63, 0, 0]));
    expect(voxels.sample(0, 1, 5)).toEqual(sample(7, [60, 0, 0]));
    expect(voxels.sample(0, 1, 4)).toBeNull();
    // The encoder makes the same choices.
    expect(voxels.encode(false)).toEqual({ data, numBits });
  });

  test('a cube with each column mode round trips', () => {
    const v = new TerrainVoxels();
    // Column (0, 0) stays empty: mode 0. Column (0, 1) is full: mode 1.
    for (let z = 0; z < 32; z++)
      v.setSample(0, 1, z, sample(z * 32 - 500, [0, 0, 0]));
    // Columns (0, 2) and (0, 3) share a sparse mask: mode 3, then mode 2.
    for (let y = 2; y < 4; y++)
      for (const z of [3, 4, 5, 9])
        v.setSample(0, y, z, sample(-z * 40 + y, [z, 1, 2]));
    // Column (1, 0) wraps to neighbor (0, 0); large values use companding.
    for (let z = 0; z < 20; z++)
      v.setSample(1, 0, z, sample(0x880 - z * 100, [63, 0, z]));
    const { data } = roundTrip(v, false);
    // First column mode 0, second mode 1 (2 bits each, LSB first).
    expect(data[0] & 0b1111).toBe(0b0100);
    roundTrip(v, true);
    expect(v.columnMask(0, 2)).toBe(v.columnMask(0, 3));
    expect(v.numSamples()).toBe(32 + 8 + 20);
  });

  test('the extra layer round trips', () => {
    const v = new TerrainVoxels();
    for (let z = 0; z < 10; z++)
      v.setExtra(4, 4, z, { mask: 0x100, a: 0, b: 0, c: 0 });
    v.setExtra(4, 4, 20, { mask: 0x1ff, a: 0, b: 0x5c, c: 0x80 });
    v.setExtra(31, 31, 31, { mask: 0x200, a: 3, b: 0, c: 0 });
    const withExtra = roundTrip(v, true);
    expect(v.isEmpty()).toBe(false);
    expect(v.numSamples()).toBe(0);
    const without = new TerrainVoxels().encode(false);
    expect(without.numBits).toBe(2048);
    expect(without.data.every(b => b === 0)).toBe(true);
    expect(withExtra.data.length).toBeGreaterThan(without.data.length);
  });

  test('rejects values the game rejects', () => {
    const v = new TerrainVoxels();
    for (const bad of [
      { mask: 0x200, a: 0, b: 0, c: 0 },
      { mask: 0, a: 1, b: 0, c: 0 },
      { mask: 0x001, a: 0, b: 0x08, c: 0 },
      { mask: 0x010, a: 0, b: 0, c: 0x04 },
      { mask: 0x400, a: 0, b: 0, c: 0 },
    ])
      expect(() => v.setExtra(0, 0, 0, bad)).toThrow(/invalid terrain extra/);
    expect(isValidVoxelExtra({ mask: 0x001, a: 0, b: 0x07, c: 0 })).toBe(true);
    expect(isValidVoxelExtra({ mask: 0x180, a: 0, b: 0, c: 0xb0 })).toBe(true);
    expect(() => v.setSample(0, 0, 0, sample(0x881, [0, 0, 0]))).toThrow(
      /outside -2176/
    );
    expect(() => v.setSample(0, 0, 0, sample(0, [64, 0, 0]))).toThrow(
      /outside 0..=63/
    );
    for (const [x, y, z] of [
      [32, 0, 0],
      [0, 0, 33],
      [0.5, 0, 0],
      [-1, 0, 0],
    ]) {
      expect(() => v.setSample(x, y, z, sample(1, [0, 0, 0]))).toThrow(
        /outside a cube/
      );
      expect(() => v.sample(x, y, z)).toThrow(/outside a cube/);
      expect(() => v.extra(x, y, z)).toThrow(/outside a cube/);
    }
  });
});

describe('terrain files', () => {
  test('the chunk index round trips and checks versions', () => {
    const index = new TerrainChunkIndex(6, [
      { x: -1, y: -1, z: 0 },
      { x: 0, y: 1, z: 0 },
    ]);
    const bytes = index.toBytes();
    expect(bytes.length).toBe(36);
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('BRTI');
    expect(TerrainChunkIndex.fromBytes(bytes)).toEqual(index);
    expect([...new TerrainChunkIndex().toBytes()]).toEqual([
      0x42, 0x52, 0x54, 0x49, 6, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const withVersion = (v: number) => {
      const b = bytes.slice();
      new DataView(b.buffer).setUint32(4, v, true);
      return () => TerrainChunkIndex.fromBytes(b);
    };
    expect(withVersion(5)().version).toBe(5);
    for (let v = 1; v <= 4; v++)
      expect(withVersion(v)).toThrow(/too old to read/);
    for (const v of [0, 7, 100])
      expect(withVersion(v)).toThrow(/unknown version/);
    expect(() => TerrainChunkIndex.fromBytes(bytes.slice(0, 30))).toThrow(
      /ends early/
    );
  });

  test('chunks check versions and keep v5 free of the extra layer', () => {
    const chunk = new TerrainChunk();
    chunk
      .addCube({ x: 1, y: 2, z: 3 })
      .voxelsMut()
      .setSample(0, 0, 0, sample(1, [0, 0, 0]));
    const bytes = chunk.toBytes();
    for (const v of [4, 7]) {
      const b = bytes.slice();
      new DataView(b.buffer).setUint32(4, v, true);
      expect(() => TerrainChunk.fromBytes(b)).toThrow(/unknown version/);
    }
    const v5 = TerrainChunk.fromBytes(bytes);
    v5.version = 5;
    const back = TerrainChunk.fromBytes(v5.toBytes());
    expect(back.version).toBe(5);
    expect(back.cube({ x: 1, y: 2, z: 3 })!.voxels().sample(0, 0, 0)).toEqual(
      sample(1, [0, 0, 0])
    );
    v5.cube({ x: 1, y: 2, z: 3 })!
      .voxelsMut()
      .setExtra(0, 0, 0, { mask: 0x100, a: 0, b: 0, c: 0 });
    expect(() => v5.toBytes()).toThrow(/no extra layer/);
  });

  test('chunks write cubes in Morton order', () => {
    const chunk = new TerrainChunk();
    for (const [x, y, z] of [
      [1, 0, 0],
      [0, 0, 1],
      [0, 1, 0],
      [0, 0, 0],
    ])
      chunk.addCube({ x, y, z });
    expect(() => chunk.addCube({ x: 16, y: 0, z: 0 })).toThrow(/outside/);
    expect(chunk.cubes().map(c => [c.pos.x, c.pos.y, c.pos.z])).toEqual([
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]);
    const bytes = chunk.toBytes();
    expect(TerrainChunk.fromBytes(bytes).toBytes()).toEqual(bytes);
  });

  test('removed foliage round trips', () => {
    const foliage = new RemovedFoliage(0x26cb24fd);
    expect(foliage.remove(0, 0, 9)).toBe(true);
    expect(foliage.remove(0, 0, 4)).toBe(true);
    expect(foliage.remove(0, 0, 4)).toBe(false);
    expect(foliage.remove(-1, 0, 0)).toBe(true);
    expect(foliage.remove(5, -1, 7)).toBe(true);
    expect(foliage.cells.map(c => [c.x, c.y])).toEqual([
      [5, -1],
      [-1, 0],
      [0, 0],
    ]);
    expect(foliage.cells[2].removed).toEqual([4, 9]);
    expect(foliage.isRemoved(0, 0, 9)).toBe(true);
    const bytes = foliage.toBytes();
    expect(bytes.length).toBe(16 + 3 * 12 + 4 * 2);
    expect(RemovedFoliage.fromBytes(bytes)).toEqual(foliage);
    expect(foliage.restore(-1, 0, 0)).toBe(true);
    expect(foliage.restore(-1, 0, 0)).toBe(false);
    expect(foliage.cells.length).toBe(2);
    const bad = bytes.slice();
    bad[4] = 2;
    expect(() => RemovedFoliage.fromBytes(bad)).toThrow(/unknown version 2/);
    const tooMany = new RemovedFoliage(0, [
      {
        x: 0,
        y: 0,
        removed: new Array(RemovedFoliage.MAX_PER_CELL + 1).fill(0),
      },
    ]);
    expect(() => tooMany.toBytes()).toThrow(/more than 4096/);
  });
});

describe('terrain editing', () => {
  test('voxel edits round trip through files', () => {
    const terrain = new Terrain();
    const a = { x: -5, y: 700, z: 40 };
    const b = { x: 10, y: -10, z: -600 };
    terrain.setVoxel(a, sample(-64, [0, 0, 0]));
    terrain.setVoxel(b, sample(100, [63, 1, 2]));
    terrain.setExtra(b, { mask: 0x100, a: 0, b: 0, c: 0 });
    terrain.setVoxel({ x: 5000, y: 0, z: 0 }, null);
    const index = terrain.chunkIndex();
    // Ascending (z, y, x).
    expect(index.chunks).toEqual([
      { x: 0, y: -1, z: -2 },
      { x: -1, y: 1, z: 0 },
    ]);

    const back = readBack(terrain);
    expect(back.chunkIndex()).toEqual(index);
    expect(back.voxel(a)).toEqual(sample(-64, [0, 0, 0]));
    expect(back.voxel(b)).toEqual(sample(100, [63, 1, 2]));
    expect(back.extra(b).mask).toBe(0x100);
    expect(back.voxel({ x: -5, y: 700, z: 41 })).toBeNull();
    const unedited = back.chunk(voxelChunk(b))!.cube(voxelCube(b))!;
    expect(unedited.isModified()).toBe(false);

    back.setVoxel(a, null);
    expect(back.voxel(a)).toBeNull();
    const cube = back.chunk(voxelChunk(a))!.cube(voxelCube(a))!;
    expect(cube.isModified()).toBe(true);
    expect(cube.voxels().isEmpty()).toBe(true);
    back.chunk(voxelChunk(a))!.removeCube(voxelCube(a));
    expect(back.chunkIndex().chunks).toEqual([voxelChunk(b)]);
    back.removeChunk(voxelChunk(b));
    expect(back.chunkIndex().toBytes()).toEqual(
      new TerrainChunkIndex().toBytes()
    );
  });

  test('a ball of solid round trips', { timeout: 60_000 }, () => {
    const terrain = new Terrain();
    const c = { x: 30, y: 30, z: 30 };
    const r = 6;
    for (let x = -r - 2; x <= r + 2; x++)
      for (let y = -r - 2; y <= r + 2; y++)
        for (let z = -r - 2; z <= r + 2; z++) {
          const d = Math.hypot(x, y, z);
          if (d > r + 2) continue;
          terrain.setVoxel(
            { x: c.x + x, y: c.y + y, z: c.z + z },
            sampleFromDistance((d - r) * 32)
          );
        }
    expect(terrain.chunk(voxelChunk(c))!.numCubes()).toBe(8);
    const back = readBack(terrain);
    for (const { coord, chunk } of terrain.chunks())
      for (const cube of chunk.cubes())
        expect(back.chunk(coord)!.cube(cube.pos)!.voxels()).toEqual(
          cube.voxels()
        );
    expect(back.voxel(c)!.value).toBeLessThan(0);
  });

  test('the World builder writes terrain and its settings', async () => {
    const world = new World();
    const terrain = world.useVoxelTerrain({
      ...defaultTerrainSettings(),
      seed: 42,
    });
    terrain.setVoxel({ x: 1, y: 2, z: 3 }, sample(-5, [0, 0, 0]));
    const db = await Brdb.memory();
    db.save('terrain', world);
    const reader = db.worldReader();
    expect(reader.environment()).toEqual({ environment: 'VoxelTerrain' });
    expect(reader.environmentPreset()!.terrain()!.seed).toBe(42);
    expect(reader.terrain()!.voxel({ x: 1, y: 2, z: 3 })).toEqual(
      sample(-5, [0, 0, 0])
    );
    expect(reader.removedFoliage()!.cells).toEqual([]);
    expect(reader.terrainChunkIndex()!.chunks).toEqual([{ x: 0, y: 0, z: 0 }]);
    expect(reader.terrainChunk({ x: 0, y: 0, z: 0 }).numCubes()).toBe(1);

    // A plain world has neither.
    const plain = await Brdb.memory();
    plain.save('plain', new World());
    expect(plain.worldReader().terrain()).toBeNull();
    expect(plain.worldReader().environmentPreset()).toBeNull();
  });

  test('setPendingNode replaces a folder and adds missing ones', () => {
    const tree: PendingEntry[] = [];
    setPendingNode(tree, 'World/0/Terrain', new Terrain().toPending());
    const world0 = childOf(
      childOf({ type: 'folder', children: tree }, 'World')!,
      '0'
    )!;
    const dir = childOf(world0, 'Terrain')!;
    expect(dir.type === 'folder' && dir.children.map(([n]) => n)).toEqual([
      'ChunkIndex.bin',
      'Foliage.bin',
    ]);
    const t = new Terrain();
    t.setVoxel({ x: 0, y: 0, z: 0 }, sample(0, [0, 0, 0]));
    setPendingNode(tree, 'World/0/Terrain', t.toPending());
    const replaced = childOf(world0, 'Terrain')!;
    expect(replaced.type === 'folder' && replaced.children.length).toBe(3);
  });
});

describe('presets', () => {
  test('numbers print like printf %.17g', () => {
    for (const [v, s] of [
      [0, '0'],
      [7, '7'],
      [60, '60'],
      [-3, '-3'],
      [Math.fround(0.85), '0.85000002384185791'],
      [0.3, '0.29999999999999999'],
      [1e17, '1e+17'],
      [123456789, '123456789'],
      [1e-5, '1.0000000000000001e-05'],
    ] as const)
      expect(formatNumber(v)).toBe(s);
    for (const s of [
      '7.0000000960135367e-06',
      '0.0099999997764825821',
      '0.80695199966430664',
      '1.8000000636675395e-05',
    ])
      expect(formatNumber(Number(s))).toBe(s);
  });

  test('prints like the game', () => {
    const text =
      '{\r\n\t"a": "1",\r\n\t"data":\r\n\t{\r\n\t\t"n": null,\r\n\t\t"e":\r\n\t\t{\r\n\t\t},\r\n\t\t"list": [\r\n\t\t\t{\r\n\t\t\t\t"k": 0.5\r\n\t\t\t}\r\n\t\t],\r\n\t\t"empty": [],\r\n\t\t"b": true\r\n\t}\r\n}';
    expect(formatUeJson(parsePreset(text))).toBe(text);
    const arrays: PresetValue = { n: [1, false], s: ['x"\u0001'] };
    const printed = formatUeJson(arrays);
    expect(printed).toBe(
      '{\r\n\t"n": [ 1, false ],\r\n\t"s": [\r\n\t\t"x\\"\\u0001"\r\n\t]\r\n}'
    );
    expect(parsePreset(printed)).toEqual(arrays);
  });

  test('terrain settings round trip in place', () => {
    const settings = {
      ...defaultTerrainSettings(),
      seed: 42,
      foliage: [
        {
          prefab: 'Prefabs/Foliage/Pine/Pine_0.brz',
          kind: 'Pine',
          amount: Math.fround(0.6),
          rootDepth: 1,
          raiseTerrain: true,
        },
      ],
    };
    const preset = new EnvironmentPreset();
    preset.setTerrain(settings);
    const bytes = preset.toBytes();
    expect(EnvironmentPreset.fromBytes(bytes).terrain()).toEqual(settings);
    expect(new TextDecoder().decode(bytes)).toContain(
      '"Seed": 42,\r\n\t\t\t\t"GeneratorVersion": "Initial"'
    );

    const group = { ...terrainSettingsToValue(settings), Unknown: 1 };
    const other = new EnvironmentPreset();
    other.setGroup('terrain', group);
    other.setTerrain({ ...settings, seed: 7 });
    const keys = Object.keys(other.group('terrain') as object);
    expect(keys[0]).toBe('Seed');
    expect(keys[keys.length - 1]).toBe('Unknown');
    expect(other.terrain()!.seed).toBe(7);

    const wrong = new EnvironmentPreset();
    wrong.setGroup('terrain', { Seed: true });
    expect(() => wrong.terrain()).toThrow(/Seed has the wrong type/);
  });
});

// Ground truth: game-written terrain worlds in the gitignored
// test/fixtures/real/ dir; skipped when absent.
const realSave = (name: string) =>
  fileURLToPath(new URL(`../fixtures/real/${name}`, import.meta.url));

describe.each([
  ['terrain_unedited.brdb', 0, 0],
  ['terrain_edited.brdb', 5, 3_035_313],
])('game-written %s', (name, numChunks, numSamples) => {
  const path = realSave(name);
  test.skipIf(!existsSync(path))(
    'every terrain file and the preset re-encode byte-identical',
    async () => {
      const db = await Brdb.openReadonly(path);
      const reader = db.worldReader();
      expect(reader.environment().environment).toBe('VoxelTerrain');
      const envBytes = db.readFile('World/0/Environment.bp');
      const env = reader.environmentPreset()!;
      expect(env.toBytes()).toEqual(envBytes);
      const settings = env.terrain()!;
      expect(settings.foliage.length).toBeGreaterThan(0);
      env.setTerrain(settings);
      expect(env.toBytes()).toEqual(envBytes);

      const terrain = reader.terrain()!;
      const decoded = reader.terrain()!;
      decoded.decodeAll();
      expect(terrain.chunks().length).toBe(numChunks);
      let samples = 0;
      for (const { chunk } of decoded.chunks())
        for (const cube of chunk.cubes()) samples += cube.voxels().numSamples();
      expect(samples).toBe(numSamples);

      const files = db.childFiles('World/0/Terrain');
      expect(files.sort()).toEqual(['ChunkIndex.bin', 'Foliage.bin']);
      for (const t of [terrain, decoded]) {
        expect(t.chunkIndex().toBytes()).toEqual(
          db.readFile('World/0/Terrain/ChunkIndex.bin')
        );
        expect(t.removedFoliage.toBytes()).toEqual(
          db.readFile('World/0/Terrain/Foliage.bin')
        );
      }
      const chunkFiles = numChunks
        ? db.childFiles('World/0/Terrain/Chunks')
        : [];
      expect(chunkFiles.length).toBe(numChunks);
      for (const { coord, chunk } of terrain.chunks()) {
        const original = db.readFile(
          `World/0/Terrain/Chunks/${chunkFileName(coord)}`
        );
        expect(chunk.toBytes()).toEqual(original);
        expect(decoded.chunk(coord)!.toBytes()).toEqual(original);
      }
      db.close();
    },
    120_000
  );
});
