/**
 * Single normalization of station and line names.
 *
 * It is needed because the same object is described by text in datasets 1488 and 624,
 * and without canonicalization they cannot be joined: 624 has guillemet quotes in names,
 * the word for "station" before the name, lower/upper-case yo, and hyphens in line names.
 * Applied the same way to both sides of the join.
 */
export function norm(value) {
  if (value === null || value === undefined) return "";
  let s = String(value).toLowerCase().replace(/ё/g, "е");
  s = s.replace(/[«»"'’`]/g, "");
  s = s.replace(/^(станция|станции)\s+/, "");
  s = s.replace(/[^а-яa-z0-9]/g, "");
  return s;
}

/** Join key for the "station + line" pair: pairs in 1488 and 624 are compared by it. */
export const pairKey = (station, line) => `${norm(station)}\u0000${norm(line)}`;

/**
 * Line number ("8A" — a number plus a letter suffix, or "14") as a pair for sorting:
 * first the number, then the suffix. An ordinary string sort would put "10" before
 * "8A", so the number is factored out separately.
 */
export function lineNumberSortKey(number) {
  const match = /^(\d+)(.*)$/.exec(String(number ?? "").trim());
  if (!match) return [Number.MAX_SAFE_INTEGER, norm(number)];
  return [Number(match[1]), norm(match[2])];
}

export function compareLineNumbers(a, b) {
  const [numA, suffixA] = lineNumberSortKey(a);
  const [numB, suffixB] = lineNumberSortKey(b);
  if (numA !== numB) return numA - numB;
  return suffixA < suffixB ? -1 : suffixA > suffixB ? 1 : 0;
}

/** Human-readable deterministic identifier (Cyrillic letters survive it). */
export const slug = (value) => norm(value) || "unknown";
