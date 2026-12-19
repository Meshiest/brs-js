import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  isSafeModPath,
  isValidModId,
  Mod,
  parseContentId,
} from '../../src/brdb/mods';

const FIXTURE = new URL('../fixtures/brdb/mod_raw.brz', import.meta.url);
const FIXTURE_DIR = fileURLToPath(
  new URL('../fixtures/brdb/mods/fixture_mod/', import.meta.url)
);

/** The crate's example_mod() fixture. */
function exampleMod(): Mod {
  const m = Mod.create('fixture_mod', 'Fixture Mod');
  m.addDependency('base', '>=0.4.0');
  m.setFile(Mod.DEFINE_ENTRY, 'require("./weapons/blaster")\n');
  m.setFile(
    'define/weapons/blaster.luau',
    'Content.Weapon.Copy("base:weapons/pistol", "fixture_mod:weapons/blaster", {})\n'
  );
  m.setFile(Mod.SERVER_ENTRY, 'print("fixture mod")\n');
  m.setFile(Mod.GAME_MODE_MANIFEST, '{}');
  return m;
}

describe('mods', () => {
  test('mod ids and content ids', () => {
    expect(isValidModId('base') && isValidModId('my_mod2')).toBe(true);
    for (const bad of ['', 'My', 'a-b']) expect(isValidModId(bad)).toBe(false);
    expect(parseContentId('base:weapons/pistol')).toEqual({
      package: 'base',
      path: 'weapons/pistol',
    });
    for (const bad of ['Weapon_Pistol', 'Base:x', 'base:', ':x', 'a:b:c'])
      expect(parseContentId(bad)).toBeNull();
  });

  test('safe paths', () => {
    for (const ok of ['define/define.luau', 'gamemode/teams/red team.json'])
      expect(isSafeModPath(ok)).toBe(true);
    for (const bad of [
      '',
      '/abs',
      '../up',
      'a/../b',
      'a//b',
      './a',
      'a\\b',
      'C:/x',
      'a/b.',
      'a/b ',
      'x\0',
      'define/nul.luau',
      'CON',
      'gamemode/com1.json',
      'a/Lpt9',
      'aux/x',
    ])
      expect(isSafeModPath(bad)).toBe(false);
    for (const ok of ['define/console.luau', 'com10.json', 'com0', 'nulls/x'])
      expect(isSafeModPath(ok)).toBe(true);
    const m = Mod.create('m', 'M');
    expect(() => m.setFile('../evil.luau', '')).toThrow();
    expect(() => m.setFile('bundle.json', '{}')).toThrow();
    expect(() => m.setFile('Bundle.json', '{}')).toThrow();
  });

  test('scripts and validation', () => {
    const m = exampleMod();
    expect(m.validate()).toEqual([]);
    expect(m.defineScripts()).toEqual([
      'define/define.luau',
      'define/weapons/blaster.luau',
    ]);
    expect(m.serverScripts()).toEqual(['server/server.luau']);
    expect(m.script(Mod.SERVER_ENTRY)).toBe('print("fixture mod")\n');
    expect(m.hasGameMode()).toBe(true);

    const enc = (s: string) => new TextEncoder().encode(s);
    const bad = Mod.fromFiles([
      ['bundle.json', enc('{"type":"World","modId":"Bad"}')],
      ['../x.luau', enc('')],
      ['A.txt', enc('')],
      ['Bundle.json', enc('')],
      ['a.txt', enc('')],
    ]);
    bad.addDependency('no-dashes', '');
    expect(bad.validate()).toEqual([
      { kind: 'notAMod', type: 'World' },
      { kind: 'invalidModId', modId: 'Bad' },
      { kind: 'invalidDependency', modId: 'no-dashes' },
      { kind: 'unsafePath', path: '../x.luau' },
      { kind: 'caseCollision', paths: ['bundle.json', 'Bundle.json'] },
      { kind: 'caseCollision', paths: ['A.txt', 'a.txt'] },
      { kind: 'noScripts' },
    ]);
    expect(() => bad.toPendingFs()).toThrow();
  });

  test('parses a hand-written bundle', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const m = Mod.fromFiles({
      'bundle.json': enc(
        '{"type":"Mod","modId":"zilla","name":"Zilla","version":"1.0.0","dependencies":[{"modId":"base","version":">=0.4.0"}]}'
      ),
      'server\\server.luau': enc('--'),
    });
    expect(m.modId).toBe('zilla');
    expect(m.bundle.dependencies[0]).toMatchObject({
      modId: 'base',
      type: 'Required',
      order: 'After',
    });
    expect(m.script(Mod.SERVER_ENTRY)).toBe('--');
  });

  test('orders paths by code point, as the crate does', () => {
    const m = Mod.create('my_mod', 'My Mod');
    // U+FF01 sorts before U+1F600 in UTF-8; UTF-16 code units would put
    // the surrogate pair first.
    m.setFile('assets/\u{1f600}.txt', 'b');
    m.setFile('assets/\uff01.txt', 'a');
    m.setFile('assets/z.txt', 'c');
    expect(m.files().map(([p]) => p)).toEqual([
      'assets/z.txt',
      'assets/\uff01.txt',
      'assets/\u{1f600}.txt',
    ]);
  });

  test('round trips through a brz', () => {
    const m = exampleMod();
    const back = Mod.fromBrz(m.toBrz());
    expect(back.bundle).toEqual(m.bundle);
    expect(back.files()).toEqual(m.files());
  });

  test.skipIf(!existsSync(FIXTURE))(
    'packs byte for byte what the crate packs',
    () => {
      const oracle = new Uint8Array(readFileSync(FIXTURE));
      expect(exampleMod().toBrz()).toEqual(oracle);
      const read = Mod.fromBrz(oracle);
      expect(read.bundle).toEqual(exampleMod().bundle);
      expect(read.validate()).toEqual([]);
    }
  );

  test.skipIf(!existsSync(FIXTURE) || !existsSync(FIXTURE_DIR))(
    "packs the crate's mod folder byte for byte",
    () => {
      const files = readdirSync(FIXTURE_DIR, {
        recursive: true,
        withFileTypes: true,
      })
        .filter(e => e.isFile())
        .map(e => {
          const full = join(e.parentPath, e.name);
          const rel = relative(FIXTURE_DIR, full);
          return [rel, new Uint8Array(readFileSync(full))] as [
            string,
            Uint8Array
          ];
        });
      const m = Mod.fromFiles(files);
      expect(m.toBrz()).toEqual(new Uint8Array(readFileSync(FIXTURE)));
    }
  );
});
