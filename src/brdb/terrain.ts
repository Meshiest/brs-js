// Voxel terrain edits: the files under World/N/Terrain.
//
// A world whose world.json environment is VoxelTerrain generates its
// ground from the settings in Environment.bp (see preset.ts). The save
// stores only edits on top of that:
//
// - ChunkIndex.bin (TerrainChunkIndex): the chunks that have edits.
// - Chunks/<x>_<y>_<z>.bin (TerrainChunk): the edited cubes of one chunk.
// - Foliage.bin (RemovedFoliage): generated foliage instances that were
//   removed.
//
// A voxel is the terrain sample unit. A cube is 32x32x32 voxels; a chunk is
// 16x16x16 cubes (512 voxels a side). z is up. A global voxel coordinate is
// (chunk * 16 + cube) * 32 + local per axis. Mirrors the reference crate's
// wrapper::terrain: cubes stay encoded until read or edited, and unedited
// cubes are written back as read.
import { file, folder, PendingEntry, PendingNode } from './pending';

/** Voxels along each edge of a cube. */
export const CUBE_VOXELS = 32;
/** Cubes along each edge of a chunk. */
export const CHUNK_CUBES = 16;
/** Voxels along each edge of a chunk. */
export const CHUNK_VOXELS = CUBE_VOXELS * CHUNK_CUBES;

const CUBE_LEN = CUBE_VOXELS ** 3;
const COLUMNS = CUBE_VOXELS * CUBE_VOXELS;
/** Largest legal coded voxel value (and the negated smallest). */
const VALUE_LIMIT = 0x880;
/** The default of each channel when nothing predicts it. */
const CHANNEL_DEFAULTS = [63, 0, 0];

/** A chunk coordinate, as in Chunks/<x>_<y>_<z>.bin. The game range-checks
 * chunk coordinates to about -64..=63 per axis (inferred from its reader). */
export interface TerrainChunkCoord {
  x: number;
  y: number;
  z: number;
}

/** A cube's position inside its chunk, each axis 0..16. */
export interface TerrainCubePos {
  x: number;
  y: number;
  z: number;
}

/** A global voxel coordinate. z is up. */
export interface VoxelCoord {
  x: number;
  y: number;
  z: number;
}

/** A stored voxel sample. A voxel without one uses the generated terrain
 * (inferred). */
export interface VoxelSample {
  /** The coded value, -0x880..=0x880. expandValue() gives the linear
   * value, which is inferred to be a signed distance to the surface in 1/32
   * voxel: negative inside the ground, positive in air. */
  value: number;
  /** Channels a, b and c, each 0..=63 (read by the game as n / 63). Their
   * meaning is unknown; channel a is predicted as 63 when nothing precedes
   * it, b and c as 0. */
  channels: [number, number, number];
}

/** The per-voxel extra layer (chunk version 6 on).
 *
 * Inferred meaning: `mask` selects which parts of the generated brick style
 * of the voxel are overridden, and a, b, c hold the override values. c
 * matches the biome scripts' brick flags (NoRamps 4, Tiles 8, Planted 128,
 * sink depth in the low bits), b probably packs rough, grain, block and
 * step, and a the cover.
 *
 * Each mask bit enables one field, and a field may only hold bits its mask
 * bit enables (the game rejects anything else): bits 0-3 enable b & 0x07,
 * 0x18, 0x60, 0x80; bits 4-8 enable c & 0x03, 0x04, 0x08, 0x30, 0x80; bit 9
 * enables a (whole byte, nonzero). */
export interface VoxelExtra {
  /** 10-bit override mask. */
  mask: number;
  a: number;
  b: number;
  c: number;
}

const ZERO_EXTRA: VoxelExtra = { mask: 0, a: 0, b: 0, c: 0 };
const B_FIELDS = [0x07, 0x18, 0x60, 0x80];
const C_FIELDS = [0x03, 0x04, 0x08, 0x30, 0x80];

/** Whether the game accepts this extra layer value (see VoxelExtra). */
export function isValidVoxelExtra(x: VoxelExtra): boolean {
  let b = 0;
  B_FIELDS.forEach((f, i) => {
    if (x.mask & (1 << i)) b |= f;
  });
  let c = 0;
  C_FIELDS.forEach((f, i) => {
    if (x.mask & (1 << (4 + i))) c |= f;
  });
  return (
    Number.isInteger(x.mask) &&
    x.mask >= 0 &&
    x.mask < 0x400 &&
    ((x.mask & 0x200) !== 0) === (x.a !== 0) &&
    isByte(x.a) &&
    isByte(x.b) &&
    isByte(x.c) &&
    (x.b & ~b) === 0 &&
    (x.c & ~c) === 0
  );
}

const isByte = (v: number) => Number.isInteger(v) && v >= 0 && v < 256;

function checkExtra(x: VoxelExtra): void {
  if (!isValidVoxelExtra(x))
    throw new Error(
      `brdb: invalid terrain extra layer value (mask ${x.mask}, a ${x.a}, b ${x.b}, c ${x.c})`
    );
}

function checkSample(s: VoxelSample): void {
  if (!Number.isInteger(s.value) || Math.abs(s.value) > VALUE_LIMIT)
    throw new Error(
      `brdb: terrain voxel value ${s.value} is outside -2176..=2176`
    );
  for (const c of s.channels)
    if (!Number.isInteger(c) || c < 0 || c > 63)
      throw new Error(
        `brdb: terrain voxel channel value ${c} is outside 0..=63`
      );
}

/** Expand a coded voxel value to its linear value. Codes within ±256 are
 * linear; above that each 128 codes double the step, up to ±2^23. */
export function expandValue(code: number): number {
  const a = Math.abs(code);
  let e = a;
  if (a > 0x100) {
    const s = (a - 0x100) >> 7;
    e = (0x100 << s) + ((a & 0x7f) << (s + 1));
  }
  return code < 0 ? -e : e;
}

/** Compand a linear voxel value to its code, the inverse of expandValue()
 * (rounding toward zero between representable values and clamping to
 * ±2^23). */
export function compandValue(v: number): number {
  let a = Math.min(Math.abs(v), 0x800000);
  if (Math.abs(v) > 0x100) {
    const s = 31 - Math.clz32(a >> 8);
    a = Math.trunc((a - (0xff << s)) / (2 << s)) + (s << 7) + 0x100;
  }
  return v < 0 ? -a : a;
}

/** Bits of a voxel's position, `[x, y, z]` inside its cube. Throws unless
 * each axis is an integer 0..32: anything else would alias another voxel. */
function voxelIndex(x: number, y: number, z: number): number {
  for (const v of [x, y, z])
    if (!Number.isInteger(v) || v < 0 || v >= CUBE_VOXELS)
      throw new RangeError(
        `brdb: terrain voxel position ${x} ${y} ${z} is outside a cube (0..32)`
      );
  return (x * 32 + y) * 32 + z;
}

const I32_MIN = -0x80000000;
const I32_MAX = 0x7fffffff;

/** Throws unless every axis is an i32, as the files store them. */
function checkI32Coord(what: string, c: { x: number; y: number; z: number }) {
  for (const v of [c.x, c.y, c.z])
    if (!Number.isInteger(v) || v < I32_MIN || v > I32_MAX)
      throw new RangeError(
        `brdb: terrain ${what} ${c.x} ${c.y} ${c.z} is not an integer coordinate`
      );
}

/** The neighbor column of column e (x = e >> 5, y = e & 31): (x, y - 1) if
 * y > 0, else (x - 1, 0); -1 for column 0. */
const neighbor = (e: number) => (e & 31 ? e - 1 : e > 0 ? e - 32 : -1);

const POW2: number[] = Array.from({ length: 64 }, (_, i) => 2 ** i);

/** Reads a UE FBitReader stream: bit i is bit i & 7 of byte i >> 3,
 * multi-bit fields LSB first. */
class BitReader {
  pos = 0;
  private numBits: number;
  constructor(private data: Uint8Array, numBits: number) {
    this.numBits = Math.min(numBits, data.length * 8);
  }

  bit(): number {
    if (this.pos >= this.numBits)
      throw new Error('brdb: terrain cube bit stream ends early');
    const b = (this.data[this.pos >>> 3] >>> (this.pos & 7)) & 1;
    this.pos++;
    return b;
  }

  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) if (this.bit()) v += POW2[i];
    return v;
  }

  /** Exp-Golomb of order k: zero bits until a one (m = k + zeros, at most
   * 34), then m bits r; the value is r + 2^m - 2^k. */
  expGolomb(k: number): number {
    let m = k;
    while (!this.bit())
      if (++m > 34)
        throw new Error(
          'brdb: terrain cube has an Exp-Golomb prefix longer than 34 bits'
        );
    const v = this.bits(m) + POW2[m] - POW2[k];
    if (v >= POW2[32])
      throw new Error(
        'brdb: terrain cube has an Exp-Golomb value that does not fit 32 bits'
      );
    return v;
  }
}

/** Writes a UE FBitWriter stream (see BitReader). */
export class BitWriter {
  private bytes = new Uint8Array(256);
  pos = 0;

  bit(b: boolean | number): void {
    if ((this.pos & 7) === 0 && this.pos >>> 3 === this.bytes.length) {
      const grown = new Uint8Array(this.bytes.length * 2);
      grown.set(this.bytes);
      this.bytes = grown;
    }
    if (b) this.bytes[this.pos >>> 3] |= 1 << (this.pos & 7);
    this.pos++;
  }

  bits(v: number, n: number): void {
    for (let i = 0; i < n; i++) this.bit(Math.floor(v / POW2[i]) % 2);
  }

  expGolomb(v: number, k: number): void {
    const m = expGolombPrefix(v, k);
    for (let i = k; i < m; i++) this.bit(0);
    this.bit(1);
    this.bits(v + POW2[k] - POW2[m], m);
  }

  finish(): { data: Uint8Array; numBits: number } {
    return {
      data: this.bytes.slice(0, (this.pos + 7) >>> 3),
      numBits: this.pos,
    };
  }
}

/** m for an Exp-Golomb code of v with order k. */
function expGolombPrefix(v: number, k: number): number {
  let m = k;
  while (v + POW2[k] >= POW2[m + 1]) m++;
  return m;
}

const zigzag = (s: number) => (s < 0 ? -2 * s - 1 : 2 * s);
const unzigzag = (u: number) => (u % 2 ? -(u + 1) / 2 : u / 2);

/** The decoded voxels of one cube. Positions are local, each axis 0..32;
 * the 32 voxels of an (x, y) column run along z. */
export class TerrainVoxels {
  /** Occupancy per column x * 32 + y: bit z is set when voxel z has a
   * stored sample. */
  private columns = new Uint32Array(COLUMNS);
  private values = new Int16Array(CUBE_LEN);
  private channels = new Uint8Array(CUBE_LEN * 3);
  private extraMask = new Uint16Array(CUBE_LEN);
  private extraA = new Uint8Array(CUBE_LEN);
  private extraB = new Uint8Array(CUBE_LEN);
  private extraC = new Uint8Array(CUBE_LEN);

  /** The stored sample at a local position, or null. */
  sample(x: number, y: number, z: number): VoxelSample | null {
    const i = voxelIndex(x, y, z);
    if (!this.stored(i >> 5, z)) return null;
    return {
      value: this.values[i],
      channels: [
        this.channels[i * 3],
        this.channels[i * 3 + 1],
        this.channels[i * 3 + 2],
      ],
    };
  }

  /** Store a sample at a local position, or clear it with null. */
  setSample(x: number, y: number, z: number, sample: VoxelSample | null) {
    const i = voxelIndex(x, y, z);
    if (sample) {
      checkSample(sample);
      this.columns[i >> 5] |= 1 << z;
      this.values[i] = sample.value;
      this.channels.set(sample.channels, i * 3);
    } else {
      this.columns[i >> 5] &= ~(1 << z);
      this.values[i] = 0;
      this.channels.fill(0, i * 3, i * 3 + 3);
    }
  }

  /** The extra layer value at a local position. */
  extra(x: number, y: number, z: number): VoxelExtra {
    const i = voxelIndex(x, y, z);
    return {
      mask: this.extraMask[i],
      a: this.extraA[i],
      b: this.extraB[i],
      c: this.extraC[i],
    };
  }

  setExtra(x: number, y: number, z: number, extra: VoxelExtra): void {
    checkExtra(extra);
    this.putExtra(voxelIndex(x, y, z), extra);
  }

  private putExtra(i: number, x: VoxelExtra): void {
    this.extraMask[i] = x.mask;
    this.extraA[i] = x.a;
    this.extraB[i] = x.b;
    this.extraC[i] = x.c;
  }

  /** Occupancy of column (x, y): bit z is set when voxel z has a sample. */
  columnMask(x: number, y: number): number {
    return this.columns[voxelIndex(x, y, 0) >> 5];
  }

  /** Number of stored samples. */
  numSamples(): number {
    let n = 0;
    for (const m of this.columns) {
      let v = m;
      while (v) {
        v &= v - 1;
        n++;
      }
    }
    return n;
  }

  /** Whether the cube has neither samples nor extra layer values. */
  isEmpty(): boolean {
    return this.columns.every(m => m === 0) && !this.hasExtra();
  }

  hasExtra(): boolean {
    return (
      this.extraMask.some(v => v !== 0) ||
      this.extraA.some(v => v !== 0) ||
      this.extraB.some(v => v !== 0) ||
      this.extraC.some(v => v !== 0)
    );
  }

  private stored(e: number, z: number): boolean {
    return z >= 0 && z < 32 && ((this.columns[e] >>> z) & 1) === 1;
  }

  private expanded(e: number, z: number): number {
    return expandValue(this.values[e * 32 + z]);
  }

  /** The game's value predictor for voxel z of column e. */
  private predictValue(e: number, z: number, pmode: number): number {
    const h1 = this.stored(e, z - 1);
    const h2 = h1 && this.stored(e, z - 2);
    const h3 = h2 && this.stored(e, z - 3);
    const v1 = h1 ? this.expanded(e, z - 1) : 0;
    const v2 = h2 ? this.expanded(e, z - 2) : 0;
    const v3 = h3 ? this.expanded(e, z - 3) : 0;
    let n0h = false,
      n1h = false,
      n2h = false;
    let n0 = 0,
      n1 = 0,
      n2 = 0;
    const n = neighbor(e);
    if (n >= 0) {
      n0h = this.stored(n, z);
      if (n0h) n0 = this.expanded(n, z);
      n1h = this.stored(n, z - 1);
      if (n1h) {
        n1 = this.expanded(n, z - 1);
        n2h = this.stored(n, z - 2);
        if (n2h) n2 = this.expanded(n, z - 2);
      }
    }
    let p: number;
    if (pmode === 3 && h2 && n0h && n1h && n2h)
      p = n0 - v2 + 2 * (v1 - n1) + n2;
    else if (pmode === 2 && h3) p = 3 * (v1 - v2) + v3;
    else if ((pmode === 0 || pmode === 3) && n0h && h1 && n1h) p = v1 + n0 - n1;
    else if (h2) p = 2 * v1 - v2;
    else p = h1 ? v1 : n0;
    return compandValue(p);
  }

  /** Channel c of the voxel below if stored, else of the neighbor column's
   * voxel at the same z if stored, else the channel default. */
  private predictChannel(e: number, z: number, c: number): number {
    if (this.stored(e, z - 1)) return this.channels[(e * 32 + z - 1) * 3 + c];
    const n = neighbor(e);
    if (n >= 0 && this.stored(n, z)) return this.channels[(n * 32 + z) * 3 + c];
    return CHANNEL_DEFAULTS[c];
  }

  /** Decode a cube's bit stream. hasExtra is true for chunk version 6 and
   * up. */
  static decode(
    data: Uint8Array,
    numBits: number,
    hasExtra: boolean
  ): TerrainVoxels {
    const r = new BitReader(data, numBits);
    const v = new TerrainVoxels();
    for (let e = 0; e < COLUMNS; e++) v.decodeColumn(r, e, hasExtra);
    return v;
  }

  private decodeColumn(r: BitReader, e: number, hasExtra: boolean): void {
    const mode = r.bits(2);
    let mask: number;
    if (mode === 0) mask = 0;
    else if (mode === 1) mask = 0xffffffff;
    else if (mode === 2) {
      const n = neighbor(e);
      if (n < 0)
        throw new Error(
          `brdb: terrain column ${e} copies the mask of a neighbor it does not have`
        );
      mask = this.columns[n];
    } else mask = r.bits(32);
    this.columns[e] = mask;
    let pmode = 0,
      k = 0,
      flags = [1, 1, 1];
    if (mask !== 0) {
      pmode = r.bits(2);
      k = r.bits(2);
      flags = [r.bit(), r.bit(), r.bit()];
    }
    for (let z = 0; z < 32; z++) {
      if (!((mask >>> z) & 1)) continue;
      const code = r.expGolomb(k);
      const prediction = this.predictValue(e, z, pmode);
      const i = e * 32 + z;
      for (let c = 0; c < 3; c++) {
        const delta = flags[c] ? 0 : r.expGolomb(0);
        const v = this.predictChannel(e, z, c) + unzigzag(delta);
        if (v < 0 || v > 63)
          throw new Error(
            `brdb: terrain voxel channel value ${v} is outside 0..=63`
          );
        this.channels[i * 3 + c] = v;
      }
      const value = prediction + unzigzag(code);
      if (Math.abs(value) > VALUE_LIMIT)
        throw new Error(
          `brdb: terrain voxel value ${value} is outside -2176..=2176`
        );
      this.values[i] = value;
    }
    if (hasExtra && r.bit()) {
      let prev = ZERO_EXTRA;
      for (let z = 0; z < 32; z++) {
        if (!r.bit()) {
          const mask = r.bits(10);
          prev = {
            mask,
            a: mask & 0x200 ? r.bits(8) : 0,
            b: mask & 0x00f ? r.bits(8) : 0,
            c: mask & 0x1f0 ? r.bits(8) : 0,
          };
          checkExtra(prev);
        }
        this.putExtra(e * 32 + z, prev);
      }
    }
  }

  /** Encode this cube's bit stream, choosing what the game's encoder
   * chooses:
   * - column mode: 0 with no stored voxel, 1 with all 32, 2 when the mask
   *   equals the neighbor column's, else 3;
   * - (predictor, k): the fewest Exp-Golomb bits over the column's values,
   *   ties to the lowest predictor, then the lowest k;
   * - channel flag: set when every delta of that channel is zero;
   * - extra layer: on when any of the 32 values is nonzero; a repeat bit
   *   when a value equals the previous one (starting from zero). */
  encode(hasExtra: boolean): { data: Uint8Array; numBits: number } {
    const w = new BitWriter();
    for (let e = 0; e < COLUMNS; e++) this.encodeColumn(w, e, hasExtra);
    return w.finish();
  }

  private encodeColumn(w: BitWriter, e: number, hasExtra: boolean): void {
    const mask = this.columns[e];
    const n = neighbor(e);
    const mode =
      mask === 0
        ? 0
        : mask === 0xffffffff
        ? 1
        : n >= 0 && this.columns[n] === mask
        ? 2
        : 3;
    w.bits(mode, 2);
    if (mode === 3) w.bits(mask, 32);

    if (mask !== 0) {
      const zs: number[] = [];
      for (let z = 0; z < 32; z++) if ((mask >>> z) & 1) zs.push(z);
      let best: {
        cost: number;
        pmode: number;
        k: number;
        res: number[];
      } | null = null;
      for (let pmode = 0; pmode < 4; pmode++) {
        const res = zs.map(z =>
          zigzag(this.values[e * 32 + z] - this.predictValue(e, z, pmode))
        );
        for (let k = 0; k < 4; k++) {
          let cost = 0;
          for (const r of res) cost += 2 * expGolombPrefix(r, k) - k + 1;
          if (!best || cost < best.cost) best = { cost, pmode, k, res };
        }
      }
      const { pmode, k, res } = best!;
      const deltas = [0, 1, 2].map(c =>
        zs.map(z =>
          zigzag(
            this.channels[(e * 32 + z) * 3 + c] - this.predictChannel(e, z, c)
          )
        )
      );
      const flags = deltas.map(d => d.every(x => x === 0));
      w.bits(pmode, 2);
      w.bits(k, 2);
      for (const f of flags) w.bit(f);
      res.forEach((r, j) => {
        w.expGolomb(r, k);
        for (let c = 0; c < 3; c++) if (!flags[c]) w.expGolomb(deltas[c][j], 0);
      });
    }

    if (hasExtra) {
      const base = e * 32;
      let on = false;
      for (let z = 0; z < 32 && !on; z++)
        on =
          this.extraMask[base + z] !== 0 ||
          this.extraA[base + z] !== 0 ||
          this.extraB[base + z] !== 0 ||
          this.extraC[base + z] !== 0;
      w.bit(on);
      if (on) {
        let prev = ZERO_EXTRA;
        for (let z = 0; z < 32; z++) {
          const x: VoxelExtra = {
            mask: this.extraMask[base + z],
            a: this.extraA[base + z],
            b: this.extraB[base + z],
            c: this.extraC[base + z],
          };
          if (
            x.mask === prev.mask &&
            x.a === prev.a &&
            x.b === prev.b &&
            x.c === prev.c
          ) {
            w.bit(1);
            continue;
          }
          w.bit(0);
          w.bits(x.mask, 10);
          if (x.mask & 0x200) w.bits(x.a, 8);
          if (x.mask & 0x00f) w.bits(x.b, 8);
          if (x.mask & 0x1f0) w.bits(x.c, 8);
          prev = x;
        }
      }
    }
  }
}

/** The u16 a chunk file stores for a cube position: x << 8 | y << 4 | z. */
export const packCubePos = (p: TerrainCubePos) => (p.x << 8) | (p.y << 4) | p.z;

export function unpackCubePos(pos: number): TerrainCubePos {
  if (pos >> 12)
    throw new Error(
      `brdb: terrain cube position 0x${pos.toString(16)} is outside a chunk`
    );
  return { x: (pos >> 8) & 15, y: (pos >> 4) & 15, z: pos & 15 };
}

/** Morton code of (x, y, z): bit b of each axis at bits 3b, 3b + 1 and
 * 3b + 2. Chunk files list cubes in ascending Morton order. */
export function cubeMorton(p: TerrainCubePos): number {
  let m = 0;
  for (let b = 0; b < 4; b++)
    m |=
      (((p.x >> b) & 1) << (3 * b)) |
      (((p.y >> b) & 1) << (3 * b + 1)) |
      (((p.z >> b) & 1) << (3 * b + 2));
  return m;
}

function checkCubePos(p: TerrainCubePos): void {
  for (const v of [p.x, p.y, p.z])
    if (!Number.isInteger(v) || v < 0 || v > 15)
      throw new Error(
        `brdb: terrain cube position ${p.x} ${p.y} ${p.z} is outside a chunk (0..16)`
      );
}

/** The chunk holding a voxel. */
export function voxelChunk(v: VoxelCoord): TerrainChunkCoord {
  checkI32Coord('voxel', v);
  return {
    x: Math.floor(v.x / CHUNK_VOXELS),
    y: Math.floor(v.y / CHUNK_VOXELS),
    z: Math.floor(v.z / CHUNK_VOXELS),
  };
}

const mod = (v: number, n: number) => ((v % n) + n) % n;

/** The cube holding a voxel, inside its chunk. */
export function voxelCube(v: VoxelCoord): TerrainCubePos {
  checkI32Coord('voxel', v);
  return {
    x: Math.floor(mod(v.x, CHUNK_VOXELS) / CUBE_VOXELS),
    y: Math.floor(mod(v.y, CHUNK_VOXELS) / CUBE_VOXELS),
    z: Math.floor(mod(v.z, CHUNK_VOXELS) / CUBE_VOXELS),
  };
}

/** A voxel's position inside its cube, each axis 0..32. */
export function voxelLocal(v: VoxelCoord): [number, number, number] {
  checkI32Coord('voxel', v);
  return [mod(v.x, CUBE_VOXELS), mod(v.y, CUBE_VOXELS), mod(v.z, CUBE_VOXELS)];
}

/** The chunk's file name under Terrain/Chunks/. */
export const chunkFileName = (c: TerrainChunkCoord) =>
  `${c.x}_${c.y}_${c.z}.bin`;

const chunkKey = (c: TerrainChunkCoord) => `${c.x}_${c.y}_${c.z}`;

/** One cube of a chunk: 32x32x32 voxels. A cube read from a file keeps its
 * bit stream and decodes on first access; voxelsMut() drops the bit stream,
 * so the cube is encoded again from its voxels on write. */
export class TerrainCube {
  private decoded: TerrainVoxels | null;

  constructor(
    readonly pos: TerrainCubePos,
    private encoded: {
      version: number;
      numBits: number;
      data: Uint8Array;
    } | null = null
  ) {
    this.decoded = encoded ? null : new TerrainVoxels();
  }

  /** The cube's voxels, decoded on first access. */
  voxels(): TerrainVoxels {
    if (!this.decoded) {
      const e = this.encoded!;
      try {
        this.decoded = TerrainVoxels.decode(e.data, e.numBits, e.version >= 6);
      } catch (err) {
        throw new Error(
          `brdb: cube 0x${packCubePos(this.pos).toString(16)}: ${
            (err as Error).message
          }`
        );
      }
    }
    return this.decoded;
  }

  /** The cube's voxels for editing. The cube is encoded from them on
   * write. */
  voxelsMut(): TerrainVoxels {
    const v = this.voxels();
    this.encoded = null;
    return v;
  }

  /** Whether the cube is written from its voxels rather than the bit stream
   * it was read with. */
  isModified(): boolean {
    return this.encoded === null;
  }

  /** The bit stream for a chunk of `version`: the one read, when it was
   * read at that version and not edited since, else a new encoding. */
  encode(version: number): { data: Uint8Array; numBits: number } {
    if (this.encoded && this.encoded.version === version)
      return { data: this.encoded.data, numBits: this.encoded.numBits };
    const v = this.voxels();
    if (version < 6 && v.hasExtra())
      throw new Error(
        `brdb: terrain chunk version ${version} has no extra layer, but a cube sets one`
      );
    return v.encode(version >= 6);
  }
}

const CHUNK_MAGIC = 0x43545242; // 'BRTC'
const INDEX_MAGIC = 0x49545242; // 'BRTI'
const FOLIAGE_MAGIC = 0x4f465242; // 'BRFO'

/** A little-endian cursor that reports which file ran out. */
class Cursor {
  pos = 0;
  private view: DataView;
  constructor(private file: string, private data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  private need(n: number): void {
    if (this.pos + n > this.data.length)
      throw new Error(`brdb: ${this.file} ends early`);
  }
  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const v = this.data.slice(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
  magic(expected: number): void {
    const found = this.u32();
    if (found !== expected)
      throw new Error(`brdb: ${this.file} has a bad magic`);
  }
  finish(): void {
    if (this.pos !== this.data.length)
      throw new Error(
        `brdb: ${this.file} has ${this.data.length - this.pos} trailing bytes`
      );
  }
}

/** A growable little-endian byte buffer. */
class Out {
  private bytes = new Uint8Array(64);
  private view = new DataView(this.bytes.buffer);
  len = 0;
  private grow(n: number): void {
    if (this.len + n <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.bytes);
    this.bytes = next;
    this.view = new DataView(next.buffer);
  }
  u16(v: number): void {
    this.grow(2);
    this.view.setUint16(this.len, v, true);
    this.len += 2;
  }
  u32(v: number): void {
    this.grow(4);
    this.view.setUint32(this.len, v, true);
    this.len += 4;
  }
  i32(v: number): void {
    this.grow(4);
    this.view.setInt32(this.len, v, true);
    this.len += 4;
  }
  bytesOf(b: Uint8Array): void {
    this.grow(b.length);
    this.bytes.set(b, this.len);
    this.len += b.length;
  }
  toBytes(): Uint8Array {
    return this.bytes.slice(0, this.len);
  }
}

/** ChunkIndex.bin: the chunks that have edits.
 *
 *     u32 magic 'BRTI', u32 version, u32 count, count x { i32 x, y, z } */
export class TerrainChunkIndex {
  /** The version this library writes. */
  static readonly VERSION = 6;

  /** version: 5 or 6. The game drops the edits of versions 1 to 4 as too
   * old to read, and rejects anything else. */
  constructor(
    public version: number = TerrainChunkIndex.VERSION,
    public chunks: TerrainChunkCoord[] = []
  ) {}

  /** Versions 1 to 4 throw "too old to read", other versions besides 5
   * and 6 "unknown version". */
  static fromBytes(bytes: Uint8Array): TerrainChunkIndex {
    const c = new Cursor('ChunkIndex.bin', bytes);
    c.magic(INDEX_MAGIC);
    const version = c.u32();
    if (version >= 1 && version <= 4)
      throw new Error(
        `brdb: the world's terrain edits are of a format too old to read (chunk index version ${version})`
      );
    if (version !== 5 && version !== 6)
      throw new Error(
        `brdb: terrain chunk index has unknown version ${version}`
      );
    const count = c.u32();
    if (count > (bytes.length - 12) / 12)
      throw new Error('brdb: ChunkIndex.bin ends early');
    const chunks: TerrainChunkCoord[] = [];
    for (let i = 0; i < count; i++)
      chunks.push({ x: c.i32(), y: c.i32(), z: c.i32() });
    c.finish();
    return new TerrainChunkIndex(version, chunks);
  }

  toBytes(): Uint8Array {
    const o = new Out();
    o.u32(INDEX_MAGIC);
    o.u32(this.version);
    o.u32(this.chunks.length);
    for (const c of this.chunks) {
      o.i32(c.x);
      o.i32(c.y);
      o.i32(c.z);
    }
    return o.toBytes();
  }
}

/** One chunk file: the edited cubes of a 16x16x16 cube region.
 *
 *     u32 magic 'BRTC', u32 version, u32 cubeCount
 *     cubeCount x { u16 pos, u32 numBits, u8 data[(numBits + 7) / 8] }
 *
 * pos is x << 8 | y << 4 | z; cubes are in ascending Morton order. */
export class TerrainChunk {
  /** The version this library writes new chunks with. */
  static readonly VERSION = 6;
  /** Cubes keyed by Morton code. */
  private cubeMap = new Map<number, TerrainCube>();

  /** version: 5, or 6, which adds the per-column extra layer. */
  constructor(public version: number = TerrainChunk.VERSION) {}

  /** Read a chunk file. Versions besides 5 and 6 throw. Cubes stay
   * encoded until read. */
  static fromBytes(bytes: Uint8Array): TerrainChunk {
    const c = new Cursor('terrain chunk', bytes);
    c.magic(CHUNK_MAGIC);
    const version = c.u32();
    if (version !== 5 && version !== 6)
      throw new Error(`brdb: terrain chunk has unknown version ${version}`);
    const chunk = new TerrainChunk(version);
    const count = c.u32();
    for (let i = 0; i < count; i++) {
      const packed = c.u16();
      const pos = unpackCubePos(packed);
      const numBits = c.u32();
      const data = c.take(Math.ceil(numBits / 8));
      const key = cubeMorton(pos);
      if (chunk.cubeMap.has(key))
        throw new Error(
          `brdb: terrain chunk holds cube 0x${packed.toString(16)} twice`
        );
      chunk.cubeMap.set(key, new TerrainCube(pos, { version, numBits, data }));
    }
    c.finish();
    return chunk;
  }

  /** Write the chunk file. Unedited cubes keep the bit stream they were
   * read with; the rest are encoded from their voxels. */
  toBytes(): Uint8Array {
    if (this.version !== 5 && this.version !== 6)
      throw new Error(
        `brdb: terrain chunk has unknown version ${this.version}`
      );
    const o = new Out();
    o.u32(CHUNK_MAGIC);
    o.u32(this.version);
    o.u32(this.cubeMap.size);
    for (const cube of this.cubes()) {
      const { data, numBits } = cube.encode(this.version);
      o.u16(packCubePos(cube.pos));
      o.u32(numBits);
      o.bytesOf(data);
    }
    return o.toBytes();
  }

  cube(pos: TerrainCubePos): TerrainCube | undefined {
    return this.cubeMap.get(cubeMorton(pos));
  }

  /** The cube at pos, added empty when the chunk has none. */
  addCube(pos: TerrainCubePos): TerrainCube {
    checkCubePos(pos);
    const key = cubeMorton(pos);
    let cube = this.cubeMap.get(key);
    if (!cube) {
      cube = new TerrainCube({ x: pos.x, y: pos.y, z: pos.z });
      this.cubeMap.set(key, cube);
    }
    return cube;
  }

  removeCube(pos: TerrainCubePos): boolean {
    return this.cubeMap.delete(cubeMorton(pos));
  }

  /** Cubes in file (Morton) order. */
  cubes(): TerrainCube[] {
    return [...this.cubeMap.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, cube]) => cube);
  }

  numCubes(): number {
    return this.cubeMap.size;
  }

  isEmpty(): boolean {
    return this.cubeMap.size === 0;
  }

  /** Decode every cube and drop the bit streams it was read with, so the
   * whole chunk is encoded again on write. */
  decodeAll(): void {
    for (const cube of this.cubeMap.values()) cube.voxelsMut();
  }
}

/** One cell of removed foliage. */
export interface RemovedFoliageCell {
  /** Foliage cell coordinate. A cell is inferred to be 128 voxels (4
   * cubes) a side. */
  x: number;
  y: number;
  /** Indices of generated foliage instances removed from this cell,
   * ascending. An index is the instance's position in the cell's generated
   * foliage list. */
  removed: number[];
}

/** Foliage.bin: generated foliage instances that were removed.
 *
 *     u32 magic 'BRFO', u32 version (1), u32 hash, u32 cellCount
 *     cellCount x { i32 x, i32 y, u32 n, u16 removed[n] }
 *
 * hash is a checksum the game computes from the terrain settings and its
 * foliage prefabs; it can't be computed from the save. When it doesn't
 * match, the game silently drops the list, so keep the value read. A world
 * without removed foliage can use any hash. */
export class RemovedFoliage {
  static readonly VERSION = 1;
  /** Most entries the game accepts in one cell. */
  static readonly MAX_PER_CELL = 0x1000;

  /** cells: in (y, x) order (inferred from the saves). */
  constructor(
    public hash: number = 0,
    public cells: RemovedFoliageCell[] = [],
    public version: number = RemovedFoliage.VERSION
  ) {}

  static fromBytes(bytes: Uint8Array): RemovedFoliage {
    const c = new Cursor('Foliage.bin', bytes);
    c.magic(FOLIAGE_MAGIC);
    const version = c.u32();
    if (version !== RemovedFoliage.VERSION)
      throw new Error(`brdb: removed foliage has unknown version ${version}`);
    const hash = c.u32();
    const count = c.u32();
    const cells: RemovedFoliageCell[] = [];
    for (let i = 0; i < count; i++) {
      const x = c.i32();
      const y = c.i32();
      const n = c.u32();
      if (n > RemovedFoliage.MAX_PER_CELL)
        throw new Error(
          `brdb: removed foliage cell ${x} ${y} holds ${n} entries, more than ${RemovedFoliage.MAX_PER_CELL}`
        );
      const removed: number[] = [];
      for (let j = 0; j < n; j++) removed.push(c.u16());
      cells.push({ x, y, removed });
    }
    c.finish();
    return new RemovedFoliage(hash, cells, version);
  }

  toBytes(): Uint8Array {
    if (this.version !== RemovedFoliage.VERSION)
      throw new Error(
        `brdb: removed foliage has unknown version ${this.version}`
      );
    const o = new Out();
    o.u32(FOLIAGE_MAGIC);
    o.u32(this.version);
    o.u32(this.hash >>> 0);
    o.u32(this.cells.length);
    for (const cell of this.cells) {
      if (cell.removed.length > RemovedFoliage.MAX_PER_CELL)
        throw new Error(
          `brdb: removed foliage cell ${cell.x} ${cell.y} holds ${cell.removed.length} entries, more than ${RemovedFoliage.MAX_PER_CELL}`
        );
      o.i32(cell.x);
      o.i32(cell.y);
      o.u32(cell.removed.length);
      for (const i of cell.removed) o.u16(i);
    }
    return o.toBytes();
  }

  /** Whether instance `index` of cell (x, y) is removed. */
  isRemoved(x: number, y: number, index: number): boolean {
    return !!this.cells
      .find(c => c.x === x && c.y === y)
      ?.removed.includes(index);
  }

  /** Mark instance `index` of cell (x, y) removed, keeping cells in (y, x)
   * order and indices ascending. Returns false if it already was. */
  remove(x: number, y: number, index: number): boolean {
    let cell = this.cells.find(c => c.x === x && c.y === y);
    if (!cell) {
      cell = { x, y, removed: [] };
      const at = this.cells.findIndex(c => c.y > y || (c.y === y && c.x > x));
      this.cells.splice(at < 0 ? this.cells.length : at, 0, cell);
    }
    if (cell.removed.includes(index)) return false;
    const at = cell.removed.findIndex(i => i > index);
    cell.removed.splice(at < 0 ? cell.removed.length : at, 0, index);
    return true;
  }

  /** Bring instance `index` of cell (x, y) back, dropping the cell when it
   * empties. Returns false if it wasn't removed. */
  restore(x: number, y: number, index: number): boolean {
    const at = this.cells.findIndex(c => c.x === x && c.y === y);
    if (at < 0) return false;
    const cell = this.cells[at];
    const i = cell.removed.indexOf(index);
    if (i < 0) return false;
    cell.removed.splice(i, 1);
    if (cell.removed.length === 0) this.cells.splice(at, 1);
    return true;
  }
}

/** The voxel terrain edits of a world (World/N/Terrain). */
export class Terrain {
  /** ChunkIndex.bin version: 5 or 6. */
  indexVersion = TerrainChunkIndex.VERSION;
  /** Foliage.bin. */
  removedFoliage = new RemovedFoliage();
  /** Edited chunks in index order. */
  private chunkMap = new Map<
    string,
    { coord: TerrainChunkCoord; chunk: TerrainChunk }
  >();

  /** Assemble terrain from its files: `index` is ChunkIndex.bin,
   * `readChunk` returns the bytes of Chunks/<coord>.bin, and `foliage` is
   * Foliage.bin when present. */
  static fromFiles(
    index: Uint8Array,
    readChunk: (coord: TerrainChunkCoord) => Uint8Array,
    foliage?: Uint8Array | null
  ): Terrain {
    const parsed = TerrainChunkIndex.fromBytes(index);
    const terrain = new Terrain();
    terrain.indexVersion = parsed.version;
    for (const coord of parsed.chunks) {
      const key = chunkKey(coord);
      if (terrain.chunkMap.has(key))
        throw new Error(`brdb: terrain chunk index names chunk ${key} twice`);
      let chunk: TerrainChunk;
      try {
        chunk = TerrainChunk.fromBytes(readChunk(coord));
      } catch (err) {
        throw new Error(
          `brdb: terrain chunk ${key}: ${(err as Error).message}`
        );
      }
      terrain.chunkMap.set(key, { coord, chunk });
    }
    if (foliage) terrain.removedFoliage = RemovedFoliage.fromBytes(foliage);
    return terrain;
  }

  /** The chunk index written for this terrain: every chunk with cubes, in
   * order. */
  chunkIndex(): TerrainChunkIndex {
    return new TerrainChunkIndex(
      this.indexVersion,
      [...this.chunkMap.values()]
        .filter(({ chunk }) => !chunk.isEmpty())
        .map(({ coord }) => ({ ...coord }))
    );
  }

  /** The Terrain folder: ChunkIndex.bin, Foliage.bin and a Chunks folder
   * when any chunk has cubes. Chunks without cubes are left out of both
   * the index and the folder. To put terrain into a world read with
   * Brdb.toPending(): setPendingNode(tree, 'World/0/Terrain',
   * terrain.toPending()). */
  toPending(): PendingNode {
    const chunkFiles: PendingEntry[] = [];
    for (const { coord, chunk } of this.chunkMap.values()) {
      if (chunk.isEmpty()) continue;
      let bytes: Uint8Array;
      try {
        bytes = chunk.toBytes();
      } catch (err) {
        throw new Error(
          `brdb: terrain chunk ${chunkKey(coord)}: ${(err as Error).message}`
        );
      }
      chunkFiles.push([chunkFileName(coord), file(bytes)]);
    }
    const entries: PendingEntry[] = [
      ['ChunkIndex.bin', file(this.chunkIndex().toBytes())],
      ['Foliage.bin', file(this.removedFoliage.toBytes())],
    ];
    if (chunkFiles.length > 0) entries.push(['Chunks', folder(chunkFiles)]);
    return folder(entries);
  }

  /** Edited chunks in index order. */
  chunks(): { coord: TerrainChunkCoord; chunk: TerrainChunk }[] {
    return [...this.chunkMap.values()];
  }

  chunk(coord: TerrainChunkCoord): TerrainChunk | undefined {
    return this.chunkMap.get(chunkKey(coord))?.chunk;
  }

  /** The chunk at coord, added empty when there is none. A new chunk is
   * placed in ascending (z, y, x) order among the others, the order the
   * game's saves list them in. */
  addChunk(coord: TerrainChunkCoord): TerrainChunk {
    checkI32Coord('chunk', coord);
    const key = chunkKey(coord);
    const found = this.chunkMap.get(key);
    if (found) return found.chunk;
    const chunk = new TerrainChunk();
    const after = (a: TerrainChunkCoord) =>
      a.z !== coord.z
        ? a.z > coord.z
        : a.y !== coord.y
        ? a.y > coord.y
        : a.x > coord.x;
    const entries = [...this.chunkMap.entries()];
    const at = entries.findIndex(([, v]) => after(v.coord));
    entries.splice(at < 0 ? entries.length : at, 0, [
      key,
      { coord: { x: coord.x, y: coord.y, z: coord.z }, chunk },
    ]);
    this.chunkMap = new Map(entries);
    return chunk;
  }

  removeChunk(coord: TerrainChunkCoord): boolean {
    return this.chunkMap.delete(chunkKey(coord));
  }

  /** Decode every cube of every chunk, so everything is encoded again on
   * write. */
  decodeAll(): void {
    for (const { chunk } of this.chunkMap.values()) chunk.decodeAll();
  }

  private cubeAt(v: VoxelCoord): TerrainCube | undefined {
    return this.chunk(voxelChunk(v))?.cube(voxelCube(v));
  }

  /** The stored sample of a voxel, null when it has none (the generated
   * terrain shows there). */
  voxel(v: VoxelCoord): VoxelSample | null {
    const cube = this.cubeAt(v);
    return cube ? cube.voxels().sample(...voxelLocal(v)) : null;
  }

  /** Store a voxel sample, adding its chunk and cube as needed; null clears
   * it. */
  setVoxel(v: VoxelCoord, sample: VoxelSample | null): void {
    if (!sample && !this.cubeAt(v)) return;
    if (sample) checkSample(sample);
    this.addChunk(voxelChunk(v))
      .addCube(voxelCube(v))
      .voxelsMut()
      .setSample(...voxelLocal(v), sample);
  }

  /** The extra layer value of a voxel (zero where nothing is stored). */
  extra(v: VoxelCoord): VoxelExtra {
    const cube = this.cubeAt(v);
    return cube ? cube.voxels().extra(...voxelLocal(v)) : { ...ZERO_EXTRA };
  }

  /** Set the extra layer value of a voxel, adding its chunk and cube as
   * needed. */
  setExtra(v: VoxelCoord, extra: VoxelExtra): void {
    const zero = !extra.mask && !extra.a && !extra.b && !extra.c;
    if (zero && !this.cubeAt(v)) return;
    checkExtra(extra);
    this.addChunk(voxelChunk(v))
      .addCube(voxelCube(v))
      .voxelsMut()
      .setExtra(...voxelLocal(v), extra);
  }
}

/** A sample at an inferred signed distance (in 1/32 voxel) from the
 * surface, with all channels 0. */
export const sampleFromDistance = (distance: number): VoxelSample => ({
  value: compandValue(Math.round(distance)),
  channels: [0, 0, 0],
});
