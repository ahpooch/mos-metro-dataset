import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import { PAGE_SIZE } from "./datasets.mjs";

const API = "https://apidata.mos.ru/v1";
const TIMEOUT_MS = 60_000;
const RETRY_DELAYS_MS = [1_000, 3_000, 9_000];

export class MosApiError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The key comes from the environment, otherwise from .env in the root. The value is
 * deliberately kept out of every error message and out of every file that is written.
 */
export async function resolveApiKey(root = process.cwd()) {
  const fromEnv = String(process.env.MOS_API_KEY ?? "").trim();
  if (fromEnv) return fromEnv;

  const envFile = path.join(root, ".env");
  if (existsSync(envFile)) {
    for (const line of (await readFile(envFile, "utf8")).split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?MOS_API_KEY\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      const value = match[1].trim().replace(/^["'](.*)["']$/, "$1").trim();
      if (value) return value;
    }
  }

  throw new MosApiError(
    "MOS_API_KEY is not set. Put the key into .env (see .env.example) or export the MOS_API_KEY environment variable.",
  );
}

/** @param label — a log-safe label for the request; the key is not part of it. */
async function fetchJson(url, label, attempt = 0) {
  let response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
  } catch (error) {
    if (attempt < RETRY_DELAYS_MS.length) {
      await sleep(RETRY_DELAYS_MS[attempt]);
      return fetchJson(url, label, attempt + 1);
    }
    throw new MosApiError(`${label}: network error ${error.name}: ${error.message}`);
  }

  if (response.status === 401 || response.status === 403) {
    // Not "there is no data", but an access problem exactly: continuing silently is not allowed.
    throw new MosApiError(`${label}: HTTP ${response.status} — check MOS_API_KEY (access to the data.mos.ru portal API).`);
  }

  if (!response.ok) {
    const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    if (response.status === 429 || response.status >= 500) {
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        return fetchJson(url, label, attempt + 1);
      }
    }
    throw new MosApiError(`${label}: HTTP ${response.status} ${body}`);
  }

  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new MosApiError(`${label}: response is not JSON: ${text.slice(0, 160)}`);
  }
}

export function getMeta(key, datasetId) {
  return fetchJson(
    `${API}/datasets/${datasetId}?api_key=${encodeURIComponent(key)}`,
    `meta(${datasetId})`,
  );
}

/**
 * All rows of a dataset, page by page. `/items` answers HTTP 500 for these datasets,
 * so only `/rows` is used.
 */
export async function getAllRows(key, datasetId, log = () => {}) {
  const rows = [];
  for (let skip = 0; ; skip += PAGE_SIZE) {
    const page = await fetchJson(
      `${API}/datasets/${datasetId}/rows?api_key=${encodeURIComponent(key)}&$top=${PAGE_SIZE}&$skip=${skip}`,
      `rows(${datasetId},skip=${skip})`,
    );
    if (!Array.isArray(page)) throw new MosApiError(`rows(${datasetId}): got ${typeof page} instead of an array`);
    rows.push(...page);
    log(`  dataset ${datasetId}: received ${rows.length} rows so far`);
    if (page.length < PAGE_SIZE) return rows;
  }
}

/** Rows + a completeness check against ItemsCount from the metadata; on a mismatch, one reload. */
export async function fetchDataset(key, datasetId, log = () => {}) {
  const meta = await getMeta(key, datasetId);
  const rows = await getAllRows(key, datasetId, log);

  if (Number.isFinite(meta.ItemsCount) && rows.length !== meta.ItemsCount) {
    log(`  dataset ${datasetId}: got ${rows.length}, expected ${meta.ItemsCount} — reloading`);
    const retryRows = await getAllRows(key, datasetId, () => {});
    if (retryRows.length !== meta.ItemsCount) {
      throw new MosApiError(
        `dataset ${datasetId}: incomplete download (got ${retryRows.length}, ItemsCount ${meta.ItemsCount})`,
      );
    }
    return { meta, rows: retryRows };
  }

  return { meta, rows };
}
