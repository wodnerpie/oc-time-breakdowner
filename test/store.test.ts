import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { createStore } = require("../gui/store.js") as { createStore: (env: any, ctx: any) => any }

interface TimerHandle {
  seconds: number
  callback: () => void
  cancelled: boolean
}

const realTask = (globalThis as any).task
const timers: TimerHandle[] = []
;(globalThis as any).task = {
  delay(seconds: number, callback: () => void) {
    const handle: TimerHandle = { seconds, callback, cancelled: false }
    timers.push(handle)
    return handle
  },
  cancel(handle: TimerHandle | null | undefined) {
    if (handle) handle.cancelled = true
  },
  defer(callback: () => void) {
    callback()
    return {}
  },
  spawn(callback: () => void) {
    callback()
    return {}
  },
  wait() {
    return Promise.resolve(0)
  },
}

afterAll(() => {
  ;(globalThis as any).task = realTask
})

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

interface PendingOverview {
  method: string
  input: any
  resolve: (value: any) => void
}

function overviewData(label: string, live = true) {
  const now = Date.now()
  return {
    now,
    tzOffsetMinutes: 0,
    range: { kind: "current", label, from: null, to: null },
    scope: { sessions: 1 },
    coverage: { database: { sessions: 1 } },
    options: {},
    active: { ms: 10_000 },
    categories: [{ key: "shell", wallMs: 5_000, share: 0.5 }],
    shell: { wallMs: 5_000, share: 0.5 },
    live: {
      inFlightSteps: 1,
      inFlightTools: 1,
      active: ["shell"],
      tail: {
        at: now,
        windowCap: live ? now + 5_000 : now,
        caps: { ttft: now, model: now, shell: live ? now + 5_000 : now, tools: now, compaction: now },
        glowCaps: { ttft: now, model: now, shell: live ? now + 5_000 : now, tools: now, compaction: now },
        rolling: false,
        rangeFrom: null,
        rangeTo: null,
      },
    },
  }
}

function setup(prefsOverride: Record<string, any> = {}) {
  let routed: any = { id: "ses_a", directory: "E:/a" };
  let panelSession = ""
  let visible = true
  const pending: PendingOverview[] = []
  const pendingLive: PendingOverview[] = []
  const calls: Array<{ method: string; input: any }> = []
  const prefs = { rangeKind: "current", tab: "overview", includeSubagents: true, ...prefsOverride }
  let saved = { ...prefs }

  const env = {
    Server: {
      IsLive: () => true,
      RpcAsync: (_id: string, method: string, input: any) => {
        calls.push({ method, input })
        if (method === "status") {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: {
              output: {
                ok: true,
                version: "0.1.0",
                sync: { fullSyncDone: true, syncing: false, progress: { running: false } },
                source: { exists: true },
                live: {},
              },
            },
          })
        }
        if (method === "overview") {
          return new Promise((resolve) => pending.push({ method, input, resolve }))
        }
        if (method === "live") {
          return new Promise((resolve) => pendingLive.push({ method, input, resolve }))
        }
        return Promise.resolve({ ok: true, status: 200, json: { output: {} } })
      },
    },
    Sessions: { Routed: () => routed, RoutedChanged: { Connect() {} } },
    Store: {
      Value: () => ({
        Get: () => saved,
        Set: (value: any) => {
          saved = value
        },
      }),
    },
    Toast: { Info() {}, Success() {}, Error() {} },
    dialogShowing: () => visible,
    panelSessionId: () => panelSession,
    setCustomEditors() {},
    editors: { search: null },
    closeDialog() {},
  }
  const ctx = {
    CreateSignal: () => {
      let version = 0
      return { Fire: () => void version++, Version: () => version, Connect() {}, Once() {}, Wait() {} }
    },
  }
  const store = createStore(env, ctx)
  return {
    store,
    pending,
    pendingLive,
    calls,
    setRouted(next: any) {
      routed = next
    },
    setPanelSession(id: string) {
      panelSession = id
    },
    setVisible(v: boolean) {
      visible = v
    },
  }
}

describe("store session switching", () => {
  beforeEach(() => {
    timers.length = 0
  })

  test("switching the routed session clears the old overview and shows loading until the new one arrives", async () => {
    const h = setup()
    h.store.onShown()
    await flush()
    expect(h.pending).toHaveLength(1)
    expect(h.pending[0].input.range).toEqual({ kind: "current", sessionId: "ses_a" })
    expect(h.store.state.phase).toBe("loading")
    expect(h.store.state.overview).toBeNull()

    h.pending[0].resolve({ ok: true, status: 200, json: { output: overviewData("Session A") } })
    await flush()
    expect(h.store.state.phase).toBe("ready")
    expect(h.store.state.overview.range.label).toBe("Session A")
    expect(h.store.overviewMatchesScope()).toBe(true)

    // Even before the change handler runs, the rendered scope no longer matches the snapshot.
    h.setRouted({ id: "ses_b", directory: "E:/b" })
    expect(h.store.overviewMatchesScope()).toBe(false)

    h.store.onRoutedChanged()
    // Immediately — while the new RPC is in flight — the old session must be gone.
    expect(h.store.state.overview).toBeNull()
    expect(h.store.state.overviewKey).toBe("")
    expect(h.store.state.phase).toBe("loading")
    expect(h.store.state.loading).toBe(true)
    expect(h.store.overviewMatchesScope()).toBe(false)

    expect(h.pending).toHaveLength(2)
    expect(h.pending[1].input.range).toEqual({ kind: "current", sessionId: "ses_b" })
    h.pending[1].resolve({ ok: true, status: 200, json: { output: overviewData("Session B") } })
    await flush()
    expect(h.store.state.phase).toBe("ready")
    expect(h.store.state.overview.range.label).toBe("Session B")
    expect(h.store.overviewMatchesScope()).toBe(true)
  })

  test("opening on a different session while an older load is still in flight starts a fresh load", async () => {
    const h = setup()
    h.store.onShown()
    await flush()
    expect(h.pending).toHaveLength(1)
    expect(h.pending[0].input.range.sessionId).toBe("ses_a")

    h.setVisible(false)
    h.setRouted({ id: "ses_b", directory: "E:/b" })
    h.store.onRoutedChanged() // ignored while hidden
    h.setVisible(true)
    h.store.onShown()
    await flush()
    expect(h.pending).toHaveLength(2)
    expect(h.pending[1].input.range.sessionId).toBe("ses_b")

    // The old response arrives after the superseding load started: it must be ignored.
    h.pending[0].resolve({ ok: true, status: 200, json: { output: overviewData("Session A") } })
    await flush()
    expect(h.store.state.overview).toBeNull()
    expect(h.store.state.phase).toBe("loading")
    h.pending[1].resolve({ ok: true, status: 200, json: { output: overviewData("Session B") } })
    await flush()
    expect(h.store.state.phase).toBe("ready")
    expect(h.store.state.overview.range.label).toBe("Session B")
  })

  test("stale responses from a superseded session are ignored", async () => {
    const h = setup()
    h.store.onShown()
    await flush()
    h.pending[0].resolve({ ok: true, status: 200, json: { output: overviewData("Session A") } })
    await flush()

    h.setRouted({ id: "ses_b", directory: "E:/b" })
    h.store.onRoutedChanged()
    h.setRouted({ id: "ses_c", directory: "E:/c" })
    h.store.onRoutedChanged()
    expect(h.pending).toHaveLength(3)
    expect(h.pending[1].input.range.sessionId).toBe("ses_b")
    expect(h.pending[2].input.range.sessionId).toBe("ses_c")

    // Resolve C first, then the slower B response: C must stay on screen.
    h.pending[2].resolve({ ok: true, status: 200, json: { output: overviewData("Session C") } })
    await flush()
    expect(h.store.state.overview.range.label).toBe("Session C")
    h.pending[1].resolve({ ok: true, status: 200, json: { output: overviewData("Session B") } })
    await flush()
    expect(h.store.state.overview.range.label).toBe("Session C")
  })

  test("the side panel drops its previous session's breakdown when it follows a session switch", async () => {
    const h = setup()
    h.setVisible(false)
    h.setRouted({ id: "ses_a", directory: "E:/a" })
    h.store.notePanel({ sessionId: "ses_a", directory: "E:/a", active: true, width: 640 })
    await flush()
    expect(h.pending).toHaveLength(1)
    h.pending[0].resolve({ ok: true, status: 200, json: { output: overviewData("Session A") } })
    await flush()
    expect(h.store.state.phase).toBe("ready")

    h.setRouted({ id: "ses_b", directory: "E:/b" })
    h.store.notePanel({ sessionId: "ses_b", directory: "E:/b", active: true, width: 640 })
    expect(h.store.state.overview).toBeNull()
    expect(h.store.state.phase).toBe("loading")
    await flush()
    expect(h.pending).toHaveLength(2)
    expect(h.pending[1].input.range).toEqual({ kind: "current", sessionId: "ses_b" })
    h.pending[1].resolve({ ok: true, status: 200, json: { output: overviewData("Session B") } })
    await flush()
    expect(h.store.state.overview.range.label).toBe("Session B")
  })

  test("a live overview schedules the real-time ticker and hiding the panel stops it", async () => {
    const h = setup()
    h.setVisible(false)
    h.store.notePanel({ sessionId: "ses_a", directory: "E:/a", active: true, width: 640 })
    await flush()
    h.pending[0].resolve({ ok: true, status: 200, json: { output: overviewData("Session A", true) } })
    await flush()
    const tick = timers.find((t) => t.seconds === h.store.CONFIG.liveTickSec && !t.cancelled)
    expect(tick).toBeTruthy()

    h.store.panelClosed()
    expect(timers.every((t) => t.seconds !== h.store.CONFIG.liveTickSec || t.cancelled)).toBe(true)
  })

  test("live events patch the live tail immediately and fold accumulated time before re-anchoring", async () => {
    const h = setup()
    h.store.onShown()
    await flush()
    h.pending[0].resolve({ ok: true, status: 200, json: { output: overviewData("Session A", true) } })
    await flush()
    const initialNow = h.store.state.overview.now
    const initialMs = h.store.state.overview.active.ms

    // A milestone event schedules the lightweight live refresh (not a full history refresh).
    h.store.onLiveEvent({ type: "session.tool.called" })
    expect(h.pendingLive).toHaveLength(0)
    const liveTimer = timers.find((t) => t.seconds === h.store.CONFIG.liveDebounceSec && !t.cancelled)
    expect(liveTimer).toBeTruthy()
    liveTimer!.callback()
    await flush()
    expect(h.pendingLive).toHaveLength(1)
    expect(h.pendingLive[0].input.range).toEqual({ kind: "current", sessionId: "ses_a" })

    const serverNow = initialNow + 1_200
    h.pendingLive[0].resolve({
      ok: true,
      status: 200,
      json: {
        output: {
          now: serverNow,
          live: {
            inFlightSteps: 1,
            inFlightTools: 1,
            active: ["shell"],
            tail: {
              at: serverNow,
              windowCap: serverNow + 4_000,
              caps: { ttft: serverNow, model: serverNow, shell: serverNow + 4_000, tools: serverNow, compaction: serverNow },
              glowCaps: { ttft: serverNow, model: serverNow, shell: serverNow + 4_000, tools: serverNow, compaction: serverNow },
              rolling: false,
              rangeFrom: null,
              rangeTo: null,
            },
          },
        },
      },
    })
    await flush()
    // The previous tail was folded into the base totals before the new live tail was attached.
    expect(h.store.state.overview.now).toBe(serverNow)
    expect(h.store.state.overview.active.ms).toBe(initialMs + 1_200)
    expect(h.store.state.overview.live.tail.at).toBe(serverNow)
    expect(h.store.state.overview.live.active).toEqual(["shell"])
  })

  test("history-changing events schedule a debounced full overview refresh", async () => {
    const h = setup()
    h.store.onShown()
    await flush()
    h.pending[0].resolve({ ok: true, status: 200, json: { output: overviewData("Session A", false) } })
    await flush()

    h.store.onLiveEvent({ type: "session.step.ended" })
    const historyTimer = timers.find((t) => t.seconds === h.store.CONFIG.historyRefreshSec && !t.cancelled)
    expect(historyTimer).toBeTruthy()
    historyTimer!.callback()
    await flush()
    expect(h.pending).toHaveLength(2)
    expect(h.pending[1].input.range).toEqual({ kind: "current", sessionId: "ses_a" })
  })
})
