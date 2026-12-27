/**
 * Half-open time intervals `[start, end)` on a single millisecond timeline, plus
 * the wall-clock attribution used to make overlapping work (parallel tools,
 * subagents, background shells, concurrent sessions) sum to the elapsed active
 * time instead of double counting it.
 */

export interface Interval {
  start: number;
  end: number;
}

export interface TaggedInterval extends Interval {
  tag: string;
}

export interface CategoryIntervals {
  key: string;
  /** Intervals for this category, highest attribution priority first by category order. */
  intervals: TaggedInterval[];
}

export interface AttributionResult {
  /** Wall-clock milliseconds attributed per category (and per tag inside it). */
  wall: Record<string, { total: number; byTag: Record<string, number> }>;
  /** The disjoint attributed intervals, useful for bucketing over time. */
  attributed: Array<{ key: string; tag: string; intervals: Interval[] }>;
  /** Active window still not covered by any category (overhead). */
  remaining: Interval[];
}

export function isFiniteInterval(value: unknown): value is Interval {
  if (!value || typeof value !== "object") return false;
  const v = value as Interval;
  return Number.isFinite(v.start) && Number.isFinite(v.end);
}

/** Clamp an interval so it is non-negative and ordered; null when unusable. */
export function sanitize(value: Interval | null | undefined): Interval | null {
  if (!value || !Number.isFinite(value.start) || !Number.isFinite(value.end)) return null
  const start = value.start
  const end = Math.max(value.start, value.end)
  return { start, end }
}

/** Sort and merge overlapping or adjacent intervals into disjoint ones. */
export function merge(input: readonly Interval[]): Interval[] {
  const items = input
    .filter((i) => i && Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start)
    .map((i) => ({ start: i.start, end: i.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const out: Interval[] = []
  for (const item of items) {
    const last = out[out.length - 1]
    if (last && item.start <= last.end) {
      if (item.end > last.end) last.end = item.end
    } else {
      out.push(item)
    }
  }
  return out
}

export function totalLength(intervals: readonly Interval[]): number {
  let total = 0
  for (const i of intervals) total += Math.max(0, i.end - i.start)
  return total
}

/** Intersection of two disjoint, sorted interval lists. */
export function intersectDisjoint(a: readonly Interval[], b: readonly Interval[]): Interval[] {
  const out: Interval[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i].start, b[j].start)
    const end = Math.min(a[i].end, b[j].end)
    if (end > start) out.push({ start, end })
    if (a[i].end < b[j].end) i++
    else j++
  }
  return out
}

export function intersect(a: readonly Interval[], b: readonly Interval[]): Interval[] {
  return intersectDisjoint(merge(a), merge(b))
}

/** Subtract `b` from `a`; both may be unsorted, result is disjoint and sorted. */
export function subtract(a: readonly Interval[], b: readonly Interval[]): Interval[] {
  return subtractDisjoint(merge(a), merge(b))
}

/** Subtract `b` from `a` when both are already merged (disjoint and sorted). */
export function subtractDisjoint(left: readonly Interval[], right: readonly Interval[]): Interval[] {
  const out: Interval[] = []
  let j = 0
  for (const interval of left) {
    let cursor = interval.start
    while (j < right.length && right[j].end <= cursor) j++
    let k = j
    while (k < right.length && right[k].start < interval.end) {
      const cut = right[k]
      if (cut.start > cursor) out.push({ start: cursor, end: cut.start })
      cursor = Math.max(cursor, cut.end)
      if (cursor >= interval.end) break
      k++
    }
    if (cursor < interval.end) out.push({ start: cursor, end: interval.end })
  }
  return out
}

/** Clip an interval list to `[from, to)` (either bound may be omitted). */
export function clip(intervals: readonly Interval[], from?: number | null, to?: number | null): Interval[] {
  const lo = from ?? -Infinity
  const hi = to ?? Infinity
  const out: Interval[] = []
  for (const i of intervals) {
    const start = Math.max(i.start, lo)
    const end = Math.min(i.end, hi)
    if (end > start) out.push({ start, end })
  }
  return out
}

/** Clip intervals and merge them, the canonical window list. */
export function windowUnion(intervals: readonly Interval[], from?: number | null, to?: number | null): Interval[] {
  return merge(clip(intervals, from, to))
}

function mergeTagged(items: readonly TaggedInterval[]): TaggedInterval[] {
  return items
    .filter((i) => i && Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start)
    .map((i) => ({ start: i.start, end: i.end, tag: i.tag }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
}

/**
 * Attribute active windows to categories in priority order. Each instant is
 * attributed at most once: the first category (in the given order) covering it
 * wins; whatever no category covers stays as `remaining` (overhead). Within a
 * category, intervals are attributed per tag (model, session, ...), so overlap
 * between two tags of the same category is still counted once.
 */
export function attribute(windows: readonly Interval[], categories: readonly CategoryIntervals[]): AttributionResult {
  let remaining = windowUnion(windows)
  const wall: AttributionResult["wall"] = {}
  const attributed: AttributionResult["attributed"] = []

  for (const category of categories) {
    const byTag = new Map<string, TaggedInterval[]>()
    for (const item of mergeTagged(category.intervals)) {
      const list = byTag.get(item.tag)
      if (list) list.push(item)
      else byTag.set(item.tag, [item])
    }
    let total = 0
    const tagTotals: Record<string, number> = {}
    for (const tag of [...byTag.keys()].sort()) {
      const tagIntervals = merge(byTag.get(tag)!)
      const covered = intersectDisjoint(remaining, tagIntervals)
      if (covered.length === 0) continue
      const length = totalLength(covered)
      tagTotals[tag] = length
      total += length
      attributed.push({ key: category.key, tag, intervals: covered })
      remaining = subtractDisjoint(remaining, covered)
    }
    wall[category.key] = { total, byTag: tagTotals }
    if (remaining.length === 0) {
      // Still record empty entries for the following categories for a predictable shape.
      for (const later of categories.slice(categories.indexOf(category) + 1)) {
        wall[later.key] = { total: 0, byTag: {} }
      }
      break
    }
  }
  return { wall, attributed, remaining }
}

/** Split intervals into per-bucket lengths by overlap with bucket boundaries. */
export function bucketOverlap(
  intervals: readonly Interval[],
  bucketEdges: readonly number[],
): number[] {
  // bucketEdges has buckets.length + 1 entries.
  const n = Math.max(0, bucketEdges.length - 1)
  const out = new Array<number>(n).fill(0)
  if (n === 0) return out
  for (const interval of merge(intervals)) {
    let index = lowerBound(bucketEdges, interval.start) - 1
    if (index < 0) index = 0
    while (index < n && bucketEdges[index] < interval.end) {
      const start = Math.max(interval.start, bucketEdges[index])
      const end = Math.min(interval.end, bucketEdges[index + 1])
      if (end > start) out[index] += end - start
      if (bucketEdges[index + 1] >= interval.end) break
      index++
    }
  }
  return out
}

/** First index with edges[i] >= value. */
export function lowerBound(edges: readonly number[], value: number): number {
  let lo = 0
  let hi = edges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (edges[mid] < value) lo = mid + 1
    else hi = mid
  }
  return lo
}
