import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ACTIVE_CAP_MS } from "../src/core/aggregate.ts"
import { buildDbLiveSnapshot, computeLiveState, pendingFirstTokens, type CollectorLiveSnapshot } from "../src/core/live.ts"
import { LiveCollector } from "../src/server/live.ts"
import { CacheStore } from "../src/server/store.ts"
import { makeSession, specCompaction, specShell, specStep, specTool, specTurn } from "./helpers.ts"

const NOW = 1_700_000_000_000

function emptyCollector(): CollectorLiveSnapshot {
  return { sessions: [], steps: [], tools: [], shells: [], compactions: [] }
}

const ALL = { range: { kind: "all" as const }, filters: { includeSubagents: true } }

describe("computeLiveState (dataset snapshot + collector events)", () => {
  test("a collector pending first-token wait is live TTFT even before any step record exists", () => {
    const start = NOW - 30_000
    const ds = {
      sessions: [makeSession({ id: "s1", timeCreated: start, timeUpdated: NOW - 5_000, agent: "build", model: JSON.stringify({ id: "model-a", providerID: "prov" }) })],
      steps: [],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("s1", 0, NOW - 5_000, NOW - 5_000, { endSource: "activity" })],
    }
    const db = buildDbLiveSnapshot(ds)
    const collector: CollectorLiveSnapshot = {
      sessions: [
        {
          sessionId: "s1",
          parentId: null,
          projectId: "p1",
          agent: "build",
          model: JSON.stringify({ id: "model-a", providerID: "prov" }),
          executing: true,
          pendingTtftAt: NOW - 3_000,
        },
      ],
      steps: [],
      tools: [],
      shells: [],
      compactions: [],
    }
    const live = computeLiveState(db, collector, ALL, NOW)
    expect(live.active).toEqual(["ttft"])
    expect(live.tail.caps.ttft).toBe(NOW - 3_000 + ACTIVE_CAP_MS)
    expect(live.tail.windowCap).toBe(NOW - 3_000 + ACTIVE_CAP_MS)
    expect(live.inFlightSteps).toBe(0)

    const filteredOut = computeLiveState(db, collector, { range: { kind: "all" }, filters: { agents: ["plan"], includeSubagents: true } }, NOW)
    expect(filteredOut.active).toEqual([])
    expect(filteredOut.tail.windowCap).toBe(NOW)

    // Once a step/first-token is observed, the pending wait is cleared and the step takes over.
    const withStep: CollectorLiveSnapshot = {
      ...collector,
      sessions: [{ ...collector.sessions[0], pendingTtftAt: null }],
      steps: [
        {
          id: "m1",
          sessionId: "s1",
          created: NOW - 3_000,
          firstToken: NOW - 500,
          streamed: null,
          completed: null,
          failed: false,
          agent: "build",
          providerId: "prov",
          modelId: "model-a",
          variant: null,
        },
      ],
    }
    const model = computeLiveState(db, withStep, ALL, NOW)
    expect(model.active).toEqual(["model"])
    expect(model.tail.caps.ttft).toBe(NOW)
    expect(model.tail.caps.model).toBe(NOW - 500 + ACTIVE_CAP_MS)
  })

  test("a running shell in the DB snapshot is live with its extension cap", () => {
    const start = NOW - 30_000
    const step = specStep({ sessionId: "s1", id: "a1", created: start + 1_000, firstToken: start + 2_000, streamed: start + 10_000, completed: start + 12_000 })
    const tool = specTool({ sessionId: "s1", messageId: "a1", id: "t1", name: "bash", created: NOW - 20_000, ran: NOW - 20_000, status: "running" })
    const ds = {
      sessions: [makeSession({ id: "s1", timeCreated: start, timeUpdated: NOW - 25_000 })],
      steps: [step],
      tools: [tool],
      compactions: [],
      shells: [],
      turns: [specTurn("s1", 0, start, null, { endSource: "open" })],
    }
    const db = buildDbLiveSnapshot(ds)
    const live = computeLiveState(db, emptyCollector(), ALL, NOW)
    expect(live.inFlightTools).toBe(1)
    expect(live.active).toEqual(["shell"])
    expect(live.tail.at).toBe(NOW)
    expect(live.tail.caps.shell).toBe(NOW - 20_000 + ACTIVE_CAP_MS)
    expect(live.tail.windowCap).toBe(NOW - 20_000 + ACTIVE_CAP_MS)
    expect(live.tail.rolling).toBe(false)

    const rolling = computeLiveState(db, emptyCollector(), { range: { kind: "last7d" }, filters: { includeSubagents: true } }, NOW)
    expect(rolling.tail.rolling).toBe(true)
    expect(rolling.tail.rangeFrom).toBeNull()
    expect(rolling.tail.rangeTo).toBeNull()
  })

  test("open items in an idle-closed turn do not extend the window (unless record filters build spans)", () => {
    const start = NOW - 30_000
    const ds = {
      sessions: [makeSession({ id: "s1", timeCreated: start, timeUpdated: NOW - 25_000 })],
      steps: [specStep({ sessionId: "s1", id: "a1", created: NOW - 20_000 })],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("s1", 0, start, NOW - 22_000, { endSource: "idle" })],
    }
    const db = buildDbLiveSnapshot(ds)
    const live = computeLiveState(db, emptyCollector(), ALL, NOW)
    expect(live.active).toEqual([])
    expect(live.tail.windowCap).toBe(NOW)
    expect(live.inFlightSteps).toBe(1)
  })

  test("collector events drive phases without any DB projection update", () => {
    const start = NOW - 30_000
    const ds = {
      sessions: [makeSession({ id: "s1", timeCreated: start, timeUpdated: start + 1_000 })],
      steps: [],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("s1", 0, start, null, { endSource: "open" })],
    }
    const db = buildDbLiveSnapshot(ds)
    const step = {
      id: "m1",
      sessionId: "s1",
      created: NOW - 1_000,
      firstToken: null as number | null,
      streamed: null as number | null,
      completed: null as number | null,
      failed: false,
      agent: "build",
      providerId: "prov",
      modelId: "model-a",
      variant: null as string | null,
    }
    const snap = (over: Partial<CollectorLiveSnapshot> = {}): CollectorLiveSnapshot => ({
      sessions: [],
      steps: [step],
      tools: [],
      shells: [],
      compactions: [],
      ...over,
    })
    const ttft = computeLiveState(db, snap(), ALL, NOW)
    expect(ttft.active).toEqual(["ttft"])
    expect(ttft.tail.caps.ttft).toBe(NOW - 1_000 + ACTIVE_CAP_MS)
    expect(ttft.inFlightSteps).toBe(1)

    step.firstToken = NOW - 500
    const model = computeLiveState(db, snap(), ALL, NOW)
    expect(model.active).toEqual(["model"])
    expect(model.tail.caps.model).toBe(NOW - 500 + ACTIVE_CAP_MS)
    expect(model.tail.caps.ttft).toBe(NOW)

    step.streamed = NOW - 100
    const settle = computeLiveState(db, snap(), ALL, NOW)
    expect(settle.active).toEqual(["overhead"])
    expect(settle.tail.windowCap).toBe(NOW - 100 + ACTIVE_CAP_MS)
    expect(settle.tail.caps.model).toBe(NOW)
    expect(settle.tail.caps.ttft).toBe(NOW)

    step.completed = NOW
    const done = computeLiveState(db, snap(), ALL, NOW)
    expect(done.active).toEqual([])
    expect(done.tail.windowCap).toBe(NOW)
    expect(done.inFlightSteps).toBe(0)
  })

  test("collector tool events add shell/tool caps only after they are observed", () => {
    const ds = {
      sessions: [makeSession({ id: "s1", timeCreated: NOW - 30_000, timeUpdated: NOW - 25_000 })],
      steps: [],
      tools: [],
      compactions: [],
      shells: [],
      turns: [specTurn("s1", 0, NOW - 30_000, null, { endSource: "open" })],
    }
    const db = buildDbLiveSnapshot(ds)
    const step = {
      id: "m1",
      sessionId: "s1",
      created: NOW - 5_000,
      firstToken: NOW - 4_000,
      streamed: (NOW - 1_000) as number | null,
      completed: (NOW - 500) as number | null,
      failed: false,
      agent: "build",
      providerId: "prov",
      modelId: "model-a",
      variant: null,
    }
    const tool = {
      key: "m1|call_1",
      sessionId: "s1",
      messageId: "m1",
      callId: "call_1",
      name: "bash",
      status: "streaming",
      created: NOW - 600,
      ran: null as number | null,
      completed: null as number | null,
    }
    const snap = (): CollectorLiveSnapshot => ({ sessions: [], steps: [step], tools: [tool], shells: [], compactions: [] })
    // While the step (now completed) no longer has live caps, a streaming bash part sits in
    // streamCaps (below model) so it still wins over nothing/overhead without stealing from model.
    const streaming = computeLiveState(db, snap(), ALL, NOW)
    expect(streaming.inFlightTools).toBe(1)
    expect(streaming.tail.caps.shell).toBe(NOW)
    expect(streaming.tail.streamCaps?.shell).toBe(NOW - 600 + ACTIVE_CAP_MS)
    expect(streaming.active).toEqual(["shell"])

    tool.ran = NOW - 200
    tool.status = "running"
    const running = computeLiveState(db, snap(), ALL, NOW)
    expect(running.active).toEqual(["shell"])
    expect(running.tail.caps.shell).toBe(NOW - 200 + ACTIVE_CAP_MS)
    expect(running.tail.glowCaps.shell).toBe(NOW - 200 + ACTIVE_CAP_MS)

    // Even while the step is still streaming (e.g. ACP shell command), the executing shell glows ahead of model.
    step.streamed = null
    step.completed = null
    const duringStep = computeLiveState(db, snap(), ALL, NOW)
    expect(duringStep.active).toEqual(["shell", "model"])
    expect(duringStep.tail.caps.shell).toBe(NOW - 200 + ACTIVE_CAP_MS)

    tool.completed = NOW
    tool.status = "completed"
    step.streamed = NOW - 1_000
    step.completed = NOW - 500
    const finished = computeLiveState(db, snap(), ALL, NOW)
    expect(finished.active).toEqual([])
    expect(finished.inFlightTools).toBe(0)
  })

  test("scope, record filters and range apply to collector and DB live items", () => {
    const start = NOW - 30_000
    const ds = {
      sessions: [
        makeSession({ id: "A", timeCreated: start, timeUpdated: NOW - 20_000, agent: "build" }),
        makeSession({ id: "B", timeCreated: start, timeUpdated: NOW - 20_000, agent: "plan" }),
      ],
      steps: [],
      tools: [
        specTool({ sessionId: "A", messageId: "ma", id: "ta", name: "shell", created: NOW - 4_000, ran: NOW - 4_000, status: "running" }),
        specTool({ sessionId: "B", messageId: "mb", id: "tb", name: "read", created: NOW - 3_000, ran: NOW - 3_000, status: "running" }),
      ],
      compactions: [],
      shells: [],
      turns: [
        specTurn("A", 0, start, null, { endSource: "open" }),
        specTurn("B", 0, start, null, { endSource: "open" }),
      ],
    }
    const db = buildDbLiveSnapshot(ds)
    const live = computeLiveState(db, emptyCollector(), ALL, NOW)
    expect(live.active).toEqual(["shell", "tools"])
    const onlyB = computeLiveState(db, emptyCollector(), { range: { kind: "session", sessionId: "B" }, filters: { includeSubagents: true } }, NOW)
    expect(onlyB.active).toEqual(["tools"])
    expect(onlyB.tail.caps.shell).toBe(NOW)
    const customPast = computeLiveState(
      db,
      emptyCollector(),
      { range: { kind: "custom", from: NOW - 100_000, to: NOW - 10_000 }, filters: { includeSubagents: true } },
      NOW,
    )
    expect(customPast.active).toEqual([])
    expect(customPast.tail.rangeFrom).toBe(NOW - 100_000)
    expect(customPast.tail.rangeTo).toBe(NOW - 10_000)
  })

  test("running background shells and compactions are live work", () => {
    const start = NOW - 30_000
    const ds = {
      sessions: [makeSession({ id: "s1", timeCreated: start, timeUpdated: NOW - 25_000 })],
      steps: [],
      tools: [],
      compactions: [specCompaction({ sessionId: "s1", id: "c1", created: NOW - 5_000, status: "running" })],
      shells: [specShell({ sessionId: "s1", id: "sh1", created: NOW - 4_000, status: "running" })],
      turns: [specTurn("s1", 0, start, NOW - 20_000, { endSource: "activity" })],
    }
    const db = buildDbLiveSnapshot(ds)
    const live = computeLiveState(db, emptyCollector(), ALL, NOW)
    expect(live.active).toEqual(["shell", "compaction"])
    expect(live.tail.caps.shell).toBe(NOW - 4_000 + ACTIVE_CAP_MS)
    expect(live.tail.caps.compaction).toBe(NOW - 5_000 + ACTIVE_CAP_MS)
  })
})

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "oc-time-breakdowner-live-"))
}

describe("LiveCollector live state tracking", () => {
  test("events update open steps, tools, shells, compactions, and clear on execution end", () => {
    const cache = new CacheStore(tmpDir())
    const collector = new LiveCollector(cache)
    const t0 = NOW - 10_000
    const sid = "ses_live"
    const base = { sessionID: sid }
    collector.handle({ id: "evt_1", type: "session.created", created: t0, data: { ...base, parentID: null, projectID: "p1", agent: "build", model: { providerID: "prov", id: "model-a" } } }, t0)
    collector.handle({ id: "evt_2", type: "session.step.started", created: t0 + 100, data: { ...base, assistantMessageID: "m1", agent: "build", model: { providerID: "prov", id: "model-a" }, started: t0 + 100 } }, t0 + 100)
    collector.handle({ id: "evt_3", type: "session.tool.input.started", created: t0 + 500, data: { ...base, assistantMessageID: "m1", id: "call_1", name: "bash" } }, t0 + 500)
    collector.handle({ id: "evt_4", type: "session.tool.called", created: t0 + 900, data: { ...base, assistantMessageID: "m1", id: "call_1" } }, t0 + 900)

    let snap = collector.liveSnapshot()
    expect(snap.sessions[0]).toMatchObject({ sessionId: sid, projectId: "p1", agent: "build" })
    expect(snap.steps[0]).toMatchObject({ id: "m1", sessionId: sid, created: t0 + 100, completed: null })
    expect(snap.tools[0]).toMatchObject({ messageId: "m1", callId: "call_1", name: "bash", status: "running", ran: t0 + 900 })

    collector.handle({ id: "evt_5", type: "session.shell.started", created: t0 + 1200, data: { ...base, shell: { id: "sh_1", status: "running", command: "sleep 10", time: { started: t0 + 1200 }, metadata: {} } } }, t0 + 1200)
    collector.handle({ id: "evt_6", type: "session.compaction.started", created: t0 + 1500, data: { ...base, reason: "auto", inputID: "c1" } }, t0 + 1500)
    snap = collector.liveSnapshot()
    expect(snap.shells[0]).toMatchObject({ shellId: "sh_1", sessionId: sid, completed: null })
    expect(snap.compactions[0]).toMatchObject({ sessionId: sid, completed: null, status: "running" })

    // Execution ends (idle): open work in that session is settled for live purposes.
    collector.handle({ id: "evt_7", type: "session.execution.succeeded", created: t0 + 2000, data: base }, t0 + 2000)
    snap = collector.liveSnapshot()
    expect(snap.steps[0].completed).toBe(t0 + 2000)
    expect(snap.tools[0].completed).toBe(t0 + 2000)
    expect(snap.shells[0].completed).toBe(t0 + 2000)
    expect(snap.compactions[0].completed).toBe(t0 + 2000)
    expect(snap.sessions[0]).toMatchObject({ executing: false, pendingTtftAt: null })
    cache.close()
  })

  test("pending first-token waits are tracked between execution start and step output", () => {
    const cache = new CacheStore(tmpDir())
    const collector = new LiveCollector(cache)
    const sid = "ses_pending"
    const base = { sessionID: sid }
    collector.handle({ id: "e1", type: "session.created", created: 1_000, data: { ...base, agent: "build", model: { providerID: "prov", id: "model-a" } } }, 1_000)
    collector.handle({ id: "e2", type: "session.execution.started", created: 2_000, data: base }, 2_000)
    expect(collector.liveSnapshot().sessions[0]).toMatchObject({ executing: true, pendingTtftAt: 2_000 })
    expect(pendingFirstTokens(collector.liveSnapshot())).toEqual([{ sessionId: sid, at: 2_000 }])

    // Step.Started is published at the first token; it clears the pending wait and starts model generation.
    collector.handle({ id: "e3", type: "session.step.started", created: 5_000, data: { ...base, assistantMessageID: "m1", agent: "build", model: { providerID: "prov", id: "model-a" }, started: 2_100 } }, 5_000)
    collector.handle({ id: "e4", type: "session.step.first-token", created: 5_000, data: { ...base, assistantMessageID: "m1" } }, 5_000)
    expect(collector.liveSnapshot().sessions[0].pendingTtftAt).toBeNull()
    expect(pendingFirstTokens(collector.liveSnapshot())).toEqual([])

    // When the step settles (after tools), the next step's first-token wait begins.
    collector.handle({ id: "e5", type: "session.step.ended", created: 9_000, data: { ...base, assistantMessageID: "m1", finish: "stop" } }, 9_000)
    expect(collector.liveSnapshot().sessions[0].pendingTtftAt).toBe(9_000)
    expect(pendingFirstTokens(collector.liveSnapshot())).toEqual([{ sessionId: sid, at: 9_000 }])

    // Execution ending clears it again.
    collector.handle({ id: "e6", type: "session.execution.succeeded", created: 9_200, data: base }, 9_200)
    expect(collector.liveSnapshot().sessions[0]).toMatchObject({ executing: false, pendingTtftAt: null })
    expect(pendingFirstTokens(collector.liveSnapshot())).toEqual([])

    // A retry scheduled after a failed step is not a dispatched step's first-token wait.
    collector.handle({ id: "e7", type: "session.execution.started", created: 10_000, data: base }, 10_000)
    collector.handle({ id: "e8", type: "session.step.failed", created: 11_000, data: { ...base, assistantMessageID: "m2", error: { type: "provider", message: "x" } } }, 11_000)
    expect(collector.liveSnapshot().sessions[0].pendingTtftAt).toBe(11_000)
    collector.handle({ id: "e9", type: "session.retry.scheduled", created: 11_100, data: { ...base, assistantMessageID: "m2", attempt: 2, at: 12_000 } }, 11_100)
    expect(collector.liveSnapshot().sessions[0].pendingTtftAt).toBeNull()
    cache.close()
  })
})
