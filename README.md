# mos-metro-dataset

How station and line data for the Moscow Metro is collected and built from the
[Open Data](https://data.mos.ru) portal. The output is one JSON artifact,
`data/mos-metro-dataset.json`, delivered to consumers by git tags; its contract is
[docs/DATA-CONTRACT.md](docs/DATA-CONTRACT.md). Only the `fetch` step needs the
network; the build and the check run offline.

No external dependencies: Node 22+ (tested on Node 26), built-in modules only.

## Quick start

1. Get an API key: account dashboard on `data.mos.ru` → API keys section → copy the value.
2. `copy .env.example .env` and set `MOS_API_KEY=…` (or export the environment variable).
3. Then, in order:

| Command | What it does | Network |
|---|---|---|
| `npm run update:check` | compares dataset versions on the portal with the versions in `data/build-info.json`; downloads nothing | 4 requests |
| `npm run fetch` | dumps the datasets into `data/raw/` | ~10 requests |
| `npm run fetch -- --only=624` | reloads a single dataset | 2 requests |
| `npm run build` | builds `data/mos-metro-dataset.json` and the QA report `data/build-info.json` from `data/raw/` | no |
| `npm run check` | 82 assertions against the built dataset, incl. the field contract | no |
| `npm run check -- --strict` | same, plus findings in the build reports count as a failure | no |
| `npm run check -- --hash` | prints the dataset checksums | no |
| `npm run verify:order` | compares the recovered station order with the Wikipedia list | 1 request |

Full cycle after a change on the portal: `update:check` → `fetch` → `build` → `check -- --strict`.

The build is deterministic: `data/mos-metro-dataset.json` comes out byte-identical on
the same `data/raw/` (`npm run check -- --hash` prints its SHA-256 — rebuild and
compare). The only file with a timestamp is `build-info.json`, field `generatedAt`.

## Sources

Dataset ids are pinned in [scripts/lib/datasets.mjs](scripts/lib/datasets.mjs).
Searching the portal catalog programmatically does not work (`$search` is ignored,
`$filter=contains(Caption,…)` answers HTTP 400), and the `/items` endpoint answers
HTTP 500 for these datasets — so only `/v1/datasets/{id}` and `/v1/datasets/{id}/rows` are used.

| ID | Dataset | Role |
|---|---|---|
| 1488 | Станции Московского метрополитена | station list, statuses, districts, links to MCD and railway stations |
| 2278 | Линии Московского метрополитена | line list and numbers |
| 624 | Входы и выходы вестибюлей станций метрополитена | coordinates: 1177 vestibule points |
| 63026 | Станции, не имеющие собственных входов и выходов | coordinates of "entrance-less" stations via a donor station |

Datasets 1488 and 2278 have `ContainsGeodata=false`: they contain no geometry, and
a GeoJSON export of them yields no coordinates. The coordinates live in dataset 624
as plain `Latitude_WGS84` / `Longitude_WGS84` columns — no GeoJSON parsing needed.

## Current build results

| Metric | Value |
|---|---|
| Lines | 18, 17 have a color (only the under-construction Бирюлёвская line lacks one) |
| Stations | 314 station × line rows |
| With coordinates | 309 (98.4 %) |
| Nodes | 228, of which 64 are transfer nodes |
| Routes | 19: 17 mainlines + 2 branches; 3 ring lines; 312 station memberships |
| Vestibules | 1177 points in 305 station + line groups |
| Dataset versions | 1488 v4.2, 2278 v5.2, 624 v6.11, 63026 v1.50 |

## Data structure

```
data/config/line-colors.json      line numbers → color (project constant)
data/config/line-geometry.json    line rings and branches (project constant)
data/config/station-aliases.json  manual name mappings (not needed now — see below)
data/raw/<id>.json                API snapshots: dataset metadata + rows
data/mos-metro-dataset.json       THE ARTIFACT: schemaVersion + buildId + lines
                                  + stations + nodes (derived) + paths (derived)
data/build-info.json              internal QA report: versions, counters, findings
docs/DATA-CONTRACT.md             the consumer contract for the artifact
scripts/lib/contract.mjs          the same contract as golden field lists in code
```

A station (`stations.stations[]` inside the artifact) is a **row of dataset 1488**, that is,
a station as part of one line: «Киевская» occupies three entries on three lines.

```jsonc
{
  "id": 136, "globalId": 58701962,
  "station": "Третьяковская", "stationNorm": "третьяковская",
  "objectStatus": "действует", "admArea": "Центральный административный округ",
  "district": "район Замоскворечье",
  "lat": 55.740751, "lon": 37.625624,
  "coordSource": "mos.ru:624",          // or "mos.ru:624+63026", "config:alias", "none"
  "vestibuleCount": 1, "vestibuleSpreadM": 0,
  "line": { "globalId": 62921370, "name": "Калининская линия", "number": "8", "status": "действует", "color": "FFCD1C" },
  "links": { "mcd": null, "railwayStation": null, "railwayTerminal": null, "aeroexpress": null },
  // for a station with mcd/railwayStation links the value looks like this:
  //   { "value": "Тимирязевская", "global_id": 1058907003 }
  "signatureDate": null,
  "nodeId": "n-третьяковская-58701962",
  "transfersTo": [58702104, 58702191]   // global_id of the other stations of the same node
}
```

A node (`nodes.nodes[]`) carries `stationGlobalIds`, `lines`,
`memberCount` and `derived: true` — the sources contain no transfers; the build computes it.

A route (`paths.paths[]`) is an ordered stretch of a line; the
order of `stations` and `stationGlobalIds` matches index for index, so the ids can
be read as a ready-made polyline:

```jsonc
{
  "id": "4-4a", "lineNumber": "4", "lineName": "Филёвская линия",
  "stations": ["Кутузовская", "Москва-Сити", "Деловой центр", "Киевская"],
  "stationGlobalIds": [58702192, 58702011, 58702199, 58702139],
  "stationCount": 4,
  "closed": false, "closingEdgeM": null,   // for rings: true plus the closing-step length
  "lengthM": 3015, "maxStepM": 1520, "medianStepM": 875,
  "orderSource": "config"                  // "derived" — computed from coordinates, "config" — hand-specified
}
```

## How coordinates and nodes are produced

1. Vestibule points from 624 are grouped by station + line pair (names are
   normalized: case, `ё→е`, quotes, the «станция» prefix, hyphens).
2. A station's coordinate is the **median** of its group's points; `vestibuleSpreadM` holds the spread.
3. If the pair is missing from 624, a donor station from 63026 is used: the dataset
   directly lists whose entrances serve the station (`StationsCarryingOutEntry_Exit`).
   This covers Театральная, Киевская (Филёвская), Третьяковская (Калужско-Рижская) and
   Улица Старокачаловская — they have no vestibules of their own. Manual aliases from
   `station-aliases.json` are a fallback for the future; the list is empty now.
4. Nodes: first clustering by distance (radius `TRANSFER_RADIUS_M = 400`), then
   **forced merging of clusters that share station names**. Without the second step,
   four long transfers are lost, where MCC platforms stand apart from the metro
   vestibules: Автозаводская (414 m), Марьина роща (446 m), ЗИЛ (472 m),
   Дубровка (645 m). Merged cases are listed in `build-info.sameNameMerges`.

## How the station order along the line is produced

No portal dataset carries an order: the `Number` field in API responses is the row
index of the dump, not the station's number on the line. So it is recovered from
coordinates and marked as derived (`derived: true` in the file).

1. For each line a **shortest path through all its stations** is sought: a start from
   every station, then nearest neighbour, then 2-opt and Or-opt
   ([scripts/lib/order.mjs](scripts/lib/order.mjs)). Nearest neighbour alone is unreliable:
   without optimization it stranded «Алма-Атинская» (a 32.6 km jump at the end of the chain)
   and «Щёлковская» (28.2 km). At N ≤ 31 this is cheap: the whole build, the order
   computation included, takes ~0.4 s.
2. The orientation is deterministic: a linear route starts at the smallest `globalId`,
   a ring is rotated to the smallest `globalId` and flipped toward its smaller
   neighbor. Without this, a rebuild would change direction from run to run.
3. The geometry knows nothing of rings and branches — they are declared in
   [data/config/line-geometry.json](data/config/line-geometry.json): `rings` (now 5, 11, 14)
   and `branches` (`from` — where the branch leaves, `to` — where it rejoins,
   `stations` — the branch composition in travel order). The `from` and `to` stations
   stay in both the mainline and the branch: that is why memberships (312) outnumber
   stations with coordinates (309). The order **inside** a branch is hand-specified —
   straight-line distance cannot recover it, because the branch's stations do not lie along it.
4. Suspicious steps (longer than `orderMaxStepM` or more than `orderMaxStepRatio` of
   the median) land in `build-info.orderReview`, not in the dataset: currently these
   are «2-alma-atinckaya» (6.19 km — a dead-end branch, given by config) and «3»
   (5.26 km — a genuinely long stretch on the Арбатско-Покровская line).
   `check -- --strict` fails if a new, previously unseen id appears there.
5. The control is `npm run verify:order`: each line's order is compared with the
   Wikipedia list of Moscow metro stations (ru.Wikipedia, CC BY-SA 4.0), accounting
   for direction and, for rings, rotation. Now: 17 confirmed, 1 partial (on the
   Замоскворецкая line «Алма-Атинская» sits in the branch route, not the mainline), 0
   mismatches. This is the only networked check step, so it lives outside `check`.

## What is known about data quality

- **Five stations have no possible coordinate source** — all are «строится» (under
  construction): Плющиха, Дорогомиловская, Волхонка, Третьяковская (Солнцевская),
  Суворовская. They are in the dataset with `coordSource: "none"`; there is nothing to
  draw them with on a map, and this is not lost data.
- **The station order along the line is derived, not source data.** It is recovered
  from coordinates and checked against an external list (see the previous section), but
  remains an inference, not a fact: fine for drawing a schematic, not for an "official"
  station number on a line. Rings and branch composition are settled by config, not data.
- **Stations without coordinates never enter routes**: the five under-construction
  stations are absent from the artifact's `paths` block — they exist only in `stations`.
- **`signature_date` is empty in all 314 records**, although the column is declared
  in the dataset. So changes cannot be tracked by a record's signature date — only by
  the whole dataset's version (`npm run update:check`) and snapshot comparison in `data/raw/`.
- **Line colors are a project constant**, not source data: no portal dataset contains
  colors. The values were carried over from the dadata.ru reference when the sources
  were chosen and live in `data/config/line-colors.json`; the Бирюлёвская line (18) has no color.
- **A mismatch with the familiar transfer schematic.** By the source coordinates,
  «Чкаловская» (Люблинско-Дмитровская line) stands ~120 m from «Курская», not next to
  «Кузнецкий мост» (~1.7 km from it to Кузнецкий мост). Both sources used (624 and
  dadata.ru) agree with each other, so this is a property of the data, not a build
  error — but it is worth keeping in mind when drawing transfers.
- Quality reports in `build-info.json`: `unmatched` (no coordinates), `aliasesApplied`
  (which station serves it), `sameNameMerges` (merged by name), `splitNames` (empty —
  a guard on the merge logic), `wideSpreads` (suspiciously wide vestibule spread),
  `suspiciousCoords` (coordinates outside Moscow or not a number), `unknownLines` and
  `unknownLineColors` (the source gained a line the database does not know about),
  `orderReview` (a long step in the recovered order — the two cases analyzed) and
  `branchConfigProblems` (`line-geometry.json` refers to a station not on the line;
  empty). All except `unmatched`, `sameNameMerges` and `orderReview` are empty.

## Expanding beyond the metro

The portal catalog has neighboring datasets with geometry (listed in `RESERVED_DATASETS`):
62841 — the monorail (6 stations, line 13), 62888 — MCD stations (only MCD-1…4, no MCC
there), 62207 — entrances and exits of MCD stations. Wiring one in means one more
entry in `DATASETS` and a couple of branches in `build.mjs`; it is outside the current scope.

## Releases and consumers

The published unit is the artifact delivered by an annotated git tag `data-vX.Y.Z`
(`X.Y` mirrors the artifact's `schemaVersion`, `Z` is a data-only refresh). A tag is
cut only after `npm run check -- --strict` is green, and never moves afterwards.
Consumers pin a tag and fetch
`data/mos-metro-dataset.json` from it — the full contract, entity field tables, the
station-key rule (`globalId`) and the visited-list companion format live in
[docs/DATA-CONTRACT.md](docs/DATA-CONTRACT.md). The contract is guarded in code by the
golden field lists in [scripts/lib/contract.mjs](scripts/lib/contract.mjs): any
unannounced add or removal of a field fails `npm run check`.

## Security

The key lives only in `.env` (the file is in `.gitignore`) or in the `MOS_API_KEY`
environment variable; it never reaches the code, logs, or `data/raw/` — before
snapshots are written, URLs are stored without their query part. The repository history
is secret-free: `.env` has been in `.gitignore` since before the first commit.
