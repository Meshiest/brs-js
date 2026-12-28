// .brdb container: the same virtual filesystem as .brz, stored in SQLite
// with content-addressed blobs and soft-delete revision history. This module
// is engine-free: it speaks to any handle satisfying BrdbSqlite (better-
// sqlite3 does structurally). The static openers below lazily load
// better-sqlite3 so the web bundle never needs it.
import { blake3 } from '@noble/hashes/blake3.js';
import { decompress as zstdDecompress } from 'fzstd';
import { DEFAULT_MAX_BLOB_BYTES } from './brz';
import type { BrzLimits, Compressor } from './brz';
import type { FoundFile, SavedPath, WorldFs } from './fs';
import { convertedFile, file, isCurrent, savedFile } from './pending';
import type { PendingEntry, PendingNode } from './pending';
import { WorldReader } from './reader';
import { includesSchema, newestFiles, schemaPathOf } from './recode';
import {
  saveToPendingFs,
  World,
  WriteBrzInput,
  WriteBrzOptions,
} from './world';

export interface BrdbStatement {
  run(...params: unknown[]): { lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface BrdbSqlite {
  exec(sql: string): unknown;
  prepare(sql: string): BrdbStatement;
  close(): void;
}

export interface BrdbBlob {
  blobId: number;
  compression: number;
  sizeUncompressed: number;
  sizeCompressed: number;
  deltaBaseId: number | null;
  hash: Uint8Array;
  content: Uint8Array;
}

export interface BrdbRevision {
  revisionId: number;
  description: string;
  createdAt: number;
}

export interface WritePendingOptions {
  /** Revision timestamp in unix seconds. Defaults to the wall clock. A file
   * is read with the schema that was live on its date, so a date that
   * isn't after the newest file or folder in the database is raised to one
   * second after it. */
  createdAt?: number;
  /** Blob compressor. undefined uses the instance default (zstd level 14
   * when opened through the lazy openers); null stores raw. */
  compress?: Compressor | null;
}

// The exact statement text matters: SQLite stores CREATE statements verbatim
// in sqlite_schema, and the parity suite compares this against databases
// created by the reference implementation (whose DDL indents columns with
// four tabs and closing parens with three).
const C = '\n\t\t\t\t';
const E = '\n\t\t\t';
export const BRDB_SQLITE_SCHEMA =
  `CREATE TABLE blobs (${C}blob_id INTEGER PRIMARY KEY,${C}compression INTEGER,` +
  `${C}size_uncompressed INTEGER,${C}size_compressed INTEGER,` +
  `${C}delta_base_id INTEGER REFERENCES blobs(blob_id),${C}hash BLOB,` +
  `${C}content BLOB${E});\n` +
  `CREATE TABLE revisions (${C}revision_id INTEGER PRIMARY KEY,` +
  `${C}description TEXT,${C}created_at INTEGER${E});\n` +
  `CREATE TABLE folders (${C}folder_id INTEGER PRIMARY KEY,` +
  `${C}parent_id INTEGER REFERENCES folders(folder_id),${C}name TEXT,` +
  `${C}created_at INTEGER,${C}deleted_at INTEGER${E});\n` +
  `CREATE TABLE files (${C}file_id INTEGER PRIMARY KEY,` +
  `${C}parent_id INTEGER REFERENCES folders(folder_id),${C}name TEXT,` +
  `${C}content_id INTEGER REFERENCES blobs(blob_id),${C}created_at INTEGER,` +
  `${C}deleted_at INTEGER${E});\n` +
  'CREATE INDEX blobs_size_hash ON blobs(size_uncompressed, hash);\n' +
  'CREATE INDEX folders_parent_name_deleted ON folders(parent_id, name, deleted_at);\n' +
  'CREATE INDEX files_parent_name_deleted ON files(parent_id, name, deleted_at);';

const REQUIRED_TABLES = ['blobs', 'revisions', 'folders', 'files'] as const;

const now = () => Math.floor(Date.now() / 1000);

// src/ stays isomorphic (no @types/node), so Buffer has no ambient type here.
// This module-local declaration describes just enough of the real Node global
// to type the guarded access below; it shadows (does not conflict with) the
// full Node typing that test/tsconfig.json brings in for the test suite.
declare const Buffer:
  | {
      from(
        data: ArrayBufferLike | Uint8Array,
        byteOffset?: number,
        length?: number
      ): Uint8Array;
    }
  | undefined;

/** Bind bytes as a BLOB parameter. better-sqlite3 requires Buffer; when
 * unavailable (browser engines), pass the Uint8Array through. */
const asBlob = (bytes: Uint8Array): Uint8Array =>
  typeof Buffer === 'undefined'
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

declare const process: { getBuiltinModule?(name: string): any } | undefined;

/** A node builtin without any import machinery (bundler inert and safe
 * under test runners that cannot compile dynamic import at runtime).
 * Null outside node or below Node 22.3. */
const builtin = (name: string): any => {
  try {
    return typeof process !== 'undefined'
      ? process?.getBuiltinModule?.(name) ?? null
      : null;
  } catch {
    return null;
  }
};

/** Dynamic import kept opaque so bundlers never try to resolve engine or
 * node-builtin specifiers; the web bundle stays SQLite-free. Constructed
 * lazily so merely loading the library never evaluates code under a CSP
 * that bans eval. */
let dynamicImport: ((specifier: string) => Promise<any>) | null = null;
const loadModule = (specifier: string): Promise<any> => {
  dynamicImport ??= new Function(
    'specifier',
    'return import(specifier)'
  ) as any;
  return dynamicImport!(specifier);
};

interface SerializableSqlite extends BrdbSqlite {
  serialize(): Uint8Array;
}

async function engine(): Promise<
  new (
    source: string | Uint8Array,
    options?: { readonly?: boolean; fileMustExist?: boolean }
  ) => SerializableSqlite
> {
  try {
    const mod: any = await (
      Brdb.engineLoader ?? (() => loadModule('better-sqlite3'))
    )();
    return mod.default ?? mod;
  } catch {
    throw new Error(
      'brdb: the Brdb openers require better-sqlite3 (npm install better-sqlite3), or wrap your own handle with new Brdb(db)'
    );
  }
}

function nodeZstd(): Compressor | null {
  const zlib = builtin('node:zlib');
  if (typeof zlib?.zstdCompressSync !== 'function') return null;
  const level = zlib.constants.ZSTD_c_compressionLevel;
  return data =>
    new Uint8Array(zlib.zstdCompressSync(data, { params: { [level]: 14 } }));
}

/** The last row of each name. */
const newestByName = <T extends { name: string }>(rows: T[]): T[] => [
  ...new Map(rows.map(r => [r.name, r])).values(),
];

export class Brdb implements WorldFs {
  /** Override how the better-sqlite3 module is resolved. Useful when a
   * bundler or test runner cannot execute a native dynamic import. */
  static engineLoader: (() => Promise<unknown>) | null = null;

  /** zstd compressor applied to new blobs when no per-write compressor is
   * given. The lazy openers set this; a directly-wrapped handle has none. */
  defaultCompress: Compressor | null = null;

  /** Caps on what reading this database may allocate; worldReader() passes
   * them on. */
  limits: BrzLimits = {};

  constructor(readonly db: BrdbSqlite) {
    for (const t of REQUIRED_TABLES) {
      const row = this.db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?"
        )
        .get(t);
      if (!row) throw new Error(`brdb: missing required table '${t}'`);
    }
  }

  private readonly statements = new Map<string, BrdbStatement>();

  /** A statement that is prepared once: looking up a path runs several. */
  private statement(sql: string): BrdbStatement {
    let statement = this.statements.get(sql);
    if (!statement)
      this.statements.set(sql, (statement = this.db.prepare(sql)));
    return statement;
  }

  /** Create-container semantics on any handle: run the DDL and stamp the
   * initial revision. Throws when the database already holds a world. */
  static init(db: BrdbSqlite, createdAt: number = now()): Brdb {
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all() as any[];
    if (tables.some(t => REQUIRED_TABLES.includes(t.name)))
      throw new Error(
        'brdb: this database already holds a world: use Brdb.open or Brdb.openOrCreate to write to it'
      );
    db.exec(BRDB_SQLITE_SCHEMA);
    const brdb = new Brdb(db);
    brdb.createRevision('Initial Revision', createdAt);
    return brdb;
  }

  /** Construct create/open semantics on a handle, closing it if construction
   * (the DDL or the required-table guard) throws so a failed opener never
   * leaks the underlying handle (and, on Windows, never leaves it locked). */
  private static async wrap(db: BrdbSqlite, init: boolean): Promise<Brdb> {
    try {
      const brdb = init ? Brdb.init(db) : new Brdb(db);
      brdb.defaultCompress = nodeZstd();
      return brdb;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /** Open an existing database file. Rejects (without creating a file) when
   * the path does not already exist. */
  static async open(path: string): Promise<Brdb> {
    return Brdb.wrap(
      new (await engine())(path, { fileMustExist: true }),
      false
    );
  }

  /** Open an existing database file read-only. Rejects (without creating a
   * file) when the path does not already exist. */
  static async openReadonly(path: string): Promise<Brdb> {
    return Brdb.wrap(
      new (await engine())(path, { readonly: true, fileMustExist: true }),
      false
    );
  }

  /** Create a new database file (container schema + initial revision).
   * Rejects when the file already holds a world. */
  static async create(path: string): Promise<Brdb> {
    return Brdb.wrap(new (await engine())(path), true);
  }

  /** Open the file if it exists, otherwise create it. */
  static async openOrCreate(path: string): Promise<Brdb> {
    const fs = builtin('node:fs');
    if (!fs)
      throw new Error(
        'brdb: openOrCreate requires node 22.3 or newer; call open or create explicitly'
      );
    return fs.existsSync(path) ? Brdb.open(path) : Brdb.create(path);
  }

  /** New in-memory database. */
  static async memory(): Promise<Brdb> {
    return Brdb.wrap(new (await engine())(':memory:'), true);
  }

  /** Open a database from serialized bytes. */
  static async fromBytes(bytes: Uint8Array): Promise<Brdb> {
    return Brdb.wrap(new (await engine())(Buffer.from(bytes)), false);
  }

  /** Serialize the database to bytes (requires a better-sqlite3 handle). */
  toBytes(): Uint8Array {
    const serialize = (this.db as Partial<SerializableSqlite>).serialize;
    if (typeof serialize !== 'function')
      throw new Error(
        'brdb: toBytes requires a better-sqlite3 database handle'
      );
    return new Uint8Array(serialize.call(this.db));
  }

  /** Write a world save as one revision: a World builder instance or a
   * legacy .brs-shaped save object. */
  save(
    description: string,
    save: WriteBrzInput | World,
    options: Omit<WriteBrzOptions, 'compress'> & WritePendingOptions = {}
  ): void {
    this.writePending(
      description,
      save instanceof World
        ? save.toPendingFs(options)
        : saveToPendingFs(save, options),
      options
    );
  }

  /** Lazy world reader over this database (same surface as .brz reading).
   * The reader caches decoded metadata (GlobalData, Owners, Bundle/World
   * JSON, and the list of gridIds) for its lifetime; if this Brdb is written
   * to (save/writePending) after the reader is created, construct a fresh
   * worldReader() rather than reusing the old one, or later reads may mix
   * stale cached metadata with newly written chunk data. */
  worldReader(): WorldReader {
    return new WorldReader(this, 0, this.limits);
  }

  sqliteSchema(): string {
    return (this.db.prepare('SELECT sql FROM sqlite_schema').all() as any[])
      .map(r => r.sql)
      .join('\n');
  }

  createRevision(description: string, createdAt: number = now()): number {
    return Number(
      this.db
        .prepare(
          'INSERT INTO revisions (description, created_at) VALUES (?, ?);'
        )
        .run(description, createdAt).lastInsertRowid
    );
  }

  revisions(): BrdbRevision[] {
    return (
      this.db
        .prepare(
          'SELECT revision_id, description, created_at FROM revisions ORDER BY revision_id;'
        )
        .all() as any[]
    ).map(r => ({
      revisionId: Number(r.revision_id),
      description: String(r.description),
      createdAt: Number(r.created_at),
    }));
  }

  insertFolder(
    name: string,
    parentId: number | null,
    createdAt: number
  ): number {
    return Number(
      this.db
        .prepare(
          'INSERT INTO folders (name, parent_id, created_at) VALUES (?, ?, ?);'
        )
        .run(name, parentId, createdAt).lastInsertRowid
    );
  }

  insertFile(
    name: string,
    parentId: number | null,
    contentId: number,
    createdAt: number
  ): number {
    return Number(
      this.db
        .prepare(
          'INSERT INTO files (name, parent_id, content_id, created_at) VALUES (?, ?, ?, ?);'
        )
        .run(name, parentId, contentId, createdAt).lastInsertRowid
    );
  }

  /** Insert a blob (dedup by hash + uncompressed size), compressing when the
   * compressor yields something strictly smaller. */
  insertBlob(
    content: Uint8Array,
    hash: Uint8Array,
    compress: Compressor | null
  ): number {
    const existing = this.findBlobByHash(content.length, hash);
    if (existing) return existing.blobId;
    const sizeUncompressed = content.length;
    let sizeCompressed = sizeUncompressed;
    let compression = 0;
    let stored = content;
    const compressed = compress ? compress(content) : null;
    if (compressed && compressed.length < sizeUncompressed) {
      sizeCompressed = compressed.length;
      compression = 1;
      stored = compressed;
    }
    return Number(
      this.db
        .prepare(
          'INSERT INTO blobs (compression, size_uncompressed, size_compressed, delta_base_id, hash, content) VALUES (?, ?, ?, ?, ?, ?);'
        )
        .run(
          compression,
          sizeUncompressed,
          sizeCompressed,
          null,
          asBlob(hash),
          asBlob(stored)
        ).lastInsertRowid
    );
  }

  findBlobByHash(size: number, hash: Uint8Array): BrdbBlob | null {
    const row = this.statement(
      'SELECT blob_id, compression, size_uncompressed, size_compressed, delta_base_id, hash, content FROM blobs WHERE hash = ? AND size_uncompressed = ? LIMIT 1;'
    ).get(asBlob(hash), size);
    return row ? rowToBlob(row) : null;
  }

  findBlob(contentId: number): BrdbBlob {
    const row = this.statement(
      'SELECT blob_id, compression, size_uncompressed, size_compressed, delta_base_id, hash, content FROM blobs WHERE blob_id = ?;'
    ).get(contentId);
    if (!row) throw new Error(`brdb: blob ${contentId} not found`);
    return rowToBlob(row);
  }

  deleteFile(fileId: number, deletedAt: number): void {
    this.statement('UPDATE files SET deleted_at = ? WHERE file_id = ?;').run(
      deletedAt,
      fileId
    );
  }

  deleteFolder(folderId: number, deletedAt: number): void {
    this.statement(
      'UPDATE folders SET deleted_at = ? WHERE folder_id = ?;'
    ).run(deletedAt, folderId);
  }

  // A save the game was stopped in the middle of can leave two live rows of
  // the same name. The newest one counts, here and wherever rows are listed.
  findFolder(parentId: number | null, name: string): number | null {
    const row = this.statement(
      `SELECT folder_id FROM folders WHERE parent_id ${
        parentId === null ? 'IS NULL' : '= ?'
      } AND name = ? AND deleted_at IS NULL ORDER BY created_at DESC, folder_id DESC LIMIT 1;`
    ).get(...(parentId === null ? [name] : [parentId, name]));
    return row ? Number((row as any).folder_id) : null;
  }

  /** Like findFolder, but resolves against the tree as of a revision date
   * instead of the current tree. Used by findFileByPathAtRevision so an
   * ancestor folder that was soft-deleted after `date` does not hide a file
   * that was still live at `date`. */
  findFolderAtRevision(
    parentId: number | null,
    name: string,
    date: number
  ): number | null {
    const row = this.statement(
      `SELECT folder_id FROM folders WHERE parent_id ${
        parentId === null ? 'IS NULL' : '= ?'
      } AND name = ? AND created_at <= ? AND (deleted_at IS NULL OR deleted_at > ?) ORDER BY created_at DESC, folder_id DESC LIMIT 1;`
    ).get(
      ...(parentId === null ? [name, date, date] : [parentId, name, date, date])
    );
    return row ? Number((row as any).folder_id) : null;
  }

  findFile(parentId: number | null, name: string): FoundFile | null {
    const row = this.statement(
      `SELECT content_id, created_at FROM files WHERE parent_id ${
        parentId === null ? 'IS NULL' : '= ?'
      } AND name = ? AND deleted_at IS NULL ORDER BY created_at DESC, file_id DESC LIMIT 1;`
    ).get(...(parentId === null ? [name] : [parentId, name]));
    return row ? rowToFound(row) : null;
  }

  findFileAtRevision(
    parentId: number | null,
    name: string,
    date: number
  ): FoundFile | null {
    const row = this.statement(
      `SELECT content_id, created_at FROM files WHERE parent_id ${
        parentId === null ? 'IS NULL' : '= ?'
      } AND name = ? AND created_at <= ? AND (deleted_at IS NULL OR deleted_at > ?) ORDER BY created_at DESC, file_id DESC LIMIT 1;`
    ).get(
      ...(parentId === null ? [name, date, date] : [parentId, name, date, date])
    );
    return row ? rowToFound(row) : null;
  }

  close(): void {
    this.db.close();
  }

  /** The newest date of a file or folder, deleted ones included. */
  private newestDate(): number {
    const row = this.db
      .prepare(
        `SELECT max(date) AS date FROM (
          SELECT max(created_at) AS date FROM files
          UNION ALL SELECT max(deleted_at) FROM files
          UNION ALL SELECT max(created_at) FROM folders
          UNION ALL SELECT max(deleted_at) FROM folders
        );`
      )
      .get() as any;
    return Number(row.date ?? 0);
  }

  /** Merge a COMPLETE pending tree against the current tree in one
   * transaction: identical files are noops, changed files are soft-deleted
   * and reinserted, and existing entries absent from the pending tree are
   * soft-deleted recursively. Only SchemaIndex.mps gets a new row on every
   * write (see refreshSchemaIndex). */
  writePending(
    description: string,
    pending: PendingEntry[],
    options: WritePendingOptions = {}
  ): void {
    // A file is read with the schema that was live at its date, so two writes
    // can't share one.
    const createdAt = Math.max(
      options.createdAt ?? now(),
      this.newestDate() + 1
    );
    const compress =
      options.compress === undefined ? this.defaultCompress : options.compress;
    this.db.exec('BEGIN');
    try {
      this.createRevision(description, createdAt);
      const write: Write = {
        createdAt,
        compress,
        written: [],
        kept: [],
        additions: [],
      };
      this.mergeFolder(null, '', pending, write);
      this.writeAdditions(write);
      this.redateKept(write);
      this.refreshSchemaIndex(createdAt);
      this.db.exec('COMMIT');
    } catch (err) {
      // Some SQLite error classes (SQLITE_FULL, SQLITE_IOERR, SQLITE_NOMEM)
      // auto-rollback the transaction before the throw reaches here; an
      // explicit ROLLBACK would then fail with its own unrelated error and
      // mask the original one. Swallow that failure so `err` always wins.
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // transaction already rolled back by SQLite
      }
      throw err;
    }
  }

  /** Converted files that were changed can need types and assets that the
   * schemas and name tables of this database don't have yet. */
  private writeAdditions(write: Write): void {
    for (const { row, parentId, node, usedBy } of write.additions)
      if (write.written.some(usedBy))
        this.replaceFile(row, parentId, node, write);
  }

  private replaceFile(
    row: FileRow,
    parentId: number | null,
    node: PendingNode & { type: 'file' },
    { createdAt, compress }: Write
  ): void {
    this.deleteFile(row.fileId, createdAt);
    const contentId = this.insertBlob(
      node.content,
      blake3(node.content),
      compress
    );
    this.insertFile(row.name, parentId, contentId, createdAt);
  }

  /** A file is read with the schema that was live when its row was written.
   * One encoded with the newest schema needs a new row when that schema
   * changed since, even if its bytes are the same. Types that were only added
   * change nothing for it. */
  private redateKept({ kept, createdAt }: Write): void {
    const reader = this.worldReader();
    const stillReads = new Map<string, boolean>();
    for (const { row, parentId, schemaPath } of kept) {
      const key = `${schemaPath}@${row.createdAt}`;
      let same = stillReads.get(key);
      if (same === undefined) {
        const newest = this.findFileByPath(schemaPath);
        const own = this.findFileByPathAtRevision(schemaPath, row.createdAt);
        same =
          !newest ||
          own?.contentId === newest.contentId ||
          (own !== null &&
            includesSchema(
              reader.schema(schemaPath),
              reader.schemaAt(schemaPath, row.createdAt)
            ));
        stillReads.set(key, same);
      }
      if (same || row.contentId === null) continue;
      this.deleteFile(row.fileId, createdAt);
      this.insertFile(row.name, parentId, row.contentId, createdAt);
    }
  }

  /** Give SchemaIndex.mps a row dated to this revision even when its content
   * is unchanged. The game reads each schema as of the date of that row, so
   * with an older one it would decode new chunks with old schemas. */
  private refreshSchemaIndex(createdAt: number): void {
    const rows = this.db
      .prepare(
        "SELECT file_id, parent_id, content_id FROM files WHERE name = 'SchemaIndex.mps' AND deleted_at IS NULL AND content_id IS NOT NULL AND created_at < ?;"
      )
      .all(createdAt) as any[];
    for (const r of rows) {
      this.deleteFile(Number(r.file_id), createdAt);
      this.insertFile(
        'SchemaIndex.mps',
        r.parent_id === null ? null : Number(r.parent_id),
        Number(r.content_id),
        createdAt
      );
    }
  }

  /** The live folders in a folder, older ones of the same name first. */
  private currentFolders(
    parentId: number | null
  ): { folderId: number; name: string }[] {
    const stmt = this.statement(
      `SELECT folder_id, name FROM folders WHERE parent_id ${
        parentId === null ? 'IS NULL' : '= ?'
      } AND deleted_at IS NULL ORDER BY name, created_at, folder_id;`
    );
    const rows = (parentId === null ? stmt.all() : stmt.all(parentId)) as any[];
    return rows.map(r => ({
      folderId: Number(r.folder_id),
      name: String(r.name),
    }));
  }

  /** The live files in a folder, older ones of the same name first. */
  private currentFiles(parentId: number | null): FileRow[] {
    const stmt = this.statement(
      `SELECT file_id, name, content_id, created_at FROM files WHERE parent_id ${
        parentId === null ? 'IS NULL' : '= ?'
      } AND deleted_at IS NULL ORDER BY name, created_at, file_id;`
    );
    const rows = (parentId === null ? stmt.all() : stmt.all(parentId)) as any[];
    return rows.map(r => ({
      fileId: Number(r.file_id),
      name: String(r.name),
      contentId: r.content_id === null ? null : Number(r.content_id),
      createdAt: Number(r.created_at),
    }));
  }

  private mergeFolder(
    parentId: number | null,
    path: string,
    changes: PendingEntry[],
    write: Write
  ): void {
    const { createdAt } = write;
    const folders = new Map<string, number>();
    for (const { name, folderId } of this.currentFolders(parentId)) {
      const older = folders.get(name);
      if (older !== undefined) this.deleteFolderRecursive(older, createdAt);
      folders.set(name, folderId);
    }
    const files = new Map<string, FileRow>();
    for (const f of this.currentFiles(parentId)) {
      const older = files.get(f.name);
      if (older) this.deleteFile(older.fileId, createdAt);
      files.set(f.name, f);
    }
    const seen = new Set<string>();
    for (const [name, node] of changes) {
      if (seen.has(name))
        throw new Error(`brdb: duplicate name '${name}' in pending tree`);
      seen.add(name);
      if (node.type === 'folder') {
        if (files.has(name))
          throw new Error(
            `brdb: pending folder '${name}' collides with an existing file`
          );
        const existing = folders.get(name);
        if (existing !== undefined)
          this.mergeFolder(existing, `${path}${name}/`, node.children, write);
        else this.insertPending(name, parentId, path, node, write);
      } else {
        if (folders.has(name))
          throw new Error(
            `brdb: pending file '${name}' collides with an existing folder`
          );
        const existing = files.get(name);
        if (existing === undefined) {
          this.insertPending(name, parentId, path, node, write);
          continue;
        }
        const saved = savedFile(node, this.db);
        if (
          saved &&
          saved.contentId === existing.contentId &&
          saved.createdAt === existing.createdAt
        ) {
          const { usedBy } = saved;
          if (usedBy)
            write.additions.push({ row: existing, parentId, node, usedBy });
          continue;
        }
        const hash = blake3(node.content);
        const blob = this.findBlobByHash(node.content.length, hash);
        if (blob && existing.contentId === blob.blobId) {
          const schemaPath = isCurrent(node) ? schemaPathOf(path + name) : null;
          if (schemaPath)
            write.kept.push({ row: existing, parentId, schemaPath });
          continue;
        }
        this.replaceFile(existing, parentId, node, write);
        write.written.push(path + name);
      }
    }
    for (const [name, folderId] of folders)
      if (!seen.has(name)) this.deleteFolderRecursive(folderId, createdAt);
    for (const [name, f] of files)
      if (!seen.has(name)) this.deleteFile(f.fileId, createdAt);
  }

  private insertPending(
    name: string,
    parentId: number | null,
    path: string,
    node: PendingNode,
    write: Write
  ): void {
    const { createdAt, compress } = write;
    if (node.type === 'folder') {
      // The reference writer stamps freshly-inserted folders with the wall
      // clock rather than the revision timestamp; we use the revision
      // timestamp for both (content-equivalent, deterministic under an
      // injected createdAt).
      const folderId = this.insertFolder(name, parentId, createdAt);
      const seen = new Set<string>();
      for (const [childName, child] of node.children) {
        if (seen.has(childName))
          throw new Error(
            `brdb: duplicate name '${childName}' in pending tree`
          );
        seen.add(childName);
        this.insertPending(
          childName,
          folderId,
          `${path}${name}/`,
          child,
          write
        );
      }
    } else {
      const contentId = this.insertBlob(
        node.content,
        blake3(node.content),
        compress
      );
      this.insertFile(name, parentId, contentId, createdAt);
      write.written.push(path + name);
    }
  }

  private deleteFolderRecursive(folderId: number, deletedAt: number): void {
    this.deleteFolder(folderId, deletedAt);
    for (const child of this.currentFolders(folderId))
      this.deleteFolderRecursive(child.folderId, deletedAt);
    for (const f of this.currentFiles(folderId))
      this.deleteFile(f.fileId, deletedAt);
  }

  /** Resolve a folder path. '' is the root. With no date, resolves against
   * the current tree; with a date, resolves each segment against the tree
   * as of that revision (see findFolderAtRevision). */
  private folderIdOf(path: string, date?: number): number | null {
    if (path === '') return null;
    let id: number | null = null;
    for (const part of path.split('/')) {
      // Real crate-written databases stamp a freshly inserted folder with
      // the wall clock mid-transaction, so a folder's created_at can be
      // LATER than the files it contains (the revision/file timestamps are
      // captured once at transaction start). When the at-revision lookup
      // misses for that reason, fall back to the current tree so such an
      // ancestor still resolves; a folder deleted after `date` is still
      // caught by the at-revision branch first.
      const next =
        date === undefined
          ? this.findFolder(id, part)
          : this.findFolderAtRevision(id, part, date) ??
            this.findFolder(id, part);
      if (next === null) return null;
      id = next;
    }
    return id;
  }

  findFileByPath(path: string): FoundFile | null {
    if (path.startsWith('/'))
      throw new Error('brdb: absolute paths not allowed');
    const slash = path.lastIndexOf('/');
    const parent = slash === -1 ? '' : path.slice(0, slash);
    const parentId = this.folderIdOf(parent);
    if (parent !== '' && parentId === null) return null;
    return this.findFile(parentId, path.slice(slash + 1));
  }

  /** Both folders and the leaf file resolve against the tree as of `date`,
   * so a file is still reachable at a date before an ancestor folder was
   * later soft-deleted. */
  findFileByPathAtRevision(path: string, date: number): FoundFile | null {
    if (path.startsWith('/'))
      throw new Error('brdb: absolute paths not allowed');
    const slash = path.lastIndexOf('/');
    const parent = slash === -1 ? '' : path.slice(0, slash);
    const parentId = this.folderIdOf(parent, date);
    if (parent !== '' && parentId === null) return null;
    return this.findFileAtRevision(parentId, path.slice(slash + 1), date);
  }

  childFolders(path: string): string[] {
    const parentId = this.folderIdOf(path);
    if (path !== '' && parentId === null) return [];
    return newestByName(this.currentFolders(parentId)).map(f => f.name);
  }

  childFiles(path: string): string[] {
    const parentId = this.folderIdOf(path);
    if (path !== '' && parentId === null) return [];
    return newestByName(this.currentFiles(parentId)).map(f => f.name);
  }

  /** See WorldFs. Of files or folders with one name, the newest counts. */
  filesBefore(path: string, date: number): SavedPath[] {
    const root = this.folderIdOf(path);
    if (path !== '' && root === null) return [];
    const newest = (table: string, id: string) =>
      `${table}.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM ${table}s AS o
        WHERE o.parent_id IS ${table}.parent_id AND o.name = ${table}.name
        AND o.deleted_at IS NULL AND (o.created_at > ${table}.created_at OR
        (o.created_at = ${table}.created_at AND o.${id} > ${table}.${id})))`;
    const rows = this.db
      .prepare(
        `WITH RECURSIVE below(id, path) AS (
          SELECT ${root ?? 'NULL'}, ?
          UNION ALL
          SELECT folder.folder_id, below.path || folder.name || '/'
          FROM below JOIN folders AS folder ON folder.parent_id IS below.id
          WHERE ${newest('folder', 'folder_id')}
        )
        SELECT below.path || file.name AS path, file.content_id, file.created_at
        FROM below JOIN files AS file ON file.parent_id IS below.id
        WHERE file.created_at < ? AND ${newest('file', 'file_id')};`
      )
      .all(path === '' ? '' : `${path}/`, date) as any[];
    return rows.map(row => ({ path: String(row.path), ...rowToFound(row) }));
  }

  /** Decompressed blob content. Empty files (contentId -1) yield empty
   * bytes, matching the .brz reader's documented deviation. */
  readBlob(contentId: number): Uint8Array {
    if (contentId === -1) return new Uint8Array(0);
    const blob = this.findBlob(contentId);
    if (blob.deltaBaseId !== null)
      throw new Error('brdb: delta blobs are not supported');
    const maxBlobBytes = this.limits.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
    if (blob.sizeUncompressed > maxBlobBytes)
      throw new Error(
        `brdb: file is ${blob.sizeUncompressed} bytes, over the ${maxBlobBytes}-byte limit`
      );
    let content = blob.content;
    if (blob.compression === 1)
      content = zstdDecompress(content, new Uint8Array(blob.sizeUncompressed));
    else if (blob.compression !== 0)
      throw new Error(`brdb: unknown blob compression ${blob.compression}`);
    if (content.length !== blob.sizeUncompressed)
      throw new Error('brdb: blob uncompressed size mismatch');
    return content;
  }

  readFile(path: string): Uint8Array {
    const found = this.findFileByPath(path);
    if (!found) throw new Error(`brdb: file not found: ${path}`);
    return this.readBlob(found.contentId);
  }

  /** The full current tree as a pending tree (folders first, then files,
   * each in name order). The tree has no revisions, so a file last written
   * under an older schema than the newest is encoded again with the newest
   * when its content is read, as it is to write the tree to another file.
   * That throws, naming the file and field, when it would lose data. Written
   * back to this database with writePending, such a file is left alone. */
  toPending(): PendingEntry[] {
    const read = newestFiles(this.worldReader());
    const copy = (path: string, row: FileRow): PendingNode => {
      const contentId = row.contentId ?? -1;
      const { createdAt } = row;
      const copied = read(path, { contentId, createdAt });
      if ('bytes' in copied) return file(copied.bytes);
      const { convert, usedBy } = copied;
      const source = this.db;
      return convertedFile(convert, { source, contentId, createdAt, usedBy });
    };
    const walk = (parentId: number | null, path: string): PendingEntry[] => {
      const out: PendingEntry[] = [];
      for (const f of newestByName(this.currentFolders(parentId)))
        out.push([
          f.name,
          { type: 'folder', children: walk(f.folderId, `${path}${f.name}/`) },
        ]);
      for (const f of newestByName(this.currentFiles(parentId)))
        out.push([f.name, copy(path + f.name, f)]);
      return out;
    };
    return walk(null, '');
  }
}

interface FileRow {
  fileId: number;
  name: string;
  contentId: number | null;
  createdAt: number;
}

/** One writePending call. */
interface Write {
  createdAt: number;
  compress: Compressor | null;
  /** the paths of the files with new content */
  written: string[];
  /** rows that were kept for files encoded with the tree's own schemas */
  kept: { row: FileRow; parentId: number | null; schemaPath: string }[];
  /** untouched files with entries for converted files: see SavedFile.usedBy */
  additions: {
    row: FileRow;
    parentId: number | null;
    node: PendingNode & { type: 'file' };
    usedBy: (path: string) => boolean;
  }[];
}

const rowToBlob = (row: any): BrdbBlob => ({
  blobId: Number(row.blob_id),
  compression: Number(row.compression),
  sizeUncompressed: Number(row.size_uncompressed),
  sizeCompressed: Number(row.size_compressed),
  deltaBaseId: row.delta_base_id === null ? null : Number(row.delta_base_id),
  hash: new Uint8Array(row.hash),
  content: new Uint8Array(row.content),
});

const rowToFound = (row: any): FoundFile => ({
  contentId: row.content_id === null ? -1 : Number(row.content_id),
  createdAt: Number(row.created_at),
});
