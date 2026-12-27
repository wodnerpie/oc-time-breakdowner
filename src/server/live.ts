/**
 * Live event collector.
 *
 * OpenCode's durable session events are not retained in the local SQLite
 * `event` table (the local server projects them into `session_message` /
 * `session_part` and discards the event rows). A plugin can still observe
 * them live through the server event bus. This collector records the timing
 * fields it sees into the plugin's own cache and uses those timestamps to
 * fill gaps when the database projection lags or omits a field. It also
 * tracks which sessions were recently active so the incremental sync re-reads
 * them even if the session row itself was not touched.
 */
import type { CacheStore } from "./store.ts"
import type { Tokens } from "../core/types.ts"
import type {
  CollectorLiveSnapshot,
  LiveCollectorCompaction,
  LiveCollectorSession,
  LiveCollectorShell,
  LiveCollectorStep,
  LiveCollectorTool,
} from "../core/live.ts"

export interface LiveEvent {
  id?: string
  type?: string
  created?: number
  data?: Record<string, any>
  durable?: { aggregateID?: string; seq?: number }
}

export interface LiveStats {
  running: boolean
  events: number
  stepEvents: number
  toolEvents: number
  lastEventAt: number | null
  touchedSessions: number
}

const TOUCH_TTL_MS = 30 * 60_000
const ACTIVE_PRUNABLE_MS = 30 * 60_000

export class LiveCollector {
  private stopped = false
  private touched = new Map<string, number>()
  private stats = { events: 0, stepEvents: 0, toolEvents: 0, lastEventAt: null as number | null }
  private lastPrune = 0
  private liveSessions = new Map<string, LiveCollectorSession>()
  private liveSteps = new Map<string, LiveCollectorStep>()
  private liveTools = new Map<string, LiveCollectorTool>()
  private liveShells = new Map<string, LiveCollectorShell>()
  private liveCompactions = new Map<string, LiveCollectorCompaction>()
  private lastUpdated = new Map<string, number>()

  constructor(
    private readonly cache: CacheStore,
    private readonly onChange?: (sessionId: string) => void,
  ) {}

  stop() {
    this.stopped = true
  }

  get isStopped() {
    return this.stopped
  }

  async consume(iterable: AsyncIterable<any>): Promise<void> {
    try {
      for await (const event of iterable) {
        if (this.stopped) break
        try {
          this.handle(event as LiveEvent)
        } catch (error) {
          // A malformed or future event shape must never break the subscription.
          if (this.stats.events < 5) console.error("[oc-time-breakdowner] live event skipped", error)
        }
      }
    } catch (error) {
      if (!this.stopped) console.error("[oc-time-breakdowner] live event stream ended", error)
    }
  }

  /** Sessions touched by live events recently (passed to the incremental sync as extra dirty ids). */
  dirtySessionIds(now: number = Date.now()): string[] {
    const out: string[] = []
    for (const [id, at] of this.touched) {
      if (now - at <= TOUCH_TTL_MS) out.push(id)
      else this.touched.delete(id)
    }
    return out
  }

  snapshot(): LiveStats {
    return {
      running: !this.stopped,
      events: this.stats.events,
      stepEvents: this.stats.stepEvents,
      toolEvents: this.stats.toolEvents,
      lastEventAt: this.stats.lastEventAt,
      touchedSessions: this.touched.size,
    }
  }

  /** In-memory live work observed from events since the plugin loaded (no DB access). */
  liveSnapshot(): CollectorLiveSnapshot {
    return {
      sessions: [...this.liveSessions.values()],
      steps: [...this.liveSteps.values()],
      tools: [...this.liveTools.values()],
      shells: [...this.liveShells.values()],
      compactions: [...this.liveCompactions.values()],
    }
  }

  private touch(sessionId: string, now: number) {
    this.touched.set(sessionId, now)
    if (now - this.lastPrune > 60_000) {
      this.lastPrune = now
      for (const [id, at] of this.touched) if (now - at > TOUCH_TTL_MS) this.touched.delete(id)
      this.pruneLiveState(now)
    }
  }

  private pruneLiveState(now: number) {
    const cutoff = now - TOUCH_TTL_MS
    const openCutoff = now - Math.max(ACTIVE_PRUNABLE_MS, TOUCH_TTL_MS * 2)
    for (const [k] of this.liveSessions) {
      if ((this.lastUpdated.get(k) ?? 0) < cutoff) this.liveSessions.delete(k)
    }
    for (const [k, step] of this.liveSteps) {
      const at = this.lastUpdated.get(k) ?? 0
      if (at < (step.completed != null ? cutoff : openCutoff)) this.liveSteps.delete(k)
    }
    for (const [k, tool] of this.liveTools) {
      const at = this.lastUpdated.get(k) ?? 0
      if (at < (tool.completed != null ? cutoff : openCutoff)) this.liveTools.delete(k)
    }
    for (const [k, shell] of this.liveShells) {
      const at = this.lastUpdated.get(k) ?? 0
      if (at < (shell.completed != null ? cutoff : openCutoff)) this.liveShells.delete(k)
    }
    for (const [k, comp] of this.liveCompactions) {
      const at = this.lastUpdated.get(k) ?? 0
      if (at < (comp.completed != null ? cutoff : openCutoff)) this.liveCompactions.delete(k)
    }
  }

  private ensureLiveSession(sessionId: string): LiveCollectorSession {
    let s = this.liveSessions.get(sessionId)
    if (!s) {
      s = { sessionId, parentId: null, projectId: null, agent: null, model: null, executing: null, pendingTtftAt: null }
      this.liveSessions.set(sessionId, s)
    }
    return s
  }

  private markUpdated(key: string, now: number) {
    this.lastUpdated.set(key, now)
  }

  private touchSession(sessionId: string, now: number) {
    this.ensureLiveSession(sessionId)
    this.markUpdated(sessionId, now)
  }

  private closeSessionWork(sessionId: string, at: number, failed: boolean, now: number) {
    for (const [key, step] of this.liveSteps) {
      if (step.sessionId !== sessionId || step.completed != null) continue
      step.completed = at
      if (failed) step.failed = true
      this.markUpdated(key, now)
    }
    for (const [key, tool] of this.liveTools) {
      if (tool.sessionId !== sessionId || tool.completed != null) continue
      tool.completed = at
      tool.status = failed ? "error" : "completed"
      this.markUpdated(key, now)
    }
    for (const [key, shell] of this.liveShells) {
      if (shell.sessionId !== sessionId || shell.completed != null) continue
      shell.completed = at
      shell.status = "exited"
      this.markUpdated(key, now)
    }
    for (const [key, comp] of this.liveCompactions) {
      if (comp.sessionId !== sessionId || comp.completed != null) continue
      comp.completed = at
      comp.status = failed ? "failed" : "completed"
      this.markUpdated(key, now)
    }
  }

  /** Track live work phases from events without waiting for SQLite projection/sync. */
  private trackEvent(event: LiveEvent, type: string, data: Record<string, any>, sessionId: string, created: number | null, now: number) {
    const at = created ?? now
    const upsertStep = (messageId: string): LiveCollectorStep => {
      const key = `${sessionId}|${messageId}`
      let step = this.liveSteps.get(key)
      if (!step) {
        step = {
          id: messageId,
          sessionId,
          created: null,
          firstToken: null,
          streamed: null,
          completed: null,
          failed: false,
          agent: null,
          providerId: null,
          modelId: null,
          variant: null,
        }
        this.liveSteps.set(key, step)
      }
      this.markUpdated(key, now)
      this.markUpdated(sessionId, now)
      return step
    }
    const upsertTool = (messageId: string, callId: string): LiveCollectorTool => {
      const key = `${messageId}|${callId}`
      let tool = this.liveTools.get(key)
      if (!tool) {
        tool = { key, sessionId, messageId, callId, name: null, status: "streaming", created: null, ran: null, completed: null }
        this.liveTools.set(key, tool)
      }
      this.markUpdated(key, now)
      this.markUpdated(sessionId, now)
      return tool
    }

    switch (type) {
      case "session.created": {
        const info = this.ensureLiveSession(sessionId)
        info.deleted = false
        info.pendingTtftAt = null
        if (typeof data.parentID === "string") info.parentId = data.parentID
        if (typeof data.projectID === "string") info.projectId = data.projectID
        if (typeof data.agent === "string") info.agent = data.agent
        if (data.model && typeof data.model === "object") info.model = JSON.stringify(data.model)
        this.markUpdated(sessionId, now)
        return
      }
      case "session.deleted": {
        const info = this.ensureLiveSession(sessionId)
        info.deleted = true
        info.executing = false
        info.pendingTtftAt = null
        this.closeSessionWork(sessionId, at, false, now)
        return
      }
      case "session.moved": {
        const info = this.ensureLiveSession(sessionId)
        if (typeof data.projectID === "string") info.projectId = data.projectID
        return
      }
      case "session.model.selected": {
        const info = this.ensureLiveSession(sessionId)
        if (data.model && typeof data.model === "object") info.model = JSON.stringify(data.model)
        return
      }
      case "session.agent.selected": {
        const info = this.ensureLiveSession(sessionId)
        if (typeof data.agent === "string") info.agent = data.agent
        return
      }
      case "session.execution.started": {
        const info = this.ensureLiveSession(sessionId)
        info.executing = true
        // The step record (and its dispatch time) is not persisted until the first token arrives.
        info.pendingTtftAt = at
        this.markUpdated(sessionId, now)
        return
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        if (type === "session.execution.interrupted" && data.reason === "shutdown") return
        const info = this.ensureLiveSession(sessionId)
        info.executing = false
        info.pendingTtftAt = null
        this.markUpdated(sessionId, now)
        this.closeSessionWork(sessionId, at, type === "session.execution.failed", now)
        return
      }
      case "session.idle": {
        if (data.reason === "shutdown") return
        const info = this.ensureLiveSession(sessionId)
        info.executing = false
        info.pendingTtftAt = null
        this.closeSessionWork(sessionId, at, false, now)
        return
      }
      case "session.step.started": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        const info = this.ensureLiveSession(sessionId)
        info.executing = true
        info.pendingTtftAt = null
        this.markUpdated(sessionId, now)
        const step = upsertStep(messageId)
        const started = typeof data.started === "number" && Number.isFinite(data.started) ? data.started : at
        step.created = started
        step.firstToken = null
        step.streamed = null
        step.completed = null
        step.failed = false
        if (typeof data.agent === "string") step.agent = data.agent
        const model = data.model && typeof data.model === "object" ? data.model : null
        if (model) {
          const providerId = model.providerID ?? model.providerId
          const modelId = model.id ?? model.modelID
          if (typeof providerId === "string") step.providerId = providerId
          if (typeof modelId === "string") step.modelId = modelId
          step.variant = typeof model.variant === "string" ? model.variant : null
        }
        return
      }
      case "session.step.first-token": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        this.touchSession(sessionId, now)
        const info = this.ensureLiveSession(sessionId)
        info.pendingTtftAt = null
        const step = upsertStep(messageId)
        step.firstToken = at
        return
      }
      case "session.step.streamed": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        this.touchSession(sessionId, now)
        const step = upsertStep(messageId)
        step.streamed = at
        return
      }
      case "session.step.ended": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        const step = upsertStep(messageId)
        step.completed = at
        const finish = typeof data.finish === "string" ? data.finish : null
        if (finish === "error" || finish === "aborted") step.failed = true
        const info = this.ensureLiveSession(sessionId)
        if (info.executing !== false) {
          info.executing = true
          info.pendingTtftAt = at
        }
        return
      }
      case "session.step.failed": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        const step = upsertStep(messageId)
        step.completed = at
        step.failed = true
        const info = this.ensureLiveSession(sessionId)
        if (info.executing !== false) {
          info.executing = true
          info.pendingTtftAt = at
        }
        return
      }
      case "session.retry.scheduled": {
        // Retry backoff sits between attempts and is not first-token wait of a dispatched step.
        const info = this.ensureLiveSession(sessionId)
        info.pendingTtftAt = null
        return
      }
      case "session.tool.input.started": {
        const messageId = data.assistantMessageID
        const callId = data.id
        if (typeof messageId !== "string" || typeof callId !== "string") return
        this.touchSession(sessionId, now)
        const tool = upsertTool(messageId, callId)
        if (typeof data.name === "string") tool.name = data.name
        if (tool.created == null) tool.created = at
        if (tool.completed == null && tool.ran != null) tool.status = "running"
        return
      }
      case "session.tool.called": {
        const messageId = data.assistantMessageID
        const callId = data.id
        if (typeof messageId !== "string" || typeof callId !== "string") return
        this.touchSession(sessionId, now)
        const tool = upsertTool(messageId, callId)
        if (tool.created == null) tool.created = at
        tool.ran = at
        tool.status = "running"
        return
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const messageId = data.assistantMessageID
        const callId = data.id
        if (typeof messageId !== "string" || typeof callId !== "string") return
        const key = `${messageId}|${callId}`
        let tool = this.liveTools.get(key)
        if (!tool) {
          tool = { key, sessionId, messageId, callId, name: null, status: "streaming", created: null, ran: null, completed: null }
          this.liveTools.set(key, tool)
        }
        tool.completed = at
        tool.status = type === "session.tool.failed" ? "error" : "completed"
        this.markUpdated(key, now)
        this.markUpdated(sessionId, now)
        return
      }
      case "session.shell.started":
      case "session.shell.ended": {
        const shell = data.shell && typeof data.shell === "object" ? data.shell : null
        const shellId = typeof shell?.id === "string" ? shell.id : null
        if (!shellId) return
        const key = `${sessionId}|${shellId}`
        let entry = this.liveShells.get(key)
        if (!entry) {
          const started = typeof shell?.time?.started === "number" && Number.isFinite(shell.time.started) ? shell.time.started : at
          entry = { shellId, sessionId, created: started, completed: null, status: "running" }
          this.liveShells.set(key, entry)
        }
        if (type === "session.shell.ended" || (typeof shell?.time?.completed === "number" && Number.isFinite(shell.time.completed))) {
          entry.completed = typeof shell?.time?.completed === "number" && Number.isFinite(shell.time.completed) ? shell.time.completed : at
          entry.status = typeof shell?.status === "string" ? shell.status : "exited"
        } else {
          entry.status = typeof shell?.status === "string" ? shell.status : "running"
        }
        this.markUpdated(key, now)
        this.markUpdated(sessionId, now)
        return
      }
      case "session.compaction.started": {
        const id = typeof data.inputID === "string" ? data.inputID : typeof event.id === "string" ? event.id : `${at}`
        const key = `${sessionId}|${id}`
        const info = this.ensureLiveSession(sessionId)
        info.pendingTtftAt = null
        if (!this.liveCompactions.has(key)) {
          this.liveCompactions.set(key, {
            key,
            sessionId,
            created: at,
            completed: null,
            status: "running",
            providerId: null,
            modelId: null,
            variant: null,
          })
        }
        this.markUpdated(key, now)
        this.markUpdated(sessionId, now)
        return
      }
      case "session.compaction.ended":
      case "session.compaction.failed": {
        let target: LiveCollectorCompaction | null = null
        for (const c of this.liveCompactions.values()) {
          if (c.sessionId !== sessionId || c.completed != null) continue
          if (!target || c.created > target.created) target = c
        }
        if (target) {
          target.completed = at
          target.status = type === "session.compaction.failed" ? "failed" : "completed"
          const model = data.model && typeof data.model === "object" ? data.model : null
          if (model) {
            if (typeof (model.providerID ?? model.providerId) === "string") target.providerId = model.providerID ?? model.providerId
            if (typeof (model.id ?? model.modelID) === "string") target.modelId = model.id ?? model.modelID
            target.variant = typeof model.variant === "string" ? model.variant : null
          }
          this.markUpdated(target.key, now)
        }
        const info = this.ensureLiveSession(sessionId)
        if (info.executing === true) info.pendingTtftAt = at
        else info.pendingTtftAt = null
        return
      }
      default:
        return
    }
  }

  handle(event: LiveEvent, now: number = Date.now()) {
    const type = event?.type
    if (!type || typeof type !== "string") return
    const data = event.data ?? {}
    const sessionId = typeof data.sessionID === "string" ? data.sessionID : event.durable?.aggregateID
    const created = typeof event.created === "number" && Number.isFinite(event.created) ? event.created : null
    this.stats.events++
    this.stats.lastEventAt = now
    if (typeof sessionId === "string" && sessionId.startsWith("ses_")) {
      this.touch(sessionId, now)
      this.trackEvent(event, type, data, sessionId, created, now)
      this.onChange?.(sessionId)
    }
    if (!sessionId || created == null) return

    switch (type) {
      case "session.step.started": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        const started = typeof data.started === "number" && Number.isFinite(data.started) ? data.started : created
        this.cache.recordLiveStep({ messageId, sessionId, created: started, firstToken: null, streamed: null, completed: null, finish: null, tokens: null }, now)
        this.stats.stepEvents++
        return
      }
      case "session.step.first-token": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        this.cache.recordLiveStep({ messageId, sessionId, created: null, firstToken: created, streamed: null, completed: null, finish: null, tokens: null }, now)
        this.stats.stepEvents++
        return
      }
      case "session.step.streamed": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        this.cache.recordLiveStep({ messageId, sessionId, created: null, firstToken: null, streamed: created, completed: null, finish: null, tokens: null }, now)
        this.stats.stepEvents++
        return
      }
      case "session.step.ended":
      case "session.step.failed": {
        const messageId = data.assistantMessageID
        if (typeof messageId !== "string") return
        const tokens = data.tokens ? normalizeLiveTokens(data.tokens) : null
        this.cache.recordLiveStep(
          {
            messageId,
            sessionId,
            created: null,
            firstToken: null,
            streamed: null,
            completed: created,
            finish: typeof data.finish === "string" ? data.finish : type === "session.step.failed" ? "error" : null,
            tokens,
          },
          now,
        )
        this.stats.stepEvents++
        return
      }
      case "session.tool.input.started": {
        const messageId = data.assistantMessageID
        const callId = data.id
        if (typeof messageId !== "string" || typeof callId !== "string") return
        this.cache.recordLiveTool({ id: `${messageId}|${callId}`, sessionId, messageId, created, ran: null, completed: null, status: "streaming" }, now)
        this.stats.toolEvents++
        return
      }
      case "session.tool.called": {
        const messageId = data.assistantMessageID
        const callId = data.id
        if (typeof messageId !== "string" || typeof callId !== "string") return
        this.cache.recordLiveTool({ id: `${messageId}|${callId}`, sessionId, messageId, created: null, ran: created, completed: null, status: "running" }, now)
        this.stats.toolEvents++
        return
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const messageId = data.assistantMessageID
        const callId = data.id
        if (typeof messageId !== "string" || typeof callId !== "string") return
        this.cache.recordLiveTool(
          { id: `${messageId}|${callId}`, sessionId, messageId, created: null, ran: null, completed: created, status: type === "session.tool.success" ? "completed" : "error" },
          now,
        )
        this.stats.toolEvents++
        return
      }
      default:
        return
    }
  }
}

function normalizeLiveTokens(raw: any): Tokens | null {
  if (!raw || typeof raw !== "object") return null
  return {
    input: Number(raw.input) || 0,
    output: Number(raw.output) || 0,
    reasoning: Number(raw.reasoning) || 0,
    cacheRead: Number(raw.cache?.read) || 0,
    cacheWrite: Number(raw.cache?.write) || 0,
  }
}
