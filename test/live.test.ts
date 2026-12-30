import { describe, expect, test } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const live = require("../gui/live.js") as {
  PRIORITY: string[]
  liveState(
    ov: any,
    receivedAt: number,
    localNow: number,
  ): { supported: boolean; growing: boolean; active: string[]; delta: Record<string, number>; deltaActive: number; serverNow: number }
  applyLive(ov: any, receivedAt: number, localNow: number): { overview: any; active: string[]; growing: boolean; live: boolean; serverNow: number; deltaActive: number }
}

const AT = 1_000_000_000

function baseOverview(tail: Record<string, any>) {
  return {
    now: AT,
    active: { ms: 100_000 },
    categories: [
      { key: "ttft", wallMs: 10_000, share: 0.1 },
      { key: "model", wallMs: 20_000, share: 0.2 },
      { key: "shell", wallMs: 10_000, share: 0.1 },
      { key: "tools", wallMs: 10_000, share: 0.1 },
      { key: "compaction", wallMs: 5_000, share: 0.05 },
      { key: "overhead", wallMs: 45_000, share: 0.45 },
    ],
    shell: { wallMs: 10_000, share: 0.1 },
    tools: { wallMs: 10_000, share: 0.1 },
    compaction: { wallMs: 5_000, share: 0.05 },
    overhead: { wallMs: 45_000, share: 0.45 },
    live: {
      inFlightSteps: 0,
      inFlightTools: 1,
      active: ["shell"],
      tail: {
        at: AT,
        windowCap: AT,
        caps: { ttft: AT, model: AT, shell: AT, tools: AT, compaction: AT },
        glowCaps: { ttft: AT, model: AT, shell: AT, tools: AT, compaction: AT },
        rolling: false,
        rangeFrom: null,
        rangeTo: null,
        ...tail,
      },
    },
  }
}

describe("live tail extrapolation", () => {
  test("a running shell grows active time and its share in real time, then stops at the cap", () => {
    const tail = {
      windowCap: AT + 60_000,
      caps: { ttft: AT, model: AT, shell: AT + 60_000, tools: AT, compaction: AT },
      glowCaps: { ttft: AT, model: AT, shell: AT + 60_000, tools: AT, compaction: AT },
    }
    const ov = baseOverview(tail)
    const receivedAt = 50_000
    const mid = live.applyLive(ov, receivedAt, receivedAt + 20_000)
    expect(mid.live).toBe(true)
    expect(mid.growing).toBe(true)
    expect(mid.active).toEqual(["shell"])
    expect(mid.overview.active.ms).toBe(120_000)
    const shell = mid.overview.categories.find((c: any) => c.key === "shell")
    expect(shell.wallMs).toBe(30_000)
    expect(shell.share).toBeCloseTo(30_000 / 120_000, 6)
    expect(mid.overview.shell.wallMs).toBe(30_000)
    expect(mid.overview.shell.share).toBeCloseTo(0.25, 6)
    expect(mid.overview.categories.find((c: any) => c.key === "model").wallMs).toBe(20_000)

    const ended = live.applyLive(ov, receivedAt, receivedAt + 120_000)
    expect(ended.growing).toBe(false)
    expect(ended.active).toEqual([])
    expect(ended.overview.active.ms).toBe(160_000)
    expect(ended.overview.categories.find((c: any) => c.key === "shell").wallMs).toBe(70_000)
  })

  test("time with an open window but no live category grows overhead", () => {
    const ov = baseOverview({ windowCap: AT + 30_000 })
    const receivedAt = 10_000
    const view = live.applyLive(ov, receivedAt, receivedAt + 5_000)
    expect(view.active).toEqual(["overhead"])
    expect(view.overview.active.ms).toBe(105_000)
    const overhead = view.overview.categories.find((c: any) => c.key === "overhead")
    expect(overhead.wallMs).toBe(50_000)
    expect(overhead.share).toBeCloseTo(50_000 / 105_000, 6)
    expect(view.overview.overhead.wallMs).toBe(50_000)
  })

  test("priority attribution splits the incremental window between overlapping categories", () => {
    const ov = baseOverview({
      windowCap: AT + 10_000,
      caps: { ttft: AT + 4_000, model: AT + 4_000, shell: AT + 6_000, tools: AT, compaction: AT },
      glowCaps: { ttft: AT + 4_000, model: AT, shell: AT + 6_000, tools: AT, compaction: AT },
    })
    const receivedAt = 10_000
    const early = live.liveState(ov, receivedAt, receivedAt + 3_000)
    expect(early.delta).toEqual({ ttft: 3_000 })
    // Both executing categories glow while two sessions overlap (ttft and shell in this fixture).
    expect(early.active).toEqual(["ttft", "shell"])
    expect(early.growing).toBe(true)

    const later = live.liveState(ov, receivedAt, receivedAt + 8_000)
    expect(later.delta).toEqual({ ttft: 4_000, shell: 2_000, overhead: 2_000 })
    expect(later.deltaActive).toBe(8_000)
    // The window still extends to 10s, but only unattributed overhead remains.
    expect(later.active).toEqual(["overhead"])
  })

  test("executing shell and tools outrank model, while streaming tool args stay below model", () => {
    const ov = baseOverview({
      windowCap: AT + 10_000,
      caps: { ttft: AT, model: AT + 6_000, shell: AT + 4_000, tools: AT, compaction: AT },
      streamCaps: { shell: AT, tools: AT + 8_000 },
      glowCaps: { ttft: AT, model: AT + 6_000, shell: AT + 4_000, tools: AT, compaction: AT },
    })
    const early = live.liveState(ov, 10_000, 10_000 + 3_000)
    expect(early.delta).toEqual({ shell: 3_000 })
    expect(early.active).toEqual(["shell", "model"])

    const mid = live.liveState(ov, 10_000, 10_000 + 5_000)
    expect(mid.delta).toEqual({ shell: 4_000, model: 1_000 })
    expect(mid.active).toEqual(["model"])

    const late = live.liveState(ov, 10_000, 10_000 + 9_000)
    expect(late.delta).toEqual({ shell: 4_000, model: 2_000, tools: 2_000, overhead: 1_000 })
    expect(late.active).toEqual(["overhead"])
  })

  test("an attributed streaming tail glows its category even without executing glow caps", () => {
    const ov = baseOverview({
      windowCap: AT + 20_000,
      caps: { ttft: AT, model: AT, shell: AT, tools: AT + 20_000, compaction: AT },
      glowCaps: { ttft: AT, model: AT, shell: AT, tools: AT, compaction: AT },
    })
    const view = live.liveState(ov, 10_000, 10_000 + 2_000)
    expect(view.active).toEqual(["tools"])
    expect(view.delta).toEqual({ tools: 2_000 })
  })

  test("rolling ranges keep growing, fixed ranges clamp to their boundaries", () => {
    const rolling = baseOverview({
      rolling: true,
      rangeFrom: null,
      rangeTo: null,
      windowCap: AT + 60_000,
      caps: { ttft: AT, model: AT, shell: AT + 60_000, tools: AT, compaction: AT },
    })
    const r = live.liveState(rolling, 10_000, 10_000 + 5_000)
    expect(r.growing).toBe(true)
    expect(r.deltaActive).toBe(5_000)
    expect(r.active).toEqual(["shell"])

    const past = baseOverview({
      windowCap: AT + 60_000,
      caps: { ttft: AT, model: AT, shell: AT + 60_000, tools: AT, compaction: AT },
      rangeFrom: AT - 3_600_000,
      rangeTo: AT - 1_000,
    })
    const p = live.liveState(past, 10_000, 10_000 + 5_000)
    expect(p.growing).toBe(false)
    expect(p.deltaActive).toBe(0)
    expect(p.delta).toEqual({})
    expect(p.active).toEqual([])

    const future = baseOverview({
      windowCap: AT + 60_000,
      caps: { ttft: AT, model: AT, shell: AT + 60_000, tools: AT, compaction: AT },
      rangeFrom: AT - 1_000,
      rangeTo: AT + 5_000,
    })
    const before = live.liveState(future, 10_000, 10_000 + 2_000)
    expect(before.growing).toBe(true)
    expect(before.deltaActive).toBe(2_000)
    const after = live.liveState(future, 10_000, 10_000 + 9_000)
    expect(after.growing).toBe(false)
    expect(after.deltaActive).toBe(5_000)
    expect(after.active).toEqual([])
  })

  test("overviews without a live tail fall back to the server's active list", () => {
    const ov: any = {
      now: AT,
      active: { ms: 10_000 },
      categories: [{ key: "shell", wallMs: 5_000, share: 0.5 }],
      shell: { wallMs: 5_000, share: 0.5 },
      live: { inFlightSteps: 0, inFlightTools: 1, active: ["shell"] },
    }
    const view = live.applyLive(ov, 1_000, 5_000)
    expect(view.overview).toBe(ov)
    expect(view.active).toEqual(["shell"])
    expect(view.growing).toBe(false)
  })
})
