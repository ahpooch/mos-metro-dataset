#!/usr/bin/env node
// Checks the built dataset: data/mos-metro-dataset.json must match the contract
// consumers rely on (docs/DATA-CONTRACT.md; golden field lists in scripts/lib/contract.mjs).
//
//   npm run check            — assertions
//   npm run check -- --hash  — plus the artifact checksum (determinism check:
//                              rebuild and compare hashes)

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ARTIFACT_FILE, SCHEMA_VERSION, checkEntityFields } from "./lib/contract.mjs";
import { dumpJson, readJson } from "./lib/jsonio.mjs";
import { haversineM } from "./lib/geo.mjs";
import { compareLineNumbers, norm } from "./lib/norm.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA = path.join(ROOT, "data");
const strict = process.argv.includes("--strict");
const wantHash = process.argv.includes("--hash");

const failures = [];
const checks = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures.push(name);
  return Boolean(ok);
}

/** A finding in a build report: a warning outside strict, a failure under strict. */
function warn(name, hasIssue, detail = "") {
  checks.push({ name, ok: !hasIssue || !strict, detail: hasIssue ? detail : "", soft: true });
  if (hasIssue && strict) failures.push(name);
}

async function load(file) {
  const full = path.join(DATA, file);
  if (!fs.existsSync(full)) {
    check(`${file} exists`, false, "file missing — run npm run build");
    return null;
  }
  try {
    const json = await readJson(full);
    check(`${file} reads as JSON`, true);
    return json;
  } catch (error) {
    check(`${file} reads as JSON`, false, error.message);
    return null;
  }
}

const artifact = await load(ARTIFACT_FILE);
const buildInfo = await load("build-info.json");

if (artifact && buildInfo) {
  const lines = artifact.lines?.lines ?? [];
  const stations = artifact.stations?.stations ?? [];
  const nodes = artifact.nodes?.nodes ?? [];
  const paths = artifact.paths?.paths ?? [];

  // --- the contract itself --------------------------------------------------
  check(
    `schemaVersion is "${SCHEMA_VERSION}"`,
    artifact.schemaVersion === SCHEMA_VERSION,
    `artifact carries ${JSON.stringify(artifact.schemaVersion)}`,
  );
  const { buildId, ...artifactBody } = artifact;
  const recomputedBuildId = crypto.createHash("sha256").update(dumpJson(artifactBody)).digest("hex");
  check(
    "buildId matches the artifact content",
    typeof buildId === "string" && buildId === recomputedBuildId,
    `stored ${JSON.stringify(buildId)}, recomputed ${recomputedBuildId}`,
  );
  check(
    "counts match the arrays",
    artifact.counts?.lines === lines.length &&
      artifact.counts?.stations === stations.length &&
      artifact.counts?.nodes === nodes.length &&
      artifact.counts?.paths === paths.length,
    `counts ${JSON.stringify(artifact.counts)}, actual ${lines.length}/${stations.length}/${nodes.length}/${paths.length}`,
  );
  const sources = Object.entries(artifact.sources ?? {});
  check(
    "sources agree with the build-info dataset versions",
    sources.length > 0 && sources.every(([id, version]) => buildInfo.datasets?.[id]?.versionNumber === version),
    `artifact ${JSON.stringify(artifact.sources)}`,
  );
  const fieldProblems = [
    ...checkEntityFields("lines", lines, "line"),
    ...checkEntityFields("stations", stations, "station"),
    ...checkEntityFields("nodes", nodes, "node"),
    ...checkEntityFields("paths", paths, "path"),
  ];
  check("entity fields match the golden contract lists", fieldProblems.length === 0, fieldProblems.slice(0, 4).join(" | "));

  // --- composition --------------------------------------------------------
  check("18 lines", lines.length === 18, `actually ${lines.length}`);
  check("314 stations", stations.length === 314, `actually ${stations.length}`);
  check(
    "every station has a line binding",
    stations.every((s) => s.line?.number && s.line?.globalId),
  );
  const lineNames = new Set(lines.map((line) => norm(line.name)));
  const orphanStations = stations.filter((s) => !lineNames.has(norm(s.line.name)));
  check("all stations belong to known lines", orphanStations.length === 0, orphanStations.map((s) => s.station).join(", "));

  const lineNumbers = lines.map((line) => line.number);
  const sortedNumbers = [...lineNumbers].sort(compareLineNumbers);
  check("lines are sorted by number", JSON.stringify(lineNumbers) === JSON.stringify(sortedNumbers), lineNumbers.join(", "));

  // --- colors -------------------------------------------------------------
  const colorless = lines.filter((line) => !line.color);
  check(
    "every line has a color except under construction line 18",
    colorless.length === 1 && colorless[0].number === "18",
    colorless.map((line) => `${line.number} ${line.name}`).join(", "),
  );
  check(
    "colors are six HEX digits",
    lines.every((line) => line.color === null || /^[0-9A-F]{6}$/.test(line.color)),
  );
  check("17 of 18 lines have a color", lines.filter((line) => line.color).length === 17);

  // --- coordinates --------------------------------------------------------
  const located = stations.filter((s) => s.lat !== null && s.lon !== null);
  check("at least 309 of 314 stations have coordinates", located.length >= 309, `actually ${located.length}`);
  check(
    "coordinates lie within the Moscow bounding box",
    located.every((s) => s.lat > 55.2 && s.lat < 56.1 && s.lon > 36.6 && s.lon < 38.0),
  );
  const missing = stations.filter((s) => s.lat === null);
  check(
    "only under construction stations lack coordinates",
    missing.every((s) => s.objectStatus !== "действует"),
    missing.map((s) => `${s.station} (${s.objectStatus})`).join(", "),
  );
  check(
    "every active station has a coordinate source",
    stations.filter((s) => s.objectStatus === "действует").every((s) => s.coordSource !== "none"),
  );
  check(
    "coordinate sources are only mos.ru",
    located.every((s) => String(s.coordSource).startsWith("mos.ru:")),
    [...new Set(located.map((s) => s.coordSource))].join(", "),
  );
  warn("no suspicious coordinates", buildInfo.suspiciousCoords.length > 0, JSON.stringify(buildInfo.suspiciousCoords));
  warn("no lines without a color in the report", buildInfo.unknownLineColors.length > 0, JSON.stringify(buildInfo.unknownLineColors));
  warn("no unknown-name lines in the report", buildInfo.unknownLines.length > 0, JSON.stringify(buildInfo.unknownLines));
  warn("no giant nodes in the report", buildInfo.nodeReview.length > 0, JSON.stringify(buildInfo.nodeReview));
  warn("no stations with a wide vestibule spread", buildInfo.wideSpreads.length > 0, JSON.stringify(buildInfo.wideSpreads));

  // --- nodes --------------------------------------------------------------
  const nodeIds = nodes.map((node) => node.id);
  check("node identifiers are unique", new Set(nodeIds).size === nodeIds.length);
  const stationIds = new Set(stations.map((s) => s.globalId));
  check(
    "every node member is a known station",
    nodes.every((node) => node.stationGlobalIds.every((id) => stationIds.has(id))),
  );
  check(
    "every located station belongs to a node",
    located.every((s) => typeof s.nodeId === "string" && nodeIds.includes(s.nodeId)),
  );
  check(
    "node size equals the member count",
    nodes.every((node) => node.memberCount === node.stationGlobalIds.length),
  );
  check(
    "nodes are marked as derived",
    nodes.every((node) => node.derived === true),
  );

  const nodeOf = (globalId) => nodes.find((node) => node.stationGlobalIds.includes(globalId));
  const stationBy = (name, lineNumber) =>
    stations.find((s) => norm(s.station) === norm(name) && String(s.line.number) === lineNumber);

  /**
   @param expected — { exactly } or { atLeast }: number of stations in the node.
   Nodes in Moscow legitimately grow: "Delovoy Center" on three lines together
   with "Moskva-City" (Filyovskaya and MCC) gives five members in one node.
   */
  const expectNode = (label, namesWithLines, expected = {}) => {
    const found = namesWithLines.map(([name, number]) => stationBy(name, number));
    const missing = namesWithLines.filter((_, index) => !found[index]).map(([name]) => name);
    if (!check(`${label}: stations found`, missing.length === 0, missing.join(", "))) return;
    const nodeObjects = [...new Set(found.map((station) => nodeOf(station.globalId)))];
    check(`${label}: in one node`, nodeObjects.length === 1, `nodes: ${nodeObjects.map((node) => node?.id).join(", ")}`);
    const memberCount = nodeObjects[0]?.memberCount ?? 0;
    if (expected.exactly !== undefined) {
      check(`${label}: exactly ${expected.exactly} members`, memberCount === expected.exactly, `actually ${memberCount}`);
    }
    if (expected.atLeast !== undefined) {
      check(`${label}: at least ${expected.atLeast} members`, memberCount >= expected.atLeast, `actually ${memberCount}`);
    }
  };

  expectNode("Kievskaya (3 lines)", [["Киевская", "3"], ["Киевская", "4"], ["Киевская", "5"]], { exactly: 3 });
  expectNode("Delovoy Center (3 lines) + Moskva-City", [["Деловой центр", "4"], ["Деловой центр", "8А"], ["Деловой центр", "17"]], { atLeast: 3 });
  expectNode("Nizhegorodskaya (3 lines)", [["Нижегородская", "11"], ["Нижегородская", "14"], ["Нижегородская", "15"]], { exactly: 3 });
  expectNode("Chkalovskaya ↔ Kurskaya (Ring line)", [["Чкаловская", "10"], ["Курская", "5"]], { atLeast: 2 });
  expectNode("Park Kultury (2 lines)", [["Парк культуры", "1"], ["Парк культуры", "5"]], { exactly: 2 });
  expectNode("Ring line ↔ radial lines: Oktyabrskaya", [["Октябрьская", "6"], ["Октябрьская", "5"]], { exactly: 2 });

  check(
    "same-named stations did not split across different nodes",
    buildInfo.splitNames.length === 0,
    JSON.stringify(buildInfo.splitNames),
  );

  // --- station order along the line ---------------------------------------
  // Routes are derived (no portal dataset contains them), so what gets checked is
  // not "correctness" (there is no way to know it) but internal consistency: coverage,
  // absence of repeats, lengths recomputed from coordinates from scratch, the geometry
  // config obeyed to the letter.
  const geometryConfigPath = path.join(DATA, "config", "line-geometry.json");
  const geometry = fs.existsSync(geometryConfigPath)
    ? await readJson(geometryConfigPath)
    : { branches: [], rings: [] };
  const ringNumbers = new Set((geometry.rings ?? []).map(String));
  const branches = geometry.branches ?? [];

  const locatedById = new Map(located.map((station) => [station.globalId, station]));
  const memberships = paths.flatMap((route) => route.stationGlobalIds);
  const memberIds = new Set(memberships);

  check("routes are marked as derived", artifact.paths?.derived === true);
  check("route identifiers are unique", new Set(paths.map((route) => route.id)).size === paths.length);
  check(
    "every located station made it into at least one route",
    located.every((station) => memberIds.has(station.globalId)),
    located.filter((station) => !memberIds.has(station.globalId)).map((station) => `${station.station} (${station.line.number})`).join(", "),
  );
  check(
    "no stations without coordinates inside routes",
    memberships.every((id) => locatedById.has(id)),
    [...new Set(memberships.filter((id) => !locatedById.has(id)))].join(", "),
  );
  check(
    "a station never repeats inside a route",
    paths.every((route) => new Set(route.stationGlobalIds).size === route.stationGlobalIds.length),
  );
  // Extra memberships are legal only at junctions: the from and to stations stay
  // both in the mainline and in the branch. The extra count is derived from the config.
  const expectedShared = branches.reduce((total, branch) => total + 1 + (branch.to ? 1 : 0), 0);
  check(
    "extra memberships equal the number of branch junctions",
    memberships.length - memberIds.size === expectedShared,
    `memberships ${memberships.length}, unique ${memberIds.size}, expected extra ${expectedShared}`,
  );
  check(
    "stationCount matches the route arrays",
    paths.every((route) => route.stationCount === route.stationGlobalIds.length && route.stationCount === route.stations.length),
  );
  check(
    "route line number and name are known",
    paths.every((route) => lines.some((line) => String(line.number) === String(route.lineNumber) && line.name === route.lineName)),
    paths.filter((route) => !lines.some((line) => String(line.number) === String(route.lineNumber) && line.name === route.lineName)).map((route) => route.id).join(", "),
  );

  /** Route steps independent of the build, recomputed from the artifact's station coordinates. */
  function stepsOf(route) {
    const points = route.stationGlobalIds.map((id) => locatedById.get(id));
    const steps = [];
    for (let i = 1; i < points.length; i += 1) {
      steps.push(haversineM([points[i - 1].lat, points[i - 1].lon], [points[i].lat, points[i].lon]));
    }
    if (route.closed && points.length > 2) {
      steps.push(haversineM([points[points.length - 1].lat, points[points.length - 1].lon], [points[0].lat, points[0].lon]));
    }
    return steps;
  }

  const badMetrics = paths
    // An unknown member was already caught by the assert above; here it would crash the calculation.
    .filter((route) => route.stationGlobalIds.every((id) => locatedById.has(id)))
    .filter((route) => {
      const steps = stepsOf(route);
      const total = steps.reduce((sum, step) => sum + step, 0);
      return Math.abs(total - route.lengthM) > 1 || Math.abs(Math.max(...steps) - route.maxStepM) > 1;
    });
  check("route lengths and steps match the coordinates", badMetrics.length === 0, badMetrics.map((route) => route.id).join(", "));

  const closedNumbers = [...new Set(paths.filter((route) => route.closed).map((route) => String(route.lineNumber)))];
  check(
    "closed routes are exactly the config ring lines",
    JSON.stringify(closedNumbers.sort(compareLineNumbers)) === JSON.stringify([...ringNumbers].sort(compareLineNumbers)),
    `routes: ${closedNumbers.join(", ") || "—"}; config: ${[...ringNumbers].join(", ") || "—"}`,
  );
  check(
    "only rings have a closing edge",
    paths.every((route) => (route.closed ? Number.isFinite(route.closingEdgeM) : route.closingEdgeM === null)),
  );
  check(
    "config order only for side branches",
    paths.filter((route) => route.orderSource === "config").length === branches.length,
    paths.filter((route) => route.orderSource === "config").map((route) => route.id).join(", ") || "no such routes",
  );

  for (const branch of branches) {
    const routeId = `${branch.number}-${branch.id ?? "branch"}`;
    const label = `branch ${routeId}`;
    const expected = [branch.from, ...(branch.stations ?? []), ...(branch.to ? [branch.to] : [])];
    const route = paths.find((candidate) => candidate.id === routeId);
    if (!check(`${label}: route built`, Boolean(route))) continue;
    check(
      `${label}: composition and order match the config`,
      JSON.stringify(route.stations) === JSON.stringify(expected),
      `route: ${route.stations.join(" › ")}; config: ${expected.join(" › ")}`,
    );
    const trunk = paths.find((candidate) => String(candidate.id) === String(branch.number));
    const shared = [branch.from, ...(branch.to ? [branch.to] : [])];
    check(
      `${label}: junction stations stayed in the mainline`,
      Boolean(trunk) && shared.every((name) => trunk.stations.includes(name)),
      `looking for in the mainline: ${shared.join(", ")}`,
    );
  }

  // Insurance against geometry regressions: line ends checked against the station list.
  // If a line route is rebuilt and its ends move — that lands here.
  const expectEnds = (id, expected) => {
    const route = paths.find((candidate) => String(candidate.id) === id);
    if (!check(`${id}: route found`, Boolean(route))) return;
    const found = [route.stations[0], route.stations[route.stations.length - 1]].sort();
    check(`${id}: route ends are ${expected.join(" and ")}`, JSON.stringify(found) === JSON.stringify([...expected].sort()), found.join(" ↔ "));
  };
  expectEnds("1", ["Бульвар Рокоссовского", "Потапово"]);
  expectEnds("3", ["Пятницкое шоссе", "Щёлковская"]);
  expectEnds("12", ["Битцевский парк", "Бунинская аллея"]);

  // Candidates for manual review: a step longer than ORDER_MAX_STEP_M or far above
  // the median (thresholds live in build.mjs). Both cases were reviewed and judged normal:
  // "2-alma-atinckaya" is a 6.19 km dead-end branch defined by the config, not by geometry;
  // "3" is a genuinely long Arbatsko-Pokrovskaya line run. A new id here means a new
  // suspicious step appeared: review it and add it to the list.
  const reviewedOrderCases = ["2-alma-atinckaya", "3"];
  const orderReviewIds = (buildInfo.orderReview ?? []).map((entry) => entry.id).sort();
  check(
    "orderReview has no unreviewed cases",
    JSON.stringify(orderReviewIds) === JSON.stringify(reviewedOrderCases),
    `actually ${JSON.stringify(orderReviewIds)}`,
  );
  warn("no geometry config problems", (buildInfo.branchConfigProblems ?? []).length > 0, JSON.stringify(buildInfo.branchConfigProblems));

  // --- consistency with the source ----------------------------------------
  for (const raw of fs.readdirSync(path.join(DATA, "raw")).filter((name) => /^\d+\.json$/.test(name))) {
    const snapshot = await readJson(path.join(DATA, "raw", raw));
    check(
      `raw/${raw}: row count matches ItemsCount`,
      snapshot.rows.length === snapshot.itemsCount,
      `${snapshot.rows.length} vs ${snapshot.itemsCount}`,
    );
    const info = buildInfo.datasets[String(snapshot.datasetId)];
    check(
      `raw/${raw}: version is recorded in build-info`,
      info && info.versionNumber === snapshot.versionNumber && info.rows === snapshot.rows.length,
      info ? `build-info v${info.versionNumber}/${info.rows}` : "no entry",
    );
  }

  if (wantHash) {
    console.log(`Artifact checksum (build-info.json is excluded: it carries generatedAt):`);
    const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(DATA, ARTIFACT_FILE))).digest("hex");
    console.log(`  ${hash}  ${ARTIFACT_FILE}`);
    console.log(`  ${artifact.buildId}  buildId (the same file, hashed without its buildId field)`);
    console.log("");
  }
}

const passed = checks.filter((entry) => entry.ok).length;
for (const entry of checks.filter((item) => !item.ok)) {
  console.log(`FAIL  ${entry.name}${entry.detail ? ` — ${entry.detail}` : ""}`);
}
for (const entry of checks.filter((item) => item.soft && item.detail)) {
  console.log(`WARN  ${entry.name} — ${entry.detail}`);
}
console.log(`\n${failures.length ? "FAILED" : "OK"}: passed ${passed} of ${checks.length}${strict ? " (strict)" : ""}`);
process.exit(failures.length ? 1 : 0);
