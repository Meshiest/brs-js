# Changelog

All notable changes to `brs-js` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 4.2.1 - 2027-01-01

### Added

- The background settings of the Display Text gate, and the damping of
  loose grids and wheels.

### Fixed

- Variables that were never set in saves from the first builds with wires are
  read as null, instead of failing.

## 4.2.0 - 2026-12-28

### Changed

- Bricks on sub-grids read at their real positions, which were 1024 units off
  on each axis. Remove any correction of your own.
- Data that doesn't fit throws instead of being changed or made up: `.brs` files
  that end early, `.brs` inventory slots that aren't empty, and asset indexes
  past the end of `externalAssets`.

### Added

- `limits` for `read`, `WorldReader`, and `Brdb`, `BrzLimits.maxValues`,
  `migrateWirePort`, and the `onLoss` option of `openLatest` and `toLatest`.

### Fixed

- Migration handles worlds saved both before and after an update, the first
  builds and their gates, and data from mods. It also renames wire ports and
  converts colors and changed field types as the game does.
- Saving: saves with an earlier or equal date no longer break the world, and the
  owner table counts wires.
- Reading: small crafted files can't exhaust memory or hang, worlds left by an
  interrupted save can be read, and worlds with thousands of grids open faster.
- `.brs` files: version 1 bricks, brick owners, non-ASCII text, long
  descriptions, bools on wires, and saves with one brick or component are read
  and written correctly.
- The type declarations have no errors with `skipLibCheck` off.

## 4.1.1 - 2026-12-23

### Fixed

- `Brdb.writePending` and `Brdb.save` give `World/0/SchemaIndex.mps` a new row
  on every write, as the game does. The game reads each schema as of the date
  of that row, so a world whose component layout had changed was still read
  with the old schema and failed to load.

## 4.1.0 - 2026-12-19

EA4 support. This is a breaking release: worlds, prefabs and mods are
written in the EA4 layout, which EA3 can't read.

### Breaking

- Bundles are written in the EA4 layout: `bundle.json`, `world.json`,
  `prefab.json`, `screenshot.jpg` and `thumbnail.png` at the root instead of
  in `Meta/`, with `id` keys instead of `iD`. Both layouts are still read.
- `BundleJson` follows the EA4 `bundle.json`: `id`, `modId`,
  `galleryVersion`, an always-present `color` and typed `dependencies`
  (`BundleDependency`); unknown keys are kept. `WorldReader.bundle()` returns
  this form whichever layout it read. `BundleAuthor` has `id`.
- `stepDetects(step, components, layout)`: the component schema may be null
  and the bundle layout is required.
- Component chunks are written with `ComponentTypeVersions` and
  `FormatVersion`, as the current game writes them, and the embedded schemas
  have the game's new `EBrickMaterial` order (`Glow`, `Lantern`, `Metal`,
  `Hologram`) and `EBRTextMaterial::Lantern`, synced from brdb.
- Brick, wire, and entity chunks are written with `FormatVersion` too
  (`BRICK_CHUNK_FORMAT_VERSION`, `WIRE_CHUNK_FORMAT_VERSION`, and
  `ENTITY_CHUNK_FORMAT_VERSION`, all 1), and the embedded schemas for them,
  synced from brdb, declare it.

### Added

- Migration of saves from before EA4 (synced from brdb): `Meta/` and
  `GameMode/` files move to their EA4 paths, `bundle.json` is rewritten,
  item, pickup, projectile, and weapon resource references become content
  IDs, the four basic octagonal bricks become the procedural
  `PB_DefaultOcto` at their old size, enum values in component data are
  matched by name, text display line heights are scaled by font and
  typeface (`textLineHeight`), text displays are recorded at version 2, and
  bot spawns get the default bot AI (`base:bot_ai/default`) as the game
  gives them. In `migrations.json` the update is three steps run in order
  (`ea4`, `versions`, and `botai`).
- `toStep`, `migrateExternalAsset`, `migrateFilePath`, `componentVersion`,
  `COMPONENT_CHUNK_FORMAT_VERSION`, and `ValueContext` (with
  `currentAssets`, the migrated world's asset table); `migrateValue` takes
  the component's struct, schema, and asset table. Steps can detect by
  `componentSchemaHasEnumValue` and `anyOf` (`MigrationDetect`), and the
  `assetDefaults` value conversion fills new asset fields.
- The bot AI gates, the bot spawn's `BotAI` field, the audio emitters'
  `StartTime`, `EndTime`, `FadeInTime` and `FadeOutTime`, and Cycle's
  `bReset` in the component tables and schema (synced from brdb).
- A new bot spawn written without a `BotAI` gets the default bot AI
  (`base:bot_ai/default`), as the game gives one, instead of an empty one,
  which turns its AI off; an explicit `null` stays null. The asset joins the
  external asset table after the `externalAssets` option's rows.
  `COMPONENT_ASSET_DEFAULTS` (synced from brdb's `STRUCT_ASSET_DEFAULTS`)
  lists such asset defaults.

- `Mod`: read and write Luau content packages (mods), with the same
  operations as brdb's `Mod`; it packs the same `.brz` bytes. `parseContentId`,
  `isValidModId` and `isSafeModPath`.
- `WorldReader.bundleLayout()`, `BundleLayout`, `bundleLayoutPath`,
  `parseBundleJson`, `serializeBundleJson`, `defaultBundleJson` and
  `bundleDependency`.
- A `.gitattributes` keeping LF line endings.

- The player rule gates from the current game build (Add, Remove and Has
  Player Rule, Get and Set Player Rule Property) and the Music Reference
  gate in the component tables, catalog and schemas, mirroring `brdb`.
- Wire port labels, which players put on rerouter outputs in game:
  `World.addWireLabel`, written on the component chunk of the labeled
  brick, with the `WirePortLabel*` columns in the component schemas.
  Saves from before them read with no labels.
- The Explode When Destroyed component, text display backgrounds and the
  `Axial` text facing, from the current game build (synced from `brdb`).
- `examples/packMod.mjs`: pack a mod folder into a `.brz` with
  `Mod.fromFiles`, after `validate()`.
- The Restricted View and Restricted Base Rotation rules' enums
  (`EControlModePolicy`, `ECharacterBaseRotationOverride`) in the component and
  entity schemas.
- Indestructible bricks and assemblies (the game's brick groups) from the current game build, mirroring
  `brdb`: bricks take `indestructible` and `assembly_id`, entities take
  `assembly_id` and up to 16 `colors` (slots 8 to 15 are the new upper
  colors). `WorldReader` returns them as `indestructible` and `assembly_id`
  on bricks and `assemblyId` and `upperColors` on entities. Saves from
  before these columns still read.
- `ENTITY_TYPE_VERSION`, the per-type entity data version written into
  `TypeVersions`.
- The `pickups` migration step from `brdb`: `Component_ItemSpawn` became
  `Component_Pickup_Item`, and item mesh color arrays are padded from 8 to
  16 slots with white (the `itemMeshColors16` value rule).
- Voxel terrain, mirroring `brdb`: `Terrain` reads and writes
  `World/N/Terrain` byte-identical to the game, with `voxel`, `setVoxel`,
  `extra` and `setExtra` and chunk and cube add and remove. Index versions 1
  to 4 throw as too old; other unknown versions throw too.
- `EnvironmentPreset` and `TerrainSettings` for `World/N/Environment.bp`,
  printed in the game's own JSON layout.
- `WorldReader.terrain()`, `environmentPreset()`, `terrainChunkIndex()`,
  `terrainChunk()` and `removedFoliage()`; `World.terrain`,
  `World.environmentPreset` and `World.useVoxelTerrain()`; `setPendingNode()`
  to replace one path of a `toPending()` tree.
- Examples `terrainRoundTrip.mjs` and `terrainBall.mjs`.
- `WORLD_ENVIRONMENTS` (`PLATE`, `PEAKS`, `SPACE`, `STUDIO`, `VOXEL_TERRAIN`)
  and the `WorldEnvironment` type, mirroring brdb's `WorldJson` constants.

### Changed

- Component data refreshed from the current game build, mirroring `brdb`:
  rails, ball joints, interactive joints, `Draggable`, the wheel joints'
  `FrictionMultiplier`, the pickups and the brick, component and entity exec
  gates, with the matching schemas, catalog and brick size entries.

### Fixed

- `BrzReader.from` no longer trusts the sizes in a .brz header: a crafted
  file could make it allocate up to 2 GB for the index or for each file.
  The index is capped at 64 MiB and each file at 512 MiB, both settable
  with a new `limits` argument (`BrzLimits`, also on `WorldReader.from`),
  and index counts that can't fit in the index are refused.
- Wheel entities have a new `CollisionChannels` field, a bit-flag enum the
  game stores as a mask of its flags (other enums are stored as an index).
  Bit-flag enums now read and write any combination of their flags: worlds
  with wheels saved by the current game failed to read. A wheel written
  without the field, as from an older save, collides on every channel like
  a placed one, instead of none.

## 4.0.4 - 2026-10-27

### Added

- `World.addJoint(brick, entity, { offset, rotation })` attaches an entity,
  usually a sub-grid, to a joint brick (slider, servo, motor, bearing),
  mirroring `brdb` 1.0.4. The offset and rotation default to identity.
- `WorldPrefabOptions.snap` rounds the prefab pivots' X/Y outward to a
  multiple of that many units (10 is one stud), so a template whose edge
  bricks sit off the stud grid still pastes onto it.

### Fixed

- Prefab bounds apply each brick's direction and rotation, so a turned
  brick's footprint is measured in grid axes.

## 4.0.3 - 2026-10-17

### Changed

- Component data refreshed from the current game build, mirroring `brdb`
  1.0.3: the new `Event_Loaded` and `Exec_Entity_SetVisibleTo` gates, the
  `ReadBrick` component, a `VisibleTo` input on `Component_TextDisplay`, and
  the matching schema, catalog and brick size entries.
- The component schema follows the game's new vertex layouts. Change and edge
  detectors store `InputLast` and `bSeeded` and no longer store their outputs,
  and `Expr_Convert`, `Expr_EnumToInteger` and `Expr_IntegerToEnum` drop their
  stored `Output`. Writing one of those removed fields now throws
  `has no field`.

## 4.0.2 - 2026-10-17

### Changed

- Component data refreshed from the current game build, mirroring `brdb`
  1.0.2: the new `Exec_ArrayVar_Join` gate, `Brick` and `Character` outputs
  on the zone `BrickChanged` / `BrickRemoved` events, and the matching
  schema, catalog and brick size entries.

## 4.0.1 - 2026-10-15

### Added

- `handleStruct(ty)`, the struct a handle type is stored as.

### Fixed

- `brick_handle` and `component_handle` values are now read and written (as
  `BRSavedBrickRef` / `BRSavedComponentRef` objects), so saves with populated
  component arrays decode. Mirrors `brdb` 1.0.1. An `ArrayVar`'s `Value` is a
  plain `dynamic_array`, e.g. `{ $elementType: 'brick_handle', $array: [ref] }`;
  an array of arrays is a `component_handle` array of refs to other
  `ArrayVar`s. Refs are stored as given. To reach a brick in another chunk,
  write the absolute form: the grid's persistent index (1 for the main grid),
  the brick's own chunk, and its index in that chunk. Grid 0 with chunk
  (0,0,0), which the game writes, only reaches the array's own chunk.

## 4.0.0 - 2026-10-15

> **This release contains breaking changes to the `brdb` API** (`.brz` /
> `.brdb` worlds). The legacy `.brs` reader and writer are unchanged.

Brickadia's current game builds rewrote the wire and component system. Saves
written by those builds use a new schema container, a new wire value type and
renamed component types. This release targets those builds, mirroring
`brdb` 1.0.0:

- **brs-js now speaks only the current ("Latest") vocabulary.** `COMPONENTS`,
  the component tables, the brick catalog and the embedded schemas all
  describe current game builds.
- **EA3 saves are migrated on read.** EA3 is the format of retail EA3 builds
  and of every save written before the rewrite. `openLatest()` upgrades an
  EA3 world into a Latest world the same way the game does when it loads one,
  so your code only has to handle one format.
- **Writing EA3 worlds is no longer supported.** To write worlds for retail
  EA3 builds, keep using brs-js 3.8.

### Reading EA3 saves

`openLatest()` takes any `WorldReader` and returns a reader over the same
world in the Latest format. A Latest world is copied as is, so you can call
it on every world you open:

```js
import { readFileSync } from 'node:fs';
import { brdb } from 'brs-js';

const original = brdb.WorldReader.from(readFileSync('old.brz'));
const world = brdb.openLatest(original);
world.componentChunk(1, { x: 0, y: 0, z: 0 }); // current type names and data
```

What the migration changes:

- **Names:** component types and data structs get their current names (for
  example `BrickComponentType_WireGraph_Expr_LogicalAND` →
  `BrickComponentType_Expr_LogicalAND`, `WireGraphPseudo_Timer` →
  `Stopwatch`).
- **Gate bricks:** gate bricks are renamed to their current assets. Gates that
  became procedural (queues, custom events, function calls, …) become their
  `PB_Gate_*` brick at the largest size, which exposes every port.
- **Wire values:** EA3 wire arrays become `{ $elementType, $array }`, wire
  maps become `{ $keyType, $valueType, $map }`, and enums become
  `{ $enum, value }`.
- **Everything else** keeps its EA3 encoding, which every game build reads.

The result is identical to brdb's migration, and both were checked against
the game's own upgrade of an EA3 world containing every component. A few
things differ from the game on purpose, because the migration is lossless
where the game drops data on load. It keeps:

- wires to ports that no longer exist;
- components on bricks that no longer allow them;
- gate output values, which the game resets to their typed default;
- the bot `bColorsAreLinear` flag, which the game normalises.

Data with no place in the current format is dropped, as the game drops it:
data fields a step removes, and the data of component types the game no
longer has (their components are kept, without data).

Lower-level pieces, if you need them:

- `toLatest(reader)` returns the migrated world as a pending tree, ready for
  `writeBrzContainer`. `examples/migrateWorld.mjs` converts a save file this
  way.
- `needsMigration(reader)` tells you whether a world is in an older format,
  and `pendingSteps(reader)` lists the steps it needs.
- `migrateComponentType(name)` and `migrateBrickAsset(name)` map single
  older names.
- `migrateValue(value)` reshapes a single decoded older value.

Migrations are data. Each breaking game update is one step, listed in
`MIGRATION_STEPS` and generated from the brdb crate's `migrations.json`. A
step says how to recognise a save from before that update, and lists the
component types, bricks and data fields it renames, plus any value
conversions it needs. A world runs the first step that recognises it and
every step after it, so a save from several updates ago upgrades in one go.
Both libraries migrate from the same data.

The plain `WorldReader` still returns a save exactly as stored.

### Wire values

Latest wire values decode to `{ $variant, value }`. The members are `Bool`,
`i64`, `f64`, `LinearColor`, `Vector`, `Rotator`, `Quat`, `Str`,
`dynamic_enum`, `weak_object`, `BRSavedBrickRef`, `BRSavedComponentRef` and
`WireGraphExec`. Object references (`weak_object`) are always `null`.
`dynamic_array`, `dynamic_map` and `dynamic_enum` fields decode to
`{ $elementType, $array }`, `{ $keyType, $valueType, $map }` and
`{ $enum, value }`.

### Migrating from 3.8

Most `COMPONENTS` keys stayed the same, but their `NAME` is now the current
type name. Code that compares `NAME` with type names read from a save should
open the save with `openLatest()` first.

These `COMPONENTS` keys were renamed:

| Removed | Now |
|---|---|
| `CustomEvent`, `CustomEvent_Global` | `Event_Custom`, `Event_CustomGlobal` |
| `SendCustomEvent`, `SendCustomEvent_Global` | `Exec_SendCustomEvent`, `Exec_SendCustomEventGlobal` |
| `Exec_ChatCommand`, `Exec_WholeGridInteracted`, `Exec_WholeGridTargeted` | `Event_ChatCommand`, `Event_WholeGridInteracted`, `Event_WholeGridTargeted` |
| `Fake_Gamemode_<Name>Event` (10 gates) | `Event_Gamemode_<Name>` |
| `DeltaTime`, `FormatDate`, `GetUnixEpoch`, `ServerUptime` | `Expr_DeltaTime`, `Expr_FormatDate`, `Expr_GetUnixEpoch`, `Expr_ServerUptime` |
| `FindPlayer` | `Exec_FindPlayer` |
| `Timer` | `Stopwatch` |
| `Internal_AerodynamicSurface` | `AerodynamicSurfaceBase` |

The brick catalog also follows the current build, so gate bricks such as
`B_1x1_Gate_Pseudo_BufferTicks` are gone.

### Added

- Migration: `openLatest`, `toLatest`, `needsMigration`, `pendingSteps`,
  `migrateValue`, `migrateComponentType`, `migrateBrickAsset`,
  `MIGRATION_STEPS` and the `BrickMigration` / `MigrationStep` types.
- `SchemaFormat` (`'Auto' | 'EA3' | 'Latest'`), the `ConcreteSchemaFormat`
  type, and `WriteBrzOptions.schemaFormat` (for `World.toBrz`,
  `World.toPendingFs`, `writeBrzLegacy` and `Brdb.save`). `'Latest'` (the
  default) writes every schema in the map form; `'EA3'` throws.
- `BrdbSchema` members `sourceFormat`, `types`, `format()`, `isLatest()`,
  `setFormat()`, `withFormat()`, `needsLatestForm()`, `resolveFormat()` and
  `typeIndex()`. `toBinary(format?)` takes an optional format.
- Procedural gate bricks (`PB_Gate_*`, whose brick size selects which ports
  are on the brick): `PROCEDURAL_GATES`, `proceduralGateForComponent`,
  `smallestGateVariant` and the `ProceduralGate` / `GateVariant` types.
- Types for Latest values: `BrdbDynamicArray`, `BrdbDynamicMap`,
  `BrdbDynamicEnum` and `FlatLayout`.
- Plaintext schemas accept a `types { … }` block (`SchemaData.types`).
- Latest-only save data is written: the GlobalData
  `PrefabSpawnInstanceIndices` / `PrefabSpawnInstanceParentIndices` tables and
  the per-entity `PrefabSpawnInstanceIndices`.

### Changed

- Worlds are written with every schema in the map form, as the game writes
  them (`schemaFormat` defaults to `'Latest'`). Before, they used the array
  form wherever a schema allowed it. `'Auto'` still writes that way, but a
  world written so without components reads as an EA3 save to
  `needsMigration()`.
- Component tables, `componentTypes`, the brick catalog, brick sizes and the
  embedded schemas are regenerated from a current game build.
- Number decoding is more lenient. `f32` / `f64` fields accept any integer or
  float tag (a float 64 read into an `f32` is rounded), and unsigned fields
  accept signed tags that carry a non-negative value.

### Fixed

- The `legacyRoundTrip` and `readWorld` examples handle EA3 saves and prefab
  bundles.
- Dynamic grid entities written with unset fields got zero mass, no gravity
  and no visibility. Unset `BrickGridDynamicActor` fields now take the game's
  defaults (`MassScale: 1`, `BouyancyScale: 0.2`, `bEnableGravity`,
  `bUseNewMassCalculation`, `bReceivesDecals`, `bVisible`).

### Known gaps

- The `Bool` and `Str` wire value members are assumed to encode like `bool`
  and `str`; no saved instance has been seen yet.
- `brick_handle` and `component_handle` values have no known encoding.
  Reading or writing one throws.

## Earlier releases

Releases up to 3.8.0 were not tracked in a changelog; see `git log`.
