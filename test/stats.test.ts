import { describe, expect, test } from "bun:test"
import { LATENCY_BUCKETS, histogram, quantileSorted, round, roundSummary, summarize, tokensPerSecond } from "../src/core/stats.ts"

describe("quantiles", () => {
  test("linear interpolation (R type 7)", () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    expect(quantileSorted(sorted, 0.5)).toBe(5.5)
    expect(quantileSorted(sorted, 0.9)).toBeCloseTo(9.1, 10)
    expect(quantileSorted(sorted, 0)).toBe(1)
    expect(quantileSorted(sorted, 1)).toBe(10)
  })

  test("clamps q and handles tiny lists", () => {
    expect(quantileSorted([], 0.5)).toBeNull()
    expect(quantileSorted([42], 0.9)).toBe(42)
    expect(quantileSorted([1, 2], -3)).toBe(1)
    expect(quantileSorted([1, 2], 3)).toBe(2)
  })
})

describe("summarize", () => {
  test("orders values and computes standard moments", () => {
    const s = summarize([30, 10, 20, 40, 50])
    expect(s.count).toBe(5)
    expect(s.sum).toBe(150)
    expect(s.avg).toBe(30)
    expect(s.min).toBe(10)
    expect(s.median).toBe(30)
    expect(s.max).toBe(50)
    expect(s.p90).toBeCloseTo(46, 10)
  })

  test("empty and invalid input", () => {
    const s = summarize([])
    expect(s.count).toBe(0)
    expect(s.median).toBeNull()
    const s2 = summarize([Number.NaN, Number.POSITIVE_INFINITY, 5])
    expect(s2.count).toBe(1)
    expect(s2.median).toBe(5)
  })

  test("roundSummary keeps counts and rounds millisecond figures", () => {
    const s = roundSummary(summarize([1.2345, 2.3456]), 1)
    expect(s.count).toBe(2)
    expect(s.avg).toBe(1.8)
    expect(s.median).toBe(1.8)
    // the sum stays an integer millisecond total
    expect(s.sum).toBe(4)
  })
})

describe("histogram", () => {
  test("bins cover every value including the tail", () => {
    const values = [0, 50, 500, 1200, 1200, 9000, 120000, 5000000]
    const bins = histogram(values, LATENCY_BUCKETS)
    expect(bins).toHaveLength(LATENCY_BUCKETS.length)
    expect(bins.reduce((a, b) => a + b.count, 0)).toBe(values.length)
    // 1.2s falls into the 1-2s bucket
    const bucket = LATENCY_BUCKETS.findIndex((b) => b.from <= 1200 && (b.to == null || 1200 < b.to))
    expect(bins[bucket].count).toBe(2)
    // the open-ended last bucket collects everything above 30s
    expect(bins[bins.length - 1].count).toBe(2)
    expect(bins[bins.length - 1].to).toBeNull()
  })

  test("empty input produces zero counts", () => {
    const bins = histogram([], LATENCY_BUCKETS)
    expect(bins.every((b) => b.count === 0)).toBe(true)
  })
})

describe("small helpers", () => {
  test("tokensPerSecond guards against zero durations", () => {
    expect(tokensPerSecond(100, 0)).toBeNull()
    expect(tokensPerSecond(100, 2000)).toBe(50)
  })

  test("round handles null and precision", () => {
    expect(round(null)).toBeNull()
    expect(round(1.2345, 2)).toBe(1.23)
    expect(round(1.25, 1)).toBe(1.3)
  })
})
