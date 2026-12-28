// Builds small .brs files of every version the library reads. `write` only
// writes the newest version, so the older layouts are put together here.
import { utils } from '../src';

const { write, concat } = utils;
const UUID = '12345678-4321-1234-4321-123456789012';

export const BRS_VERSIONS = [1, 2, 3, 4, 8, 9, 10, 14] as const;
export type BrsVersion = typeof BRS_VERSIONS[number];

export interface OldBrsInput {
  colors: [number, number, number, number][];
  /** palette index and owner of each brick */
  bricks: {
    color: number;
    owner_index: number;
    /** stored as an optional index before version 8 */
    material?: number;
  }[];
  /** replaces the brick count in the header */
  brickCount?: number;
}

/** An uncompressed .brs file of `version`. */
export function buildBrs(version: BrsVersion, input: OldBrsInput): Uint8Array {
  const { colors, bricks } = input;
  const section = write.uncompressed;
  const brickCount = write.i32(input.brickCount ?? bricks.length);
  const user = concat(write.string('Test'), write.uuid(UUID));
  const saveTime = new Uint8Array(8);

  const header1 = [
    write.string('Plate'),
    write.string('Test'),
    write.string(''),
    write.uuid(UUID),
    ...(version >= 8 ? [user] : []),
    ...(version >= 4 ? [saveTime] : []),
    brickCount,
  ];
  const header2 = [
    write.array([], write.string), // mods
    write.array(['PB_DefaultBrick'], write.string),
    write.array(colors, ([r, g, b, a]) => new Uint8Array([b, g, r, a])),
    ...(version >= 2 ? [write.array(['BMC_Plastic'], write.string)] : []),
    ...(version >= 3
      ? [
          write.array(['a', 'b'], name =>
            concat(
              write.uuid(UUID),
              write.string(name),
              ...(version >= 14 ? [write.string(name)] : []),
              ...(version >= 8 ? [write.i32(1)] : [])
            )
          ),
        ]
      : []),
    ...(version >= 9 ? [write.array(['BPMC_Default'], write.string)] : []),
  ];

  const bits = write.bits();
  bricks.forEach((brick, i) => {
    bits.align();
    bits.int(0, 2); // asset
    bits.bit(true);
    for (const s of [5, 5, 6]) bits.uint_packed(s);
    for (const p of [i * 10, 0, 6]) bits.int_packed(p);
    bits.int(16, 24); // orientation
    const collisionBits = version >= 14 ? 5 : version >= 10 ? 4 : 1;
    for (let c = 0; c < collisionBits; c++) bits.bit(true);
    bits.bit(true); // visibility
    if (version >= 8) bits.int(0, 2);
    // material
    else {
      bits.bit(brick.material !== undefined);
      if (brick.material !== undefined) bits.uint_packed(brick.material);
    }
    if (version >= 9) {
      bits.int(0, 2); // physical material
      bits.int(5, 11); // material intensity
    }
    bits.bit(false); // palette color
    // The game never sizes an index for fewer than two entries.
    bits.int(brick.color, Math.max(colors.length, 2));
    if (version >= 3) bits.uint_packed(brick.owner_index);
  });

  return concat(
    new Uint8Array([66, 82, 83]),
    write.u16(version),
    ...(version >= 8 ? [write.i32(0)] : []),
    section(...header1),
    section(...header2),
    ...(version >= 8 ? [new Uint8Array([0])] : []), // no preview
    section(bits.finish()),
    ...(version >= 8 ? [section(write.i32(0))] : []), // no components
    ...(version >= 14
      ? [
          section(
            write
              .bits()
              .self(function () {
                this.int(0, 4294967295);
              })
              .finish()
          ),
        ]
      : [])
  );
}
