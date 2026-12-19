#!/usr/bin/env node
// Cross-check of the reconstructed station order against an external list.
//
// Station order along the line is the only field in the database that no portal
// source provides (see scripts/lib/order.mjs): geometry computes it. So it needs an
// independent control — but NOT inside check.mjs, because validating the database has
// to stay offline and network-free. This is a separate step that goes to Wikipedia.
//
//   npm run verify:order
//
// Reference source: "Список станций Московского метрополитена" (List of Moscow metro
// stations), ru.Wikipedia, CC BY-SA 4.0. Its order is human-editable prose, which makes
// it a useful second opinion but not a reference: a mismatch here is a reason to
// investigate, not to patch the database automatically.
//
// The comparison is orientation-honest: a linear line matches in either direction, a
// ring line matches under any rotation and either direction.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { norm } from "./lib/norm.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA = path.join(ROOT, "data");

const WIKI_TITLE = "Список станций Московского метрополитена";
const USER_AGENT = "mos-metro-dataset/0.1 (verify-order; cross-check of derived station order)";

/**
 * Rows of the list's wikitext: every table row carries the line marker
 * ({{ЛММ|8А}}) and the station name ({{СтММ|Третьяковская}}). Rows about the
 * Moscow central diameters are dropped: they are not part of the database.
 */
function parseWikiLineOrders(wikitext) {
  const byLine = new Map();
  for (const chunk of wikitext.split(/\n\|-\s*\n/)) {
    const line = /\{\{\s*лмм\s*\|\s*([^}|]+?)\s*\}\}/i.exec(chunk);
    const station = /\{\{\s*стмм\s*\|\s*([^}|]+?)\s*(?:\||\}\})/i.exec(chunk);
    if (!line || !station) continue;
    const name = norm(station[1]);
    if (!name || name.startsWith("мцд")) continue;
    const number = line[1].trim();
    if (!byLine.has(number)) byLine.set(number, []);
    byLine.get(number).push(name);
  }
  return byLine;
}

/** Every orientation of a route that counts as the same order. */
function orientationVariants(order, closed) {
  const variants = [order, order.slice().reverse()];
  if (!closed) return variants;
  const rotated = [];
  for (const variant of variants) {
    for (let shift = 0; shift < variant.length; shift += 1) {
      rotated.push(variant.slice(shift).concat(variant.slice(0, shift)));
    }
  }
  return rotated;
}

function isSubsequence(needle, haystack) {
  if (!needle.length) return true;
  let index = 0;
  for (const value of haystack) {
    if (value === needle[index]) {
      index += 1;
      if (index === needle.length) return true;
    }
  }
  return false;
}

/** The Wikipedia list whose station composition is closest: its line keys are its own. */
function bestWikiMatch(wikiByLine, mine) {
  const mineSet = new Set(mine);
  let best = null;
  for (const [number, wiki] of wikiByLine) {
    const overlap = wiki.filter((name) => mineSet.has(name)).length;
    if (!overlap) continue;
    const score = overlap / new Set(wiki).size;
    if (!best || score > best.score) best = { number, overlap, score, wiki };
  }
  return best;
}

async function fetchWikitext(title) {
  const url = `https://ru.wikipedia.org/w/index.php?title=${encodeURIComponent(title)}&action=raw`;
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, "Accept-Language": "ru" },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Wikipedia answered HTTP ${response.status} for ${title}`);
  return new TextDecoder("utf-8").decode(new Uint8Array(await response.arrayBuffer()));
}

const dataset = JSON.parse(readFileSync(path.join(DATA, "mos-metro-dataset.json"), "utf8"));
const pathsDoc = dataset.paths;
const wikitext = await fetchWikitext(WIKI_TITLE);
const wikiByLine = parseWikiLineOrders(wikitext);

console.log(`Cross-check: ${pathsDoc.paths.length} database routes against "${WIKI_TITLE}" (CC BY-SA 4.0)`);
console.log(`Lines in the Wikipedia list: ${wikiByLine.size}\n`);

const summary = { ok: 0, partial: 0, mismatch: 0, skipped: 0 };
for (const route of pathsDoc.paths) {
  const mine = route.stations.map(norm);
  const match = bestWikiMatch(wikiByLine, mine);
  if (!match || mine.length < 3) {
    summary.skipped += 1;
    console.log(
      `${route.id.padEnd(18)} skipped: ${match ? "route shorter than 3 stations" : "no line in the list has this composition"}` +
        `${route.orderSource === "config" ? " — its order is set by config here, not by geometry" : ""}`,
    );
    continue;
  }

  const mineSet = new Set(mine);
  const wikiSet = new Set(match.wiki);
  const onlyWiki = match.wiki.filter((name) => !mineSet.has(name));
  const onlyMine = mine.filter((name) => !wikiSet.has(name));
  const needle = match.wiki.filter((name) => mineSet.has(name));
  const covered = needle.length / match.wiki.length;

  const ordered = orientationVariants(mine, route.closed).some((variant) => isSubsequence(needle, variant));
  const verdict = !ordered ? "ORDER MISMATCH" : covered === 1 ? "order confirmed" : "order partially confirmed";
  if (!ordered) summary.mismatch += 1;
  else if (covered === 1) summary.ok += 1;
  else summary.partial += 1;

  console.log(
    `${route.id.padEnd(18)} wiki "${match.number}" ${String(needle.length)}/${String(match.wiki.length)}` +
      `${onlyWiki.length ? `  | only in wiki: ${onlyWiki.join(", ")}` : ""}` +
      `${onlyMine.length ? `  | only in database: ${onlyMine.join(", ")}` : ""}` +
      `  → ${verdict}`,
  );
  if (!ordered) {
    console.log(`    Wikipedia order:  ${needle.join(" › ")}`);
    console.log(`    database order:   ${mine.join(" › ")}`);
  }
}

console.log(
  `\nresult: confirmed ${summary.ok}, partial ${summary.partial}, mismatches ${summary.mismatch}, skipped ${summary.skipped}`,
);
process.exit(summary.mismatch ? 1 : 0);
