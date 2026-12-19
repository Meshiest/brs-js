// Check that a voxel terrain world's terrain files and environment preset
// re-encode byte-identical, and optionally write the world back out with
// every terrain cube encoded again from its decoded voxels.
// Usage: node examples/terrainRoundTrip.mjs <world.brdb> [output.brdb]
import { existsSync } from 'node:fs';
import { lib } from './openWorld.mjs';

const [input, output] = process.argv.slice(2);
if (!input?.endsWith('.brdb')) {
  console.error(
    'usage: node examples/terrainRoundTrip.mjs <world.brdb> [output.brdb]'
  );
  process.exit(1);
}
if (output && existsSync(output)) {
  console.error(`${output} already exists`);
  process.exit(1);
}
const { Brdb, brdb } = lib;
const db = await Brdb.openReadonly(input);
const reader = db.worldReader();

let failures = 0;
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const check = (label, original, written) => {
  const ok = same(original, written);
  if (!ok) failures++;
  console.log(
    `  ${label}: ${ok ? 'identical' : 'DIFFERENT'} (${original.length} bytes)`
  );
};

console.log(`# ${input}`);
const env = reader.environmentPreset();
if (env) {
  check('Environment.bp', db.readFile('World/0/Environment.bp'), env.toBytes());
  const t = env.terrain();
  if (t)
    console.log(
      `  terrain settings: seed ${t.seed}, generator ${t.generatorVersion}, ${t.foliage.length} foliage kinds`
    );
}
const terrain = reader.terrain();
if (!terrain) {
  console.log('  no terrain');
  process.exit(0);
}
terrain.decodeAll();
check(
  'ChunkIndex.bin',
  db.readFile('World/0/Terrain/ChunkIndex.bin'),
  terrain.chunkIndex().toBytes()
);
check(
  'Foliage.bin',
  db.readFile('World/0/Terrain/Foliage.bin'),
  terrain.removedFoliage.toBytes()
);
for (const { coord, chunk } of terrain.chunks()) {
  const name = brdb.chunkFileName(coord);
  const samples = chunk
    .cubes()
    .reduce((n, cube) => n + cube.voxels().numSamples(), 0);
  console.log(
    `  chunk ${name}: v${
      chunk.version
    }, ${chunk.numCubes()} cubes, ${samples} samples`
  );
  check(name, db.readFile(`World/0/Terrain/Chunks/${name}`), chunk.toBytes());
}
console.log(failures === 0 ? 'ALL OK' : 'FAILURES');
if (failures > 0) process.exit(1);

if (output) {
  const tree = db.toPending();
  brdb.setPendingNode(tree, 'World/0/Terrain', terrain.toPending());
  if (env)
    brdb.setPendingNode(tree, 'World/0/Environment.bp', {
      type: 'file',
      content: env.toBytes(),
    });
  const out = await Brdb.create(output);
  out.writePending('Terrain rewritten by brs-js', tree);
  out.close();
  console.log(`wrote ${output}`);
}
db.close();
