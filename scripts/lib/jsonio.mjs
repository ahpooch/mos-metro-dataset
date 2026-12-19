import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

/**
 * Deep copy with object keys sorted. Needed for determinism: two build runs on the same
 * data give a byte-identical file only if the key order does not depend on the order in
 * which the keys appear in the source.
 */
export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

export function dumpJson(value) {
  return `${JSON.stringify(canonicalize(value), null, 2)}\n`;
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

export async function writeJson(file, value) {
  await mkdir(path.dirname(path.resolve(file)), { recursive: true });
  await writeFile(file, dumpJson(value), "utf8");
}
