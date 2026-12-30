import { describe, expect, test } from "bun:test"
import { ACTIVE_CAP_MS, aggregate, type Dataset, type OverviewResult, type QuerySpec } from "../src/core/aggregate.ts"
import { IDLE_TAIL_GRACE_MS } from "../src/core/aggregate.ts"
import { makeSession, specCompaction, specShell, specStep, specTool, specTurn, tokens } from "./helpers.ts"

const T0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime()
const NOW = new Date(2026, 11, 24, 18, 0, 0, 0).getTime()

function runOver(dataset: Dataset, query: QuerySpec, now = NOW): OverviewResult {
  return aggregate(dataset, query, { now })
}

function cat(ov: OverviewResult, key: string) {
  const row = ov.categories.find((c) => c.key === key)
  if (!row) throw new Error(`missing category ${key}`)
  return row
}

/** One session, one step, one shell command and one read tool. */
function baseDataset(): Dataset {
  const s1 = makeSession({ id: "s1", title: "Root session", timeCreated: T0, timeUpdated: T0 + 60_000 })
  const step = specStep({
    sessionId: "s1",
    id: "a1",
    created: T0 + 1_000,
    firstToken: T0 + 3_000,
    streamed: T0 + 13_000,
    completed: T0 + 20_000,
    variant: "high",
    tokens: tokens({ input: 500, output: 100, reasoning: 20 }),
  })
  const shell = specTool({
    sessionId: "s1",
    messageId: "a1",
    name: "shell",
    created: T0 + 12_000,
    ran: T0 + 12_500,
    completed: T0 + 25_000,
    status: "completed",
    callId: "call_shell",
  })
  const read = specTool({
    sessionId: "s1",
    messageId: "a1",
    name: "read",
    created: T0 + 25_500,
    ran: T0 + 26_000,
    completed: T0 + 30_000,
    status: "completed",
    callId: "call_read",
  })
  const turn = specTurn("s1", 0, T0, T0 + 42_000, { workStart: T0 + 1_000, workEnd: T0 + 30_000 })
  return { sessions: [s1], steps: [step], tools: [shell, read], compactions: [], shells: [], turns: [turn] }
}

describe("attribution of a single turn", () => {
  const ov = runOver(baseDataset(), { range: { kind: "all" } })

  test("active time is the turn window and categories sum to it", () => {
    expect(ov.active.ms).toBe(42_000)
    expect(ov.active.steps).toBe(1)
    expect(ov.active.tools).toBe(2)
    expect(ov.active.turns).toBe(1)
    expect(ov.scope.sessions).toBe(1)
    expect(cat(ov, "ttft").wallMs).toBe(2_000)
    // The shell tool runs [12.5s, 25s) while the model stream finishes at 13s: executing tools
    // take priority over model generation so shell keeps its full 12.5s and model gets [3s, 12.5s).
    expect(cat(ov, "model").wallMs).toBe(9_500)
    expect(cat(ov, "shell").wallMs).toBe(12_500)
    expect(cat(ov, "tools").wallMs).toBe(4_000)
    expect(cat(ov, "compaction").wallMs).toBe(0)
    expect(cat(ov, "overhead").wallMs).toBe(14_000)
    const total = ["ttft", "model", "shell", "tools", "compaction", "overhead"].reduce((a, k) => a + cat(ov, k).wallMs, 0)
    expect(total).toBe(42_000)
    const shares = ov.categories.reduce((a, c) => a + c.share, 0)
    expect(shares).toBeCloseTo(1, 6)
  })

  test("time-to-first-token statistics and coverage", () => {
    expect(ov.ttft.effective.count).toBe(1)
    expect(ov.ttft.effective.median).toBe(2_000)
    expect(ov.ttft.effective.avg).toBe(2_000)
    expect(ov.ttft.quality).toBe("recorded")
    expect(ov.ttft.coverage).toEqual({ recorded: 1, approx: 0, unavailable: 0, total: 1 })
    expect(ov.coverage.ttftRecorded).toBe(1)
    expect(ov.coverage.ttftApprox).toBe(0)
  })

  test("generation tokens and effective speed", () => {
    expect(ov.generation.tokens).toBe(120)
    expect(ov.generation.genMs).toBe(10_000)
    expect(ov.generation.speed).toBe(12)
    expect(ov.generation.quality).toBe("recorded")
    expect(ov.generation.effective.median).toBe(10_000)
  })

  test("shell and tool summaries", () => {
    expect(ov.shell.calls).toBe(1)
    expect(ov.shell.wallMs).toBe(12_500)
    // Raw execution spans are reported without overlap removal: ran 12.5s -> completed 25s.
    expect(ov.shell.workMs).toBe(12_500)
    expect(ov.shell.summary.median).toBe(12_500)
    expect(ov.shell.byTool[0]).toMatchObject({ name: "shell", count: 1, totalMs: 12_500 })
    expect(ov.tools.calls).toBe(1)
    expect(ov.tools.wallMs).toBe(4_000)
    expect(ov.tools.summary.median).toBe(4_000)
    expect(ov.tools.byName[0]).toMatchObject({ name: "read", count: 1, totalMs: 4_000 })
  })

  test("overhead kinds add up to the unattributed remainder", () => {
    const sum = ov.overhead.kinds.reduce((a, k) => a + k.ms, 0)
    expect(sum).toBe(14_000)
    expect(ov.overhead.wallMs).toBe(14_000)
  })

  test("model row", () => {
    expect(ov.models).toHaveLength(1)
    const m = ov.models[0]
    expect(m.key).toBe("prov/model-a@high")
    expect(m.effort).toBe("high")
    expect(m.steps).toBe(1)
    expect(m.errors).toBe(0)
    expect(m.genSpeed).toBe(12)
    expect(m.ttftMedianMs).toBe(2_000)
    expect(m.attributedMs).toBe(28_000)
    expect(m.share).toBeCloseTo(28_000 / 42_000, 5)
    expect(m.tokens.generated).toBe(120)
  })

  test("session row", () => {
    expect(ov.sessions).toHaveLength(1)
    const row = ov.sessions[0]
    expect(row.id).toBe("s1")
    expect(row.activeMs).toBe(42_000)
    expect(row.steps).toBe(1)
    expect(row.ttftMedianMs).toBe(2_000)
    expect(row.ttftCoverage).toBe(1)
    expect(row.speed).toBe(12)
    expect(row.live).toBe(false)
  })

  test("trend buckets place the activity in its local hour", () => {
    // The whole view spans 42 seconds, so the trend picks hourly buckets.
    expect(ov.trend.granularity).toBe("hour")
    const bucket = ov.trend.buckets.find((b) => b.from <= T0 && T0 < b.to)
    expect(bucket).toBeDefined()
    expect(bucket!.activeMs).toBe(42_000)
    expect(bucket!.wall.shell).toBe(12_500)
    expect(bucket!.wall.model).toBe(9_500)
    expect(bucket!.steps).toBe(1)
    expect(bucket!.ttftMedianMs).toBe(2_000)
  })
})

describe("range windows", () => {
  test("custom range clips the active window and the categories inside it", () => {
    const ov = runOver(baseDataset(), { range: { kind: "custom", from: T0, to: T0 + 6_000 } })
    expect(ov.active.ms).toBe(6_000)
    expect(cat(ov, "ttft").wallMs).toBe(2_000)
    expect(cat(ov, "model").wallMs).toBe(3_000)
    expect(cat(ov, "overhead").wallMs).toBe(1_000)
    expect(ov.shell.wallMs).toBe(0)
    expect(ov.tools.wallMs).toBe(0)
  })

  test("last24h excludes older turns", () => {
    const ov = runOver(baseDataset(), { range: { kind: "last24h" } })
    expect(ov.active.ms).toBe(0)
    expect(ov.scope.sessions).toBe(0)
    expect(ov.sessions).toHaveLength(0)
  })

  test("empty range reports no activity without NaN", () => {
    const ov = runOver(baseDataset(), { range: { kind: "custom", from: NOW - 10_000, to: NOW } })
    expect(ov.active.ms).toBe(0)
    expect(ov.ttft.quality).toBe("unavailable")
    expect(ov.generation.speed).toBeNull()
    expect(ov.models).toHaveLength(0)
    const json = JSON.stringify(ov)
    expect(json.includes("null")).toBe(true)
    expect(json.includes("NaN")).toBe(false)
  })
})

describe("idle tails and unfinished work", () => {
  test("a stale idle marker is capped at the last activity plus the grace window", () => {
    const ds = baseDataset()
    ds.turns[0] = specTurn("s1", 0, T0, T0 + 1_000_000, { workStart: T0 + 1_000, workEnd: T0 + 30_000 })
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.active.ms).toBe(30_000 + IDLE_TAIL_GRACE_MS)
    expect(cat(ov, "model").wallMs).toBe(9_500)
  })

  test("an older idle marker inside the grace window is kept", () => {
    const ds = baseDataset()
    ds.turns[0] = specTurn("s1", 0, T0, T0 + 60_000, { workStart: T0 + 1_000, workEnd: T0 + 30_000 })
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.active.ms).toBe(60_000)
  })

  test("a recent unfinished step counts up to now as live waiting for first token", () => {
    const start = NOW - 60_000
    const ds: Dataset = {
      sessions: [makeSession({ id: "live", timeCreated: start, timeUpdated: NOW - 5_000 })],
      steps: [specStep({ sessionId: "live", id: "s-open", created: NOW - 50_000 })],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("live", 0, start, null, { endSource: "open", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.active.ms).toBe(60_000)
    expect(cat(ov, "ttft").wallMs).toBe(50_000)
    expect(cat(ov, "overhead").wallMs).toBe(10_000)
    expect(ov.overhead.kinds.find((k) => k.key === "failed")!.ms).toBe(0)
    expect(ov.coverage.incomplete).toBe(1)
    expect(ov.live.inFlightSteps).toBe(1)
    expect(ov.live.active).toEqual(["ttft"])
    expect(ov.live.tail.caps.ttft).toBe(NOW - 50_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.windowCap).toBe(NOW - 50_000 + ACTIVE_CAP_MS)
  })

  test("a recent unfinished streaming step counts up to now as live model generation", () => {
    const start = NOW - 20_000
    const step = specStep({
      sessionId: "stream",
      id: "s-stream",
      created: NOW - 12_000,
      firstToken: NOW - 10_000,
    })
    const ds: Dataset = {
      sessions: [makeSession({ id: "stream", timeCreated: start, timeUpdated: NOW - 2_000 })],
      steps: [step],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("stream", 0, start, null, { endSource: "open", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.active.ms).toBe(20_000)
    expect(cat(ov, "ttft").wallMs).toBe(2_000)
    expect(cat(ov, "model").wallMs).toBe(10_000)
    expect(cat(ov, "overhead").wallMs).toBe(8_000)
    // Live wall-clock attribution grows, but completed-step statistics stay untouched.
    expect(ov.generation.effective.count).toBe(0)
    expect(ov.live.active).toEqual(["model"])
    expect(ov.live.tail.caps.model).toBe(NOW - 10_000 + ACTIVE_CAP_MS)
  })

  test("an unfinished failed step stays in overhead", () => {
    const start = NOW - 60_000
    const ds: Dataset = {
      sessions: [makeSession({ id: "fail-live", timeCreated: start, timeUpdated: NOW - 5_000 })],
      steps: [specStep({ sessionId: "fail-live", id: "s-open", created: NOW - 50_000, errorType: "provider" })],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("fail-live", 0, start, null, { endSource: "open", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(cat(ov, "ttft").wallMs).toBe(0)
    expect(ov.overhead.wallMs).toBe(60_000)
    expect(ov.overhead.kinds.find((k) => k.key === "failed")!.ms).toBe(50_000)
    expect(ov.live.active).toEqual(["overhead"])
  })

  test("a dangling step from hours ago is not treated as live work", () => {
    const start = NOW - 2 * 3_600_000
    const ds: Dataset = {
      sessions: [makeSession({ id: "dead", timeCreated: start, timeUpdated: start + 1_000 })],
      steps: [specStep({ sessionId: "dead", id: "s-dead", created: start + 500 })],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("dead", 0, start, null, { endSource: "open", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    // The open step only reaches its own start timestamp, never "now" (which would invent 2 hours).
    expect(ov.active.ms).toBe(500)
    expect(ov.overhead.wallMs).toBe(500)
    expect(ov.live.inFlightSteps).toBe(1)
  })

  test("a running tool started recently extends the active window", () => {
    const start = NOW - 120_000
    const step = specStep({ sessionId: "run", id: "a1", created: NOW - 100_000, firstToken: NOW - 98_000, streamed: NOW - 60_000, completed: NOW - 55_000 })
    const tool = specTool({ sessionId: "run", messageId: "a1", name: "shell", created: NOW - 59_000, ran: NOW - 59_000, status: "running" })
    const ds: Dataset = {
      sessions: [makeSession({ id: "run", timeCreated: start, timeUpdated: NOW - 10_000 })],
      steps: [step],
      tools: [tool],
      compactions: [],
      shells: [],
      turns: [specTurn("run", 0, start, NOW - 30_000, { endSource: "activity" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    // window extends from the activity end to now because the shell is still running and recent
    expect(ov.active.ms).toBe(120_000)
    expect(ov.live.inFlightTools).toBe(1)
    expect(cat(ov, "shell").wallMs).toBe(59_000)
    expect(ov.live.active).toEqual(["shell"])
    expect(ov.live.tail.caps.shell).toBe(NOW - 59_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.windowCap).toBe(NOW - 59_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.rolling).toBe(false)
    expect(ov.live.tail.rangeFrom).toBeNull()
    expect(ov.live.tail.rangeTo).toBeNull()
  })
})

describe("pending first-token waits", () => {
  function pendingDataset(now: number) {
    const start = now - 120_000
    return {
      sessions: [makeSession({ id: "A", timeCreated: start, timeUpdated: now - 30_000, agent: "build", model: JSON.stringify({ id: "model-a", providerID: "prov" }) })],
      steps: [],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("A", 0, now - 5_000, now - 5_000, { endSource: "activity", trigger: "user" })],
    } satisfies Dataset
  }

  test("a pending first-token wait extends the active window and attributes live TTFT", () => {
    const ds = pendingDataset(NOW)
    const ov = aggregate(
      ds,
      { range: { kind: "all" }, filters: { includeSubagents: true } },
      { now: NOW, pendingFirstToken: [{ sessionId: "A", at: NOW - 4_000 }] },
    )
    expect(ov.active.ms).toBe(5_000)
    expect(cat(ov, "ttft").wallMs).toBe(4_000)
    expect(cat(ov, "overhead").wallMs).toBe(1_000)
    expect(ov.live.active).toEqual(["ttft"])
    expect(ov.live.tail.caps.ttft).toBe(NOW - 4_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.windowCap).toBe(NOW - 4_000 + ACTIVE_CAP_MS)
    expect(ov.coverage.incomplete).toBe(0)
    expect(ov.ttft.effective.count).toBe(0)
  })

  test("pending first-token waits respect session scope and record filters", () => {
    const ds = pendingDataset(NOW)
    const ctx = { now: NOW, pendingFirstToken: [{ sessionId: "A", at: NOW - 4_000 }] }
    const otherScope = aggregate(ds, { range: { kind: "session", sessionId: "missing" }, filters: { includeSubagents: true } }, ctx)
    expect(otherScope.live.active).toEqual([])
    const matching = aggregate(ds, { range: { kind: "all" }, filters: { agents: ["build"], includeSubagents: true } }, ctx)
    expect(matching.live.active).toEqual(["ttft"])
    expect(cat(matching, "ttft").wallMs).toBe(4_000)
    const mismatch = aggregate(ds, { range: { kind: "all" }, filters: { agents: ["plan"], includeSubagents: true } }, ctx)
    expect(mismatch.live.active).toEqual([])
    expect(cat(mismatch, "ttft").wallMs).toBe(0)
  })

  test("a pending wait without a persisted turn still creates a live window", () => {
    const ds = pendingDataset(NOW)
    const noTurns: Dataset = { ...ds, turns: [] }
    const ov = aggregate(
      noTurns,
      { range: { kind: "last7d" }, filters: { includeSubagents: true } },
      { now: NOW, pendingFirstToken: [{ sessionId: "A", at: NOW - 2_000 }] },
    )
    expect(ov.active.ms).toBe(2_000)
    expect(cat(ov, "ttft").wallMs).toBe(2_000)
    expect(ov.live.active).toEqual(["ttft"])
    expect(ov.live.tail.rolling).toBe(true)
  })
})

describe("live tail snapshot", () => {
  function liveDataset(now: number): Dataset {
    const start = now - 120_000
    const stepA = specStep({ sessionId: "A", id: "a1", created: start + 1_000, firstToken: start + 2_000, streamed: start + 10_000, completed: start + 12_000 })
    const stepB = specStep({ sessionId: "B", id: "b1", created: start + 1_000, firstToken: start + 2_000, streamed: start + 10_000, completed: start + 12_000, agent: "plan" })
    return {
      sessions: [
        makeSession({ id: "A", timeCreated: start, timeUpdated: now - 25_000, agent: "build" }),
        makeSession({ id: "B", timeCreated: start, timeUpdated: now - 25_000, agent: "plan" }),
      ],
      steps: [stepA, stepB],
      tools: [
        specTool({ sessionId: "A", messageId: "a1", id: "a-shell", name: "shell", created: now - 20_000, ran: now - 20_000, status: "running" }),
        specTool({ sessionId: "B", messageId: "b1", id: "b-read", name: "read", created: now - 8_000, ran: now - 8_000, status: "running" }),
      ],
      compactions: [],
      shells: [],
      turns: [
        specTurn("A", 0, start, null, { endSource: "open", trigger: "user" }),
        specTurn("B", 0, start, null, { endSource: "open", trigger: "user" }),
      ],
    }
  }

  test("a time range aggregates live categories across all sessions in the window", () => {
    const ds = liveDataset(NOW)
    const ov = runOver(ds, { range: { kind: "last7d" } })
    expect(ov.live.active).toEqual(["shell", "tools"])
    expect(ov.live.tail.caps.shell).toBe(NOW - 20_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.caps.tools).toBe(NOW - 8_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.windowCap).toBe(NOW - 8_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.rolling).toBe(true)
    expect(ov.live.tail.rangeFrom).toBeNull()
    expect(ov.live.tail.rangeTo).toBeNull()
    // Wall-clock attribution is counted once: the shell (priority) covers the overlapping read.
    expect(cat(ov, "shell").wallMs).toBe(20_000)
    expect(cat(ov, "tools").wallMs).toBe(0)
  })

  test("a session-scoped view only includes that session's live work", () => {
    const ds = liveDataset(NOW)
    const ov = runOver(ds, { range: { kind: "session", sessionId: "A" } })
    expect(ov.live.active).toEqual(["shell"])
    expect(ov.live.tail.caps.shell).toBe(NOW - 20_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.caps.tools).toBe(NOW)
  })

  test("record filters restrict the live tail to matching records", () => {
    const ds = liveDataset(NOW)
    const ov = runOver(ds, { range: { kind: "last7d" }, filters: { agents: ["plan"] } })
    expect(ov.live.active).toEqual(["tools"])
    expect(ov.live.tail.caps.tools).toBe(NOW - 8_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.caps.shell).toBe(NOW)
  })

  test("a fixed custom range in the past has no live activity or growth", () => {
    const ds = liveDataset(NOW)
    const from = NOW - 3 * 3_600_000
    const to = NOW - 3_600_000
    const ov = runOver(ds, { range: { kind: "custom", from, to } })
    expect(ov.live.active).toEqual([])
    expect(ov.live.tail.rolling).toBe(false)
    expect(ov.live.tail.rangeFrom).toBe(from)
    expect(ov.live.tail.rangeTo).toBe(to)
  })

  test("a running compaction and background shell are live work", () => {
    const start = NOW - 30_000
    const ds: Dataset = {
      sessions: [makeSession({ id: "c", timeCreated: start, timeUpdated: NOW - 5_000 })],
      steps: [],
      tools: [],
      compactions: [specCompaction({ sessionId: "c", id: "comp", created: NOW - 9_000, status: "running" })],
      shells: [specShell({ sessionId: "c", id: "sh", created: NOW - 7_000, status: "running" })],
      turns: [specTurn("c", 0, start, null, { endSource: "open", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.live.active).toEqual(["shell", "compaction"])
    expect(ov.live.tail.caps.shell).toBe(NOW - 7_000 + ACTIVE_CAP_MS)
    expect(ov.live.tail.caps.compaction).toBe(NOW - 9_000 + ACTIVE_CAP_MS)
  })

  test("a tool still streaming arguments counts for attribution below model and does not glow as running", () => {
    const start = NOW - 30_000
    const step = specStep({ sessionId: "s", id: "s1", created: NOW - 20_000, firstToken: NOW - 18_000, streamed: null, completed: null })
    const ds: Dataset = {
      sessions: [makeSession({ id: "s", timeCreated: start, timeUpdated: NOW - 5_000 })],
      steps: [step],
      tools: [specTool({ sessionId: "s", messageId: "s1", name: "read", created: NOW - 10_000, ran: null, status: "streaming" })],
      compactions: [],
      shells: [],
      turns: [specTurn("s", 0, start, null, { endSource: "open", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.live.active).toEqual(["model"])
    expect(ov.live.tail.caps.tools).toBe(NOW)
    expect(ov.live.tail.streamCaps?.tools).toBe(NOW - 10_000 + ACTIVE_CAP_MS)
  })
})

describe("tools executing inside a step stream (ACP / parallel dispatch)", () => {
  test("executing shell and tool calls inside [firstToken, streamed] keep their wall-clock attribution", () => {
    const s = makeSession({ id: "acp", title: "ACP session", timeCreated: T0, timeUpdated: T0 + 45_000 })
    // Single assistant step wrapping reasoning, shell, read, websearch, and text (like agy ACP).
    const step = specStep({
      sessionId: "acp",
      id: "a1",
      created: T0,
      firstToken: T0 + 2_000,
      streamed: T0 + 42_000,
      completed: T0 + 42_002,
      providerId: "agy",
      modelId: "gemini-helium",
      tokens: tokens({ input: 1000, output: 500, reasoning: 200 }),
    })
    const shell1 = specTool({
      sessionId: "acp",
      messageId: "a1",
      ordinal: 0,
      name: "shell",
      created: T0 + 3_000,
      ran: T0 + 3_002,
      completed: T0 + 8_002, // 5_000 ms
      status: "completed",
      callId: "c1",
    })
    const shell2 = specTool({
      sessionId: "acp",
      messageId: "a1",
      ordinal: 1,
      name: "shell",
      created: T0 + 12_000,
      ran: T0 + 12_002,
      completed: T0 + 20_002, // 8_000 ms
      status: "error",
      callId: "c2",
    })
    const websearch = specTool({
      sessionId: "acp",
      messageId: "a1",
      ordinal: 2,
      name: "websearch",
      created: T0 + 19_000,
      ran: T0 + 19_002,
      completed: T0 + 23_002, // 4_000 ms, overlaps shell2 for 1_000 ms
      status: "completed",
      callId: "c3",
    })
    const read = specTool({
      sessionId: "acp",
      messageId: "a1",
      ordinal: 3,
      name: "read",
      created: T0 + 25_000,
      ran: T0 + 25_002,
      completed: T0 + 25_102, // 100 ms
      status: "completed",
      callId: "c4",
    })
    const turn = specTurn("acp", 0, T0, T0 + 42_010, { workStart: T0, workEnd: T0 + 42_002 })
    const ov = runOver({ sessions: [s], steps: [step], tools: [shell1, shell2, websearch, read], compactions: [], shells: [], turns: [turn] }, { range: { kind: "current", sessionId: "acp" } })

    expect(ov.active.ms).toBe(42_010)
    expect(cat(ov, "ttft").wallMs).toBe(2_000)
    expect(cat(ov, "shell").wallMs).toBe(13_000)
    expect(cat(ov, "shell").workMs).toBe(13_000)
    expect(cat(ov, "tools").wallMs).toBe(3_100) // websearch [20_002, 23_002) + read 100 ms
    expect(cat(ov, "tools").workMs).toBe(4_100)
    expect(cat(ov, "model").wallMs).toBe(23_900) // 40_000 - 13_000 - 3_100
    expect(cat(ov, "overhead").wallMs).toBe(10)
    // Overhead count reflects the actual overhead intervals ([42_000, 42_002) settle + [42_002, 42_010) other), not total steps+tools.
    expect(cat(ov, "overhead").count).toBe(2)
    expect(ov.shell.wallMs).toBe(13_000)
    expect(ov.tools.wallMs).toBe(3_100)
    expect(ov.notes.some((n) => /before the stream ended|while streaming|interleaved/i.test(n))).toBe(true)
    const sum = ov.categories.reduce((a, c) => a + c.wallMs, 0)
    expect(sum).toBe(42_010)
  })

  test("shell.open counts only open shell calls, not other open tools", () => {
    const start = NOW - 30_000
    const step = specStep({ sessionId: "open-mix", id: "a1", created: NOW - 20_000, firstToken: NOW - 18_000 })
    const read = specTool({ sessionId: "open-mix", messageId: "a1", name: "read", created: NOW - 5_000, ran: NOW - 5_000, status: "running" })
    const ds: Dataset = {
      sessions: [makeSession({ id: "open-mix", timeCreated: start, timeUpdated: NOW - 5_000 })],
      steps: [step],
      tools: [read],
      compactions: [],
      shells: [],
      turns: [specTurn("open-mix", 0, start, null, { endSource: "open", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.coverage.toolOpen).toBe(1)
    expect(ov.shell.open).toBe(0)
  })

  test("in-flight ACP step executing a shell notes tool overlap and does not claim v2.7.0 predates idle markers", () => {
    const start = NOW - 30_000
    const step = specStep({
      sessionId: "acp-live",
      id: "a1",
      created: NOW - 25_000,
      firstToken: NOW - 22_000,
      streamed: null,
      completed: null,
      providerId: "agy",
      modelId: "gemini-helium",
    })
    const shell = specTool({
      sessionId: "acp-live",
      messageId: "a1",
      name: "shell",
      created: NOW - 15_000,
      ran: NOW - 15_000,
      completed: NOW - 5_000,
      status: "completed",
      callId: "c1",
    })
    const ds: Dataset = {
      sessions: [makeSession({ id: "acp-live", version: "2.7.0", store: "v2", timeCreated: start, timeUpdated: NOW - 5_000 })],
      steps: [step],
      tools: [shell],
      compactions: [],
      shells: [],
      turns: [specTurn("acp-live", 0, start, NOW - 5_000, { endSource: "activity", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "current", sessionId: "acp-live" } })
    expect(cat(ov, "shell").wallMs).toBe(10_000)
    expect(cat(ov, "model").wallMs).toBe(12_000)
    expect(ov.notes.some((n) => /before the stream ended/i.test(n))).toBe(true)
    expect(ov.notes.some((n) => /predates OpenCode's idle markers/i.test(n))).toBe(false)
  })

  test("legacy v1 data without idle markers still notes pre-idle reconstruction", () => {
    const step = specStep({ sessionId: "legacy-1", id: "a1", created: T0 + 1_000, firstToken: T0 + 2_000, streamed: T0 + 4_000, completed: T0 + 4_000 })
    const ds: Dataset = {
      sessions: [makeSession({ id: "legacy-1", version: "1.9.0", store: "v1", timeCreated: T0, timeUpdated: T0 + 4_000 })],
      steps: [step],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("legacy-1", 0, T0, T0 + 4_000, { endSource: "activity", trigger: "user" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.notes.some((n) => /predates OpenCode's idle markers/i.test(n))).toBe(true)
  })
})

describe("parallel work and concurrency", () => {
  test("parallel tools do not double count wall time; raw work sums both", () => {
    const s = makeSession({ id: "par", timeCreated: T0, timeUpdated: T0 + 50_000 })
    const step = specStep({ sessionId: "par", id: "a1", created: T0 + 1_000, firstToken: T0 + 3_000, streamed: T0 + 20_000, completed: T0 + 21_000 })
    const read = specTool({ sessionId: "par", messageId: "a1", name: "read", created: T0 + 21_500, ran: T0 + 22_000, completed: T0 + 32_000 })
    const grep = specTool({ sessionId: "par", messageId: "a1", name: "grep", created: T0 + 24_500, ran: T0 + 25_000, completed: T0 + 38_000 })
    const ds: Dataset = {
      sessions: [s],
      steps: [step],
      tools: [read, grep],
      compactions: [],
      shells: [],
      turns: [specTurn("par", 0, T0, T0 + 40_000, { workStart: T0 + 1_000, workEnd: T0 + 38_000 })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.active.ms).toBe(40_000)
    expect(cat(ov, "tools").wallMs).toBe(16_000)
    expect(cat(ov, "tools").workMs).toBe(23_000)
    expect(cat(ov, "tools").count).toBe(2)
    expect(cat(ov, "model").wallMs).toBe(17_000)
    expect(cat(ov, "overhead").wallMs).toBe(5_000)
    expect(ov.tools.summary.median).toBe(11_500)
  })

  test("overlapping sessions merge on the wall clock and report concurrency", () => {
    const s1 = makeSession({ id: "c1", timeCreated: T0, timeUpdated: T0 + 40_000 })
    const s2 = makeSession({ id: "c2", timeCreated: T0 + 20_000, timeUpdated: T0 + 70_000 })
    const make = (sid: string, start: number, model: string) => ({
      step: specStep({ sessionId: sid, id: `${sid}-a1`, created: start + 1_000, firstToken: start + 3_000, streamed: start + 13_000, completed: start + 15_000, modelId: model }),
      turn: specTurn(sid, 0, start, start + 40_000, { workStart: start + 1_000, workEnd: start + 15_000 }),
    })
    const a = make("c1", T0, "model-a")
    const b = make("c2", T0 + 20_000, "model-b")
    const ds: Dataset = { sessions: [s1, s2], steps: [a.step, b.step], tools: [], compactions: [], shells: [], turns: [a.turn, b.turn] }
    const ov = runOver(ds, { range: { kind: "all" } })
    // [T0, T0+40s) and [T0+20s, T0+60s) overlap for 20s: 80s of session time is 60s of wall-clock time.
    expect(ov.active.ms).toBe(60_000)
    expect(ov.scope.sessions).toBe(2)
    // each session still reports its own 40s
    expect(ov.sessions.map((s) => s.activeMs).sort()).toEqual([40_000, 40_000])
    // Raw measured work (2x2s TTFT + 2x10s generation + 2x2s settlement = 28s) over 60s of wall time.
    expect(ov.active.workMs).toBe(28_000)
    expect(ov.active.concurrency).toBe(0.47)
    expect(cat(ov, "model").wallMs).toBe(20_000)
    expect(cat(ov, "model").workMs).toBe(20_000)
    expect(cat(ov, "ttft").wallMs).toBe(4_000)
    expect(cat(ov, "overhead").wallMs).toBe(36_000)
  })
})

describe("subagents and delegated work", () => {
  function subagentDataset(): Dataset {
    const parent = makeSession({ id: "p", title: "Parent", timeCreated: T0, timeUpdated: T0 + 100_000 })
    const child = makeSession({
      id: "k",
      title: "Child",
      parentId: "p",
      timeCreated: T0 + 13_000,
      timeUpdated: T0 + 55_000,
      model: JSON.stringify({ id: "model-b", providerID: "prov" }),
    })
    const parentStep = specStep({ sessionId: "p", id: "pa", created: T0 + 1_000, firstToken: T0 + 3_000, streamed: T0 + 10_000, completed: T0 + 12_000 })
    const delegate = specTool({ sessionId: "p", messageId: "pa", name: "subagent", created: T0 + 11_000, ran: T0 + 12_000, completed: T0 + 60_000, callId: "call_sub" })
    const childStep = specStep({
      sessionId: "k",
      id: "ka",
      created: T0 + 14_000,
      firstToken: T0 + 16_000,
      streamed: T0 + 30_000,
      completed: T0 + 32_000,
      modelId: "model-b",
    })
    return {
      sessions: [parent, child],
      steps: [parentStep, childStep],
      tools: [delegate],
      compactions: [],
      shells: [],
      turns: [
        specTurn("p", 0, T0, T0 + 100_000, { workStart: T0 + 1_000, workEnd: T0 + 60_000 }),
        specTurn("k", 0, T0 + 13_000, T0 + 55_000, { workStart: T0 + 14_000, workEnd: T0 + 32_000 }),
      ],
    }
  }

  test("with subagents included the delegation wait is excluded and child work is merged", () => {
    const ov = runOver(subagentDataset(), { range: { kind: "all" }, filters: { includeSubagents: true } })
    expect(ov.scope.sessions).toBe(2)
    expect(ov.scope.subagentSessions).toBe(1)
    expect(ov.active.ms).toBe(100_000)
    expect(cat(ov, "ttft").wallMs).toBe(4_000)
    expect(cat(ov, "model").wallMs).toBe(21_000)
    expect(cat(ov, "tools").wallMs).toBe(0)
    expect(ov.tools.calls).toBe(0)
    expect(ov.tools.delegated.calls).toBe(1)
    expect(ov.tools.delegated.workMs).toBe(48_000)
    expect(ov.coverage.delegatedCalls).toBe(1)
    expect(cat(ov, "overhead").wallMs).toBe(75_000)
    expect(ov.models.map((m) => m.key).sort()).toEqual(["prov/model-a", "prov/model-b"])
  })

  test("without subagents the delegation call stays visible as a tool wait", () => {
    const ov = runOver(subagentDataset(), { range: { kind: "all" }, filters: { includeSubagents: false } })
    expect(ov.scope.sessions).toBe(1)
    expect(ov.active.ms).toBe(100_000)
    expect(cat(ov, "ttft").wallMs).toBe(2_000)
    expect(cat(ov, "model").wallMs).toBe(7_000)
    expect(cat(ov, "tools").wallMs).toBe(48_000)
    expect(ov.tools.calls).toBe(1)
    expect(ov.tools.delegated.calls).toBe(0)
    expect(cat(ov, "overhead").wallMs).toBe(43_000)
    expect(ov.models.map((m) => m.key)).toEqual(["prov/model-a"])
  })

  test("record filters attribute only the selected records' spans", () => {
    const ov = runOver(subagentDataset(), { range: { kind: "all" }, filters: { models: ["prov/model-b"] } })
    expect(ov.scope.filtered).toBe(true)
    expect(ov.scope.sessions).toBe(1)
    expect(ov.sessions[0].id).toBe("k")
    // only the child step span [14_000, 32_000) counts; the rest of the 100s parent turn is not overhead
    expect(ov.active.ms).toBe(18_000)
    expect(cat(ov, "ttft").wallMs).toBe(2_000)
    expect(cat(ov, "model").wallMs).toBe(14_000)
    expect(cat(ov, "overhead").wallMs).toBe(2_000)
    expect(ov.models.map((m) => m.key)).toEqual(["prov/model-b"])
    expect(ov.ttft.coverage).toEqual({ recorded: 1, approx: 0, unavailable: 0, total: 1 })
  })

  test("agent filter with no matches yields an empty view", () => {
    const ov = runOver(subagentDataset(), { range: { kind: "all" }, filters: { agents: ["nobody"] } })
    expect(ov.active.ms).toBe(0)
    expect(ov.scope.sessions).toBe(0)
    expect(ov.coverage.steps).toBe(0)
    expect(ov.models).toHaveLength(0)
  })
})

describe("compaction, shells and failures", () => {
  test("compaction and background shell rows are attributed to their own categories", () => {
    const s = makeSession({ id: "cmp", timeCreated: T0, timeUpdated: T0 + 60_000 })
    const ds: Dataset = {
      sessions: [s],
      steps: [],
      tools: [],
      compactions: [specCompaction({ sessionId: "cmp", id: "c1", created: T0 + 5_000, completed: T0 + 9_000, status: "completed" })],
      shells: [specShell({ sessionId: "cmp", id: "sh1", created: T0 + 20_000, completed: T0 + 24_000, status: "completed" })],
      turns: [specTurn("cmp", 0, T0, T0 + 30_000, { trigger: "compaction", workStart: T0 + 5_000, workEnd: T0 + 24_000 })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.active.ms).toBe(30_000)
    expect(cat(ov, "compaction").wallMs).toBe(4_000)
    expect(cat(ov, "compaction").count).toBe(1)
    expect(ov.compaction.count).toBe(1)
    expect(cat(ov, "shell").wallMs).toBe(4_000)
    expect(ov.shell.calls).toBe(1)
    expect(cat(ov, "overhead").wallMs).toBe(22_000)
    // overhead kinds partition the unattributed remainder exactly; compaction is its own category
    expect(ov.overhead.kinds.reduce((a, k) => a + k.ms, 0)).toBe(22_000)
    const total = ov.categories.reduce((a, c) => a + c.wallMs, 0)
    expect(total).toBe(30_000)
  })

  test("failed steps wait in overhead and are surfaced in coverage and notes", () => {
    const s = makeSession({ id: "fail", timeCreated: T0, timeUpdated: T0 + 20_000 })
    const step = specStep({ sessionId: "fail", id: "a1", created: T0 + 1_000, completed: T0 + 6_000, finish: "error", errorType: "provider" })
    const ds: Dataset = {
      sessions: [s],
      steps: [step],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("fail", 0, T0, T0 + 10_000, { outcome: "error" })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.active.ms).toBe(10_000)
    expect(ov.coverage.failed).toBe(1)
    expect(ov.overhead.failedSteps).toBe(1)
    expect(ov.overhead.wallMs).toBe(10_000)
    expect(cat(ov, "model").wallMs).toBe(0)
    expect(ov.notes.some((n) => /failed/i.test(n))).toBe(true)
    expect(ov.sessions[0].errors).toBe(1)
  })
})

describe("approximate legacy timing", () => {
  test("approximated TTFT is flagged in coverage, quality and history", () => {
    const s = makeSession({ id: "old", timeCreated: T0, timeUpdated: T0 + 20_000, store: "v2+v1" })
    const step = specStep({
      sessionId: "old",
      id: "a1",
      created: T0 + 1_000,
      firstToken: null,
      firstTokenApprox: T0 + 5_000,
      streamed: null,
      completed: T0 + 15_000,
      source: "v1-legacy",
      tokens: tokens({ input: 300, output: 100, reasoning: 20 }),
    })
    const ds: Dataset = {
      sessions: [s],
      steps: [step],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("old", 0, T0, T0 + 20_000, { workStart: T0 + 1_000, workEnd: T0 + 15_000 })],
    }
    const ov = runOver(ds, { range: { kind: "all" } })
    expect(ov.ttft.quality).toBe("approx")
    expect(ov.ttft.coverage.approx).toBe(1)
    expect(ov.ttft.effective.median).toBe(4_000)
    expect(ov.generation.quality).toBe("approx")
    expect(ov.generation.genMs).toBe(10_000)
    expect(ov.generation.tokens).toBe(120)
    expect(ov.generation.speed).toBe(12)
    // TTFT [1_000,5_000), generation [5_000,15_000), nothing left inside the 20s window except trailing idle
    expect(cat(ov, "ttft").wallMs).toBe(4_000)
    expect(cat(ov, "model").wallMs).toBe(10_000)
    expect(ov.coverage.sources["v1-legacy"]).toBe(1)
    expect(ov.notes.some((n) => /approximat/i.test(n))).toBe(true)
  })
})
