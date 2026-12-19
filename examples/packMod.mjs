// Pack a loose mod folder (bundle.json plus its scripts and files) into a
// .brz, after checking it the way the game would.
// Usage: node examples/packMod.mjs <mod folder> <out.brz>
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { lib } from './openWorld.mjs';

const [dir, outPath] = process.argv.slice(2);
if (!dir || !outPath) {
  console.error('usage: node examples/packMod.mjs <mod folder> <out.brz>');
  process.exit(1);
}

const files = readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile())
  .map(e => {
    const full = join(e.parentPath, e.name);
    return [relative(dir, full), new Uint8Array(readFileSync(full))];
  });
const mod = lib.Mod.fromFiles(files);
const problems = mod.validate();
if (problems.length) {
  for (const p of problems) console.error(`${dir}: ${JSON.stringify(p)}`);
  process.exit(1);
}
writeFileSync(outPath, mod.toBrz());
console.log(`packed ${mod.modId} (${files.length} files) into ${outPath}`);
