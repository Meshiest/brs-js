// Lazy .brz world reader. Schemas are parsed once and cached per archive
// path; chunk payloads are decoded on demand (never all at once); grids and
// entities are enumerated from the archive rather than assumed. Decoding
// always uses the ARCHIVE's own schemas: game-authored files may carry
// field sets that differ from the embedded (current) schemas, and a .brz
// holds exactly one schema per category.
import type { Collision, Owner, Vector } from '../brs/types';
import { bit } from './bits';
import { ByteReader } from './bytes';
import { BrzReader } from './brz';
import type { BrzLimits } from './brz';
import { ENTITY_TYPE_STRUCTS } from './componentDb';
import type { FoundFile, WorldFs } from './fs';
import { guidToUuid } from './guid';
import { EnvironmentPreset } from './preset';
import { BrdbSchema, BrdbValue } from './schema';
import {
  chunkFileName,
  RemovedFoliage,
  Terrain,
  TerrainChunk,
  TerrainChunkCoord,
  TerrainChunkIndex,
} from './terrain';
import {
  BundleJson,
  BundleLayout,
  bundleLayoutPath,
  CHUNK_HALF,
  CHUNK_SIZE,
  parseBundleJson,
} from './world';

export type { FoundFile, WorldFs } from './fs';

export const MAIN_GRID = 1;

export interface ChunkCoord {
  x: number;
  y: number;
  z: number;
}

export interface BrickChunkRef {
  index: ChunkCoord;
  /** how far the chunk is moved from `index` times its size: 0 in the main
   * grid, half a chunk in sub-grids. bricks() already includes it. */
  offset: ChunkCoord;
  size: number;
  numBricks: number;
  numComponents: number;
  numWires: number;
}

export interface EntityChunkRef {
  index: ChunkCoord;
  numEntities: number;
}

export interface EntityChunkIndex {
  nextPersistentIndex: number;
  chunks: EntityChunkRef[];
}

export interface ComponentInstance {
  typeName: string;
  structName: string | null;
  /** the owning brick's local index within its chunk */
  brickIndex: number;
  data: Record<string, BrdbValue> | null;
}

export interface WireEndpoint {
  /** the endpoint brick's local index within its chunk */
  brickIndex: number;
  componentType: string;
  port: string;
}

export interface RemoteWireEndpoint extends WireEndpoint {
  gridId: number;
  chunk: ChunkCoord;
}

export interface WireChunk {
  /** wires whose source is in the same grid+chunk as the target */
  local: Array<{ source: WireEndpoint; target: WireEndpoint }>;
  /** wires whose source lives in another grid or chunk */
  remote: Array<{ source: RemoteWireEndpoint; target: WireEndpoint }>;
}

export interface EntityRecord {
  typeName: string;
  className: string | null;
  persistentIndex: number;
  ownerIndex: number;
  originalOwnerIndex: number;
  location: { X: number; Y: number; Z: number };
  rotation: { X: number; Y: number; Z: number; W: number };
  frozen: boolean;
  sleeping: boolean;
  linearVelocity: { X: number; Y: number; Z: number };
  angularVelocity: { X: number; Y: number; Z: number };
  colors: Record<string, BrdbValue>;
  /** colors 8 to 15 (Color0..Color7 here); null when the save has none */
  upperColors: Record<string, BrdbValue> | null;
  /** the assembly the entity belongs to, 0 for none */
  assemblyId: number;
  remainingLifeSpan: number;
  data: Record<string, BrdbValue> | null;
}

export interface BrzWorldBrick {
  asset_name_index: number;
  size: Vector;
  position: Vector;
  direction: number;
  rotation: number;
  collision: Collision;
  visibility: boolean;
  material_index: number;
  material_intensity: number;
  color: [number, number, number];
  owner_index: number;
  /** destruction cannot remove this brick */
  indestructible: boolean;
  /** the assembly the brick belongs to, 0 for none */
  assembly_id: number;
}

/** Convert one linear-light color channel (0-255) to sRGB. Saves whose
 * colors are stored linear (bColorsAreLinear true, or the field missing
 * entirely on older saves) need this on read; new saves store sRGB already
 * and skip the conversion. */
export function linearToSrgb(v: number): number {
  const c = v / 255;
  return Math.round(
    255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055)
  );
}

/** An sRGB color channel (0-255) as linear light, 0 to 1. */
export function srgbToLinear(v: number): number {
  const c = v / 255;
  return Math.fround(
    c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  );
}

/** Convert one brick color's R/G/B from linear to sRGB, leaving A (material
 * intensity) untouched. */
function colorToSrgb<T extends { R: number; G: number; B: number }>(c: T): T {
  return {
    ...c,
    R: linearToSrgb(c.R),
    G: linearToSrgb(c.G),
    B: linearToSrgb(c.B),
  };
}

/** Convert every Color0..Color7 slot of an entity's packed colors struct
 * from linear to sRGB, leaving each slot's A untouched. */
function entityColorsToSrgb(
  colors: Record<string, BrdbValue>
): Record<string, BrdbValue> {
  const out: Record<string, BrdbValue> = {};
  for (const [key, value] of Object.entries(colors))
    out[key] = colorToSrgb(
      value as { R: number; G: number; B: number; A: number }
    );
  return out;
}

/** The data class of an entity type in very old worlds, which don't name it:
 * the known one, or the name the game gives such a class (for an entity the
 * game no longer has). */
export const legacyEntityClass = (type: string): string =>
  ENTITY_TYPE_STRUCTS.get(type) ?? `BP_${type}_C`;

/** Expand one decoded brick chunk SoA into bricks. Positions are relative to
 * the owning grid's origin (world origin for the main grid). */
function decodeChunkBricks(
  soa: any,
  chunk: BrickChunkRef,
  basicCount: number
): BrzWorldBrick[] {
  const originX = chunk.index.x * CHUNK_SIZE + CHUNK_HALF + chunk.offset.x;
  const originY = chunk.index.y * CHUNK_SIZE + CHUNK_HALF + chunk.offset.y;
  const originZ = chunk.index.z * CHUNK_SIZE + CHUNK_HALF + chunk.offset.z;
  // Expand the run-length size table: slot s belongs to the counter
  // covering it; BrickSizes[s] is its size. Bound the expansion by the real
  // payload (a hostile/corrupt chunk could otherwise claim billions of
  // slots from a single counter): the total must not exceed BrickSizes.
  let totalNumSizes = 0;
  for (const counter of soa.BrickSizeCounters)
    totalNumSizes += counter.NumSizes;
  if (totalNumSizes < 0 || totalNumSizes > soa.BrickSizes.length)
    throw new Error('brdb: brick size counters exceed size table');
  const slotAssets: number[] = [];
  for (const counter of soa.BrickSizeCounters)
    for (let s = 0; s < counter.NumSizes; s++)
      slotAssets.push(counter.AssetIndex);
  const start: number = soa.ProceduralBrickStartingIndex;
  // Saves whose colors are stored linear (older saves, or the field simply
  // absent from this archive's schema) need converting to sRGB on read; new
  // saves write bColorsAreLinear = false and are returned unchanged.
  const linear: boolean = soa.bColorsAreLinear ?? true;

  const bricks: BrzWorldBrick[] = [];
  for (let i = 0; i < soa.BrickTypeIndices.length; i++) {
    const ty: number = soa.BrickTypeIndices[i];
    let asset_name_index: number;
    let size: Vector;
    if (ty < start) {
      asset_name_index = ty; // basic: same index in the combined list
      size = [0, 0, 0];
    } else {
      const slot = ty - start;
      const sz = soa.BrickSizes[slot];
      if (sz === undefined || slotAssets[slot] === undefined)
        throw new Error(`brdb: invalid procedural size slot ${slot}`);
      asset_name_index = basicCount + slotAssets[slot];
      size = [sz.X, sz.Y, sz.Z];
    }
    const rel = soa.RelativePositions[i];
    const orientation: number = soa.Orientations[i];
    const rawColor = soa.ColorsAndAlphas[i];
    const color = linear ? colorToSrgb(rawColor) : rawColor;
    bricks.push({
      asset_name_index,
      size,
      position: [originX + rel.X, originY + rel.Y, originZ + rel.Z],
      direction: (orientation >> 2) & 0x7,
      rotation: orientation & 0x3,
      collision: {
        player: bit(soa.CollisionFlags_Player, i),
        weapon: bit(soa.CollisionFlags_Weapon, i),
        interaction: bit(soa.CollisionFlags_Interaction, i),
        tool: true, // not stored in brdb
        // the game turns it on for bricks saved before there was a flag
        physics: soa.CollisionFlags_Physics
          ? bit(soa.CollisionFlags_Physics, i)
          : true,
      },
      visibility: bit(soa.VisibilityFlags, i),
      material_index: soa.MaterialIndices[i],
      material_intensity: color.A,
      color: [color.R, color.G, color.B],
      owner_index: soa.OwnerIndices[i],
      // Both columns are empty when no brick in the chunk uses them, and
      // absent from saves older than them.
      indestructible: bit(soa.IndestructibleFlags ?? { Flags: [] }, i),
      assembly_id: soa.AssemblyIds?.[i] ?? 0,
    });
  }
  return bricks;
}

/** Reads a .brz or .brdb world lazily through a WorldFs. Schema blobs and
 * decoded metadata (GlobalData, Owners, Bundle/World JSON, and the list of
 * gridIds) are cached for the lifetime of the reader; chunk payloads are
 * always decoded fresh. For a .brz this is safe by construction (the archive
 * never changes), but a reader built over a live Brdb (Brdb.worldReader())
 * must not be reused across a write to that database: construct a new reader
 * afterward so cached metadata cannot mix with newly written chunk data. */
export class WorldReader {
  private schemas = new Map<string, BrdbSchema>();
  private values = new Map<string, unknown>();

  constructor(
    readonly fs: WorldFs,
    readonly worldId: number = 0,
    readonly limits: BrzLimits = {}
  ) {}

  static from(data: Uint8Array, limits?: BrzLimits): WorldReader {
    return new WorldReader(BrzReader.from(data, limits), 0, limits);
  }

  private path(rel: string): string {
    return `World/${this.worldId}/${rel}`;
  }

  /** Parse a .schema blob once per revision; later calls return the cached
   * schema. The public form resolves the schema file's own (latest)
   * revision. */
  schema(path: string): BrdbSchema {
    const found = this.fs.findFileByPath(path);
    if (!found) throw new Error(`brdb: file not found: ${path}`);
    return this.schemaAt(path, found.createdAt);
  }

  /** @internal Schema as it existed at `revision` (a created_at timestamp). Schemas
   * evolve over a world's history; data files must decode with the schema
   * revision that was live when they were written. */
  schemaAt(path: string, revision: number): BrdbSchema {
    const key = `${path}@${revision}`;
    let schema = this.schemas.get(key);
    if (!schema) {
      const found = this.fs.findFileByPathAtRevision(path, revision);
      if (!found)
        throw new Error(`brdb: file not found: ${path} at ${revision}`);
      // most revisions of a world share one
      const content = `${path}#${found.contentId}`;
      schema =
        this.schemas.get(content) ??
        BrdbSchema.fromBinary(this.fs.readBlob(found.contentId));
      this.schemas.set(content, schema);
      this.schemas.set(key, schema);
    }
    return schema;
  }

  private decode(mpsPath: string, schemaPath: string, struct: string): any {
    const found = this.fs.findFileByPath(mpsPath);
    if (!found) throw new Error(`brdb: file not found: ${mpsPath}`);
    return this.schemaAt(schemaPath, found.createdAt).decode(
      this.fs.readBlob(found.contentId),
      struct,
      this.limits.maxValues
    );
  }

  private cached<T>(key: string, load: () => T): T {
    if (!this.values.has(key)) this.values.set(key, load());
    return this.values.get(key) as T;
  }

  /** Where this bundle keeps its metadata: `'Root'` when it has a root
   * bundle.json (EA4 and later), otherwise `'Meta'`. */
  bundleLayout(): BundleLayout {
    return this.fs.findFileByPath('bundle.json') ? 'Root' : 'Meta';
  }

  /** A metadata file by its root name (`'bundle.json'`): from the root in
   * EA4 bundles, from Meta/ (`Meta/Bundle.json`) in older ones. */
  private metaFile(name: string): Uint8Array | null {
    const path = bundleLayoutPath(this.bundleLayout(), name);
    return this.fs.findFileByPath(path) ? this.fs.readFile(path) : null;
  }

  private metaJson(name: string): unknown {
    const bytes = this.metaFile(name);
    return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null;
  }

  /** bundle.json (Meta/Bundle.json before EA4), present in every bundle, in
   * its current form whichever layout it was read from. */
  bundle(): BundleJson {
    return this.cached('bundle.json', () => {
      const json = this.metaJson('bundle.json');
      if (json === null) throw new Error('brdb: bundle.json not found');
      return parseBundleJson(json);
    });
  }

  /** world.json (Meta/World.json before EA4); the default environment for
   * prefab and mod bundles, which have none. */
  environment(): { environment: string } {
    return this.cached(
      'world.json',
      () =>
        (this.metaJson('world.json') as { environment: string } | null) ?? {
          environment: 'Plate',
        }
    );
  }

  /** World/N/Environment.bp parsed, or null when the world has none (the
   * game then uses its default environment). Not cached: the preset is
   * mutable. */
  environmentPreset(): EnvironmentPreset | null {
    const path = this.path('Environment.bp');
    return this.fs.findFileByPath(path)
      ? EnvironmentPreset.fromBytes(this.fs.readFile(path))
      : null;
  }

  /** World/N/Terrain/ChunkIndex.bin parsed, or null when the world has no
   * terrain edits. */
  terrainChunkIndex(): TerrainChunkIndex | null {
    const path = this.path('Terrain/ChunkIndex.bin');
    return this.fs.findFileByPath(path)
      ? TerrainChunkIndex.fromBytes(this.fs.readFile(path))
      : null;
  }

  /** One terrain chunk file, World/N/Terrain/Chunks/<x>_<y>_<z>.bin. */
  terrainChunk(coord: TerrainChunkCoord): TerrainChunk {
    return TerrainChunk.fromBytes(
      this.fs.readFile(this.path(`Terrain/Chunks/${chunkFileName(coord)}`))
    );
  }

  /** World/N/Terrain/Foliage.bin parsed, or null when absent. */
  removedFoliage(): RemovedFoliage | null {
    const path = this.path('Terrain/Foliage.bin');
    return this.fs.findFileByPath(path)
      ? RemovedFoliage.fromBytes(this.fs.readFile(path))
      : null;
  }

  /** The voxel terrain edits: the chunk index, every chunk it names (cubes
   * stay encoded until read) and the removed foliage. null when the world
   * has no World/N/Terrain/ChunkIndex.bin. */
  terrain(): Terrain | null {
    const indexPath = this.path('Terrain/ChunkIndex.bin');
    if (!this.fs.findFileByPath(indexPath)) return null;
    const foliagePath = this.path('Terrain/Foliage.bin');
    return Terrain.fromFiles(
      this.fs.readFile(indexPath),
      coord =>
        this.fs.readFile(this.path(`Terrain/Chunks/${chunkFileName(coord)}`)),
      this.fs.findFileByPath(foliagePath) ? this.fs.readFile(foliagePath) : null
    );
  }

  /** prefab.json (Meta/Prefab.json before EA4) parsed, or null for world
   * and mod bundles. */
  prefabJson(): Record<string, unknown> | null {
    return this.cached(
      'prefab.json',
      () => this.metaJson('prefab.json') as Record<string, unknown> | null
    );
  }

  /** thumbnail.png (Meta/Thumbnail.png before EA4) bytes, or null. */
  thumbnail(): Uint8Array | null {
    return this.metaFile('thumbnail.png');
  }

  /** screenshot.jpg (Meta/Screenshot.jpg before EA4) bytes, or null. */
  screenshot(): Uint8Array | null {
    return this.metaFile('screenshot.jpg');
  }

  /** Root-relative paths of embedded prefabs (files under Prefabs/), e.g.
   * Prefabs/Uploads/<HASH>.brz, the exact strings Prefab component
   * properties (bundle_path_ref) reference. Empty when none are embedded. */
  prefabPaths(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const f of this.fs.childFiles(dir)) out.push(`${dir}/${f}`);
      for (const d of this.fs.childFolders(dir)) walk(`${dir}/${d}`);
    };
    if (this.fs.childFolders('').includes('Prefabs')) walk('Prefabs');
    return out;
  }

  /** Raw bytes of an embedded prefab archive. */
  readPrefab(path: string): Uint8Array {
    return this.fs.readFile(path);
  }

  /** Open an embedded prefab as its own WorldReader. */
  prefabReader(path: string): WorldReader {
    return WorldReader.from(this.readPrefab(path), this.limits);
  }

  globalData(): any {
    return this.cached(this.path('GlobalData.mps'), () =>
      this.decode(
        this.path('GlobalData.mps'),
        this.path('GlobalData.schema'),
        'BRSavedGlobalDataSoA'
      )
    );
  }

  owners(): any {
    return this.cached(this.path('Owners.mps'), () =>
      this.decode(
        this.path('Owners.mps'),
        this.path('Owners.schema'),
        'BRSavedOwnerTableSoA'
      )
    );
  }

  /** Basic asset names followed by procedural; decoded brick
   * asset_name_index values point into this combined list. */
  brickAssets(): string[] {
    const globalData = this.globalData();
    return [
      ...globalData.BasicBrickAssetNames,
      ...globalData.ProceduralBrickAssetNames,
    ];
  }

  materials(): string[] {
    return this.globalData().MaterialAssetNames;
  }

  /** External asset table as {type, name} pairs, the shape the write
   * options accept. Component data fields of asset type store indices
   * into this table. */
  externalAssets(): { type: string; name: string }[] {
    return this.globalData().ExternalAssetReferences.map(
      (r: { PrimaryAssetType: string; PrimaryAssetName: string }) => ({
        type: r.PrimaryAssetType,
        name: r.PrimaryAssetName,
      })
    );
  }

  /** Owner rows 1.. (the PUBLIC row 0 is excluded). */
  brickOwners(): Owner[] {
    const owners = this.owners();
    const out: Owner[] = [];
    for (let i = 1; i < owners.UserNames.length; i++) {
      out.push({
        id: guidToUuid(owners.UserIds[i]),
        name: owners.UserNames[i],
        display_name: owners.DisplayNames[i],
        bricks: owners.BrickCounts[i],
      });
    }
    return out;
  }

  /** Grid ids under Bricks/Grids: 1 = the main grid, ≥2 = entity sub-grids.
   * Grids of removed entities, whose chunk index can stay behind without its
   * chunks, are left out. */
  gridIds(): number[] {
    const ids = this.cached('gridIds', () => {
      const grids = this.path('Bricks/Grids');
      // A big world has thousands of grids: list their files at once if the
      // container can, rather than looking each of them up.
      const files = this.fs.filesBefore?.(grids, Infinity);
      const withChunks = new Set<string>();
      const withIndex = new Set<string>();
      for (const { path } of files ?? []) {
        const [grid, name, chunk] = path.slice(grids.length + 1).split('/');
        if (name === 'ChunkIndex.mps') withIndex.add(grid);
        else if (name === 'Chunks' && chunk) withChunks.add(grid);
      }
      const hasChunks = (name: string) =>
        files
          ? withChunks.has(name)
          : this.fs.childFiles(`${grids}/${name}/Chunks`).length > 0;
      const hasIndex = (name: string) =>
        files
          ? withIndex.has(name)
          : this.fs.findFileByPath(`${grids}/${name}/ChunkIndex.mps`) !== null;
      return this.fs
        .childFolders(grids)
        .filter(
          name =>
            Number(name) === MAIN_GRID ||
            hasChunks(name) ||
            (hasIndex(name) && this.brickChunkIndex(Number(name)).length === 0)
        )
        .map(Number)
        .sort((a, b) => a - b);
    });
    return [...ids];
  }

  brickChunkIndex(gridId: number = MAIN_GRID): BrickChunkRef[] {
    const soa = this.decode(
      this.path(`Bricks/Grids/${gridId}/ChunkIndex.mps`),
      this.path('Bricks/ChunkIndexShared.schema'),
      'BRSavedBrickChunkIndexSoA'
    );
    // ChunkOffsets/ChunkSizes were added to the format later; older worlds
    // decode without them (the archive's own schema simply omits the
    // keys), so default to what the game writes: no offset in the main grid,
    // half a chunk in sub-grids, and the standard chunk size.
    const half = gridId === MAIN_GRID ? 0 : CHUNK_HALF;
    return soa.Chunk3DIndices.map((c: any, i: number) => {
      const off = soa.ChunkOffsets?.[i];
      return {
        index: { x: c.X, y: c.Y, z: c.Z },
        offset: off
          ? { x: off.X, y: off.Y, z: off.Z }
          : { x: half, y: half, z: half },
        size: soa.ChunkSizes?.[i] ?? CHUNK_SIZE,
        numBricks: soa.NumBricks[i],
        numComponents: soa.NumComponents[i],
        numWires: soa.NumWires[i],
      };
    });
  }

  /** Decode one brick chunk's SoA. Not cached: chunk payloads are the bulk
   * of an archive and are meant to be streamed, not retained. */
  brickChunkSoa(gridId: number, chunk: ChunkCoord): any {
    return this.decode(
      this.path(
        `Bricks/Grids/${gridId}/Chunks/${chunk.x}_${chunk.y}_${chunk.z}.mps`
      ),
      this.path('Bricks/ChunksShared.schema'),
      'BRSavedBrickChunkSoA'
    );
  }

  /** Lazily decode a grid's bricks, one chunk at a time. Positions are
   * relative to the grid's origin: world origin for the main grid (1),
   * entity-relative for sub-grids (≥2). */
  *bricks(gridId: number = MAIN_GRID): Generator<BrzWorldBrick, void, void> {
    const basicCount = this.globalData().BasicBrickAssetNames.length;
    for (const ref of this.brickChunkIndex(gridId)) {
      yield* decodeChunkBricks(
        this.brickChunkSoa(gridId, ref.index),
        ref,
        basicCount
      );
    }
  }

  /** Entity chunk registry. */
  entityChunkIndex(): EntityChunkIndex {
    const soa = this.decode(
      this.path('Entities/ChunkIndex.mps'),
      this.path('Entities/ChunkIndex.schema'),
      'BRSavedEntityChunkIndexSoA'
    );
    return {
      nextPersistentIndex: soa.NextPersistentIndex,
      chunks: soa.Chunk3DIndices.map((c: any, i: number) => ({
        index: { x: c.X, y: c.Y, z: c.Z },
        numEntities: soa.NumEntities[i],
      })),
    };
  }

  /** Decode a component chunk: the SoA plus each instance's trailing data
   * struct. Instances stream in counter order; a type whose data-struct
   * slot is missing or "None" contributes no trailing bytes. */
  componentChunk(
    gridId: number,
    chunk: ChunkCoord
  ): { soa: any; components: ComponentInstance[] } {
    const mpsPath = this.path(
      `Bricks/Grids/${gridId}/Components/${chunk.x}_${chunk.y}_${chunk.z}.mps`
    );
    const found = this.fs.findFileByPath(mpsPath);
    if (!found) throw new Error(`brdb: file not found: ${mpsPath}`);
    const bytes = this.fs.readBlob(found.contentId);
    const schema = this.schemaAt(
      this.path('Bricks/ComponentsShared.schema'),
      found.createdAt
    );
    return this.decodeComponentChunk(schema, bytes);
  }

  /** @internal Decode the content of a component chunk. */
  decodeComponentChunk(
    schema: BrdbSchema,
    bytes: Uint8Array
  ): { soa: any; components: ComponentInstance[] } {
    try {
      return this.decodeComponents(schema, bytes, true);
    } catch (err) {
      if (schema.isLatest()) throw err;
      try {
        return this.decodeComponents(schema, bytes, false);
      } catch {
        throw err;
      }
    }
  }

  private decodeComponents(
    schema: BrdbSchema,
    bytes: Uint8Array,
    wireObjectIndex: boolean
  ): { soa: any; components: ComponentInstance[] } {
    const globalData = this.globalData();
    const r = new ByteReader(bytes, 0, this.limits.maxValues);
    r.wireObjectIndex = wireObjectIndex;
    const soa: any = schema.readValue(r, 'BRSavedComponentChunkSoA');
    // A hostile/corrupt chunk could claim billions of instances from a
    // single counter with no backing data; validate the total against the
    // real row count before looping instead of allocating unbounded.
    let totalInstances = 0;
    for (const counter of soa.ComponentTypeCounters)
      totalInstances += counter.NumInstances;
    const brickIndices: number[] = soa.ComponentBrickIndices;
    if (totalInstances !== brickIndices.length) {
      // Some game-written files (observed in prefab exports with joints)
      // store this one array as k identical copies back-to-back while the
      // counters and the trailing per-instance data describe a single copy.
      // The game walks the counters and never reads the tail, so accept
      // exact self-repetition (strictly longer, whole multiple, every
      // segment identical) and use the first copy; anything else is
      // hostile/corrupt. length > totalInstances keeps the unbounded-
      // allocation guard: 0 rows against a huge claimed total stays fatal.
      const duplicated =
        brickIndices.length > totalInstances &&
        brickIndices.length % totalInstances === 0 &&
        brickIndices.every((v, i) => v === brickIndices[i % totalInstances]);
      if (!duplicated)
        throw new Error(
          'brdb: component counters do not match brick index count'
        );
    }

    const components: ComponentInstance[] = [];
    let stream = 0;
    for (const counter of soa.ComponentTypeCounters) {
      const typeName: string =
        globalData.ComponentTypeNames[counter.TypeIndex] ?? '<invalid>';
      const rawStruct: string | undefined =
        globalData.ComponentDataStructNames[counter.TypeIndex];
      const structName = rawStruct && rawStruct !== 'None' ? rawStruct : null;
      for (let i = 0; i < counter.NumInstances; i++) {
        components.push({
          typeName,
          structName,
          brickIndex: soa.ComponentBrickIndices[stream],
          data: structName
            ? (schema.readValue(r, structName) as Record<string, BrdbValue>)
            : null,
        });
        stream += 1;
      }
    }
    if (r.remaining !== 0)
      throw new Error(
        `brdb: ${r.remaining} trailing bytes after component chunk`
      );
    return { soa, components };
  }

  /** @internal Decode one wire chunk as it is stored. */
  wireChunkSoa(gridId: number, chunk: ChunkCoord): any {
    return this.decode(
      this.path(
        `Bricks/Grids/${gridId}/Wires/${chunk.x}_${chunk.y}_${chunk.z}.mps`
      ),
      this.path('Bricks/WiresShared.schema'),
      'BRSavedWireChunkSoA'
    );
  }

  /** Decode a wire chunk. Wires live in the TARGET's grid+chunk; local
   * rows are same-grid-same-chunk sources, remote rows carry the source
   * grid + chunk. Component/port names resolve through GlobalData. */
  wireChunk(gridId: number, chunk: ChunkCoord): WireChunk {
    const soa = this.wireChunkSoa(gridId, chunk);
    const globalData = this.globalData();
    const endpoint = (row: any): WireEndpoint => ({
      brickIndex: row.BrickIndexInChunk,
      componentType:
        globalData.ComponentTypeNames[row.ComponentTypeIndex] ?? '<invalid>',
      port: globalData.ComponentWirePortNames[row.PortIndex] ?? '<invalid>',
    });
    return {
      local: soa.LocalWireSources.map((s: any, i: number) => ({
        source: endpoint(s),
        target: endpoint(soa.LocalWireTargets[i]),
      })),
      remote: soa.RemoteWireSources.map((s: any, i: number) => ({
        source: {
          ...endpoint(s),
          gridId: s.GridPersistentIndex,
          chunk: {
            x: s.ChunkIndex.X,
            y: s.ChunkIndex.Y,
            z: s.ChunkIndex.Z,
          },
        },
        target: endpoint(soa.RemoteWireTargets[i]),
      })),
    };
  }

  /** @internal Decode one entity chunk as it is stored: the SoA plus each entity's
   * trailing data struct (gated on EntityDataClassNames: absent or "None" =
   * no struct). entityChunk() turns this into one record per entity. */
  entityChunkSoa(chunk: ChunkCoord): {
    soa: any;
    entities: Pick<EntityRecord, 'typeName' | 'className' | 'data'>[];
  } {
    const mpsPath = this.path(
      `Entities/Chunks/${chunk.x}_${chunk.y}_${chunk.z}.mps`
    );
    const found = this.fs.findFileByPath(mpsPath);
    if (!found) throw new Error(`brdb: file not found: ${mpsPath}`);
    const bytes = this.fs.readBlob(found.contentId);
    const schema = this.schemaAt(
      this.path('Entities/ChunksShared.schema'),
      found.createdAt
    );
    return this.decodeEntityChunk(schema, bytes);
  }

  /** @internal Decode the content of an entity chunk. */
  decodeEntityChunk(
    schema: BrdbSchema,
    bytes: Uint8Array
  ): {
    soa: any;
    entities: Pick<EntityRecord, 'typeName' | 'className' | 'data'>[];
  } {
    const globalData = this.globalData();
    const r = new ByteReader(bytes, 0, this.limits.maxValues);
    const soa: any = schema.readValue(r, 'BRSavedEntityChunkSoA');
    // A hostile/corrupt chunk could claim billions of entities from a
    // single counter with no backing rows; validate the total against the
    // real row count before looping instead of allocating unbounded.
    let totalEntities = 0;
    for (const counter of soa.TypeCounters)
      totalEntities += counter.NumEntities;
    if (totalEntities !== soa.PersistentIndices.length)
      throw new Error(
        'brdb: entity counters do not match persistent index count'
      );
    const entityDataClassNames: string[] =
      globalData.EntityDataClassNames ??
      globalData.EntityTypeNames.map(legacyEntityClass);

    const entities: Pick<EntityRecord, 'typeName' | 'className' | 'data'>[] =
      [];
    for (const counter of soa.TypeCounters) {
      const typeName: string =
        globalData.EntityTypeNames[counter.TypeIndex] ?? '<invalid>';
      const rawClass: string | undefined =
        entityDataClassNames[counter.TypeIndex];
      const className = rawClass && rawClass !== 'None' ? rawClass : null;
      for (let i = 0; i < counter.NumEntities; i++)
        entities.push({
          typeName,
          className,
          data: className
            ? (schema.readValue(r, className) as Record<string, BrdbValue>)
            : null,
        });
    }
    if (r.remaining !== 0)
      throw new Error(`brdb: ${r.remaining} trailing bytes after entity chunk`);
    return { soa, entities };
  }

  /** Decode one entity chunk. */
  entityChunk(chunk: ChunkCoord): EntityRecord[] {
    const { soa, entities } = this.entityChunkSoa(chunk);
    // Colors are stored linear on older saves (or any save whose schema
    // simply omits the flag); convert to sRGB on read, alpha untouched.
    const entityColorsLinear: boolean = soa.bColorsAreLinear ?? true;
    return entities.map(({ typeName, className, data }, index) => {
      const rawColors = soa.ColorsAndAlphas[index];
      // Added with AssemblyIds; older saves omit both.
      const rawUpper = soa.UpperColorsAndAlphas?.[index];
      return {
        typeName,
        className,
        persistentIndex: soa.PersistentIndices[index],
        ownerIndex: soa.OwnerIndices[index],
        // Added alongside the per-entity original-owner update; older
        // saves omit this column and mirror the owner index instead.
        originalOwnerIndex:
          soa.OriginalOwnerIndices?.[index] ?? soa.OwnerIndices[index],
        location: soa.Locations[index],
        rotation: soa.Rotations[index],
        frozen: bit(soa.PhysicsLockedFlags, index),
        sleeping: bit(soa.PhysicsSleepingFlags, index),
        linearVelocity: soa.LinearVelocities[index],
        angularVelocity: soa.AngularVelocities[index],
        colors: entityColorsLinear ? entityColorsToSrgb(rawColors) : rawColors,
        upperColors:
          rawUpper === undefined
            ? null
            : entityColorsLinear
            ? entityColorsToSrgb(rawUpper)
            : rawUpper,
        assemblyId: soa.AssemblyIds?.[index] ?? 0,
        remainingLifeSpan: soa.RemainingLifeSpans?.[index] ?? 0,
        data,
      };
    });
  }

  /** Lazily decode every entity, one chunk at a time. A world from before
   * there were entities has none. */
  *entities(): Generator<EntityRecord, void, void> {
    if (!this.fs.findFileByPath(this.path('Entities/ChunkIndex.mps'))) return;
    for (const ref of this.entityChunkIndex().chunks)
      yield* this.entityChunk(ref.index);
  }
}
