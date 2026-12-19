#!/usr/bin/env node
// Build of the dataset: data/raw/ → data/mos-metro-dataset.json + data/build-info.json.
//
// The single artifact data/mos-metro-dataset.json is what consumers get (its contract:
// docs/DATA-CONTRACT.md, its fields: scripts/lib/contract.mjs). build-info.json is the
// internal QA report, not part of the delivery.
//
// No network is used: the source is the raw snapshots from fetch.mjs, so the dataset
// is rebuilt offline and the artifact is byte-identical on the same data
// (time stamps live only in build-info.json).
//
//   npm run build

import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { clusterByDistance, haversineM, median, spreadM, UnionFind } from "./lib/geo.mjs";
import { ARTIFACT_FILE, SCHEMA_VERSION } from "./lib/contract.mjs";
import { dumpJson, readJson, writeJson } from "./lib/jsonio.mjs";
import { compareLineNumbers, norm, pairKey, slug } from "./lib/norm.mjs";
import { orientRoute, shortestRoute } from "./lib/order.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA = path.join(ROOT, "data");

/** Stations of one transfer node lie no further from each other than this radius. */
const TRANSFER_RADIUS_M = 400;
/** A wider spread of one station's vestibule points than this is a reason to look manually. */
const WIDE_SPREAD_M = 1200;
/** A step between neighbouring stations in the restored order longer than this is suspicious. */
const ORDER_MAX_STEP_M = 5500;
/** The same in relative terms: a step must not exceed the median step several times over. */
const ORDER_MAX_STEP_RATIO = 2.6;
/** crude guard against garbage coordinates: everything outside this rectangle is suspicious */
const BOUNDS = { latMin: 55.2, latMax: 56.1, lonMin: 36.6, lonMax: 38.0 };

async function loadRaw(id) {
  const file = path.join(DATA, "raw", `${id}.json`);
  if (!fs.existsSync(file)) throw new Error(`No ${path.relative(ROOT, file)} — run npm run fetch first`);
  return readJson(file);
}

const cellsOf = (raw) => raw.rows.map((row) => row.Cells ?? {});

/** Vestibule points, grouped by the "station + line" pair. */
function buildVestibuleGroups(rows, report) {
  const groups = new Map();

  for (const cell of rows) {
    const station = cell.NameOfStation;
    const line = cell.Line;
    const lat = Number.parseFloat(cell.Latitude_WGS84);
    const lon = Number.parseFloat(cell.Longitude_WGS84);

    if (!station || !line) {
      report.suspiciousCoords.push({ reason: "station or line name missing", globalId: cell.global_id ?? null });
      continue;
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      report.suspiciousCoords.push({ reason: "coordinates missing or not a number", station, line, raw: [cell.Latitude_WGS84, cell.Longitude_WGS84] });
      continue;
    }
    if (lat < BOUNDS.latMin || lat > BOUNDS.latMax || lon < BOUNDS.lonMin || lon > BOUNDS.lonMax) {
      report.suspiciousCoords.push({ reason: "coordinates outside Moscow", station, line, lat, lon });
      continue;
    }

    const key = pairKey(station, line);
    if (!groups.has(key)) groups.set(key, { station, line, points: [] });
    groups.get(key).points.push([lat, lon]);
  }

  for (const group of groups.values()) {
    group.lat = Number(median(group.points.map(([lat]) => lat)).toFixed(6));
    group.lon = Number(median(group.points.map(([, lon]) => lon)).toFixed(6));
    group.vestibuleCount = group.points.length;
    group.vestibuleSpreadM = spreadM(group.points);
  }
  return groups;
}

/** Stations without their own entrances: their coordinates are taken from the donor station (dataset 63026). */
function buildEntranceDonors(rows) {
  const donors = new Map();
  for (const cell of rows) {
    const targets = (cell.StationsCarryingOutEntry_Exit ?? []).filter((item) => item && item.is_deleted !== 1);
    if (!cell.NameOfStation || !cell.Line || !targets.length) continue;
    donors.set(
      pairKey(cell.NameOfStation, cell.Line),
      targets.map((item) => ({ station: item.NameOfStation, line: item.Line })),
    );
  }
  return donors;
}

function resolveCoord(station, line, { groups, aliases, donors, report }) {
  const direct = groups.get(pairKey(station, line));
  if (direct) return { group: direct, coordSource: "mos.ru:624" };

  const alias = aliases.get(pairKey(station, line));
  if (alias) {
    const group = groups.get(pairKey(alias.aliasOf.station, alias.aliasOf.line));
    if (group) {
      report.aliasesApplied.push({ station, line, via: "config", donor: alias.aliasOf, reason: alias.reason ?? null });
      return { group, coordSource: "config:alias" };
    }
  }

  for (const donor of donors.get(pairKey(station, line)) ?? []) {
    const group = groups.get(pairKey(donor.station, donor.line));
    if (group) {
      report.aliasesApplied.push({ station, line, via: "mos.ru:63026", donor });
      return { group, coordSource: "mos.ru:624+63026" };
    }
  }

  return { group: null, coordSource: "none" };
}

async function main() {
  const [stationsRaw, linesRaw, vestibulesRaw, noEntrancesRaw] = await Promise.all([
    loadRaw(1488),
    loadRaw(2278),
    loadRaw(624),
    loadRaw(63026),
  ]);
  const colorsConfig = await readJson(path.join(DATA, "config", "line-colors.json"));
  const aliasesConfig = fs.existsSync(path.join(DATA, "config", "station-aliases.json"))
    ? await readJson(path.join(DATA, "config", "station-aliases.json"))
    : { aliases: [] };

  const report = {
    aliasesApplied: [],
    branchConfigProblems: [],
    nodeReview: [],
    orderReview: [],
    sameNameMerges: [],
    splitNames: [],
    suspiciousCoords: [],
    unknownLineColors: [],
    unknownLines: [],
    unmatched: [],
    wideSpreads: [],
  };

  // --- lines ---------------------------------------------------------------
  const colorByNumber = new Map(
    (colorsConfig.lines ?? []).map((entry) => [String(entry.number).trim(), entry.color ?? null]),
  );
  const lines = linesRaw.rows
    .map((row) => row.Cells ?? {})
    .map((cell) => {
      const number = String(cell.LineNumber ?? "").trim();
      if (!colorByNumber.has(number)) report.unknownLineColors.push({ number, line: cell.Line });
      return {
        globalId: cell.global_id ?? null,
        name: cell.Line ?? null,
        number,
        status: cell.Status ?? null,
        color: colorByNumber.has(number) ? colorByNumber.get(number) : null,
        stationCount: 0,
      };
    })
    .sort((a, b) => {
      const byNumber = compareLineNumbers(a.number, b.number);
      if (byNumber) return byNumber;
      const [nameA, nameB] = [norm(a.name), norm(b.name)];
      return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
    });

  const lineByName = new Map(lines.map((line) => [norm(line.name), line]));

  // --- coordinates ---------------------------------------------------------
  const groups = buildVestibuleGroups(cellsOf(vestibulesRaw), report);
  const donors = buildEntranceDonors(cellsOf(noEntrancesRaw));
  const aliases = new Map((aliasesConfig.aliases ?? []).map((alias) => [pairKey(alias.station, alias.line), alias]));

  for (const group of groups.values()) {
    if (group.vestibuleSpreadM > WIDE_SPREAD_M) {
      report.wideSpreads.push({ station: group.station, line: group.line, vestibuleCount: group.vestibuleCount, spreadM: group.vestibuleSpreadM });
    }
  }

  // --- stations ------------------------------------------------------------
  const stations = cellsOf(stationsRaw).map((cell) => {
    const line = lineByName.get(norm(cell.Line));
    if (!line) report.unknownLines.push({ station: cell.Station, line: cell.Line });

    const { group, coordSource } = resolveCoord(cell.Station, cell.Line, { groups, aliases, donors, report });
    if (!group) {
      report.unmatched.push({
        station: cell.Station,
        line: cell.Line,
        lineNumber: line?.number ?? null,
        objectStatus: cell.ObjectStatus ?? null,
        inDataset63026: donors.has(pairKey(cell.Station, cell.Line)),
      });
    }

    return {
      id: cell.ID ?? null,
      globalId: cell.global_id ?? null,
      station: cell.Station ?? null,
      stationNorm: norm(cell.Station),
      objectStatus: cell.ObjectStatus ?? null,
      admArea: cell.AdmArea ?? null,
      district: cell.District ?? null,
      lat: group?.lat ?? null,
      lon: group?.lon ?? null,
      coordSource,
      vestibuleCount: group?.vestibuleCount ?? 0,
      vestibuleSpreadM: group?.vestibuleSpreadM ?? null,
      line: {
        globalId: line?.globalId ?? null,
        name: cell.Line ?? null,
        number: line?.number ?? null,
        status: line?.status ?? null,
        color: line?.color ?? null,
      },
      links: {
        mcd: cell.MCDStation ?? null,
        railwayStation: cell.RailwayStation ?? null,
        railwayTerminal: cell.RailwayTerminal ?? null,
        aeroexpress: cell.AeroexpressStation ?? null,
      },
      signatureDate: cell.signature_date ?? null,
      nodeId: null,
      transfersTo: [],
    };
  });

  stations.sort(
    (a, b) =>
      compareLineNumbers(a.line.number, b.line.number) ||
      (a.stationNorm < b.stationNorm ? -1 : a.stationNorm > b.stationNorm ? 1 : 0) ||
      (a.globalId ?? 0) - (b.globalId ?? 0),
  );

  const stationCountByLine = new Map();
  for (const station of stations) {
    const key = norm(station.line.name);
    stationCountByLine.set(key, (stationCountByLine.get(key) ?? 0) + 1);
  }
  for (const line of lines) line.stationCount = stationCountByLine.get(norm(line.name)) ?? 0;

  // --- transfer nodes (derived) --------------------------------------------
  const located = stations.filter((station) => station.lat !== null && station.lon !== null);
  const distanceClusters = clusterByDistance(
    located.map((station) => ({ key: String(station.globalId), lat: station.lat, lon: station.lon })),
    TRANSFER_RADIUS_M,
  );

  const byGlobalId = new Map(located.map((station) => [String(station.globalId), station]));

  // One name in the Moscow Metro means one transfer complex, but a distance cluster
  // does not guarantee that: MCC platforms stand apart from the metro vestibules, and
  // between "Avtozavodskaya" metro and "Avtozavodskaya" MCC the distance exceeds
  // TRANSFER_RADIUS_M. So clusters sharing station names are merged.
  const nameMerge = new UnionFind();
  const clusterOfName = new Map();
  // Indices of the distance clusters where a name occurs: more than one means the
  // nodes were merged by name, not by proximity.
  const clusterIndicesByName = new Map();
  distanceClusters.forEach((keys, index) => {
    nameMerge.add(String(index));
    for (const key of keys) {
      const name = byGlobalId.get(key).stationNorm;
      if (!clusterIndicesByName.has(name)) clusterIndicesByName.set(name, new Set());
      clusterIndicesByName.get(name).add(index);
      if (clusterOfName.has(name)) nameMerge.union(String(clusterOfName.get(name)), String(index));
      else clusterOfName.set(name, index);
    }
  });

  const clustersByName = new Map();
  distanceClusters.forEach((keys, index) => {
    const root = nameMerge.find(String(index));
    if (!clustersByName.has(root)) clustersByName.set(root, []);
    clustersByName.get(root).push(...keys);
  });

  const clusters = [...clustersByName.values()]
    .map((keys) => keys.sort())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  // What exactly was merged by name and at what distance the stations stand from each
  // other: these are real long transfers, not a threshold error.
  report.sameNameMerges = [...clusterIndicesByName.entries()]
    .filter(([, indices]) => indices.size > 1)
    .map(([name, roots]) => {
      const members = located.filter((station) => station.stationNorm === name);
      let minDistanceM = Number.POSITIVE_INFINITY;
      for (let i = 0; i < members.length; i += 1) {
        for (let j = i + 1; j < members.length; j += 1) {
          minDistanceM = Math.min(minDistanceM, haversineM([members[i].lat, members[i].lon], [members[j].lat, members[j].lon]));
        }
      }
      return {
        name,
        stationGlobalIds: members.map((station) => station.globalId).sort((a, b) => a - b),
        minDistanceM: Math.round(minDistanceM),
        transferRadiusM: TRANSFER_RADIUS_M,
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const nodes = clusters
    .map((keys) => {
      const members = keys.map((key) => byGlobalId.get(key)).filter(Boolean);
      const nameOwner = [...members].sort((a, b) => (a.globalId ?? 0) - (b.globalId ?? 0))[0];
      return {
        id: `n-${slug(nameOwner.station)}-${nameOwner.globalId}`,
        name: nameOwner.station,
        lat: Number(median(members.map((member) => member.lat)).toFixed(6)),
        lon: Number(median(members.map((member) => member.lon)).toFixed(6)),
        stationGlobalIds: keys.map((key) => byGlobalId.get(key).globalId).sort((a, b) => a - b),
        lines: [...new Set(members.map((member) => member.line.number).filter(Boolean))].sort(compareLineNumbers),
        memberCount: members.length,
        derived: true,
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const nodeByStation = new Map();
  for (const node of nodes) for (const id of node.stationGlobalIds) nodeByStation.set(id, node);
  for (const station of stations) {
    const node = nodeByStation.get(station.globalId);
    if (!node) continue;
    station.nodeId = node.id;
    station.transfersTo = node.stationGlobalIds.filter((id) => id !== station.globalId);
  }

  for (const node of nodes) {
    if (node.memberCount > 5) {
      report.nodeReview.push({ nodeId: node.id, memberCount: node.memberCount, stationGlobalIds: node.stationGlobalIds, lines: node.lines });
    }
  }

  // After the merge by name, same-named stations must end up in one node. A non-empty
  // list here means the merge logic itself broke, not the data.
  const nodeIdsByName = new Map();
  for (const station of located) {
    if (!nodeIdsByName.has(station.stationNorm)) nodeIdsByName.set(station.stationNorm, new Set());
    nodeIdsByName.get(station.stationNorm).add(station.nodeId);
  }
  report.splitNames = [...nodeIdsByName.entries()]
    .filter(([, nodeIds]) => nodeIds.size > 1)
    .map(([name, nodeIds]) => ({ name, nodeIds: [...nodeIds].sort() }));

  // --- station order along the line (derived) -------------------------------
  // The sources give no order, so it is restored from coordinates as the shortest route
  // through all stations of the line. Rings and branches are set by the config: geometry
  // cannot know whether a line is closed or which branch is a side one.
  const geometryConfig = fs.existsSync(path.join(DATA, "config", "line-geometry.json"))
    ? await readJson(path.join(DATA, "config", "line-geometry.json"))
    : { rings: [], branches: [] };
  const ringNumbers = new Set((geometryConfig.rings ?? []).map(String));
  const branchesByNumber = new Map((geometryConfig.branches ?? []).map((branch) => [String(branch.number), branch]));

  const stationsByNumber = new Map();
  for (const station of located) {
    const number = String(station.line.number ?? "");
    if (!stationsByNumber.has(number)) stationsByNumber.set(number, []);
    stationsByNumber.get(number).push(station);
  }

  const stationByGlobalId = new Map(located.map((station) => [station.globalId, station]));
  const paths = [];

  for (const [number, lineStations] of [...stationsByNumber.entries()].sort((a, b) => compareLineNumbers(a[0], b[0]))) {
    const lineName = lineStations[0].line.name;
    const branch = branchesByNumber.get(number);
    const routeGroups = [];

    if (branch) {
      const branchNames = new Set((branch.stations ?? []).map((name) => norm(name)));
      const from = lineStations.find((station) => norm(station.station) === norm(branch.from));
      const to = branch.to ? lineStations.find((station) => norm(station.station) === norm(branch.to)) : null;
      const branchStations = (branch.stations ?? [])
        .map((name) => lineStations.find((station) => station.stationNorm === norm(name)))
        .filter(Boolean);
      // Junction stations stay in the mainline: without them the branch would hang in the air.
      const trunkStations = lineStations.filter((station) => !branchNames.has(station.stationNorm));
      const unknownNames = [branch.from, ...(branch.stations ?? []), ...(branch.to ? [branch.to] : [])]
        .filter((name) => !lineStations.some((station) => station.stationNorm === norm(name)));
      if (!from || (branch.to && !to) || branchStations.length !== branchNames.size || unknownNames.length) {
        report.branchConfigProblems.push({
          number,
          line: lineName,
          unknownNames,
          fromFound: from?.station ?? null,
          toFound: to?.station ?? null,
        });
      }
      routeGroups.push({ closed: false, id: number, orderSource: "derived", stations: trunkStations });
      if (from && branchStations.length && (!branch.to || to)) {
        routeGroups.push({
          // Station order of the branch is set by the config: direct distance does not restore it.
          closed: false,
          id: `${number}-${branch.id ?? "branch"}`,
          ordered: [from, ...branchStations.filter((station) => station !== from && station !== to), ...(to ? [to] : [])],
          orderSource: "config",
        });
      }
    } else {
      routeGroups.push({ closed: ringNumbers.has(number), id: number, orderSource: "derived", stations: lineStations });
    }

    for (const group of routeGroups) {
      const members = group.ordered ?? group.stations;
      if (members.length < 2) continue;

      let keys;
      if (group.ordered) {
        keys = group.ordered.map((station) => station.globalId);
      } else {
        const route = shortestRoute(
          group.stations.map((station) => ({ key: station.globalId, lat: station.lat, lon: station.lon })),
          { closed: group.closed },
        );
        keys = orientRoute(route.keys, { closed: group.closed });
      }

      const ordered = keys.map((key) => stationByGlobalId.get(key));
      const steps = [];
      for (let i = 1; i < ordered.length; i += 1) {
        steps.push(haversineM([ordered[i - 1].lat, ordered[i - 1].lon], [ordered[i].lat, ordered[i].lon]));
      }
      if (group.closed && ordered.length > 2) {
        steps.push(haversineM([ordered[ordered.length - 1].lat, ordered[ordered.length - 1].lon], [ordered[0].lat, ordered[0].lon]));
      }
      const maxStepM = Math.round(Math.max(...steps));
      const medianStepM = Math.round(median(steps));
      const record = {
        closed: group.closed,
        closingEdgeM: group.closed && ordered.length > 2 ? Math.round(steps[steps.length - 1]) : null,
        id: group.id,
        lineNumber: number,
        lineName,
        lengthM: Math.round(steps.reduce((total, step) => total + step, 0)),
        maxStepM,
        medianStepM,
        orderSource: group.orderSource,
        stationCount: ordered.length,
        stationGlobalIds: keys,
        stations: ordered.map((station) => station.station),
      };
      paths.push(record);

      if (maxStepM > ORDER_MAX_STEP_M || maxStepM > ORDER_MAX_STEP_RATIO * medianStepM) {
        report.orderReview.push({
          id: record.id,
          maxStepM,
          medianStepM,
          closingEdgeM: record.closingEdgeM,
          orderSource: record.orderSource,
        });
      }
    }
  }

  // --- writing -------------------------------------------------------------
  const artifact = {
    schemaVersion: SCHEMA_VERSION,
    // Dataset id → versionNumber of the raw snapshot this artifact was built from.
    sources: Object.fromEntries(
      [stationsRaw, linesRaw, vestibulesRaw, noEntrancesRaw].map((raw) => [String(raw.datasetId), raw.versionNumber]),
    ),
    // Counts of the arrays below; check.mjs asserts they agree.
    counts: {
      lines: lines.length,
      nodes: nodes.length,
      paths: paths.length,
      stations: stations.length,
    },
    lines: {
      source: { datasetId: 2278, caption: linesRaw.caption, versionNumber: linesRaw.versionNumber },
      lines,
    },
    stations: {
      source: { datasetId: 1488, caption: stationsRaw.caption, versionNumber: stationsRaw.versionNumber },
      coordinatesFrom: {
        datasetId: 624,
        caption: vestibulesRaw.caption,
        versionNumber: vestibulesRaw.versionNumber,
        viaNoOwnEntrancesDatasetId: 63026,
        note: "a station coordinate is the median of its vestibule points",
      },
      stations,
    },
    nodes: {
      derived: true,
      note: "Nodes are computed from the distance between stations; the source has no transfers. The threshold is transferRadiusM in build-info.json.",
      nodes,
    },
    paths: {
      algorithm: {
        branchConfig: (geometryConfig.branches ?? []).map((branch) => branch.number),
        closed: [...ringNumbers].sort(compareLineNumbers),
        distance: "haversine",
        search: "nearest neighbour from each start, then 2-opt and Or-opt",
      },
      derived: true,
      note: "Station order along the line is restored from coordinates: the sources do not have it. Rings and the composition of side branches are taken from data/config/line-geometry.json.",
      paths,
    },
  };
  // buildId is the self-identification of the content: the sha256 of the canonical
  // dump of the document without buildId. A file cannot carry the hash of itself, so
  // buildId identifies the payload; check.mjs recomputes and verifies it.
  artifact.buildId = crypto.createHash("sha256").update(dumpJson(artifact)).digest("hex");
  await writeJson(path.join(DATA, ARTIFACT_FILE), artifact);

  const transferNodes = nodes.filter((node) => node.memberCount > 1);
  await writeJson(path.join(DATA, "build-info.json"), {
    aliasesApplied: report.aliasesApplied,
    branchConfigProblems: report.branchConfigProblems,
    config: {
      lineColors: (colorsConfig.lines ?? []).length,
      stationAliases: (aliasesConfig.aliases ?? []).length,
      transferRadiusM: TRANSFER_RADIUS_M,
      wideSpreadM: WIDE_SPREAD_M,
      rings: [...ringNumbers].sort(compareLineNumbers),
      branchLines: branchesByNumber.size,
      orderMaxStepM: ORDER_MAX_STEP_M,
      orderMaxStepRatio: ORDER_MAX_STEP_RATIO,
    },
    counts: {
      lines: lines.length,
      linesWithColor: lines.filter((line) => line.color).length,
      linePaths: paths.length,
      orderedMemberships: paths.reduce((total, linePath) => total + linePath.stationCount, 0),
      nodes: nodes.length,
      stations: stations.length,
      stationsWithCoords: stations.filter((station) => station.lat !== null).length,
      transferNodes: transferNodes.length,
      vestibulePoints: cellsOf(vestibulesRaw).length,
      vestibuleGroups: groups.size,
    },
    datasets: Object.fromEntries(
      [stationsRaw, linesRaw, vestibulesRaw, noEntrancesRaw].map((raw) => [
        String(raw.datasetId),
        { caption: raw.caption, itemsCount: raw.itemsCount, rows: raw.rows.length, versionDate: raw.versionDate, versionNumber: raw.versionNumber },
      ]),
    ),
    generatedAt: new Date().toISOString(),
    nodeReview: report.nodeReview,
    orderReview: report.orderReview,
    sameNameMerges: report.sameNameMerges,
    splitNames: report.splitNames,
    suspiciousCoords: report.suspiciousCoords,
    unknownLineColors: report.unknownLineColors,
    unknownLines: report.unknownLines,
    unmatched: report.unmatched,
    wideSpreads: report.wideSpreads,
  });

  const percent = ((stations.filter((s) => s.lat !== null).length / stations.length) * 100).toFixed(1);
  console.log(`Lines:          ${lines.length} (colored ${lines.filter((l) => l.color).length})`);
  console.log(`Stations:       ${stations.length}, with coordinates ${stations.filter((s) => s.lat !== null).length} (${percent}%)`);
  console.log(`Nodes:          ${nodes.length}, of which transfer ${transferNodes.length}`);
  console.log(
    `Routes:         ${paths.length} (rings ${ringNumbers.size}), memberships ${paths.reduce((total, linePath) => total + linePath.stationCount, 0)}, max step ${Math.max(...paths.map((linePath) => linePath.maxStepM))} m`,
  );
  console.log(`Vestibules:     ${cellsOf(vestibulesRaw).length} points in ${groups.size} groups`);
  console.log(
    `Reports:        unmatched ${report.unmatched.length}, aliases ${report.aliasesApplied.length}, sameNameMerges ${report.sameNameMerges.length}, splitNames ${report.splitNames.length}, orderReview ${report.orderReview.length}, branchConfig ${report.branchConfigProblems.length}, wideSpreads ${report.wideSpreads.length}, suspiciousCoords ${report.suspiciousCoords.length}, nodeReview ${report.nodeReview.length}`,
  );
}

main().catch((error) => {
  console.error(`Build failed: ${error.message}`);
  process.exit(1);
});
