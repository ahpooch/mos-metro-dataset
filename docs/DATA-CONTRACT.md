# Data contract — `data/mos-metro-dataset.json`

This repository builds one JSON artifact for its consumers: interactive maps, site
pages, anything that needs Moscow Metro stations, lines, transfers and routes. This
document is the promise: what the artifact contains, how to receive it and how it may
change. The same contract exists in code as the golden field lists in
[scripts/lib/contract.mjs](../scripts/lib/contract.mjs); `npm run check` fails if the
artifact and the lists drift apart, so this document cannot silently rot.

## How to consume

The artifact is delivered by **git tags**, not by the branch head:

```
https://raw.githubusercontent.com/ahpooch/mos-metro-dataset/<tag>/data/mos-metro-dataset.json
```

- Tags are named `data-vX.Y.Z` (see Versioning). A tagged artifact never changes again.
- **Pin a tag** and download from it; do not track `main`. Record the file's SHA-256
  (`npm run check -- --hash` prints it) when you vendor the file into your project.
- On load, assert `schemaVersion` has the major you were built against.
- `buildId` lets you recognize a release by content: two copies of the artifact with
  the same `buildId` are the same release, no matter where they came from.
- Every release is published only after `npm run check -- --strict` is green.

## Top-level structure

| Key | Type | Meaning |
|---|---|---|
| `schemaVersion` | string `"major.minor"` | version of this structure (Versioning below) |
| `buildId` | string, lower-case hex SHA-256 | content self-identification: the SHA-256 of this document **with the `buildId` key itself removed**, canonicalized (keys sorted recursively, 2-space indent, trailing newline, UTF-8). A file cannot carry the hash of itself, so `buildId` hashes the payload, not the delivered bytes; it changes exactly when any part of the payload changes |
| `sources` | `{ "<datasetId>": "<versionNumber>" }` | which mos.ru dataset versions the artifact was built from |
| `counts` | `{ lines, stations, nodes, paths }` | lengths of the four arrays below (self-check) |
| `lines` | `{ source, lines[] }` | the lines |
| `stations` | `{ source, coordinatesFrom, stations[] }` | the stations — a station × line row |
| `nodes` | `{ derived: true, note, nodes[] }` | transfer nodes, computed by the build |
| `paths` | `{ algorithm, derived: true, note, paths[] }` | routes: stations ordered along each line |

Each block also carries a `source` / `algorithm` / `note` metadata object describing
where that block came from. `derived: true` marks blocks that the build computes —
they are not source data. The file has **no timestamps**: rebuilding the same
`data/raw/` gives a byte-identical artifact.

## Entities

### `lines.lines[]` — one metro line

| Field | Type | Source | Notes |
|---|---|---|---|
| `globalId` | number \| null | mos.ru 2278 | |
| `name` | string \| null | mos.ru 2278 | e.g. «Калининская линия» |
| `number` | string | mos.ru 2278 | `"8"`, `"12"`, `"8А"` — keep as string |
| `status` | string \| null | mos.ru 2278 | e.g. `действует`, `строится` |
| `color` | string \| null | project constant | 6 HEX digits, no `#`; null for the under-construction line 18 |
| `stationCount` | number | derived | station × line rows belonging to the line |

### `stations.stations[]` — one station **as part of one line**

«Киевская» occupies three entries on three lines. Sort order: line number, then
normalized name, then `globalId`.

| Field | Type | Source | Notes |
|---|---|---|---|
| `id` | number \| null | mos.ru 1488 | row id inside the dataset |
| `globalId` | number \| null | mos.ru 1488 | **the station key — see Station key below** |
| `station` | string \| null | mos.ru 1488 | display name |
| `stationNorm` | string | derived | normalized name (case, `ё→е`, quotes, «станция» prefix, hyphens) |
| `objectStatus` | string \| null | mos.ru 1488 | e.g. `действует`, `строится` |
| `admArea`, `district` | string \| null | mos.ru 1488 | |
| `lat`, `lon` | number \| null | derived from mos.ru 624/63026 | median of the station's vestibule points; null when `coordSource: "none"` |
| `coordSource` | string | derived | `"mos.ru:624"`, `"mos.ru:624+63026"`, `"config:alias"` or `"none"` |
| `vestibuleCount` | number | derived | how many entrance points the coordinate is based on (0 without coordinates) |
| `vestibuleSpreadM` | number \| null | derived | spread of those points in metres |
| `line` | object | join to `lines` | see below |
| `links` | object | mos.ru 1488 | see below |
| `signatureDate` | null | mos.ru 1488 | empty in all current records; reserved |
| `nodeId` | string \| null | derived | the transfer node this station belongs to; null only when it has no coordinates |
| `transfersTo` | number[] | derived | `globalId`s of the other stations of the same node |

`station.line`:

| Field | Type | Notes |
|---|---|---|
| `globalId` | number \| null | same value as in `lines[]` |
| `name`, `number`, `status` | string \| null | |
| `color` | string \| null | same HEX rule as above |

`station.links` — interchanges with other transport; each value is `null` or
`{ "value": "<name>", "global_id": <number> }`:

| Field | Meaning |
|---|---|
| `mcd` | Moscow Central Diameter station |
| `railwayStation` | suburban railway station |
| `railwayTerminal` | city railway terminal |
| `aeroexpress` | Aeroexpress terminus |

### `nodes.nodes[]` — one transfer complex (derived)

| Field | Type | Notes |
|---|---|---|
| `id` | string | `"n-<slug>-<globalId>"`; stable for the same station set |
| `name` | string | name of the member with the smallest `globalId` |
| `lat`, `lon` | number | median of the members' coordinates |
| `stationGlobalIds` | number[] | sorted; every member is a station × line row |
| `lines` | string[] | distinct line numbers, sorted by line number |
| `memberCount` | number | equals `stationGlobalIds.length` |
| `derived` | `true` | the sources contain no transfers; clustering by distance (400 m) plus forced merging of same-named stations |

### `paths.paths[]` — one route: stations in travel order along a line (derived)

`stations` and `stationGlobalIds` match index for index — a ready-made polyline.

| Field | Type | Notes |
|---|---|---|
| `id` | string | line number (`"4"`), or `"<number>-<branchId>"` for a side branch (`"4-4a"`) |
| `lineNumber`, `lineName` | string | |
| `stations` | string[] | display names in route order |
| `stationGlobalIds` | number[] | aligned with `stations` |
| `stationCount` | number | both array lengths |
| `closed` | boolean | ring lines; the ring's first and last stations are adjacent |
| `closingEdgeM` | number \| null | for rings: length of the closing step, metres |
| `lengthM`, `maxStepM`, `medianStepM` | number | haversine metres along the route |
| `orderSource` | string | `"derived"` — recovered from coordinates; `"config"` — hand-specified branch order |

Stations without coordinates (currently five under construction) are **absent** from
`paths` — they exist only in `stations`. Branch junction stations appear in both the
mainline and the branch route.

## Station key

Personal, station-scoped data (visited lists, site cards, notes) must key on the
station, not on its array position or name spelling:

1. **Primary: `globalId`** — the mos.ru 1488 `global_id` of the station × line row.
   Store it (in Jekyll frontmatter, in your database) as the canonical key.
2. **Fallback pair: `stationNorm` + `line.number`** — for data that predates or cannot
   carry `globalId`. Match `globalId` first, then the pair.

Names and spellings may change between portal versions; `globalId` normally survives.
If the portal retires a station and reopens it with a new `globalId`, that is a
genuine dataset change, not a churn.

### Companion format: "visited stations"

Consumers that hold a visited-stations list should use exactly this JSON document so
different projects can exchange it:

```json
{
  "schemaVersion": "1.0",
  "keys": ["58701962", "58702104"]
}
```

`keys` are station `globalId`s as **strings**, sorted; one entry per station key
visited, regardless of the line.

## Versioning

- `schemaVersion` is `major.minor`:
  - **major** — a field is removed, renamed, or changes meaning. New major artifact.
  - **minor** — fields are only added. Old consumers keep working.
- Git tags are `data-vX.Y.Z` with `X.Y` mirroring `schemaVersion`:
  - `Z` bumps — data-only releases (new portal versions, new stations), schema identical;
  - `Y` bumps — additive schema changes;
  - `X` bumps — breaking schema changes.
- A deliberate contract change is one commit touching three places: the golden lists
  and `SCHEMA_VERSION` in `scripts/lib/contract.mjs`, this document, and the build
  code that produces the change. `npm run check` refuses any other drift.
- Releasing: green `npm run check -- --strict` → commit → annotated tag `data-vX.Y.Z`.

### Schema changelog

| `schemaVersion` | Change |
|---|---|
| 1.1 | added `buildId` (additive) |
| 1.0 | the initial single-file artifact |

## What is NOT under contract

Internal build layers may change freely: `data/raw/` (portal snapshots),
`data/build-info.json` (QA report with quality findings and `generatedAt`),
`data/config/` (colors, ring/branch geometry, aliases) and `scripts/`. The artifact's
`sources` block is the only exposed trace of the raw layer.

Quality caveats worth knowing (details in the README): station order along a line is
derived, not source data; line colors are project constants; five under-construction
stations have no coordinates; one documented transfer position
(Чкаловская ↔ Курская) follows the source coordinates, not the familiar schematic.
