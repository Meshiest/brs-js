// .bp preset files, such as World/N/Environment.bp: JSON as Unreal's pretty
// JSON writer prints it (tabs, CRLF, numbers as %.17g). formatUeJson()
// prints the same bytes the game writes, so a preset read and written back
// is unchanged. Mirrors the reference crate's wrapper::preset.
//
// Objects keep their key order through JSON.parse, except keys that look
// like array indices ("0", "1", ...), which JavaScript lists first. No known
// preset has such keys.

/** A JSON value of a preset. */
export type PresetValue =
  | null
  | boolean
  | number
  | string
  | PresetValue[]
  | { [key: string]: PresetValue };

export type PresetObject = { [key: string]: PresetValue };

const isObject = (v: PresetValue | undefined): v is PresetObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Parse preset JSON text. */
export function parsePreset(bytes: Uint8Array | string): PresetValue {
  const text =
    typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

/** C's %.17g, which Unreal writes JSON numbers with. */
export function formatNumber(v: number): string {
  if (Number.isNaN(v)) return 'nan';
  if (!Number.isFinite(v)) return v > 0 ? 'inf' : '-inf';
  if (v === 0) return Object.is(v, -0) ? '-0' : '0';
  const sci = v.toExponential(16);
  const [mantissa, expText] = sci.split('e');
  const exp = Number(expText);
  const trim = (s: string) =>
    s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
  if (exp < -4 || exp >= 17)
    return `${trim(mantissa)}e${exp < 0 ? '-' : '+'}${String(
      Math.abs(exp)
    ).padStart(2, '0')}`;
  return trim(v.toFixed(16 - exp));
}

/** Unreal's JSON string escaping: \" \\ \n \t \b \f \r, other control
 * characters as \uXXXX, everything else as is. */
function quote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\r') out += '\\r';
    else if (c < 0x20) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out + '"';
}

type Token = 'none' | '{' | '}' | '[' | ']' | 'string' | 'short';

/** Print a preset value as Unreal's TJsonWriter with
 * TPrettyJsonPrintPolicy does. */
export function formatUeJson(value: PresetValue): string {
  let out = '';
  let indent = 0;
  let prev: Token = 'none';
  const newline = () => {
    out += '\r\n' + '\t'.repeat(indent);
  };
  const commaIfNeeded = () => {
    if (prev !== '{' && prev !== '[') out += ',';
  };
  const identifier = (key: string) => {
    commaIfNeeded();
    newline();
    out += quote(key) + ':';
  };
  const write = (key: string | null, v: PresetValue) => {
    if (Array.isArray(v)) {
      if (key !== null) {
        identifier(key);
        out += ' ';
      } else if (prev !== 'none') {
        commaIfNeeded();
        newline();
      }
      out += '[';
      indent++;
      prev = '[';
      for (const item of v) write(null, item);
      indent--;
      // the items above moved prev on
      const last = prev as Token;
      if (last === ']' || last === '}' || last === 'string') newline();
      else if (last !== '[') out += ' ';
      out += ']';
      prev = ']';
    } else if (isObject(v)) {
      if (key !== null) {
        identifier(key);
        newline();
      } else if (prev !== 'none') {
        commaIfNeeded();
        newline();
      }
      out += '{';
      indent++;
      prev = '{';
      for (const [k, item] of Object.entries(v)) write(k, item);
      indent--;
      newline();
      out += '}';
      prev = '}';
    } else if (typeof v === 'string') {
      if (key !== null) {
        identifier(key);
        out += ' ';
      } else {
        commaIfNeeded();
        newline();
      }
      out += quote(v);
      prev = 'string';
    } else {
      if (key !== null) {
        identifier(key);
        out += ' ';
      } else {
        commaIfNeeded();
        if (prev === '[' || prev === 'short') out += ' ';
        else newline();
      }
      out +=
        v === null
          ? 'null'
          : typeof v === 'boolean'
          ? String(v)
          : formatNumber(v);
      prev = 'short';
    }
  };
  write(null, value);
  return out;
}

/** One foliage kind of the terrain generator (BRTerrainFoliage). */
export interface TerrainFoliage {
  /** Bundled prefab path, e.g. Prefabs/Foliage/Pine/Pine_0.brz. */
  prefab: string;
  kind: string;
  amount: number;
  rootDepth: number;
  raiseTerrain: boolean;
}

/** The terrain generator settings: data.groups.terrain of Environment.bp
 * (BRTerrainSettings). */
export interface TerrainSettings {
  seed: number;
  /** EBRTerrainGenerationVersion: Initial, Latest or LatestPlusOne. */
  generatorVersion: string;
  midHeight: number;
  /** Values the biome scripts declare (br.Terrain.Setting). The shape of
   * an entry is unknown, so they are kept as JSON. */
  scriptSettings: PresetValue[];
  caves: boolean;
  caveSize: number;
  caveDepth: number;
  caveAmount: number;
  caveMouths: number;
  caveFormations: number;
  /** The foliage the generator places. The game's own preset lists its
   * shipped foliage prefabs; an empty list places none. */
  foliage: TerrainFoliage[];
}

/** The values of a new terrain world, with an empty foliage list. */
export const defaultTerrainSettings = (): TerrainSettings => ({
  seed: 0,
  generatorVersion: 'Initial',
  midHeight: 0,
  scriptSettings: [],
  caves: true,
  caveSize: 2,
  caveDepth: 1,
  caveAmount: 1,
  caveMouths: 0.25,
  caveFormations: 0.5,
  foliage: [],
});

function field<T>(
  obj: PresetObject,
  key: string,
  type: 'number' | 'string' | 'boolean' | 'array',
  fallback: T
): T {
  if (!(key in obj)) return fallback;
  const v = obj[key];
  const ok = type === 'array' ? Array.isArray(v) : typeof v === type;
  if (!ok)
    throw new Error(
      `brdb: preset field ${key} has the wrong type, expected ${type}`
    );
  return v as unknown as T;
}

/** Read terrain settings from a terrain group. Missing keys take the
 * defaults. */
export function terrainSettingsFromValue(group: PresetValue): TerrainSettings {
  if (!isObject(group))
    throw new Error(
      'brdb: preset field terrain has the wrong type, expected object'
    );
  const d = defaultTerrainSettings();
  return {
    seed: field(group, 'Seed', 'number', d.seed),
    generatorVersion: field(
      group,
      'GeneratorVersion',
      'string',
      d.generatorVersion
    ),
    midHeight: field(group, 'MidHeight', 'number', d.midHeight),
    scriptSettings: [
      ...field(group, 'ScriptSettings', 'array', d.scriptSettings),
    ],
    caves: field(group, 'bCaves', 'boolean', d.caves),
    caveSize: field(group, 'CaveSize', 'number', d.caveSize),
    caveDepth: field(group, 'CaveDepth', 'number', d.caveDepth),
    caveAmount: field(group, 'CaveAmount', 'number', d.caveAmount),
    caveMouths: field(group, 'CaveMouths', 'number', d.caveMouths),
    caveFormations: field(group, 'CaveFormations', 'number', d.caveFormations),
    foliage: field<PresetValue[]>(group, 'Foliage', 'array', []).map(entry => {
      if (!isObject(entry))
        throw new Error(
          'brdb: preset field Foliage[] has the wrong type, expected object'
        );
      const prefab = isObject(entry.Prefab) ? entry.Prefab : {};
      return {
        prefab: field(prefab, 'Path', 'string', ''),
        kind: field(entry, 'Kind', 'string', ''),
        amount: field(entry, 'Amount', 'number', 1),
        rootDepth: field(entry, 'RootDepth', 'number', 0),
        raiseTerrain: field(entry, 'bRaiseTerrain', 'boolean', true),
      };
    }),
  };
}

/** Write terrain settings into a terrain group object: keys already there
 * keep their place, new ones follow in the game's order, others are kept. */
function writeTerrainSettings(group: PresetObject, s: TerrainSettings): void {
  group.Seed = s.seed;
  group.GeneratorVersion = s.generatorVersion;
  group.MidHeight = s.midHeight;
  group.ScriptSettings = [...s.scriptSettings];
  group.bCaves = s.caves;
  group.CaveSize = s.caveSize;
  group.CaveDepth = s.caveDepth;
  group.CaveAmount = s.caveAmount;
  group.CaveMouths = s.caveMouths;
  group.CaveFormations = s.caveFormations;
  group.Foliage = s.foliage.map(f => ({
    Prefab: { Path: f.prefab },
    Kind: f.kind,
    Amount: f.amount,
    RootDepth: f.rootDepth,
    bRaiseTerrain: f.raiseTerrain,
  }));
}

/** The settings as a terrain group object, in the game's key order. */
export function terrainSettingsToValue(s: TerrainSettings): PresetObject {
  const group: PresetObject = {};
  writeTerrainSettings(group, s);
  return group;
}

/** World/N/Environment.bp: the environment preset (sky, water, ambience
 * and, for voxel terrain worlds, the terrain generator settings). The whole
 * file is kept as read; terrain() and setTerrain() read and write the
 * terrain group. */
export class EnvironmentPreset {
  /** A preset with no groups by default. The game keeps its defaults for
   * groups a preset leaves out. */
  constructor(
    public root: PresetValue = {
      formatVersion: '1',
      presetVersion: '1',
      type: 'Environment',
      data: { groups: {} },
    }
  ) {}

  static fromBytes(bytes: Uint8Array | string): EnvironmentPreset {
    return new EnvironmentPreset(parsePreset(bytes));
  }

  /** The file bytes, as the game writes them. */
  toBytes(): Uint8Array {
    return new TextEncoder().encode(formatUeJson(this.root));
  }

  private groups(): PresetObject | null {
    if (!isObject(this.root)) return null;
    const data = this.root.data;
    return isObject(data) && isObject(data.groups) ? data.groups : null;
  }

  /** data.groups.<name>. */
  group(name: string): PresetValue | undefined {
    return this.groups()?.[name];
  }

  /** Set data.groups.<name>, in place when it exists. */
  setGroup(name: string, value: PresetValue): void {
    const groups = this.groups();
    if (!groups) throw new Error('brdb: preset has no data.groups object');
    groups[name] = value;
  }

  /** The terrain generator settings, null without a terrain group. */
  terrain(): TerrainSettings | null {
    const group = this.group('terrain');
    return group === undefined ? null : terrainSettingsFromValue(group);
  }

  /** Write the terrain generator settings into the terrain group. Keys
   * already there keep their place; others are kept as is. */
  setTerrain(settings: TerrainSettings): void {
    const existing = this.group('terrain');
    const group: PresetObject = isObject(existing) ? existing : {};
    writeTerrainSettings(group, settings);
    this.setGroup('terrain', group);
  }
}
