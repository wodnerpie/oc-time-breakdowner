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

export interface LiveEvent {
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

export class LiveCollector {
  private stopped = false
  private touched = new Map<string, number>()
  private stats = { events: 0, stepEvents: 0, toolEvents: 0, lastEventAt: null as number | null }
  private lastPrune = 0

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

  private touch(sessionId: string, now: number) {
    this.touched.set(sessionId, now)
    if (now - this.lastPrune > 60_000) {
      this.lastPrune = now
      for (const [id, at] of this.touched) if (now - at > TOUCH_TTL_MS) this.touched.delete(id)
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
