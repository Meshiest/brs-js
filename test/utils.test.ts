import { describe, expect, it, test } from 'vitest';
import { utils } from '../src';

const { read, write, subarray, chunk } = utils;

describe('buffer read/writing', () => {
  // Generic testing of read and write
  const rwTest =
    (fn: string) =>
    (bytes: any, val: any, ...args: any[]) => {
      expect((read as any)[fn](new Uint8Array(bytes), ...args)).toEqual(val);
      expect((write as any)[fn](val, ...args)).toMatchObject(
        new Uint8Array(bytes)
      );
    };

  // Testing both endiannesses for read and write
  const endianTest = (fn: string) => (bytes: number[], val: any) => {
    // Little Endian (default)
    rwTest(fn)(bytes, val);

    // Big Endian
    rwTest(fn)(new Uint8Array(bytes).reverse(), val, false);
  };

  describe('byte manipulating util', () => {
    test('subarray', () => {
      const arr = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(subarray(arr, 2)).toMatchObject({ 0: 1, 1: 2 });
      expect((arr as any).brsOffset).toEqual(2);
      expect(subarray(arr, 4)).toMatchObject({ 0: 3, 1: 4, 2: 5, 3: 6 });
      expect((arr as any).brsOffset).toEqual(6);
    });

    test('chunk', () => {
      const arr = new Uint8Array([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
      ]);
      expect(chunk(arr, 4)).toMatchObject([
        { 0: 1, 1: 2, 2: 3, 3: 4 },
        { 0: 5, 1: 6, 2: 7, 3: 8 },
        { 0: 9, 1: 10, 2: 11, 3: 12 },
        { 0: 13, 1: 14, 2: 15, 3: 16 },
      ]);
    });
  });

  describe('unsigned short', () => {
    const shortTest = endianTest('u16');

    test('00 00 -> 0', () => {
      const bytes = [0x00, 0x00];
      const val = 0;

      shortTest(bytes, val);
    });

    test('ff ff -> 65535', () => {
      const bytes = [0xff, 0xff];
      const val = 0xffff;

      shortTest(bytes, val);
    });

    test('01 20 -> 8193', () => {
      const bytes = [0x01, 0x20];
      const val = 0x2001;

      shortTest(bytes, val);
    });
  });

  describe('signed int', () => {
    const intTest = endianTest('i32');

    test('00 00 00 00 -> 0', () => {
      const bytes = [0x00, 0x00, 0x00, 0x00];
      const val = 0;

      intTest(bytes, val);
    });

    test('ff ff ff ff -> -1', () => {
      const bytes = [0xff, 0xff, 0xff, 0xff];
      const val = -1;

      intTest(bytes, val);
    });

    test('13 37 69 69 -> 322398569', () => {
      const bytes = [0x69, 0x69, 0x37, 0x13];
      const val = 322398569;

      intTest(bytes, val);
    });
  });

  describe('string', () => {
    test('04 00 00 00 66 6f 6f 00 -> "foo"', () => {
      const bytes = [0x04, 0x00, 0x00, 0x00, 0x66, 0x6f, 0x6f, 0x00];
      const val = 'foo';

      rwTest('string')(bytes, val);
    });
  });

  describe('uuid', () => {
    test('can parse uuid', () => {
      const bytes = [
        205, 107, 157, 27, 45, 75, 253, 187, 141, 171, 93, 155, 237, 75, 189,
        251,
      ];
      const uuid = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';

      rwTest('uuid')(bytes, uuid);
    });
  });

  describe('array', () => {
    /*
      const bytes = [0x04, 0x00, 0x00, 0x00, 0x66, 0x6f, 0x6f, 0x00];
      const val = 'foo';
    */
    const read_byte = (b: any) => read.bytes(b, 1)[0];

    const arrTest = (
      bytes: number[],
      arr: any,
      read_fn: any,
      write_fn: any
    ) => {
      expect(read.array(new Uint8Array(bytes), read_fn)).toMatchObject(arr);
      expect(write.array(arr, write_fn)).toMatchObject(new Uint8Array(bytes));
    };

    test('00 00 00 00 -> []', () => {
      const bytes = [0x00, 0x00, 0x00, 0x00];
      const arr: number[] = [];

      arrTest(bytes, arr, read_byte, (b: number) => [b]);
    });

    test('03 00 00 00 01 02 03 -> [1, 2, 3]', () => {
      const bytes = [0x03, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03];
      const arr = [1, 2, 3];

      arrTest(bytes, arr, read_byte, (b: number) => [b]);
    });

    test('string array', () => {
      const str_bytes = [0x04, 0x00, 0x00, 0x00, 0x66, 0x6f, 0x6f, 0x00];
      const str = 'foo';
      const bytes = [
        0x05,
        0,
        0,
        0,
        ...str_bytes,
        ...str_bytes,
        ...str_bytes,
        ...str_bytes,
        ...str_bytes,
      ];
      const arr = [str, str, str, str, str];
      arrTest(bytes, arr, read.string, write.string);
    });
  });

  describe('bit reader', () => {
    it('reads bits', () => {
      const bits = read.bits([0b10101111] as any);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(false);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(false);
      expect(bits.bit()).toBe(true);
    });

    it('reads aligned bits', () => {
      const bits = read.bits([0b00000001, 0b10101111] as any);
      expect(bits.bit()).toBe(true);
      bits.align();
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(false);
      expect(bits.bit()).toBe(true);
      expect(bits.bit()).toBe(false);
      expect(bits.bit()).toBe(true);
    });

    it('reads ints', () => {
      const bits = read.bits([0b11001111] as any);
      expect(bits.int(16)).toBe(15);
      expect(bits.int(16)).toBe(12);
    });

    it('reads floats', () => {
      const bits = read.bits([0x42, 0xf6, 0xe6, 0x66].reverse() as any);
      expect(bits.float()).toBeCloseTo(123.45);
    });

    it('doubles', () => {
      const written = write.bits();
      written.double(123.45);
      const bits = read.bits(written.finish());
      expect(bits.double()).toBeCloseTo(123.45);
    });

    it('integer64', () => {
      const written = write.bits();
      written.int64(1234567890);
      const bits = read.bits(written.finish());
      expect(bits.int64()).toBe(1234567890);
    });

    it('writes floats', () => {
      const bits = write.bits();
      bits.float(123.45);
      expect(bits.finish()).toStrictEqual(
        new Uint8Array([0x42, 0xf6, 0xe6, 0x66]).reverse()
      );
    });

    it('reads wire graph types', () => {
      const datas: any[] = [
        { bool: false },
        { bool: true },
        { number: 1.23 },
        { number: -1 },
        { number: 0.0 },
        { integer: 123456789 },
        { integer: -123456789 },
        { integer: 0 },
      ];

      for (const data of datas) {
        const written = write.bits();
        written.wireGraphVariant(data);
        const bits = read.bits(written.finish());
        expect(bits.wireGraphVariant()).toMatchObject(data);
      }
    });

    it('stores bools in wire variants as four bytes, as the game does', () => {
      const written = write.bits();
      written.wireGraphVariant({ bool: true });
      written.int64(7);
      const bytes = written.finish();
      expect([...bytes.subarray(0, 5)]).toEqual([2, 1, 0, 0, 0]);
      const bits = read.bits(bytes);
      expect(bits.wireGraphVariant()).toEqual({ bool: true });
      expect(bits.int64()).toBe(7);
    });

    it('ends texts with a null character', () => {
      expect([...write.string('ab')]).toEqual([3, 0, 0, 0, 97, 98, 0]);
      const wide = [0xfd, 0xff, 0xff, 0xff, 0xe9, 0, 98, 0, 0, 0];
      expect([...write.string('éb')]).toEqual(wide);
      for (const text of ['', 'ab', 'éb', '日😀', 'é\0'])
        expect(read.string(write.string(text))).toBe(text);
      // older versions of this library wrote wide texts without it
      const old = new Uint8Array([0xfe, 0xff, 0xff, 0xff, 0xe9, 0, 98, 0]);
      expect(read.string(old)).toBe('éb');
      const bits = write.bits();
      bits.string('éb');
      expect(read.bits(bits.finish()).string()).toBe('éb');
    });

    it('stores an empty inventory entry as one byte', () => {
      const type = 'BRInventoryEntryPlan';
      const written = write.bits();
      written.unreal(type, '');
      written.int64(7);
      const bits = read.bits(written.finish());
      expect(written.finish()).toHaveLength(9);
      expect(bits.unreal(type)).toBe('');
      expect(bits.int64()).toBe(7);
      expect(() => write.bits().unreal(type, 'Weapon')).toThrow(/empty/);
      expect(() => read.bits(new Uint8Array([3])).unreal(type)).toThrow(/3/);
    });
    // it('writes wire graph types', () => {});

    // TODO: tests for int_packed, uint_packed, bytes
  });
});
