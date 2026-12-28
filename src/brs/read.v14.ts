import {
  AppliedComponent,
  BrickV10,
  BRSBytes,
  BrsV14,
  Collision,
  ReadOptions,
  UnrealColor,
  User,
  Vector,
  Wire,
} from './types';
import { bgra, BRICK_VALUES, read } from './utils';

// Reads in a byte array to build a brs object
export default function readBrsV14(
  brsData: BRSBytes,
  options: ReadOptions = {}
): BrsV14 {
  // game version is included in saves >= v8
  const game_version = read.i32(brsData);

  // Read in Headers
  const header1Data = read.compressed(brsData);
  const header2Data = read.compressed(brsData);

  const map = read.string(header1Data);
  const author_name = read.string(header1Data);
  const description = read.string(header1Data);
  const author_id = read.uuid(header1Data);
  const host: User = {
    name: read.string(header1Data),
    id: read.uuid(header1Data),
  };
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
    display_name: read.string(data),
    bricks: read.i32(data),
  }));

  const physical_materials = read.array(header2Data, read.string);

  // check for preview byte
  let preview = null;
  if (read.bytes(brsData, 1)[0]) {
    const len = read.i32(brsData);
    const bytes = read.bytes(brsData, len);
    if (options.preview) preview = bytes;
  }

  // Read in bricks
  let bricks: BrickV10[] = [];
  const components: BrsV14['components'] = {};
  const wires: Wire[] = [];

  const numPhysMats = Math.max(physical_materials.length, 2);
  const numMats = Math.max(materials.length, 2);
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
      const collision: Collision = {
        player: brickBits.bit(),
        weapon: brickBits.bit(),
        interaction: brickBits.bit(),
        tool: brickBits.bit(),
        physics: brickBits.bit(),
      };
      const visibility = brickBits.bit();
      const material_index = brickBits.int(numMats);
      const physical_index = brickBits.int(numPhysMats);
      const material_intensity = brickBits.int(11);
      const color = brickBits.bit()
        ? (brickBits.bytesArr(3) as [number, number, number])
        : brickBits.int(numColors);

      const owner_index = brickBits.uint_packed();

      bricks[i] = {
        asset_name_index,
        size,
        position,
        direction,
        rotation,
        collision: collision as Collision,
        visibility,
        material_index,
        physical_index,
        material_intensity,
        color,
        owner_index,
        components: {},
      };
    }

    const componentData = read.compressed(brsData);
    const wiresData = read.compressed(brsData);
    const numBricks = Math.max(bricks.length, 2);
    const componentIndex: string[] = [];

    read.each(componentData, data => {
      // read component name
      const name = read.string(data);

      // read component body
      const bits = read.bits(read.bytes(data, read.i32(data)));

      const version = read.i32(bits.bytes(4));

      // list of bricks
      const brick_indices = bits.array(() => bits.int(numBricks));

      // list of name, type properties
      const properties = bits.array(() => [bits.string(), bits.string()]);

      // read components for each brick
      bits.countValues(brick_indices.length * properties.length);
      for (const i of brick_indices) {
        const props: AppliedComponent = {};
        for (const [name, type] of properties) props[name] = bits.unreal(type);
        bricks[i].components[name] = props;
      }

      if (!(name in components)) {
        componentIndex.push(name);
      }
      components[name] = {
        version,
        brick_indices,
        properties: Object.fromEntries(properties),
      };
    });

    const numComponents = Math.max(componentIndex.length, 2);

    {
      const bits = read.bits(wiresData);

      const numWires = bits.length(bits.int(4294967295)); // u32 max
      for (let i = 0; i < numWires; i++) {
        const srcBrick = bits.int(numBricks);
        const srcComponentIndex = bits.int(numComponents);
        const srcPort = bits.string();

        const dstBrick = bits.int(numBricks);
        const dstComponentIndex = bits.int(numComponents);
        const dstPort = bits.string();

        bits.bit(); // "skip prev bit that was in use lmao"
        bits.align();

        wires.push({
          source: {
            brick_index: srcBrick,
            component: componentIndex[srcComponentIndex],
            port: srcPort,
          },
          target: {
            brick_index: dstBrick,
            component: componentIndex[dstComponentIndex],
            port: dstPort,
          },
        });
      }
    }
  }

  return {
    version: 14,
    game_version,
    map,
    description,
    author: {
      id: author_id,
      name: author_name,
    },
    host,
    mods,
    brick_assets,
    colors,
    materials,
    brick_owners,
    physical_materials,
    preview,
    bricks,
    brick_count,
    save_time,
    components,
    wires,
  };
}
