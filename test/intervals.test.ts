import { describe, expect, test } from "bun:test"
import {
  attribute,
  bucketOverlap,
  clip,
  intersect,
  lowerBound,
  merge,
  sanitize,
  subtract,
  totalLength,
  windowUnion,
} from "../src/core/intervals.ts"

const iv = (start: number, end: number) => ({ start, end })

describe("merge", () => {
  test("merges overlapping and adjacent intervals and drops empty ones", () => {
    expect(merge([iv(20, 25), iv(0, 10), iv(5, 15), iv(8, 8), iv(12, 12)])).toEqual([iv(0, 15), iv(20, 25)])
  })

  test("touching intervals collapse into one window", () => {
    expect(merge([iv(0, 10), iv(10, 20)])).toEqual([iv(0, 20)])
  })

  test("unsorted input with nested interval", () => {
    expect(merge([iv(10, 50), iv(12, 20), iv(5, 11)])).toEqual([iv(5, 50)])
  })

  test("empty input", () => {
    expect(merge([])).toEqual([])
  })
})

describe("subtract / intersect / clip", () => {
  test("subtract cuts holes and keeps outer pieces", () => {
    expect(subtract([iv(0, 10)], [iv(2, 4), iv(6, 7)])).toEqual([iv(0, 2), iv(4, 6), iv(7, 10)])
  })

  test("subtract across multiple source intervals", () => {
    expect(subtract([iv(0, 5), iv(10, 20)], [iv(3, 12)])).toEqual([iv(0, 3), iv(12, 20)])
  })

  test("subtract everything yields nothing", () => {
    expect(subtract([iv(0, 5)], [iv(-10, 10)])).toEqual([])
  })

  test("intersect returns the overlap only", () => {
    expect(intersect([iv(0, 10), iv(20, 30)], [iv(5, 25)])).toEqual([iv(5, 10), iv(20, 25)])
  })

  test("clip bounds and windowUnion merges after clipping", () => {
    expect(clip([iv(0, 10), iv(20, 30)], 5, 25)).toEqual([iv(5, 10), iv(20, 25)])
    expect(windowUnion([iv(0, 10), iv(8, 30)], 5, 25)).toEqual([iv(5, 25)])
  })

  test("totalLength counts disjoint lengths", () => {
    expect(totalLength([iv(0, 10), iv(20, 25)])).toBe(15)
    expect(totalLength(merge([iv(0, 10), iv(5, 15)]))).toBe(15)
  })

  test("sanitize rejects non-finite values and fixes inverted intervals", () => {
    expect(sanitize({ start: 10, end: 5 })).toEqual({ start: 10, end: 10 })
    expect(sanitize({ start: Number.NaN, end: 5 })).toBeNull()
  })
})

describe("attribute", () => {
  test("priority order, overlaps and raw work", () => {
    const result = attribute(
      [iv(0, 100)],
      [
        { key: "ttft", intervals: [{ ...iv(0, 10), tag: "s1" }] },
        { key: "model", intervals: [{ ...iv(10, 40), tag: "s1" }] },
        {
          key: "shell",
          intervals: [{ ...iv(50, 60), tag: "s1" }],
        },
        {
          key: "tools",
          intervals: [
            { ...iv(30, 70), tag: "s1" },
            { ...iv(80, 90), tag: "s1" },
          ],
        },
        { key: "compaction", intervals: [{ ...iv(90, 95), tag: "s1" }] },
      ],
    )
    expect(result.wall.ttft.total).toBe(10)
    expect(result.wall.model.total).toBe(30)
    expect(result.wall.shell.total).toBe(10)
    // tools [30,70) loses [30,40) to model and [50,60) to shell (20s left), plus [80,90) = 10s
    expect(result.wall.tools.total).toBe(30)
    expect(result.wall.compaction.total).toBe(5)
    expect(result.remaining).toEqual([iv(70, 80), iv(95, 100)])
    expect(totalLength(result.remaining)).toBe(15)
    const sum = Object.values(result.wall).reduce((a, w) => a + w.total, 0)
    expect(sum + totalLength(result.remaining)).toBe(100)
  })

  test("each instant is attributed at most once across overlapping tags in one category", () => {
    const result = attribute(
      [iv(0, 100)],
      [
        { key: "model", intervals: [] },
        {
          key: "tools",
          intervals: [
            { ...iv(10, 50), tag: "session-a" },
            { ...iv(30, 70), tag: "session-b" },
          ],
        },
      ],
    )
    expect(result.wall.tools.total).toBe(60)
    expect(result.wall.tools.byTag["session-a"]).toBe(40)
    expect(result.wall.tools.byTag["session-b"]).toBe(20)
    expect(result.remaining).toEqual([iv(0, 10), iv(70, 100)])
  })

  test("intervals outside the active window are ignored", () => {
    const result = attribute(
      [iv(100, 200)],
      [
        { key: "ttft", intervals: [{ ...iv(0, 50), tag: "s" }] },
        { key: "model", intervals: [{ ...iv(120, 180), tag: "s" }] },
      ],
    )
    expect(result.wall.ttft.total).toBe(0)
    expect(result.wall.model.total).toBe(60)
    expect(result.remaining).toEqual([iv(100, 120), iv(180, 200)])
  })

  test("empty windows produce empty attributions", () => {
    const result = attribute([], [{ key: "model", intervals: [{ ...iv(0, 10), tag: "s" }] }])
    expect(result.wall.model.total).toBe(0)
    expect(result.remaining).toEqual([])
  })
})

describe("buckets", () => {
  test("bucketOverlap splits intervals across buckets", () => {
    const edges = [0, 10, 20, 30, 40]
    const out = bucketOverlap([iv(5, 25), iv(35, 50)], edges)
    expect(out).toEqual([5, 10, 5, 5])
  })

  test("bucketOverlap handles overlaps without double counting", () => {
    const out = bucketOverlap([iv(0, 15), iv(10, 20)], [0, 10, 20])
    expect(out).toEqual([10, 10])
  })

  test("lowerBound finds the first edge >= value", () => {
    expect(lowerBound([0, 10, 20, 30], 10)).toBe(1)
    expect(lowerBound([0, 10, 20, 30], 11)).toBe(2)
    expect(lowerBound([0, 10, 20, 30], 99)).toBe(4)
    expect(lowerBound([0, 10, 20, 30], -1)).toBe(0)
  })
})
