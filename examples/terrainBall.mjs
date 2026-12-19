// Add a ball of solid ground to a voxel terrain world.
// Usage: node examples/terrainBall.mjs <world.brdb> <output.brdb> [x y z radius]
// The center is a global voxel coordinate (z up); the default is a 10-voxel
// ball at 64 64 160, floating above the ground near the origin.
import { existsSync } from 'node:fs';
import { lib } from './openWorld.mjs';

const [input, output, ...rest] = process.argv.slice(2);
if (!input || !output || (rest.length !== 0 && rest.length !== 4)) {
  console.error(
    'usage: node examples/terrainBall.mjs <world.brdb> <output.brdb> [x y z radius]'
  );
  process.exit(1);
}
if (existsSync(output)) {
  console.error(`${output} already exists`);
  process.exit(1);
}
const [x, y, z, radius] = rest.length ? rest.map(Number) : [64, 64, 160, 10];
const { Brdb, brdb } = lib;
const db = await Brdb.openReadonly(input);
const terrain = db.worldReader().terrain() ?? new brdb.Terrain();

// Store samples for every voxel within radius + 2 of the center: the value
// is the inferred signed distance (1/32 voxel, negative inside) to the
// ball's surface.
const reach = radius + 2;
for (let dx = -reach; dx <= reach; dx++)
  for (let dy = -reach; dy <= reach; dy++)
    for (let dz = -reach; dz <= reach; dz++) {
      const d = Math.hypot(dx, dy, dz);
      if (d > reach) continue;
      terrain.setVoxel(
        { x: x + dx, y: y + dy, z: z + dz },
        brdb.sampleFromDistance((d - radius) * 32)
      );
    }
const center = { x, y, z };
console.log(
  `ball at voxel ${x} ${y} ${z}, radius ${radius}: chunk ${JSON.stringify(
    brdb.voxelChunk(center)
  )}, cube ${JSON.stringify(brdb.voxelCube(center))}`
);

const tree = db.toPending();
brdb.setPendingNode(tree, 'World/0/Terrain', terrain.toPending());
const out = await Brdb.create(output);
out.writePending('Terrain ball added by brs-js', tree);
out.close();
db.close();
console.log(`wrote ${output}`);
