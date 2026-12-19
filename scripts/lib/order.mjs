import { haversineM } from "./geo.mjs";

/**
 * Station order along the line, restored from coordinates.
 *
 * The sources give no order (a portal dataset has only Number — the ordinal position of
 * a row in the download), so the order is computed as the shortest route through all the
 * stations of the line: a start at each station, nearest neighbour, then 2-opt and Or-opt.
 * Greedy nearest neighbour on its own is unreliable: on the Zamoskvoretskaya line it threw
 * "Alma-Atinskaya" to the end (a 32.6 km jump), on the Arbatsko-Pokrovskaya line it threw
 * "Shchyolkovskaya" (28.2 km).
 *
 * Geometry knows nothing about branching: which branch is the mainline and which is a side
 * one is decided by the config data/config/line-geometry.json, and here only a route over a
 * subset of stations is computed.
 */

function distanceMatrix(items) {
  const n = items.length;
  const d = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const value = haversineM([items[i].lat, items[i].lon], [items[j].lat, items[j].lon]);
      d[i][j] = value;
      d[j][i] = value;
    }
  }
  return d;
}

function lengthOf(order, d, closed) {
  let total = 0;
  for (let i = 0; i + 1 < order.length; i += 1) total += d[order[i]][order[i + 1]];
  if (closed && order.length > 2) total += d[order[order.length - 1]][order[0]];
  return total;
}

function nearestNeighbour(d, start) {
  const used = new Array(d.length).fill(false);
  const order = [start];
  used[start] = true;
  while (order.length < d.length) {
    const last = order[order.length - 1];
    let next = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let j = 0; j < d.length; j += 1) {
      if (!used[j] && d[last][j] < bestDistance) {
        bestDistance = d[last][j];
        next = j;
      }
    }
    used[next] = true;
    order.push(next);
  }
  return order;
}

/** Reversal of the segment [i+1 … k] while it shortens the route. */
function twoOpt(order, d, closed) {
  let best = order.slice();
  let bestLength = lengthOf(best, d, closed);
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i + 1 < best.length; i += 1) {
      for (let k = i + 1; k < best.length; k += 1) {
        const candidate = best.slice(0, i + 1).concat(best.slice(i + 1, k + 1).reverse(), best.slice(k + 1));
        const length = lengthOf(candidate, d, closed);
        if (length < bestLength - 1e-6) {
          best = candidate;
          bestLength = length;
          improved = true;
        }
      }
    }
  }
  return { order: best, length: bestLength };
}

/** Move of a segment 1–3 stations long to another place in the route. */
function orOpt(order, d, closed) {
  let best = order.slice();
  let bestLength = lengthOf(best, d, closed);
  let improved = true;
  while (improved) {
    improved = false;
    for (let segLength = 1; segLength <= 3 && !improved; segLength += 1) {
      for (let i = 0; i + segLength <= best.length && !improved; i += 1) {
        const segment = best.slice(i, i + segLength);
        const rest = best.slice(0, i).concat(best.slice(i + segLength));
        for (let j = 0; j <= rest.length; j += 1) {
          const candidate = rest.slice(0, j).concat(segment, rest.slice(j));
          const length = lengthOf(candidate, d, closed);
          if (length < bestLength - 1e-6) {
            best = candidate;
            bestLength = length;
            improved = true;
            break;
          }
        }
      }
    }
  }
  return { order: best, length: bestLength };
}

/**
 * @param items [{ key, lat, lon }]
 * @param closed true for ring lines: the closing edge counts into the length
 * @returns { keys: [...], lengthM, maxStepM }
 */
export function shortestRoute(items, { closed = false, improvementPasses = 3 } = {}) {
  // There is nothing to optimize for two stations, but the length and the step still have
  // to be computed: the build marks suspicious routes by them.
  if (items.length < 3) {
    const lengthM = items.length === 2
      ? Math.round(haversineM([items[0].lat, items[0].lon], [items[1].lat, items[1].lon]))
      : 0;
    return { keys: items.map((item) => item.key), lengthM, maxStepM: lengthM };
  }

  const d = distanceMatrix(items);
  let best = null;

  for (let start = 0; start < items.length; start += 1) {
    let order = nearestNeighbour(d, start);
    for (let pass = 0; pass < improvementPasses; pass += 1) {
      order = twoOpt(order, d, closed).order;
      order = orOpt(order, d, closed).order;
    }
    const lengthM = lengthOf(order, d, closed);
    if (!best || lengthM < best.lengthM - 1e-6) {
      const maxStepM = order.reduce((max, _, index) => (index === 0 ? max : Math.max(max, d[order[index - 1]][order[index]])), 0);
      best = { order, lengthM, maxStepM };
    }
  }

  const keys = best.order.map((index) => items[index].key);

  return {
    keys,
    lengthM: Math.round(best.lengthM),
    maxStepM: Math.round(best.maxStepM),
  };
}

/**
 * Deterministic orientation: a linear route starts with the smallest key, a ring is
 * rotated to the smallest key and reversed towards its smaller neighbour.
 */
export function orientRoute(keys, { closed = false } = {}) {
  if (keys.length < 3) return keys.slice();

  if (!closed) {
    const order = keys.slice();
    return order[0] <= order[order.length - 1] ? order : order.reverse();
  }

  const smallest = keys.indexOf(Math.min(...keys));
  const rotated = keys.slice(smallest).concat(keys.slice(0, smallest));
  return rotated[1] <= rotated[rotated.length - 1] ? rotated : rotated.slice(0, 1).concat(rotated.slice(1).reverse());
}
