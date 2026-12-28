import {
  BrickV3,
  BRSBytes,
  BrsV4,
  ReadOptions,
  UnrealColor,
  Vector,
} from './types';
import { bgra, BRICK_VALUES, read } from './utils';

// Reads in a byte array to build a brs object
export default function readBrsV4(
  brsData: BRSBytes,
  options: ReadOptions = {}
): BrsV4 {
  // Read in Headers
  const header1Data = read.compressed(brsData);
  const header2Data = read.compressed(brsData);

  const map = read.string(header1Data);
  const author_name = read.string(header1Data);
  const description = read.string(header1Data);
  const author_id = read.uuid(header1Data);
  const save_time = read.bytes(header1Data, 8);

  const brick_count = read.i32(header1Data);

  const mods = read.array(header2Data, read.string);
  const brick_assets = read.array(header2Data, read.string);
  const colors = read.array(
    header2Data,
    data => bgra(Array.from(read.bytes(data, 4))) as UnrealColor
  );
  const materials = read.array(header2Data, read.string);
  const brick_owners = read.array(header2Data, data => ({
    id: read.uuid(data),
    name: read.string(data),
  }));

  // Read in bricks
  let bricks: BrickV3[] = [];

  const numAssets = Math.max(brick_assets.length, 2);
  const numColors = Math.max(colors.length, 2);

  if (options.bricks) {
    const brickData = read.compressed(brsData);
    const brickBits = read.bits(brickData);
    bricks = Array(brickBits.length(brick_count, BRICK_VALUES));

    // Brick reader
    for (let i = 0; i < brick_count; i++) {
      brickBits.align();
      const asset_name_index = brickBits.int(numAssets);
      const size: Vector = brickBits.bit()
        ? [
            brickBits.uint_packed(),
            brickBits.uint_packed(),
            brickBits.uint_packed(),
          ]
        : [0, 0, 0];
      const position: Vector = [
        brickBits.int_packed(),
        brickBits.int_packed(),
        brickBits.int_packed(),
      ];

      const orientation = brickBits.int(24);
      const direction = (orientation >> 2) % 6;
      const rotation = orientation & 3;
      const collision = brickBits.bit();
      const visibility = brickBits.bit();
      const material_index = brickBits.bit() ? brickBits.uint_packed() : 1;

      const color = brickBits.bit()
        ? bgra(brickBits.bytesArr(4) as [number, number, number, number])
        : brickBits.int(numColors);

      const owner_index = brickBits.uint_packed();

      bricks[i] = {
        asset_name_index,
        size,
        position,
        direction,
        rotation,
        collision,
        visibility,
        material_index,
        color,
        owner_index,
      };
    }
  }

  return {
    version: 4,
    map,
    description,
    author: {
      id: author_id,
      name: author_name,
    },
    mods,
    brick_assets,
    colors,
    materials,
    brick_owners,
    bricks,
    brick_count,
    save_time,
  };
}
