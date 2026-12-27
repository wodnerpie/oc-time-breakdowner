import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { Database } from "bun:sqlite"
import { Engine } from "../src/server/engine.ts"
import { LiveCollector } from "../src/server/live.ts"
import { createHandlers, rpcDefinition, PLUGIN_VERSION } from "../src/server/rpc.ts"
import { assistantMessageData, createOpencodeDb, makeSession, type DbSessionSpec } from "./helpers.ts"

const T0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime()
const T1 = new Date(2026, 11, 21, 9, 0, 0, 0).getTime()

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "oc-time-breakdowner-test-"))
}

function rootSessionSpec(over: Partial<DbSessionSpec> = {}): DbSessionSpec {
  return {
    session: makeSession({ id: "ses_root", title: "Root task", timeCreated: T0, timeUpdated: T0 + 60_000, model: JSON.stringify({ id: "model-a", providerID: "prov" }) }),
    messages: [
      { id: "m-u1", seq: 1, type: "user", created: T0, data: { time: { created: T0 } } },
      {
        id: "m-a1",
        seq: 2,
        type: "assistant",
        created: T0 + 1_000,
        updated: T0 + 20_000,
        data: assistantMessageData({ created: T0 + 1_000, firstToken: T0 + 3_000, streamed: T0 + 13_000, completed: T0 + 20_000, tokens: { input: 500, output: 100, reasoning: 20 } }),
      },
      { id: "m-i1", seq: 3, type: "idle", created: T0 + 42_000, data: { time: { created: T0 + 42_000 }, outcome: "completed" } },
    ],
    parts: [
      {
        messageId: "m-a1",
        ordinal: 0,
        type: "tool",
        created: T0 + 12_000,
        updated: T0 + 25_000,
        data: { type: "tool", name: "shell", id: "call_1", state: { status: "completed" }, time: { created: T0 + 12_000, ran: T0 + 12_500, completed: T0 + 25_000 } },
      },
      {
        messageId: "m-a1",
        ordinal: 1,
        type: "tool",
        created: T0 + 25_500,
        updated: T0 + 30_000,
        data: { type: "tool", name: "read", id: "call_2", state: { status: "completed" }, time: { created: T0 + 25_500, ran: T0 + 26_000, completed: T0 + 30_000 } },
      },
    ],
    ...over,
  }
}

function secondSessionSpec(): DbSessionSpec {
  return {
    session: makeSession({ id: "ses_second", title: "Second task", projectId: "p2", projectName: "Project Two", directory: "/work/two", timeCreated: T1, timeUpdated: T1 + 20_000, agent: "plan" }),
    messages: [
      { id: "m2-u1", seq: 1, type: "user", created: T1, data: { time: { created: T1 } } },
      {
        id: "m2-a1",
        seq: 2,
        type: "assistant",
        created: T1 + 1_000,
        updated: T1 + 12_000,
        // No firstToken / completed yet: the live collector observed both before the projection caught up.
        data: assistantMessageData({ created: T1 + 1_000, agent: "plan" }),
      },
      { id: "m2-i1", seq: 3, type: "idle", created: T1 + 20_000, data: { time: { created: T1 + 20_000 }, outcome: "completed" } },
    ],
  }
}

function hasUndefined(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === undefined) return true
  if (value === null || typeof value !== "object") return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some((v) => hasUndefined(v, seen))
  return Object.values(value as Record<string, unknown>).some((v) => hasUndefined(v, seen))
}

describe("engine + cache + RPC over a synthetic OpenCode database", () => {
  const dir = tmpDir()
  const dbPath = path.join(dir, "opencode.db")
  const cacheDir = path.join(dir, "cache")
  createOpencodeDb(dbPath, [rootSessionSpec()], [{ id: "p1", name: "Project One" }])
  const hashBefore = createHash("sha256").update(fs.readFileSync(dbPath)).digest("hex")

  const engine = new Engine({ dbPath, cacheDir })
  const collector = new LiveCollector(engine.cache)
  const handlers = createHandlers(engine, collector)

  afterAll(() => {
    engine.close()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup problems
    }
  })

  test("RPC definition exposes the dashboard methods", () => {
    expect(rpcDefinition.id).toBe("oc-time-breakdowner")
    expect(Object.keys(rpcDefinition.methods).sort()).toEqual(["findSessions", "live", "overview", "status", "sync", "timeline"])
    expect(PLUGIN_VERSION).toBe("0.1.0")
  })

  test("first sync extracts the session and reports progress", async () => {
    const progress: Array<[number, number]> = []
    const result = await engine.ensureSynced({ force: true, onProgress: (done, total) => progress.push([done, total]) })
    expect(result.ok).toBe(true)
    expect(result.full).toBe(true)
    expect(result.extracted).toBe(1)
    expect(result.failed).toBe(0)
    expect(result.error).toBeUndefined()
    const info = engine.syncInfo()
    expect(info.fullSyncDone).toBe(true)
    expect(info.syncing).toBe(false)
    expect(info.progress.running).toBe(false)
    expect(info.progress.total).toBe(1)
    expect(info.progress.done).toBe(1)
    expect(info.sessionCount).toBe(1)
  })

  test("the OpenCode database file is never modified", () => {
    const hashAfter = createHash("sha256").update(fs.readFileSync(dbPath)).digest("hex")
    expect(hashAfter).toBe(hashBefore)
    expect(fs.existsSync(path.join(cacheDir, "cache.sqlite"))).toBe(true)
  })

  test("overview handler returns a JSON-clean payload with the expected attribution", async () => {
    const ov = await handlers.overview({ range: { kind: "all" } })
    expect(hasUndefined(ov)).toBe(false)
    expect(JSON.parse(JSON.stringify(ov))).toEqual(ov as any)
    expect(ov.tzOffsetMinutes).toBe(new Date(T0).getTimezoneOffset())
    expect(ov.active.ms).toBe(42_000)
    expect(ov.active.steps).toBe(1)
    const byKey = Object.fromEntries(ov.categories.map((c) => [c.key, c.wallMs]))
    expect(byKey).toEqual({ ttft: 2_000, model: 10_000, shell: 12_000, tools: 4_000, compaction: 0, overhead: 14_000 })
    expect(ov.ttft.effective.median).toBe(2_000)
    expect(ov.generation.speed).toBe(12)
    expect(ov.scope.sessions).toBe(1)
    expect(ov.coverage.sources["v2-parts"]).toBe(1)
    expect(ov.options.agents.map((a) => a.value)).toContain("build")
    expect(ov.options.models.map((m) => m.value)).toContain("prov/model-a")
    expect(ov.coverage.database.formats).toEqual(["v2"])
    expect(ov.tzOffsetMinutes).toBeNumber()
  })

  test("status handler reports the source, cache and live collector", async () => {
    const st = await handlers.status()
    expect(hasUndefined(st)).toBe(false)
    expect(st.ok).toBe(true)
    expect(st.pluginId).toBe("oc-time-breakdowner")
    expect(st.source.exists).toBe(true)
    expect(st.source.path).toBe(dbPath)
    expect(st.source.opencodeVersion).toBe("2.6.7")
    expect(st.source.tables).toEqual(expect.arrayContaining(["session_v2", "session_message", "session_part", "project"]))
    expect(st.sync.fullSyncDone).toBe(true)
    expect(st.sync.syncing).toBe(false)
    expect(st.counts).toMatchObject({ sessions: 1, steps: 1, tools: 2, turns: 1 })
    expect(st.live.running).toBe(true)
    expect(st.cachePath).toBe(engine.cache.cachePath)
  })

  test("timeline handler returns per-step detail for the drill-down", async () => {
    const tl = await handlers.timeline({ sessionId: "ses_root" })
    expect(hasUndefined(tl)).toBe(false)
    expect(tl.session?.title).toBe("Root task")
    expect(tl.total).toBe(1)
    expect(tl.steps).toHaveLength(1)
    const step = tl.steps[0]
    expect(step).toMatchObject({
      id: "m-a1",
      ttftMs: 2_000,
      ttftSource: "recorded",
      genMs: 10_000,
      genSource: "recorded",
      speed: 12,
      finish: "stop",
      incomplete: false,
      failed: false,
      delegated: 0,
      toolCount: 2,
      shellCount: 1,
    })
    expect(step.toolNames.sort()).toEqual(["read", "shell"])
    const missing = await handlers.timeline({ sessionId: "nope" })
    expect(missing.session).toBeNull()
    expect(missing.steps).toEqual([])
  })

  test("findSessions searches title, project, agent and id", async () => {
    const byTitle = await handlers.findSessions({ query: "root task" })
    expect(byTitle.sessions.map((s) => s.id)).toEqual(["ses_root"])
    expect(byTitle.sessions[0]).toMatchObject({ project: "Project One", agent: "build", parentId: null })
    expect((await handlers.findSessions({ query: "project one" })).sessions).toHaveLength(1)
    expect((await handlers.findSessions({ query: "ses_root" })).sessions).toHaveLength(1)
    expect((await handlers.findSessions({ query: "zzz" })).sessions).toHaveLength(0)
  })

  test("an unchanged source makes the next sync a no-op", async () => {
    const res = await engine.ensureSynced({ maxAgeMs: -1 })
    expect(res.ok).toBe(true)
    expect(res.dirtySessions).toBe(0)
    expect(res.extracted).toBe(0)
    expect(res.mode).toBe("noop")
  })

  test("live events feed the overlay and fill missing step timing on the next sync", async () => {
    // A live step that finished streaming before the database projection caught up.
    collector.handle({
      type: "session.step.first-token",
      created: T1 + 3_000,
      data: { sessionID: "ses_second", assistantMessageID: "m2-a1" },
    })
    collector.handle({
      type: "session.step.ended",
      created: T1 + 12_000,
      data: { sessionID: "ses_second", assistantMessageID: "m2-a1", finish: "stop", tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } },
    })
    expect(collector.snapshot().stepEvents).toBe(2)
    expect(collector.dirtySessionIds()).toContain("ses_second")
    expect(engine.cache.liveCounts().steps).toBe(1)

    // New session appears in the database (without firstToken, as an older projection would be).
    const db = new Database(dbPath)
    const spec = secondSessionSpec()
    db.prepare(
      `INSERT INTO session_v2 (id, parent_id, project_id, directory, title, agent, model, version, time_created, time_updated, time_archived)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(spec.session.id, spec.session.projectId, spec.session.directory, spec.session.title, spec.session.agent, spec.session.model, spec.session.version, spec.session.timeCreated, spec.session.timeUpdated)
    const insM = db.prepare("INSERT INTO session_message (id, session_id, seq, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    for (const m of spec.messages) insM.run(m.id, spec.session.id, m.seq, m.type, m.created, m.updated ?? m.created, JSON.stringify(m.data))
    db.close()

    const res = await handlers.sync({})
    expect(res.result.ok).toBe(true)
    expect(res.result.extracted).toBe(1)
    expect(res.result.liveFieldsFilled).toBeGreaterThanOrEqual(2)
    expect(res.counts.sessions).toBe(2)

    const ov = await handlers.overview({ range: { kind: "all" }, filters: {} })
    // second session: 1s..12s step, live firstToken 3s -> TTFT 2s, generation 9s, overhead (20s window - 11s) = 9s
    const second = ov.sessions.find((s) => s.id === "ses_second")
    expect(second).toBeDefined()
    expect(second!.activeMs).toBe(20_000)
    expect(second!.steps).toBe(1)
    expect(second!.ttftMedianMs).toBe(2_000)
    expect(ov.coverage.sources["events"]).toBe(1)
    expect(ov.coverage.ttftRecorded).toBe(2)

    const tl = await handlers.timeline({ sessionId: "ses_second", limit: 10 })
    expect(tl.steps[0]).toMatchObject({ id: "m2-a1", ttftMs: 2_000, genMs: 9_000, live: true })
  })

  test("filtered handlers pass through the sanitized query", async () => {
    const ov = await handlers.overview({ range: { kind: "nonsense", from: "x" }, filters: { agents: ["plan"], includeSubagents: false } })
    // unknown range falls back to all time; agent filter keeps only the second session
    expect(ov.range.kind).toBe("all")
    expect(ov.scope.sessions).toBe(1)
    expect(ov.sessions[0].id).toBe("ses_second")
    expect(ov.scope.includeSubagents).toBe(false)
    const sessionOnly = await handlers.overview({ range: { kind: "session", sessionId: "ses_root" } })
    expect(sessionOnly.scope.sessions).toBe(1)
    expect(sessionOnly.active.ms).toBe(42_000)
  })

  test("live handler reports collector-observed work immediately without a DB sync", async () => {
    const started = Date.now() - 1_500
    collector.handle({
      type: "session.step.started",
      created: started,
      data: { sessionID: "ses_root", assistantMessageID: "m-live", agent: "build", model: { providerID: "prov", id: "model-a" }, started },
    })
    const res = await handlers.live({ range: { kind: "current", sessionId: "ses_root" }, filters: {} })
    expect(hasUndefined(res)).toBe(false)
    expect(JSON.parse(JSON.stringify(res))).toEqual(res as any)
    expect(res.live.inFlightSteps).toBe(1)
    expect(res.live.active).toEqual(["ttft"])
    expect(res.live.tail.caps.ttft).toBe(started + 15 * 60_000)
    expect(res.live.tail.at).toBe(res.now)
  })

  test("resync restores a removed session and drops orphans", async () => {
    // Delete the first session from the source; force sync should remove it from the cache.
    const db = new Database(dbPath)
    db.prepare("DELETE FROM session_message WHERE session_id = ?").run("ses_root")
    db.prepare("DELETE FROM session_part WHERE session_id = ?").run("ses_root")
    db.prepare("DELETE FROM session_v2 WHERE id = ?").run("ses_root")
    db.close()
    const res = await handlers.sync({})
    expect(res.result.ok).toBe(true)
    expect(res.result.removed).toBe(1)
    expect(res.counts.sessions).toBe(1)
    const ov = await handlers.overview({ range: { kind: "all" } })
    expect(ov.sessions.map((s) => s.id)).toEqual(["ses_second"])
  })

  test("a missing database reports a helpful error instead of throwing", async () => {
    const otherDir = tmpDir()
    const eng = new Engine({ dbPath: path.join(otherDir, "missing.db"), cacheDir: path.join(otherDir, "cache") })
    const res = await eng.ensureSynced({ force: true })
    expect(res.ok).toBe(false)
    expect(res.error).toContain("OpenCode database not found")
    const h = createHandlers(eng, new LiveCollector(eng.cache))
    const st = await h.status()
    expect(st.ok).toBe(false)
    expect(st.source.exists).toBe(false)
    expect(st.sync.lastSync?.error).toContain("not found")
    expect(hasUndefined(st)).toBe(false)
    eng.close()
    fs.rmSync(otherDir, { recursive: true, force: true })
  })
})

describe("incremental in-memory dataset updates", () => {
  test("a new session picked up by an incremental sync appears without a full reload", async () => {
    const dir = tmpDir()
    const dbPath = path.join(dir, "opencode.db")
    createOpencodeDb(dbPath, [rootSessionSpec()])
    const eng = new Engine({ dbPath, cacheDir: path.join(dir, "cache") })
    const first = await eng.ensureSynced({ force: true })
    expect(first.full).toBe(true)
    expect(eng.dataset().sessions.map((s) => s.id)).toEqual(["ses_root"])

    const db = new Database(dbPath)
    const spec = secondSessionSpec()
    db.prepare(
      `INSERT INTO session_v2 (id, parent_id, project_id, directory, title, agent, model, version, time_created, time_updated, time_archived)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(spec.session.id, spec.session.projectId, spec.session.directory, spec.session.title, spec.session.agent, spec.session.model, spec.session.version, spec.session.timeCreated, spec.session.timeUpdated)
    const insM = db.prepare("INSERT INTO session_message (id, session_id, seq, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    for (const m of spec.messages) insM.run(m.id, spec.session.id, m.seq, m.type, m.created, m.updated ?? m.created, JSON.stringify(m.data))
    db.close()

    const next = await eng.ensureSynced({ maxAgeMs: 0, extraDirty: [spec.session.id] })
    expect(next.ok).toBe(true)
    expect(next.full).toBe(false)
    expect(next.extracted).toBe(1)
    expect(eng.dataset().sessions.map((s) => s.id).sort()).toEqual(["ses_root", "ses_second"])
    expect(eng.dataset().steps.some((s) => s.sessionId === "ses_second")).toBe(true)
    const ov = eng.overview({ range: { kind: "all" } })
    expect(ov.sessions.map((s) => s.id).sort()).toEqual(["ses_root", "ses_second"])
    const live = eng.liveState({ sessions: [], steps: [], tools: [], shells: [], compactions: [] }, { range: { kind: "all" } })
    expect(live.live.active).toEqual([])
    eng.close()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows can hold the SQLite handle briefly after close.
    }
  })
})
