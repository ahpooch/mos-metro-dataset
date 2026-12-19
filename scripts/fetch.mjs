#!/usr/bin/env node
// Collection layer: apidata.mos.ru → data/raw/<id>.json.
//
// The only step that needs the network and a key. The build (build.mjs) reads only
// data/raw/, so an offline rebuild and a "byte-identical" comparison are possible
// without a single request to the portal.
//
//   npm run fetch                 — download all datasets
//   npm run fetch -- --only=624   — reload one dataset
//   npm run update:check          — metadata only: whether the local database is stale

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DATASETS } from "./lib/datasets.mjs";
import { resolveApiKey, getMeta, fetchDataset, MosApiError } from "./lib/mos.mjs";
import { readJson, writeJson } from "./lib/jsonio.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUILD_INFO_FILE = path.join(ROOT, "data", "build-info.json");

const args = process.argv.slice(2);
const checkOnly = args.includes("--check-only");
const onlyArg = args.find((arg) => arg.startsWith("--only="));
const onlyIds = onlyArg
  ? onlyArg
      .slice("--only=".length)
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isFinite(value))
  : null;

const targets = onlyIds ? DATASETS.filter((dataset) => onlyIds.includes(dataset.id)) : DATASETS;

if (onlyIds && !targets.length) {
  console.error(`--only requested ${JSON.stringify(onlyIds)}, known datasets: ${DATASETS.map((d) => d.id).join(", ")}`);
  process.exit(1);
}

async function readLocalVersions() {
  if (!existsSync(BUILD_INFO_FILE)) return {};
  const info = await readJson(BUILD_INFO_FILE);
  return info.datasets ?? {};
}

function formatRow(dataset, meta, local) {
  const version = meta.VersionNumber ?? "?";
  const date = meta.VersionDate ?? "?";
  const items = meta.ItemsCount ?? "?";
  const changed = local[dataset.id]
    ? local[dataset.id].versionNumber === version
      ? "unchanged"
      : `CHANGED (build: ${local[dataset.id].versionNumber})`
    : "no build";
  return `  ${String(dataset.id).padStart(6)}  v${String(version).padEnd(5)} ${String(items).padStart(5)} rows   ${date.padEnd(20)} ${changed.padEnd(34)} ${dataset.caption}`;
}

async function main() {
  const key = await resolveApiKey(ROOT);
  const local = await readLocalVersions();

  if (checkOnly) {
    console.log("Dataset versions on the portal vs the local database (requests: metadata only):");
    for (const dataset of targets) {
      const meta = await getMeta(key, dataset.id);
      console.log(formatRow(dataset, meta, local));
    }
    return;
  }

  for (const dataset of targets) {
    console.log(`Dataset ${dataset.id} — ${dataset.caption}`);
    const { meta, rows } = await fetchDataset(key, dataset.id, (message) => console.log(message));
    await writeJson(path.join(ROOT, "data", "raw", `${dataset.id}.json`), {
      containsGeodata: meta.ContainsGeodata === true,
      datasetId: dataset.id,
      fetchedAt: new Date().toISOString(),
      itemsCount: meta.ItemsCount ?? null,
      role: dataset.role,
      versionDate: meta.VersionDate ?? null,
      versionNumber: meta.VersionNumber ?? null,
      caption: meta.Caption ?? dataset.caption,
      columns: (meta.Columns ?? []).map((column) => ({ name: column.Name, type: column.Type })),
      rows,
    });
    console.log(`  → data/raw/${dataset.id}.json: ${rows.length} records, version ${meta.VersionNumber} of ${meta.VersionDate}`);
  }

  console.log("\nRaw data in place. Next: npm run build");
}

main().catch((error) => {
  if (error instanceof MosApiError) {
    console.error(`\nPortal access error: ${error.message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
});
