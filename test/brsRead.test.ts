import { describe, expect, test } from 'vitest';
import { deflate } from 'pako';
import { read, utils, write, WriteSaveObject } from '../src';
import { BRS_VERSIONS, buildBrs } from './brsVersions';

const palette = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => [i + 1, 0, 0, 255] as [number, number, number, number]
  );

/** Several bricks per palette size, so a wrong index width shifts a brick's
 * owner and everything after it. */
const bricksFor = (colors: number) =>
  Array.from({ length: 6 }, (_, i) => ({
    color: i % Math.max(colors, 1),
    owner_index: (i % 3) + 1,
  }));

describe('palette color indices', () => {
  describe.each(BRS_VERSIONS)('version %i', version => {
    test.each([0, 1, 2, 3, 4, 5, 9])('%i colors', count => {
      const colors = palette(count);
      const bricks = bricksFor(count);
      const save = read(buildBrs(version, { colors, bricks }));
      expect(save.version).toBe(version);
      expect(save.colors).toEqual(colors);
      expect(
        save.bricks.map((b: any) => ({
          color: b.color,
          owner_index: b.owner_index ?? 0,
          position: b.position,
        }))
      ).toEqual(
        bricks.map((b, i) => ({
          color: b.color,
          owner_index: version >= 3 ? b.owner_index : 0,
          position: [i * 10, 0, 6],
        }))
      );
    });
  });

  test.each([1, 2, 3, 4] as const)('version %i: materials', version => {
    const colors = palette(3);
    const bricks = [undefined, 2, 300, undefined, 3].map((material, i) => ({
      color: i % 3,
      owner_index: 1,
      material,
    }));
    const save = read(buildBrs(version, { colors, bricks }));
    expect(
      save.bricks.map((b: any) => [b.position[0], b.color, b.material_index])
    ).toEqual(
      // version 1 has no list of materials
      bricks.map(({ color, material }, i) => [
        i * 10,
        color,
        version === 1 ? undefined : material ?? 1,
      ])
    );
  });

  test('a converted version 1 save can be written', () => {
    const bricks = [{ color: 0, owner_index: 0, material: 3 }];
    const old = read(buildBrs(1, { colors: palette(1), bricks }));
    const save = read(write(old as WriteSaveObject)) as any;
    expect(save.materials[save.bricks[0].material_index]).toBe('BMC_Plastic');
  });

  test.each([0, 1, 2, 3, 17])('write then read keeps %i colors', count => {
    const bricks = bricksFor(count).map((b, i) => ({
      ...b,
      size: [5, 5, 6] as [number, number, number],
      position: [i * 10, 0, 6] as [number, number, number],
    }));
    const save = read(write({ colors: palette(count), bricks })) as any;
    expect(save.bricks.map((b: any) => [b.color, b.owner_index])).toEqual(
      bricks.map(b => [b.color, b.owner_index])
    );
  });
});

describe('wires', () => {
  const rerouter = { Component_Internal_Rerouter: {} };
  const wire = (source: number, target: number) => ({
    source: {
      brick_index: source,
      component: 'Component_Internal_Rerouter',
      port: 'RER_Output',
    },
    target: {
      brick_index: target,
      component: 'Component_Internal_Rerouter',
      port: 'RER_Input',
    },
  });

  test.each([1, 2, 3])(
    'a save with %i bricks and one component type',
    count => {
      const save = {
        bricks: Array.from({ length: count }, (_, i) => ({
          size: [5, 5, 6],
          position: [i * 10, 0, 6],
          components: rerouter,
        })),
        wires: [wire(0, count - 1), wire(count - 1, 0)],
      } as unknown as WriteSaveObject;
      expect((read(write(save)) as any).wires).toEqual(save.wires);
    }
  );
});

describe('damaged and crafted files', () => {
  const { concat, write: w } = utils;
  const bricks = bricksFor(2);
  const good = buildBrs(14, { colors: palette(2), bricks });

  /** A v1 file whose second header is `header2`. */
  const v1 = (header2: Uint8Array, header1Count = 0) =>
    concat(
      new Uint8Array([66, 82, 83, 1, 0]),
      w.uncompressed(
        w.string('Plate'),
        w.string('Test'),
        w.string(''),
        new Uint8Array(16),
        w.i32(header1Count)
      ),
      w.uncompressed(header2)
    );

  test('a header list longer than the file is refused', () => {
    expect(() => read(v1(w.i32(0x7fffffff)))).toThrow(/2147483647/);
    expect(() => read(v1(w.i32(-1)))).toThrow(/-1/);
  });

  test.each(BRS_VERSIONS)(
    'version %i: a brick count the data cannot hold is refused',
    version => {
      for (const brickCount of [-1, 7, 1_000_000, 0x7fffffff])
        expect(() =>
          read(buildBrs(version, { colors: palette(2), bricks, brickCount }))
        ).toThrow(/Invalid list length|end of data/);
    }
  );

  test('component and wire counts past the data are refused', () => {
    const tail = 4 + 4 + 4; // an uncompressed section holding one i32
    const components = good.slice();
    const wires = good.slice();
    new DataView(components.buffer).setInt32(
      good.length - tail - 4,
      0x7fffffff,
      true
    );
    new DataView(wires.buffer).setInt32(good.length - 4, 0x7fffffff, true);
    expect(() => read(components)).toThrow(/Invalid list length|end of data/);
    expect(() => read(wires)).toThrow(/Invalid list length|end of data/);
  });

  test('a file cut short anywhere is refused', () => {
    for (let end = 0; end < good.length; end++)
      expect(() => read(good.slice(0, end)), `cut at ${end}`).toThrow();
  });

  test('long texts are read whole', () => {
    for (const text of ['abcdefg', 'aé日😀']) {
      const description = text.repeat(300_000 / text.length);
      const save: WriteSaveObject = {
        description,
        bricks: [{ size: [5, 5, 6], position: [0, 0, 6] }],
      };
      // not toBe: a failure would print all of it
      expect(read(write(save)).description === description).toBe(true);
    }
  });

  test('sections unpack to their declared size and no further', () => {
    const save: WriteSaveObject = {
      description: 'a'.repeat(100_000),
      bricks: [{ size: [5, 5, 6], position: [0, 0, 6] }],
    };
    const packed = write(save, { compress: true });
    expect(read(packed).description).toBe(save.description);

    // the first section's declared size sits right after the game version
    for (const size of [50_000, 200_000]) {
      const wrong = packed.slice();
      new DataView(wrong.buffer).setInt32(9, size, true);
      expect(() => read(wrong)).toThrow(size < 100_000 ? /end of/ : /declared/);
    }
    expect(() =>
      read(packed.slice(), { limits: { maxSectionBytes: 50_000 } })
    ).toThrow(/limit/);
    expect(() => read(write(save), { limits: { maxValues: 10 } })).toThrow(
      /limit/
    );
  });

  test('a packed section ends at its declared size', () => {
    const list = concat(w.i32(1), w.string('mod'), new Uint8Array(12));
    const section = (size: number) => {
      const zipped = deflate(concat(list, new Uint8Array(1000)));
      return concat(w.i32(size), w.i32(zipped.length), zipped);
    };
    const file = (size: number) =>
      concat(v1(new Uint8Array(0)).slice(0, -8), section(size));
    expect(read(file(500), { bricks: false }).mods).toEqual(['mod']);
    // long enough unpacked, but not declared so
    const short = list.length + 4;
    expect(read(file(short), { bricks: false }).mods).toEqual(['mod']);
    const text = concat(w.i32(1), w.string('x'.repeat(400)));
    const zipped = deflate(concat(text, new Uint8Array(100)));
    expect(() =>
      read(
        concat(
          v1(new Uint8Array(0)).slice(0, -8),
          w.i32(300),
          w.i32(zipped.length),
          zipped
        ),
        { bricks: false }
      )
    ).toThrow(/end of data/);
  });

  test('lists and bricks count toward the value limit', () => {
    const colors = write({
      colors: palette(200),
      bricks: [{ size: [5, 5, 6], position: [0, 0, 6] }],
    });
    const manyBricks = write({
      bricks: Array.from({ length: 200 }, (_, i) => ({
        size: [5, 5, 6] as [number, number, number],
        position: [i * 10, 0, 6] as [number, number, number],
      })),
    });
    for (const file of [colors, manyBricks]) {
      expect(() => read(file, { limits: { maxValues: 1000 } })).toThrow(
        /limit of 1000 values/
      );
      expect(() => read(file, { limits: { maxValues: 10_000 } })).not.toThrow();
    }
  });

  test('zeros after a packed section are not read', () => {
    // the oldest saves pack more than the size they declare
    const packed = (data: Uint8Array) => {
      const zipped = deflate(concat(data, new Uint8Array(100_000)));
      return concat(w.i32(data.length), w.i32(zipped.length), zipped);
    };
    const colors = palette(300).map(c => [c[0] & 255, 0, 0, 255] as typeof c);
    const plain = buildBrs(1, { colors, bricks });
    const parts: Uint8Array[] = [plain.slice(0, 5)];
    for (let at = 5; at < plain.length; ) {
      const size = new DataView(plain.buffer).getInt32(at, true);
      const section = plain.slice(at + 8, at + 8 + size);
      parts.push(
        size > 1000 ? packed(section) : plain.slice(at, at + 8 + size)
      );
      at += 8 + size;
    }
    const save = read(concat(...parts));
    expect(save.colors).toEqual(colors);
    expect(save.bricks).toEqual(read(plain).bricks);
  });

  test('reading past the end of a bit stream throws', () => {
    const bits = utils.read.bits(new Uint8Array([0xff]));
    expect(bits.bits(8)).toEqual([0xff]);
    expect(() => bits.bit()).toThrow(/end/);
    expect(() => utils.read.bits(new Uint8Array(2)).bytes(3)).toThrow(/end/);
    expect(() => utils.read.i32(new Uint8Array(3))).toThrow(/end/);
  });
});
