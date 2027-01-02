import { existsSync, readFileSync } from 'node:fs';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';
import { Brdb } from '../../src/brdb/brdb';
import { BrzReader } from '../../src/brdb/brz';
import { COMPONENTS } from '../../src/brdb/componentDb';
import { WorldReader } from '../../src/brdb/reader';
import { World } from '../../src/brdb/world';

const hasFixtures = existsSync(new URL('../fixtures/brdb/', import.meta.url));
const fixture = (name: string) =>
  new Uint8Array(
    readFileSync(new URL(`../fixtures/brdb/${name}`, import.meta.url))
  );

const CHIP_IN = COMPONENTS.MicrochipInput.NAME;
const CHIP_OUT = COMPONENTS.MicrochipOutput.NAME;
const TARGET = COMPONENTS.Target;

describe('World builder', () => {
  test('microchip prefab: linked inner grid, cross-grid wires, prefab meta', () => {
    const w = new World();
    const { grid } = w.addMicrochip({ position: [0, 0, 2] });
    const input = w.addBrick(
      {
        asset: 'B_1x1_Gate_MicrochipInput',
        position: [0, 0, 2],
        components: [{ type: CHIP_IN, data: { PortLabel: 'In' } }],
      },
      grid
    );
    const output = w.addBrick(
      {
        asset: 'B_1x1_Gate_MicrochipOutput',
        position: [20, 0, 2],
        components: [{ type: CHIP_OUT, data: { PortLabel: 'Out' } }],
      },
      grid
    );
    w.addWire(
      { brick: input, component_type: CHIP_IN, port: 'RER_Output' },
      { brick: output, component_type: CHIP_OUT, port: 'RER_Input' }
    );
    // a main-grid component wired INTO the chip (remote source row)
    const sensor = w.addBrick({
      position: [20, 0, 6],
      components: [{ type: TARGET.NAME }],
    });
    w.addWire(
      {
        brick: sensor,
        component_type: TARGET.NAME,
        port: TARGET.PORTS.bJustHit,
      },
      { brick: input, component_type: CHIP_IN, port: 'RER_Input' }
    );
    w.makePrefab({ isMicrochipPrefab: true });
    const bytes = w.toBrz();

    const reader = WorldReader.from(bytes);
    expect(reader.gridIds()).toEqual([1, 2]);

    // the inner grid entity, linked from the shell brick's chunk
    const [entity] = [...reader.entities()];
    expect(entity.typeName).toBe('Entity_MicrochipDynamicBrickGrid');
    expect(entity.className).toBe('BP_MicrochipBrickGridDynamicActor_C');
    expect(entity.persistentIndex).toBe(2);
    expect(entity.location).toEqual({ X: 0, Y: 0, Z: 40 });
    expect(entity.data).toMatchObject({
      bCollapsed: true,
      PlaneCenter: { X: 0, Y: 0, Z: 0 },
      PlaneExtent: { X: 14, Y: 14, Z: 2 },
    });

    const { soa, components } = reader.componentChunk(1, { x: 0, y: 0, z: 0 });
    expect(components.map(c => c.typeName)).toEqual([
      'Component_Internal_Microchip',
      'Component_Target',
    ]);
    expect(soa.MicrochipBrickIndices).toEqual([0]);
    expect(soa.MicrochipBrickGridReferences).toEqual([2]);

    // chip contents read back at the positions they were added at
    expect([...reader.bricks(2)].map(b => b.position)).toEqual([
      [0, 0, 2],
      [20, 0, 2],
    ]);

    // both wires land in the inner grid; the sensor wire is remote (grid 1)
    const wires = reader.wireChunk(2, { x: -1, y: -1, z: -1 });
    expect(wires.local).toEqual([
      {
        source: { brickIndex: 0, componentType: CHIP_IN, port: 'RER_Output' },
        target: { brickIndex: 1, componentType: CHIP_OUT, port: 'RER_Input' },
      },
    ]);
    expect(wires.remote).toEqual([
      {
        source: {
          gridId: 1,
          chunk: { x: 0, y: 0, z: 0 },
          brickIndex: 1,
          componentType: TARGET.NAME,
          port: TARGET.PORTS.bJustHit,
        },
        target: { brickIndex: 0, componentType: CHIP_IN, port: 'RER_Input' },
      },
    ]);

    // prefab meta replaces world.json
    const bz = BrzReader.from(bytes);
    expect(bz.listPaths()).toContain('prefab.json');
    expect(bz.listPaths()).not.toContain('world.json');
    const utf8 = new TextDecoder();
    const bundle = JSON.parse(utf8.decode(bz.readFile('bundle.json')));
    expect(bundle.type).toBe('Prefab');
    const prefab = JSON.parse(utf8.decode(bz.readFile('prefab.json')));
    expect(prefab.bIsMicrochipPrefab).toBe(true);
    // main-grid bounds: shell (5,5,2 half) at [0,0,2] + sensor default
    // brick (5,5,6) at [20,0,6]
    expect(prefab.pivots.boundsPivot).toEqual({
      center: { x: 10, y: 0, z: 6 },
      halfExtent: { x: 15, y: 5, z: 6 },
    });
    expect(prefab.bIsPhysicsGrid).toBe(false);
  });

  test.skipIf(!hasFixtures)(
    'entities: World output matches the oracle fixture semantically',
    () => {
      // Mirror of the crate's entities_world() fixture: two
      // main-grid bricks plus a frozen dynamic sub-grid holding one brick.
      const w = new World();
      w.addBrick({ position: [0, 0, 6], color: [200, 50, 50] });
      w.addBrick({ position: [20, 0, 6], color: [50, 200, 50] });
      const grid = w.addBrickGrid({
        frozen: true,
        location: { X: 0, Y: 0, Z: 40 },
      });
      w.addBrick({ position: [0, 0, 3], color: [0, 255, 0] }, grid);

      const mine = WorldReader.from(w.toBrz());
      const oracle = WorldReader.from(fixture('entities_raw.brz'));
      expect(mine.gridIds()).toEqual(oracle.gridIds());
      expect(mine.entityChunkIndex()).toEqual(oracle.entityChunkIndex());
      expect([...mine.entities()]).toEqual([...oracle.entities()]);
      for (const g of [1, 2])
        expect([...mine.bricks(g)]).toEqual([...oracle.bricks(g)]);
    }
  );

  test.skipIf(!hasFixtures)(
    'entities: Latest World output matches the Latest oracle fixture',
    () => {
      // Mirror of the crate's entities_latest_world() fixture.
      const w = new World();
      w.addBrick({ position: [0, 0, 6], color: [200, 50, 50] });
      const grid = w.addBrickGrid({
        frozen: true,
        location: { X: 0, Y: 0, Z: 40 },
      });
      w.addBrick({ position: [0, 0, 3], color: [0, 255, 0] }, grid);

      const mineBytes = w.toBrz({ schemaFormat: 'Latest' });
      const oracleBytes = fixture('entities_latest_raw.brz');
      const mine = WorldReader.from(mineBytes);
      const oracle = WorldReader.from(oracleBytes);
      expect(mine.schema('World/0/Entities/ChunksShared.schema').format()).toBe(
        'Latest'
      );
      expect([...mine.entities()]).toEqual([...oracle.entities()]);
      expect([...mine.entities()][0].data).toMatchObject({
        bVisible: true,
        CustomProperties: { $map: [] },
      });
      for (const g of [1, 2])
        expect([...mine.bricks(g)]).toEqual([...oracle.bricks(g)]);
      // The entity schema and chunk (Latest encodings) are byte-identical.
      for (const path of [
        'World/0/Entities/ChunksShared.schema',
        'World/0/Entities/Chunks/0_0_0.mps',
        'World/0/Owners.schema',
      ])
        expect(
          Buffer.from(BrzReader.from(mineBytes).readFile(path)).toString('hex'),
          path
        ).toBe(
          Buffer.from(BrzReader.from(oracleBytes).readFile(path)).toString(
            'hex'
          )
        );
    }
  );

  test('rail links are wires between mount Front and Back ports', () => {
    // three mounts closed into a loop: Front->Back, Back->Back, Front->Front
    const RAIL = COMPONENTS.RailMount;
    const w = new World();
    const mounts = [0, 40, 80].map(x =>
      w.addBrick({
        asset: RAIL.BRICK,
        position: [x, 0, 10],
        components: [{ type: RAIL.NAME, data: { ForwardBranch: 1 } }],
      })
    );
    const link = (a: number, from: string, b: number, to: string) =>
      w.addWire(
        { brick: mounts[a], component_type: RAIL.NAME, port: from },
        { brick: mounts[b], component_type: RAIL.NAME, port: to }
      );
    link(0, RAIL.PORTS.Front, 1, RAIL.PORTS.Back);
    link(1, RAIL.PORTS.Back, 2, RAIL.PORTS.Back);
    link(2, RAIL.PORTS.Front, 0, RAIL.PORTS.Front);

    const reader = WorldReader.from(w.toBrz());
    const end = (brickIndex: number, port: string) => ({
      brickIndex,
      componentType: RAIL.NAME,
      port,
    });
    expect(reader.wireChunk(1, { x: 0, y: 0, z: 0 }).local).toEqual([
      { source: end(0, 'Front'), target: end(1, 'Back') },
      { source: end(1, 'Back'), target: end(2, 'Back') },
      { source: end(2, 'Front'), target: end(0, 'Front') },
    ]);
    const { components } = reader.componentChunk(1, { x: 0, y: 0, z: 0 });
    expect(components.map(c => c.data.ForwardBranch)).toEqual([1, 1, 1]);
  });

  test('addJoint links a joint brick to its attached grid entity', () => {
    const w = new World();
    w.addBrick({ position: [0, 0, 6] });
    const slider = w.addBrick({
      asset: 'PB_SliderJoint',
      size: [20, 1, 5],
      position: [40, 0, 6],
    });
    const grid = w.addBrickGrid({ location: { X: 40, Y: 0, Z: 20 } });
    w.addBrick({ position: [0, 0, 3] }, grid);
    const offset = { X: 1, Y: 2, Z: 3 };
    const rotation = { X: 0, Y: 0, Z: Math.SQRT1_2, W: Math.SQRT1_2 };
    w.addJoint(slider, grid, { offset, rotation });

    const reader = WorldReader.from(w.toBrz());
    const [ref] = reader.brickChunkIndex(1);
    const { soa } = reader.componentChunk(1, ref.index);
    // the joint brick is index 1 in its chunk; the grid entity is the
    // first entity, persistent index 2
    expect(soa.JointBrickIndices).toEqual([1]);
    expect(soa.JointEntityReferences).toEqual([2]);
    expect(soa.JointInitialRelativeOffsets).toEqual([offset]);
    expect(soa.JointInitialRelativeRotations[0].Z).toBeCloseTo(Math.SQRT1_2);
    expect(soa.JointInitialRelativeRotations[0].W).toBeCloseTo(Math.SQRT1_2);
    expect([...reader.entities()][0].persistentIndex).toBe(2);
  });

  test('indestructible bricks, assembly ids and upper entity colors round-trip', () => {
    const w = new World();
    w.addBrick({ position: [0, 0, 6] });
    w.addBrick({ position: [10, 0, 6], indestructible: true, assembly_id: 7 });
    const white = { R: 255, G: 255, B: 255, A: 255 };
    const upper = { R: 10, G: 20, B: 30, A: 200 };
    const grid = w.addBrickGrid({
      location: { X: 0, Y: 0, Z: 40 },
      colors: [...Array(15).fill(white), upper],
      assembly_id: 3,
    });
    w.addBrick({ position: [0, 0, 3] }, grid);

    const reader = WorldReader.from(w.toBrz());
    expect(
      [...reader.bricks(1)].map(b => [b.indestructible, b.assembly_id])
    ).toEqual([
      [false, 0],
      [true, 7],
    ]);
    // A chunk with neither stores both columns empty, as the game does.
    const gridId = 2 + grid.entityOrder;
    const [ref] = reader.brickChunkIndex(gridId);
    const soa = reader.brickChunkSoa(gridId, ref.index);
    expect(soa.AssemblyIds).toEqual([]);
    expect(soa.IndestructibleFlags).toEqual({ Flags: [] });

    const [entity] = [...reader.entities()];
    expect(entity.assemblyId).toBe(3);
    expect(entity.colors.Color7).toEqual(white);
    expect(entity.upperColors?.Color7).toEqual(upper);
  });

  test('prefab bounds turn each brick by its direction and rotation', () => {
    // a tile standing on its edge, facing Y+ (direction 2): local
    // [90, 175, 2] spans 175 along X, 2 along Y and 90 up
    const w = new World();
    w.addBrick({
      asset: 'PB_DefaultTile',
      size: [90, 175, 2],
      position: [0, 0, 90],
      direction: 2,
      rotation: 0,
    });
    // an odd rotation about Z swaps local X and Y
    w.addBrick({
      asset: 'PB_DefaultBrick',
      size: [20, 5, 6],
      position: [0, 300, 6],
      direction: 4,
      rotation: 1,
    });
    w.makePrefab();
    const bz = BrzReader.from(w.toBrz());
    const prefab = JSON.parse(
      new TextDecoder().decode(bz.readFile('prefab.json'))
    );
    expect(prefab.pivots.boundsPivot).toEqual({
      center: { x: 0, y: 159, z: 90 },
      halfExtent: { x: 175, y: 161, z: 90 },
    });
  });

  test('makePrefab snap rounds the X/Y bounds outward to the grid', () => {
    const w = new World();
    // a microbrick border 3 off the stud grid on both sides
    w.addBrick({
      asset: 'PB_DefaultMicroBrick',
      size: [1, 1, 1],
      position: [-2, 4, 1],
    });
    w.addBrick({
      asset: 'PB_DefaultMicroBrick',
      size: [1, 1, 1],
      position: [26, 14, 1],
    });
    w.makePrefab({ snap: 10 });
    const bz = BrzReader.from(w.toBrz());
    const prefab = JSON.parse(
      new TextDecoder().decode(bz.readFile('prefab.json'))
    );
    // x -3..27 -> -10..30, y 3..15 -> 0..20; z stays exact (0..2)
    expect(prefab.pivots.boundsPivot).toEqual({
      center: { x: 10, y: 10, z: 1 },
      halfExtent: { x: 20, y: 10, z: 1 },
    });
  });

  test('owner table counts entities; wires validate handles', () => {
    const w = new World();
    const owner = w.addOwner({
      id: 'a1b2c3d4-e5f6-4789-8abc-def012345678',
      name: 'alice',
    });
    w.addBrick({ position: [0, 0, 6], owner_index: owner });
    w.addEntity({ owner_index: owner, frozen: true });
    const reader = WorldReader.from(w.toBrz());
    expect(reader.owners().EntityCounts).toEqual([0, 1]);
    expect(reader.owners().BrickCounts).toEqual([0, 1]);
    const [entity] = [...reader.entities()];
    expect(entity.ownerIndex).toBe(1);
    expect(entity.frozen).toBe(true);

    const w2 = new World();
    const b = w2.addBrick({
      position: [0, 0, 6],
      components: [{ type: TARGET.NAME }],
    });
    w2.addWire(
      { brick: b, component_type: TARGET.NAME, port: TARGET.PORTS.bJustHit },
      {
        brick: { grid: 0, index: 5 },
        component_type: TARGET.NAME,
        port: TARGET.PORTS.bJustHit,
      }
    );
    expect(() => w2.toBrz()).toThrow(/brick_index 5 out of range/);
  });

  test('a wheel with no data collides on every channel', () => {
    // Zero would be a wheel that collides with nothing; saves from before
    // the field have no value for it.
    const w = new World();
    w.addEntity({ type: 'Entity_Wheel_Caster', frozen: true });
    const [entity] = [...WorldReader.from(w.toBrz()).entities()];
    expect(entity.className).toBe('BP_Entity_Wheel_Caster_C');
    expect(entity.data.CollisionChannels).toBe(127);
    expect(entity.data.LinearDamping).toBeCloseTo(0.01);
    expect(entity.data.AngularDamping).toBe(0);
  });

  test('wire labels land on the chunk of the labeled brick', () => {
    const RER = COMPONENTS.Rerouter;
    const w = new World();
    const [a, b] = w.addBricks(
      [0, 15].map(x => ({
        asset: RER.BRICK,
        position: [x, 0, 1] as [number, number, number],
        components: [{ type: RER.NAME }],
      }))
    );
    w.addWire(
      { brick: a, component_type: RER.NAME, port: RER.PORTS.RER_Output },
      { brick: b, component_type: RER.NAME, port: RER.PORTS.RER_Input }
    );
    w.addWireLabel(
      { brick: a, component_type: RER.NAME, port: RER.PORTS.RER_Output },
      'power',
      [255, 0, 0]
    );
    // A labeled port that no wire uses is registered too.
    w.addWireLabel(
      { brick: b, component_type: RER.NAME, port: RER.PORTS.RER_Output },
      'signal'
    );
    const reader = WorldReader.from(w.toBrz());
    const gd = reader.globalData();
    const [ref] = reader.brickChunkIndex();
    const { soa } = reader.componentChunk(1, ref.index);
    expect(soa.WirePortLabelBrickIndices).toEqual([0, 1]);
    expect(soa.WirePortLabels).toEqual(['power', 'signal']);
    expect(
      soa.WirePortLabelComponentTypeIndices.map(
        (i: number) => gd.ComponentTypeNames[i]
      )
    ).toEqual([RER.NAME, RER.NAME]);
    expect(
      soa.WirePortLabelPortIndices.map(
        (i: number) => gd.ComponentWirePortNames[i]
      )
    ).toEqual(['RER_Output', 'RER_Output']);
    expect(soa.WirePortLabelColors).toEqual([
      { R: 255, G: 0, B: 0, A: 255 },
      { R: 255, G: 255, B: 255, A: 255 },
    ]);
  });

  test('Brdb.save accepts a World instance', () => {
    const db = Brdb.init(new Database(':memory:'), 1000);
    const w = new World();
    const { grid } = w.addMicrochip({ position: [0, 0, 2] });
    w.addBrick({ position: [0, 0, 2] }, grid);
    db.save('world builder revision', w);
    const reader = db.worldReader();
    expect(reader.gridIds()).toEqual([1, 2]);
    expect([...reader.entities()].map(e => e.typeName)).toEqual([
      'Entity_MicrochipDynamicBrickGrid',
    ]);
    expect(db.revisions().map(r => r.description)).toEqual([
      'Initial Revision',
      'world builder revision',
    ]);
    db.close();
  });
});

describe('embedded prefabs', () => {
  test('addPrefab embeds content-addressed archives under Prefabs/Uploads', () => {
    const inner = new World();
    inner.addBrick({ position: [0, 0, 6] });
    inner.makePrefab();
    const innerBytes = inner.toBrz();
    const hash = bytesToHex(blake3(innerBytes)).toUpperCase();

    const outer = new World();
    const path = outer.addPrefab(innerBytes);
    expect(path).toBe(`Prefabs/Uploads/${hash}.brz`);
    outer.addBrick({ position: [0, 0, 6] });
    outer.makePrefab();

    const entries = outer.toPendingFs({
      thumbnail: new Uint8Array([1, 2, 3]),
    });
    // Root order: the metadata files, World, Prefabs.
    expect(entries.map(([n]) => n)).toEqual([
      'bundle.json',
      'prefab.json',
      'thumbnail.png',
      'World',
      'Prefabs',
    ]);

    const prefabs = entries[4][1] as any;
    const uploads = prefabs.children[0];
    expect(uploads[0]).toBe('Uploads');
    const [fileName, fileNode] = uploads[1].children[0];
    expect(fileName).toBe(`${hash}.brz`);
    expect(fileNode.content).toEqual(innerBytes);
  });

  test('worlds without prefabs have no Prefabs folder', () => {
    const w = new World();
    w.addBrick({ position: [0, 0, 6] });
    expect(w.toPendingFs().map(([n]) => n)).toEqual([
      'bundle.json',
      'world.json',
      'World',
    ]);
  });

  test.skipIf(!hasFixtures)(
    'spawner: embedded prefab byte-matches the oracle fixture',
    () => {
      // Mirror of the crate's spawner_world() fixture: the js-built inner
      // prefab must be byte-identical to the archive rust embedded, so the
      // BLAKE3 content-addressed path matches too.
      const inner = new World();
      inner.addBrick({ position: [0, 0, 6], color: [255, 0, 0] });
      inner.makePrefab();
      const innerBytes = inner.toBrz({
        bundle: { description: 'Inner prefab' },
      });

      const oracle = WorldReader.from(fixture('spawner_raw.brz'));
      const [oraclePath] = oracle.prefabPaths();
      expect(oracle.readPrefab(oraclePath)).toEqual(innerBytes);

      const outer = new World();
      const path = outer.addPrefab(innerBytes);
      expect(path).toBe(oraclePath);

      // The oracle's spawner component references the same path.
      const { components } = oracle.componentChunk(1, { x: 0, y: 0, z: 0 });
      expect(components[0].typeName).toBe(
        'BrickComponentType_Exec_PrefabSpawner'
      );
      expect(components[0].data?.Prefab).toBe(oraclePath);

      // Oracle meta: prefab bundle with prefab.json, no world.json.
      expect(oracle.bundle().type).toBe('Prefab');
      expect(oracle.prefabJson()).not.toBeNull();

      // The embedded archive parses as its own prefab bundle.
      const innerReader = oracle.prefabReader(oraclePath);
      expect(innerReader.bundle().description).toBe('Inner prefab');
      expect(innerReader.prefabPaths()).toEqual([]);
    }
  );
});

describe('bundle meta screenshots', () => {
  test('screenshot option emits screenshot.jpg in world and prefab bundles', () => {
    const shot = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const thumb = new Uint8Array([1, 2, 3]);
    const w = new World();
    w.addBrick({ position: [0, 0, 6] });

    // World bundle order matches the crate: bundle, screenshot, thumbnail,
    // world.json.
    const names = (entries: [string, unknown][]) => entries.map(([n]) => n);
    expect(
      names(w.toPendingFs({ screenshot: shot, thumbnail: thumb }))
    ).toEqual([
      'bundle.json',
      'screenshot.jpg',
      'thumbnail.png',
      'world.json',
      'World',
    ]);

    // Prefab bundle: the game reads a prefab's screenshot.jpg for previews.
    w.makePrefab();
    expect(names(w.toPendingFs({ screenshot: shot }))).toEqual([
      'bundle.json',
      'prefab.json',
      'screenshot.jpg',
      'World',
    ]);

    // Round-trip through a .brz archive via the reader accessor.
    const reader = WorldReader.from(w.toBrz({ screenshot: shot }));
    expect(reader.screenshot()).toEqual(shot);
    // absent -> null (and no screenshot.jpg entry at all)
    expect(WorldReader.from(w.toBrz()).screenshot()).toBeNull();
  });
});

test('an asset index that the world does not have throws', () => {
  const text = (Font: number | null) => {
    const w = new World();
    w.addBrick({
      position: [0, 0, 6],
      components: [{ type: 'Component_TextDisplay', data: { Font } }],
    });
    return () =>
      w.toBrz({ externalAssets: [{ type: 'BrickadiaFont', name: 'Mono' }] });
  };
  expect(text(0)).not.toThrow();
  expect(text(null)).not.toThrow();
  expect(text(1)).toThrow(/asset 1 is not in the world's externalAssets/);
});

describe('component asset defaults', () => {
  const BOT_SPAWN = COMPONENTS.BotSpawn;
  const botAI = (externalAssets?: { type: string; name: string }[]) => {
    const w = new World();
    w.addBrick({
      asset: BOT_SPAWN.BRICK,
      position: [0, 0, 2],
      components: [{ type: BOT_SPAWN.NAME }],
    });
    w.addBrick({
      asset: BOT_SPAWN.BRICK,
      position: [20, 0, 2],
      components: [{ type: BOT_SPAWN.NAME, data: { BotAI: null } }],
    });
    const reader = WorldReader.from(w.toBrz({ externalAssets }));
    const assets = reader.externalAssets();
    return {
      assets,
      botAI: reader
        .componentChunk(1, { x: 0, y: 0, z: 0 })
        .components.map(c => {
          const index = (c.data as any).BotAI;
          return index === null ? null : assets[index];
        }),
    };
  };
  const DEFAULT_AI = { type: 'BRBotAI', name: 'base:bot_ai/default' };

  test('a new bot spawn gets the default AI; an explicit null stays null', () => {
    const { assets, botAI: ai } = botAI();
    expect(ai).toEqual([DEFAULT_AI, null]);
    expect(assets).toEqual([DEFAULT_AI]);
  });

  test('the default AI joins after the caller asset table', () => {
    const sound = {
      type: 'BrickOneShotAudioDescriptor',
      name: 'OBA_UI_Goal_Tune_Cue',
    };
    const { assets, botAI: ai } = botAI([sound]);
    expect(ai).toEqual([DEFAULT_AI, null]);
    expect(assets).toEqual([sound, DEFAULT_AI]);
    // an asset already in the table is reused
    expect(botAI([DEFAULT_AI]).assets).toEqual([DEFAULT_AI]);
  });
});

test('entities are written in one run per type, and references follow', () => {
  const w = new World();
  const slider = w.addBrick({ position: [0, 0, 6] });
  const first = w.addBrickGrid({ location: { X: 1, Y: 0, Z: 0 } });
  w.addBrick({ position: [1, 0, 6] }, first);
  w.addEntity({ type: 'Entity_Wheel_Caster', location: { X: 2, Y: 0, Z: 0 } });
  const second = w.addBrickGrid({
    location: { X: 3, Y: 0, Z: 0 },
    frozen: true,
  });
  w.addBrick({ position: [3, 0, 6] }, second);
  w.addEntity({ type: 'Entity_Wheel_Caster', location: { X: 4, Y: 0, Z: 0 } });
  w.addJoint(slider, second);

  const reader = WorldReader.from(w.toBrz());
  const at = { x: 0, y: 0, z: 0 };
  const { soa } = reader.entityChunkSoa(at);
  expect(soa.TypeCounters).toEqual([
    { TypeIndex: 0, NumEntities: 2 },
    { TypeIndex: 1, NumEntities: 2 },
  ]);
  expect(soa.TypeVersions).toHaveLength(2);
  const entities = [...reader.entities()];
  // the persistent index is still the order they were added in
  expect(
    entities.map(e => [e.persistentIndex, e.location.X, e.frozen])
  ).toEqual([
    [2, 1, false],
    [4, 3, true],
    [3, 2, false],
    [5, 4, false],
  ]);
  // each grid holds the brick that was put in it, and the joint its grid
  expect(reader.gridIds()).toEqual([1, 2, 4]);
  for (const id of [2, 4]) {
    const entity = entities.find(e => e.persistentIndex === id)!;
    expect([...reader.bricks(id)][0].position[0]).toBe(entity.location.X);
  }
  expect(reader.componentChunk(1, at).soa.JointEntityReferences).toEqual([4]);
});

test('a wire counts for the owner of its target brick', () => {
  const w = new World();
  const [alice, bob] = ['Alice', 'Bob'].map((name, i) =>
    w.addOwner({ name, id: `00000000-0000-0000-0000-00000000000${i + 1}` })
  );
  const type = 'BrickComponentType_Expr_LogicalNOT';
  const brick = (x: number, owner_index: number, grid?: any) => ({
    component_type: type,
    brick: w.addBrick(
      { position: [x, 0, 6], owner_index, components: [{ type }] },
      grid
    ),
  });
  const [a, b, c] = [brick(0, alice), brick(20, bob), brick(40, 0)];
  const far = brick(4096, bob);
  const inner = brick(0, alice, w.addBrickGrid({ owner_index: bob }));
  const wires = [
    [a, b],
    [b, a],
    [b, c],
    [a, far],
    [inner, b],
    [b, inner],
    [far, inner],
  ];
  for (const [from, to] of wires)
    w.addWire({ ...from, port: 'bOutput' }, { ...to, port: 'bInput' });

  const reader = WorldReader.from(w.toBrz());
  const owners = reader
    .schema('World/0/Owners.schema')
    .decode(
      reader.fs.readFile('World/0/Owners.mps'),
      'BRSavedOwnerTableSoA'
    ) as any;
  expect(owners.UserNames.slice(1)).toEqual(['Alice', 'Bob']);
  expect(owners.WireCounts).toEqual([1, 3, 3]);
  expect(owners.BrickCounts).toEqual([1, 2, 2]);
});
