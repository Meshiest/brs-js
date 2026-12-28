// Small files that describe far more data than they hold must fail quickly.
import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';
import { Brdb } from '../../src/brdb/brdb';
import { writeBrzContainer } from '../../src/brdb/brz';
import { file, setPendingNode } from '../../src/brdb/pending';
import { WorldReader } from '../../src/brdb/reader';
import { BrdbSchema, PropDesc } from '../../src/brdb/schema';
import { World } from '../../src/brdb/world';

const type = (t: string): PropDesc => ({ kind: 'type', type: t });
const array = (t: string): PropDesc => ({ kind: 'array', type: t });
const flat = (t: string): PropDesc => ({ kind: 'flatarray', type: t });

const schemaOf = (
  structs: Record<string, Record<string, PropDesc>>,
  types: string[] = []
) => {
  const schema = new BrdbSchema(
    new Map(),
    new Map(),
    new Map(
      Object.entries(structs).map(([k, v]) => [k, new Map(Object.entries(v))])
    ),
    types
  );
  schema.sourceFormat = 'Latest';
  return schema;
};

/** D0 holds two D1, which each hold two D2, and so on; the last is `leaf`. */
const doubling = (depth: number, leaf: Record<string, PropDesc>) => {
  const structs: Record<string, Record<string, PropDesc>> = {};
  for (let i = 0; i < depth; i++)
    structs[`D${i}`] = { a: type(`D${i + 1}`), b: type(`D${i + 1}`) };
  structs[`D${depth}`] = leaf;
  return structs;
};

const HUGE = [0xdd, 0xff, 0xff, 0xff, 0xff]; // array of 2^32 - 1
const TOO_MANY = /too many values/;

describe('values that take no bytes', () => {
  test.each([
    ['nil', { S: { A: array('nil') } }, HUGE],
    ['empty structs', { E: {}, S: { A: array('E') } }, HUGE],
    [
      'maps of nil',
      { S: { A: { kind: 'map', key: 'nil', value: 'nil' } as PropDesc } },
      [0xdf, 0xff, 0xff, 0xff, 0xff],
    ],
    ['doubling structs', { ...doubling(40, {}), S: { A: type('D0') } }, []],
    [
      'doubling structs in a flat array',
      {
        ...doubling(40, {}),
        F: { x: type('u8'), d: type('D0') },
        S: { A: flat('F') },
      },
      [0xc4, 1, 7],
    ],
  ])('%s', (_name, structs, bytes) => {
    expect(() => schemaOf(structs).decode(new Uint8Array(bytes), 'S')).toThrow(
      TOO_MANY
    );
  });

  test('dynamic arrays and maps', () => {
    const schema = schemaOf(
      { S: { A: type('dynamic_array') }, M: { A: type('dynamic_map') } },
      ['nil']
    );
    expect(() => schema.decode(new Uint8Array([0, ...HUGE]), 'S')).toThrow(
      TOO_MANY
    );
    expect(() =>
      schema.decode(new Uint8Array([0, 0, 0xdf, 0xff, 0xff, 0xff, 0xff]), 'M')
    ).toThrow(TOO_MANY);
  });

  test('a modest number of them still decodes', () => {
    const schema = schemaOf({ E: {}, S: { A: array('E'), B: array('nil') } });
    const bytes = new Uint8Array([0xdc, 0x03, 0xe8, 0xdc, 0x03, 0xe8]);
    const value = schema.decode(bytes, 'S') as any;
    expect(value.A).toHaveLength(1000);
    expect(value.B).toHaveLength(1000);
  });

  test('a flat struct that contains itself is refused', () => {
    const schema = schemaOf({ E: { e: type('E') }, S: { A: flat('E') } });
    expect(() => schema.decode(new Uint8Array([0xc4, 0]), 'S')).toThrow(
      /invalid flat type E/
    );
  });
});

test('the zero value of a struct that holds too many is refused', () => {
  const schema = schemaOf(doubling(12, {}));
  expect(() => schema.zeroValue('D0', { left: 1000 })).toThrow(/too large/);
  expect(() => schema.zeroValue('D0', { left: 100_000 })).not.toThrow();
});

describe('value limit', () => {
  test('decode takes a limit', () => {
    const schema = schemaOf({ S: { A: array('u8') } });
    const bytes = schema.encode('S', { A: [1, 2, 3, 4] });
    expect(schema.decode(bytes, 'S', 6)).toEqual({ A: [1, 2, 3, 4] });
    expect(() => schema.decode(bytes, 'S', 5)).toThrow(TOO_MANY);
  });

  test('a world reader applies its limits', () => {
    const w = new World();
    for (let i = 0; i < 50; i++) w.addBrick({ position: [i * 10, 0, 6] });
    const bytes = w.toBrz();
    expect([...WorldReader.from(bytes).bricks()]).toHaveLength(50);
    const capped = WorldReader.from(bytes, { maxValues: 300 });
    expect(() => [...capped.bricks()]).toThrow(TOO_MANY);
  });

  test('a .brdb blob past the size limit is refused before it is unpacked', () => {
    const w = new World();
    w.addBrick({ position: [0, 0, 6] });
    const sqlite = new Database(':memory:');
    const db = Brdb.init(sqlite, 50);
    db.save('test', w);
    expect([...db.worldReader().bricks()]).toHaveLength(1);

    db.limits = { maxBlobBytes: 16 };
    expect(() => [...db.worldReader().bricks()]).toThrow(/^brdb: /);
    db.limits = { maxValues: 10 };
    expect(() => [...db.worldReader().bricks()]).toThrow(TOO_MANY);
    db.limits = {};
    sqlite.exec(
      'UPDATE blobs SET compression = 1, size_uncompressed = 2000000000, size_compressed = 8, content = zeroblob(8)'
    );
    expect(() => [...db.worldReader().bricks()]).toThrow(/2000000000/);
    db.close();
  });

  test('a crafted owner table in a .brz fails when it is read', () => {
    const w = new World();
    w.addBrick({ position: [0, 0, 6] });
    const tree = w.toPendingFs();
    const schema = schemaOf({ E: {}, BRSavedOwnerTableSoA: { A: array('E') } });
    setPendingNode(tree, 'World/0/Owners.schema', file(schema.toBinary()));
    setPendingNode(tree, 'World/0/Owners.mps', file(new Uint8Array(HUGE)));
    const reader = WorldReader.from(writeBrzContainer(tree));
    expect(() => reader.brickOwners()).toThrow(TOO_MANY);
  });
});
