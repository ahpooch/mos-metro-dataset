// The data contract in code: what the artifact is called, which schemaVersion it
// carries and which fields every entity must have — no more, no less.
//
// build.mjs uses this module to stamp the artifact; check.mjs uses it to guard the
// artifact. A deliberate contract change touches exactly three places in one commit:
// this module (fields and/or SCHEMA_VERSION), docs/DATA-CONTRACT.md, and the build or
// entity code that produces the change. SCHEMA_VERSION policy (see the contract doc):
// major — a field is removed, renamed or changes meaning; minor — fields are only added.

/**
 * Version of the artifact contract: major.minor. History:
 * 1.1 — added the buildId field (additive, hence minor).
 * 1.0 — the initial single-file artifact.
 */
export const SCHEMA_VERSION = "1.1";

/** Artifact file name inside data/ — the single file consumers pin a git tag for. */
export const ARTIFACT_FILE = "mos-metro-dataset.json";

/**
 * Golden field lists. Keys are compared against these sets sorted, so the lists
 * themselves may be written in any order. Nested entity objects get their own entry
 * (station.line, station.links) because consumers read them as entities too.
 */
export const ENTITY_FIELDS = {
  line: ["color", "globalId", "name", "number", "stationCount", "status"],
  station: [
    "admArea",
    "coordSource",
    "district",
    "globalId",
    "id",
    "lat",
    "line",
    "links",
    "lon",
    "nodeId",
    "objectStatus",
    "signatureDate",
    "station",
    "stationNorm",
    "transfersTo",
    "vestibuleCount",
    "vestibuleSpreadM",
  ],
  "station.line": ["color", "globalId", "name", "number", "status"],
  "station.links": ["aeroexpress", "mcd", "railwayStation", "railwayTerminal"],
  node: ["derived", "id", "lat", "lines", "lon", "memberCount", "name", "stationGlobalIds"],
  path: [
    "closed",
    "closingEdgeM",
    "id",
    "lineNumber",
    "lineName",
    "lengthM",
    "maxStepM",
    "medianStepM",
    "orderSource",
    "stationCount",
    "stationGlobalIds",
    "stations",
  ],
};

/** Field names of one object, sorted — the form golden lists are compared in. */
export const fieldSet = (obj) => Object.keys(obj).sort();

/**
 * Verify that every object of a list matches its golden field list.
 * @returns {string[]} human-readable problems; empty means the list matches the contract.
 */
export function checkEntityFields(label, list, goldenKey) {
  const golden = [...ENTITY_FIELDS[goldenKey]].sort();
  const problems = [];
  for (const [index, entity] of list.entries()) {
    const found = fieldSet(entity);
    if (JSON.stringify(found) !== JSON.stringify(golden)) {
      const missing = golden.filter((key) => !found.includes(key));
      const extra = found.filter((key) => !golden.includes(key));
      const id = entity.id ?? entity.globalId ?? entity.station ?? index;
      problems.push(`${label}[${index}] (${id}): missing [${missing.join(", ")}], extra [${extra.join(", ")}]`);
      if (problems.length >= 3) {
        problems.push(`${label}: more mismatches suppressed`);
        break;
      }
    }
    // Nested entities get their own golden check.
    if (goldenKey === "station") {
      if (entity.line) problems.push(...checkEntityFields(`${label}[${index}].line`, [entity.line], "station.line"));
      if (entity.links) problems.push(...checkEntityFields(`${label}[${index}].links`, [entity.links], "station.links"));
    }
  }
  return problems;
}
