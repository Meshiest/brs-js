// Luau content packages (mods): a bundle.json with type "Mod", the define
// stage under define/, the server script under server/, and optionally a game
// mode under gamemode/. The game reads them packed as a .brz or as a loose
// folder in Saved/Mods/<mod id>/. Mirrors the crate's `Mod`.
//
// Nothing here touches the filesystem, so it works in a browser too: build a
// mod from files with Mod.fromFiles and save mod.toFiles() however the host
// allows (node:fs in Node, a download or the File System Access API in a
// browser).
import { BrzContainerOptions, writeBrzContainer } from './brz';
import { WorldFs } from './fs';
import { file, folder, PendingEntry, PendingNode } from './pending';
import { WorldReader } from './reader';
import {
  bundleDependency,
  BundleJson,
  defaultBundleJson,
  parseBundleJson,
  serializeBundleJson,
} from './world';

/** Whether `id` is a valid mod id: one or more of a-z, 0-9 and _. */
export function isValidModId(id: string): boolean {
  return /^[a-z0-9_]+$/.test(id);
}

/** A content ID, `package:path`, such as `base:weapons/pistol`. */
export interface ContentId {
  package: string;
  path: string;
}

/** Parse `package:path`; null unless the package is a valid mod id and the
 * path is not empty. */
export function parseContentId(id: string): ContentId | null {
  const colon = id.indexOf(':');
  if (colon === -1) return null;
  const pkg = id.slice(0, colon);
  const path = id.slice(colon + 1);
  return isValidModId(pkg) && path !== '' && !path.includes(':')
    ? { package: pkg, path }
    : null;
}

/** Whether `path` is a safe relative file path inside a mod: /-separated, no
 * empty, `.` or `..` segments, no `\`, `:` or NUL, no segment ending in a
 * dot or a space (Windows drops those), and no segment naming a Windows
 * device (`CON`, `NUL`, `COM1`, ... with or without an extension). */
export function isSafeModPath(path: string): boolean {
  return (
    path !== '' &&
    !/[\\:\0]/.test(path) &&
    path
      .split('/')
      .every(
        s =>
          s !== '' &&
          s !== '.' &&
          s !== '..' &&
          !/[. ]$/.test(s) &&
          !isWindowsDeviceName(s)
      )
  );
}

/** Whether a path segment names a Windows device, which opens the device
 * instead of a file whatever its extension (`nul.luau`, `COM1.json`). */
function isWindowsDeviceName(segment: string): boolean {
  const stem = segment.split('.')[0].replace(/ +$/, '');
  return /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])$/i.test(stem);
}

/** Something Mod.validate() found that the game would reject or that would
 * make the mod unsafe to unpack. */
export type ModProblem =
  | { kind: 'notAMod'; type: string }
  | { kind: 'invalidModId'; modId: string }
  | { kind: 'invalidDependency'; modId: string }
  | { kind: 'unsafePath'; path: string }
  | { kind: 'caseCollision'; paths: [string, string] }
  | { kind: 'noScripts' };

/** A Luau content package. `bundle` is its bundle.json; every other file
 * (scripts, game mode JSON, anything else it ships) is kept by path. */
export class Mod {
  /** The define stage's entry script. */
  static readonly DEFINE_ENTRY = 'define/define.luau';
  /** The server runtime's entry script. */
  static readonly SERVER_ENTRY = 'server/server.luau';
  /** The game mode manifest, present when the mod ships a game mode. */
  static readonly GAME_MODE_MANIFEST = 'gamemode/manifest.json';

  private readonly fileMap = new Map<string, Uint8Array>();

  private constructor(public bundle: BundleJson) {}

  /** An empty mod: a "Mod" bundle with this mod id and name, version
   * 1.0.0, no dependencies and no files. */
  static create(modId: string, name: string): Mod {
    return new Mod({
      ...defaultBundleJson(),
      type: 'Mod',
      modId,
      name,
      version: '1.0.0',
      description: '',
    });
  }

  /** Build a mod from its files by path, bundle.json among them (a loose
   * folder's files, or files picked in a browser). */
  static fromFiles(
    files: Iterable<[string, Uint8Array]> | Record<string, Uint8Array>
  ): Mod {
    const entries =
      Symbol.iterator in files
        ? [...(files as Iterable<[string, Uint8Array]>)]
        : Object.entries(files);
    const map = new Map(
      entries.map(([p, b]) => [p.replace(/\\/g, '/'), b] as const)
    );
    const bundle = map.get('bundle.json');
    if (!bundle) throw new Error('brdb: a mod needs a bundle.json');
    map.delete('bundle.json');
    const mod = new Mod(
      parseBundleJson(JSON.parse(new TextDecoder().decode(bundle)))
    );
    for (const [p, b] of [...map].sort(([a], [b]) => cmp(a, b)))
      mod.fileMap.set(p, b);
    return mod;
  }

  /** Read a mod from a reader over a .brz or .brdb. */
  static fromReader(reader: WorldReader | WorldFs): Mod {
    const fs = reader instanceof WorldReader ? reader.fs : reader;
    const files: [string, Uint8Array][] = [];
    const walk = (dir: string) => {
      const at = (n: string) => (dir ? `${dir}/${n}` : n);
      for (const n of fs.childFiles(dir))
        files.push([at(n), fs.readFile(at(n))]);
      for (const n of fs.childFolders(dir)) walk(at(n));
    };
    walk('');
    return Mod.fromFiles(files);
  }

  /** Read a packed mod (.brz bytes). */
  static fromBrz(data: Uint8Array): Mod {
    return Mod.fromReader(WorldReader.from(data));
  }

  /** The mod's id (bundle.json's modId). */
  get modId(): string {
    return this.bundle.modId;
  }

  /** Add a required dependency on another mod, such as ('base', '>=0.4.0'). */
  addDependency(modId: string, version: string): void {
    this.bundle.dependencies.push(bundleDependency(modId, version));
  }

  /** Every file but bundle.json, by path, in path order. */
  files(): [string, Uint8Array][] {
    return [...this.fileMap];
  }

  /** Every file including bundle.json (first), ready to save as a loose
   * folder. */
  toFiles(): [string, Uint8Array][] {
    return [
      [
        'bundle.json',
        new TextEncoder().encode(serializeBundleJson(this.bundle)),
      ],
      ...this.fileMap,
    ];
  }

  /** The file at `path`, or null. */
  file(path: string): Uint8Array | null {
    return this.fileMap.get(path) ?? null;
  }

  /** The text of the script (or other UTF-8 file) at `path`, or null. */
  script(path: string): string | null {
    const bytes = this.fileMap.get(path);
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  /** Add or replace the file at `path`; strings are written as UTF-8.
   * bundle.json is `bundle`, not a file. */
  setFile(path: string, content: Uint8Array | string): void {
    if (path.toLowerCase() === 'bundle.json' || !isSafeModPath(path))
      throw new Error(`brdb: unsafe mod file path: ${path}`);
    this.fileMap.set(
      path,
      typeof content === 'string' ? new TextEncoder().encode(content) : content
    );
    const sorted = [...this.fileMap].sort(([a], [b]) => cmp(a, b));
    this.fileMap.clear();
    for (const [p, b] of sorted) this.fileMap.set(p, b);
  }

  /** Remove the file at `path`, returning its content, or null. */
  removeFile(path: string): Uint8Array | null {
    const bytes = this.fileMap.get(path) ?? null;
    this.fileMap.delete(path);
    return bytes;
  }

  /** The Luau scripts of the define stage (under define/), in path order. */
  defineScripts(): string[] {
    return this.scriptsUnder('define/');
  }

  /** The Luau scripts of the server runtime (under server/), in path order. */
  serverScripts(): string[] {
    return this.scriptsUnder('server/');
  }

  private scriptsUnder(dir: string): string[] {
    return [...this.fileMap.keys()].filter(
      p => p.startsWith(dir) && p.endsWith('.luau')
    );
  }

  /** Whether the mod ships a game mode (gamemode/manifest.json). */
  hasGameMode(): boolean {
    return this.fileMap.has(Mod.GAME_MODE_MANIFEST);
  }

  /** What the game would reject, or what makes the mod unsafe to unpack.
   * Empty for a valid mod. */
  validate(): ModProblem[] {
    const problems: ModProblem[] = [];
    if (this.bundle.type !== 'Mod')
      problems.push({ kind: 'notAMod', type: this.bundle.type });
    if (!isValidModId(this.bundle.modId))
      problems.push({ kind: 'invalidModId', modId: this.bundle.modId });
    for (const d of this.bundle.dependencies)
      if (!isValidModId(d.modId))
        problems.push({ kind: 'invalidDependency', modId: d.modId });
    // bundle.json is written beside the files, so a file differing from it
    // only in case (Bundle.json) would overwrite it on Windows.
    const lower = new Map<string, string>([['bundle.json', 'bundle.json']]);
    for (const path of this.fileMap.keys()) {
      if (!isSafeModPath(path)) problems.push({ kind: 'unsafePath', path });
      const other = lower.get(path.toLowerCase());
      if (other !== undefined)
        problems.push({ kind: 'caseCollision', paths: [other, path] });
      lower.set(path.toLowerCase(), path);
    }
    if (
      !this.fileMap.has(Mod.DEFINE_ENTRY) &&
      !this.fileMap.has(Mod.SERVER_ENTRY)
    )
      problems.push({ kind: 'noScripts' });
    return problems;
  }

  /** The mod as a pending file tree (bundle.json first, then the files in
   * path order). Throws on an unsafe path. */
  toPendingFs(): PendingEntry[] {
    const root: PendingEntry[] = [];
    for (const [path, content] of this.toFiles()) {
      if (path !== 'bundle.json' && !isSafeModPath(path))
        throw new Error(`brdb: unsafe mod file path: ${path}`);
      insert(root, path, file(content));
    }
    return root;
  }

  /** The mod packed as .brz bytes, as br.Content.Pack packs it. */
  toBrz(options: BrzContainerOptions = {}): Uint8Array {
    return writeBrzContainer(this.toPendingFs(), options);
  }
}

// UTF-8 byte order (code point order), as the crate's BTreeMap sorts paths.
// Plain `<` compares UTF-16 code units, which puts characters above U+FFFF
// (surrogate pairs) before U+E000..U+FFFF; shift the code units so they
// compare as code points.
const codePointUnit = (u: number) =>
  u < 0xd800 ? u : u < 0xe000 ? u + 0x2000 : u - 0x800;
function cmp(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return codePointUnit(x) - codePointUnit(y);
  }
  return a.length - b.length;
}

function insert(children: PendingEntry[], path: string, node: PendingNode) {
  const slash = path.indexOf('/');
  if (slash === -1) {
    children.push([path, node]);
    return;
  }
  const name = path.slice(0, slash);
  let entry = children.find(([n]) => n === name);
  if (!entry) children.push((entry = [name, folder([])]));
  const dir = entry[1];
  if (dir.type === 'folder') insert(dir.children, path.slice(slash + 1), node);
}
