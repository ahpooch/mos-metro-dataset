/** Mean distance on the Earth's surface, metres. Arguments: [latitude, longitude]. */
const EARTH_RADIUS_M = 6_371_008.8;
const rad = (deg) => (deg * Math.PI) / 180;

export function haversineM([lat1, lon1], [lat2, lon2]) {
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Median: robust to outliers, which is why a station coordinate is the median of its vestibules. */
export function median(values) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

/** Maximum pairwise distance among points: control of the vestibule spread of a station. */
export function spreadM(points) {
  let max = 0;
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      max = Math.max(max, haversineM(points[i], points[j]));
    }
  }
  return Math.round(max);
}

/** Built for clusterByDistance, but exported: the build has to merge nodes by station name. */
export class UnionFind {
  #parent = new Map();

  add(key) {
    if (!this.#parent.has(key)) this.#parent.set(key, key);
  }

  find(key) {
    this.add(key);
    let root = key;
    while (this.#parent.get(root) !== root) root = this.#parent.get(root);
    let walk = key;
    while (this.#parent.get(walk) !== root) {
      const next = this.#parent.get(walk);
      this.#parent.set(walk, root);
      walk = next;
    }
    return root;
  }

  union(a, b) {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) this.#parent.set(rootB, rootA);
  }

  groups() {
    const byRoot = new Map();
    for (const key of this.#parent.keys()) {
      const root = this.find(key);
      if (!byRoot.has(root)) byRoot.set(root, []);
      byRoot.get(root).push(key);
    }
    return [...byRoot.values()];
  }
}

/**
 * Clustering of points by a distance threshold (merging overlapping pairs).
 * Input: [{ key, lat, lon }]. Output: arrays of keys, each one a node; the order of the
 * groups and the order of keys inside them are deterministic (lexicographic).
 */
export function clusterByDistance(items, radiusM) {
  const uf = new UnionFind();
  for (const item of items) uf.add(item.key);
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const d = haversineM([items[i].lat, items[i].lon], [items[j].lat, items[j].lon]);
      if (d <= radiusM) uf.union(items[i].key, items[j].key);
    }
  }
  return uf
    .groups()
    .map((keys) => keys.sort())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
