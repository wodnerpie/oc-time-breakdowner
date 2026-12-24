/** Small, dependency-free statistics helpers. All inputs are milliseconds or counts. */

export interface Summary {
  count: number
  sum: number
  avg: number | null
  min: number | null
  median: number | null
  p75: number | null
  p90: number | null
  p95: number | null
  p99: number | null
  max: number | null
}

export const EMPTY_SUMMARY: Summary = Object.freeze({
  count: 0,
  sum: 0,
  avg: null,
  min: null,
  median: null,
  p75: null,
  p90: null,
  p95: null,
  p99: null,
  max: null,
})

/** Linear-interpolation quantile (R type 7 / NumPy default) on an ascending array. */
export function quantileSorted(sorted: readonly number[], q: number): number | null {
  const n = sorted.length
  if (n === 0) return null
  if (n === 1) return sorted[0]
  const clamped = Math.min(1, Math.max(0, q))
  const pos = (n - 1) * clamped
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]
  const frac = pos - lo
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac
}

export function summarize(values: readonly number[]): Summary {
  const clean = values.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b)
  const count = clean.length
  if (count === 0) return { ...EMPTY_SUMMARY }
  let sum = 0
  for (const v of clean) sum += v
  return {
    count,
    sum,
    avg: sum / count,
    min: clean[0],
    median: quantileSorted(clean, 0.5),
    p75: quantileSorted(clean, 0.75),
    p90: quantileSorted(clean, 0.9),
    p95: quantileSorted(clean, 0.95),
    p99: quantileSorted(clean, 0.99),
    max: clean[count - 1],
  }
}

/**
 * Log-ish histogram edges for TTFT and other latency distributions (ms).
 * Values are clamped into the first/last bucket.
 */
export const LATENCY_BUCKETS: ReadonlyArray<{ from: number; to: number; label: string }> = [
  { from: 0, to: 100, label: "<0.1s" },
  { from: 100, to: 250, label: "0.1–0.25s" },
  { from: 250, to: 500, label: "0.25–0.5s" },
  { from: 500, to: 1000, label: "0.5–1s" },
  { from: 1000, to: 2000, label: "1–2s" },
  { from: 2000, to: 4000, label: "2–4s" },
  { from: 4000, to: 8000, label: "4–8s" },
  { from: 8000, to: 15000, label: "8–15s" },
  { from: 15000, to: 30000, label: "15–30s" },
  { from: 30000, to: Infinity, label: ">30s" },
]

export function histogram(
  values: readonly number[],
  buckets: ReadonlyArray<{ from: number; to: number; label: string }> = LATENCY_BUCKETS,
): Array<{ from: number; to: number | null; label: string; count: number }> {
  const counts = new Array<number>(buckets.length).fill(0)
  for (const value of values) {
    if (!Number.isFinite(value)) continue
    let index = buckets.findIndex((b) => value >= b.from && value < b.to)
    if (index < 0) index = value < buckets[0].from ? 0 : buckets.length - 1
    counts[index]++
  }
  return buckets.map((b, i) => ({
    from: b.from,
    to: Number.isFinite(b.to) ? b.to : null,
    label: b.label,
    count: counts[i],
  }))
}

/** Weighted effective speed: total tokens / total seconds. Null when no time is known. */
export function tokensPerSecond(tokens: number, durationMs: number): number | null {
  if (!Number.isFinite(tokens) || !Number.isFinite(durationMs) || durationMs <= 0 || tokens <= 0) return null
  return tokens / (durationMs / 1000)
}

export function round(value: number | null | undefined, digits = 2): number | null {
  if (value == null || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Round every numeric leaf of a summary for compact transport. */
export function roundSummary(s: Summary, digits = 1): Summary {
  return {
    count: s.count,
    sum: Math.round(s.sum),
    avg: round(s.avg, digits),
    min: round(s.min, digits),
    median: round(s.median, digits),
    p75: round(s.p75, digits),
    p90: round(s.p90, digits),
    p95: round(s.p95, digits),
    p99: round(s.p99, digits),
    max: round(s.max, digits),
  }
}
