/**
 * Pure normalization: raw rows from an OpenCode database (either the V2
 * projection tables or the legacy v1 tables) become a normalized
 * `SessionBundle` (steps, tools, compactions, shells, turns).
 *
 * Everything here is deterministic and side-effect free so it can be unit
 * tested against synthetic fixtures and against exported real rows.
 */
import {
  EMPTY_TOKENS,
  finiteOrNull,
  normalizeTokens,
  num,
  type CompactionRecord,
  type ExtractionSource,
  type SessionBundle,
  type SessionRecord,
  type ShellMessageRecord,
  type StepRecord,
  type Tokens,
  type ToolRecord,
  type TurnRecord,
} from "./types.ts"

/** A non-assistant session message, already parsed from its JSON `data`. */
export interface RawMessageRow {
  id: string
  seq: number | null
  type: string
  rowCreated: number
  rowUpdated: number
  data: Record<string, any>
}

export interface RawEmbeddedPart {
  type?: string
  id?: string
  name?: string
  state?: { status?: string } | null
  time?: { created?: number; ran?: number; completed?: number } | null
}

/** An assistant step, assembled either from `session_message` (+ parts) or legacy `message`. */
export interface RawAssistantRow {
  id: string
  seq: number | null
  rowCreated: number
  rowUpdated: number
  timeCreated: number | null
  timeFirstToken: number | null
  timeStreamed: number | null
  timeCompleted: number | null
  agent: string | null
  modelId: string | null
  providerId: string | null
  variant: string | null
  tokens: Tokens
  cost: number
  finish: string | null
  errorType: string | null
  /** Embedded parts from `assistant.content` (OpenCode 2.0–2.3, and projected 1.x sessions). */
  content?: RawEmbeddedPart[] | null
}

/** A normalized part row (from `session_part` in V2, or `part` in legacy V1). */
export interface RawPartRow {
  messageId: string
  ordinal: number
  type: string
  rowCreated: number
  rowUpdated: number
  /** Content part timestamps (`data.time.created/ran/completed`) for V2; legacy `time.start/end`. */
  created: number | null
  ran: number | null
  completed: number | null
  name: string | null
  callId: string | null
  status: string | null
}

export interface SourceSessionData {
  session: SessionRecord
  /** User, idle, synthetic, system, compaction, shell, skill, switch messages. */
  messages: RawMessageRow[]
  assistants: RawAssistantRow[]
  /** Rows from `session_part` for the session (empty when the session predates parts or is legacy). */
  parts: RawPartRow[]
  /** True when the session's assistant parts come from `session_part` rather than embedded content. */
  usesParts: boolean
  /** Marks legacy v1 rows so sources keep their provenance. */
  legacy?: boolean
}

export const TURN_BREAK_TOLERANCE_MS = 1500
/**
 * A step whose provider stream ended (`time.streamed`) should settle within
 * seconds once its tools finish. When the persisted `time.completed` lies far
 * past every observable boundary (tool ends, streamed time), OpenCode filled it
 * from a much later idle/interrupt event — common in 2.0–2.3 projections. The
 * excess is not execution time, so `completed` is clamped to the last observed
 * boundary and the step is flagged `completedStale`.
 */
export const SETTLE_EVIDENCE_GRACE_MS = 5 * 60_000
export const SUBAGENT_TOOL_NAMES = new Set(["subagent", "task"])
export const SHELL_TOOL_NAMES = new Set(["shell", "bash"])

function msgTime(data: Record<string, any>, rowCreated: number): number {
  return finiteOrNull(data?.time?.created) ?? rowCreated
}

function turnItemTime(item: { kind: "message"; row: RawMessageRow } | { kind: "step"; row: RawAssistantRow; created: number }): number {
  if (item.kind === "step") return item.created
  const row = item.row
  if (row.type === "idle") return msgTime(row.data, row.rowCreated)
  return msgTime(row.data, row.rowCreated)
}

/**
 * Build the normalized bundle of a single session.
 */
export function buildSessionBundle(source: SourceSessionData): SessionBundle {
  const warnings: string[] = []
  const { session } = source
  const sourceTag: ExtractionSource = source.legacy
    ? "v1-legacy"
    : source.usesParts
      ? "v2-parts"
      : "v2-embedded"

  // ---- Build steps and their parts -------------------------------------------------------------
  const steps: StepRecord[] = []
  const tools: ToolRecord[] = []
  const partsByMessage = new Map<string, RawPartRow[]>()
  for (const part of source.parts) {
    const list = partsByMessage.get(part.messageId)
    if (list) list.push(part)
    else partsByMessage.set(part.messageId, [part])
  }

  const sortedAssistants = [...source.assistants].sort(
    (a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.rowCreated - b.rowCreated || a.id.localeCompare(b.id),
  )

  for (const raw of sortedAssistants) {
    const created = finiteOrNull(raw.timeCreated) ?? raw.rowCreated
    if (!Number.isFinite(created)) {
      warnings.push(`assistant ${raw.id}: missing created time`)
      continue
    }
    const firstToken = finiteOrNull(raw.timeFirstToken)
    const streamed = finiteOrNull(raw.timeStreamed)
    let completed = finiteOrNull(raw.timeCompleted)
    if (completed != null && completed < created) completed = created
    let completedStale = false

    const messageParts = source.usesParts ? (partsByMessage.get(raw.id) ?? []) : []
    const embedded = !source.usesParts ? (raw.content ?? []) : []
    const toolsOfMessage: ToolRecord[] = []
    let earliestContent: number | null = null
    let hasTools = false
    let hasReasoning = false
    let hasText = false

    const considerContentTime = (t: number | null) => {
      if (t != null && t >= created && (earliestContent == null || t < earliestContent)) earliestContent = t
    }

    if (source.usesParts) {
      const sorted = [...messageParts].sort((a, b) => a.ordinal - b.ordinal)
      for (const part of sorted) {
        if (part.type === "reasoning") {
          hasReasoning = true
          considerContentTime(finiteOrNull(part.created) ?? part.rowCreated)
        } else if (part.type === "text") {
          hasText = true
        } else if (part.type === "tool") {
          hasTools = true
          const status = part.status ?? "unknown"
          const toolCreated = finiteOrNull(part.created) ?? part.rowCreated
          const toolRan = finiteOrNull(part.ran)
          let toolCompleted = finiteOrNull(part.completed)
          if (toolCompleted == null && (status === "completed" || status === "error")) {
            toolCompleted = part.rowUpdated > toolCreated ? part.rowUpdated : toolCreated
          }
          toolsOfMessage.push({
            sessionId: session.id,
            id: `${raw.id}:${part.ordinal}`,
            messageId: raw.id,
            ordinal: part.ordinal,
            name: part.name ?? "unknown",
            callId: part.callId ?? null,
            status,
            created: toolCreated,
            ran: toolRan != null && toolRan >= created ? toolRan : null,
            completed: toolCompleted != null && toolCompleted >= toolCreated ? toolCompleted : null,
            source: sourceTag,
            turn: 0,
          })
          considerContentTime(toolCreated)
        }
      }
    } else {
      let ordinal = 0
      for (const part of embedded) {
        if (!part || typeof part !== "object") continue
        if (part.type === "reasoning") {
          hasReasoning = true
          const t = finiteOrNull(part.time?.created)
          considerContentTime(t)
        } else if (part.type === "text") {
          hasText = true
        } else if (part.type === "tool") {
          hasTools = true
          const status = part.state?.status ?? "unknown"
          const toolCreated = finiteOrNull(part.time?.created)
          const toolRan = finiteOrNull(part.time?.ran)
          let toolCompleted = finiteOrNull(part.time?.completed)
          const base = toolCreated ?? created
          if (toolCompleted != null && toolCompleted < base) toolCompleted = base
          toolsOfMessage.push({
            sessionId: session.id,
            id: `${raw.id}:${ordinal}`,
            messageId: raw.id,
            ordinal,
            name: part.name ?? "unknown",
            callId: typeof part.id === "string" ? part.id : null,
            status,
            created: base,
            ran: toolRan != null && toolRan >= created ? toolRan : null,
            completed: toolCompleted,
            source: "v2-embedded",
            turn: 0,
          })
          considerContentTime(toolCreated)
        }
        ordinal++
      }
    }

    const firstTokenApprox = firstToken == null ? earliestContent : null
    const stepSource: ExtractionSource = source.legacy
      ? "v1-legacy"
      : source.usesParts
        ? "v2-parts"
        : embedded.length > 0
          ? "v2-embedded"
          : "v2-message"

    const step: StepRecord = {
      sessionId: session.id,
      id: raw.id,
      seq: raw.seq ?? 0,
      created,
      firstToken,
      firstTokenApprox,
      streamed: streamed != null && streamed >= created ? streamed : null,
      completed,
      finish: raw.finish ?? null,
      errorType: raw.errorType ?? null,
      agent: raw.agent ?? session.agent ?? "unknown",
      providerId: raw.providerId ?? "unknown",
      modelId: raw.modelId ?? "unknown",
      variant: raw.variant ?? null,
      tokens: raw.tokens ?? { ...EMPTY_TOKENS },
      cost: Number.isFinite(raw.cost) ? raw.cost : 0,
      hasTools,
      hasReasoning,
      hasText,
      source: stepSource,
      completedStale,
      turn: 0,
    }
    // Clamp a stale completion time to the last observable activity boundary.
    if (completed != null && streamed != null && streamed >= created) {
      let boundary = Math.max(streamed, firstToken ?? created, firstTokenApprox ?? created)
      for (const tool of toolsOfMessage) {
        const toolEnd = tool.completed ?? tool.ran ?? tool.created
        if (toolEnd > boundary) boundary = toolEnd
      }
      if (completed > boundary + SETTLE_EVIDENCE_GRACE_MS) {
        completed = boundary
        step.completed = boundary
        step.completedStale = true
      }
    }
    steps.push(step)
    for (const tool of toolsOfMessage) {
      tool.turn = 0
      tools.push(tool)
    }
  }

  const stepById = new Map(steps.map((s) => [s.id, s]))
  const toolsByMessage = new Map<string, ToolRecord[]>()
  for (const tool of tools) {
    const list = toolsByMessage.get(tool.messageId)
    if (list) list.push(tool)
    else toolsByMessage.set(tool.messageId, [tool])
  }

  // ---- Compactions and shells from messages ----------------------------------------------------
  const compactions: CompactionRecord[] = []
  const shells: ShellMessageRecord[] = []
  for (const row of source.messages) {
    if (row.type === "compaction") {
      const data = row.data ?? {}
      const created = msgTime(data, row.rowCreated)
      const status = typeof data.status === "string" ? data.status : "completed"
      let completed: number | null = null
      if (status === "completed" || status === "failed") {
        completed = row.rowUpdated > created ? row.rowUpdated : null
      }
      compactions.push({
        sessionId: session.id,
        id: row.id,
        created,
        completed,
        status,
        reason: typeof data.reason === "string" ? data.reason : null,
        providerId: data.model?.providerID ?? null,
        modelId: data.model?.id ?? null,
        variant: data.model?.variant ?? null,
        tokens: data.tokens ? normalizeTokens(data.tokens) : null,
        errorType: data.error?.type ?? null,
        turn: 0,
        source: source.legacy ? "v1-legacy" : "v2-message",
      })
    } else if (row.type === "shell") {
      const data = row.data ?? {}
      const created = msgTime(data, row.rowCreated)
      const completed = finiteOrNull(data.time?.completed) ?? (row.rowUpdated > created ? row.rowUpdated : null)
      shells.push({
        sessionId: session.id,
        id: row.id,
        shellId: typeof data.shellID === "string" ? data.shellID : null,
        command: typeof data.command === "string" ? data.command.slice(0, 300) : null,
        status: typeof data.status === "string" ? data.status : "unknown",
        created,
        completed: completed != null && completed >= created ? completed : null,
        exitCode: finiteOrNull(data.exit),
        background: data.metadata?.background === true,
        turn: 0,
        source: source.legacy ? "v1-legacy" : "v2-message",
      })
    }
  }

  // ---- Turns ------------------------------------------------------------------------------------
  const idleMode = source.messages.some((m) => m.type === "idle")
  type TurnItem = { kind: "message"; row: RawMessageRow; time: number } | { kind: "step"; row: RawAssistantRow; step: StepRecord; time: number }
  const items: TurnItem[] = []
  for (const row of source.messages) {
    const time = msgTime(row.data ?? {}, row.rowCreated)
    items.push({ kind: "message", row, time })
  }
  for (const raw of sortedAssistants) {
    const step = stepById.get(raw.id)
    if (!step) continue
    items.push({ kind: "step", row: raw, step, time: step.created })
  }
  items.sort((a, b) => {
    const aOrder = a.kind === "step" ? (a.row.seq ?? Number.MAX_SAFE_INTEGER) : (a.row.seq ?? Number.MAX_SAFE_INTEGER)
    const bOrder = b.kind === "step" ? (b.row.seq ?? Number.MAX_SAFE_INTEGER) : (b.row.seq ?? Number.MAX_SAFE_INTEGER)
    if (aOrder !== bOrder) return aOrder - bOrder
    return a.time - b.time
  })
  // When rows have no seq (legacy), order by time instead.
  if (!items.some((i) => (i.kind === "step" ? i.row.seq : i.row.seq) != null)) {
    items.sort((a, b) => a.time - b.time)
  }

  const turns: TurnRecord[] = []
  interface Current {
    start: number
    trigger: string
    lastActivityEnd: number | null
    workStart: number | null
    workEnd: number | null
  }
  let current: Current | null = null

  const noteWork = (c: Current, start: number | null, end: number | null) => {
    if (start != null && Number.isFinite(start) && (c.workStart == null || start < c.workStart)) c.workStart = start
    if (end != null && Number.isFinite(end) && (c.workEnd == null || end > c.workEnd)) c.workEnd = end
  }
  const noteActivityEnd = (c: Current, end: number | null) => {
    if (end != null && Number.isFinite(end) && (c.lastActivityEnd == null || end > c.lastActivityEnd)) c.lastActivityEnd = end
  }
  const startTurn = (start: number, trigger: string): Current => {
    const c: Current = { start, trigger, lastActivityEnd: null, workStart: null, workEnd: null }
    turns.push({
      sessionId: session.id,
      index: turns.length,
      start,
      end: null,
      endSource: "activity",
      outcome: null,
      trigger,
      workStart: null,
      workEnd: null,
    })
    return c
  }
  const finalizeTurn = (c: Current, turnIndex: number, end: number | null, endSource: TurnRecord["endSource"], outcome: string | null) => {
    const turn = turns[turnIndex]
    turn.start = Math.min(c.start, turn.start)
    turn.end = end != null && end >= turn.start ? end : turn.start
    turn.endSource = endSource
    turn.outcome = outcome
    turn.workStart = c.workStart
    turn.workEnd = c.workEnd
  }

  const addStepToTurn = (step: StepRecord, c: Current, turnIndex: number) => {
    step.turn = turnIndex
    const stepTools = toolsByMessage.get(step.id) ?? []
    for (const tool of stepTools) tool.turn = turnIndex
    let end = step.completed ?? step.streamed ?? step.firstToken ?? step.firstTokenApprox ?? step.created
    for (const tool of stepTools) {
      const toolEnd = tool.completed ?? tool.ran ?? tool.created
      if (toolEnd > end) end = toolEnd
    }
    noteActivityEnd(c, end)
    noteWork(c, step.created, end)
  }

  for (const item of items) {
    if (item.kind === "message") {
      const row = item.row
      if (row.type === "idle") {
        const idleTime = item.time
        if (current) {
          const idx = turns.length - 1
          finalizeTurn(current, idx, idleTime, "idle", typeof row.data?.outcome === "string" ? row.data.outcome : null)
          current = null
        }
        continue
      }
      const isTrigger =
        row.type === "user" ||
        row.type === "synthetic" ||
        row.type === "compaction" ||
        row.type === "shell" ||
        row.type === "skill"
      if (!isTrigger) continue
      const t = item.time
      if (!idleMode && current && t > (current.lastActivityEnd ?? current.start) + TURN_BREAK_TOLERANCE_MS) {
        finalizeTurn(current, turns.length - 1, current.lastActivityEnd ?? current.start, "activity", null)
        current = null
      }
      if (!current) current = startTurn(t, row.type)
      const idx = turns.length - 1
      if (row.type === "compaction") {
        const comp = compactions.find((c) => c.id === row.id)
        if (comp) {
          comp.turn = idx
          const end = comp.completed ?? comp.created
          noteActivityEnd(current, end)
          noteWork(current, comp.created, end)
        }
      } else if (row.type === "shell") {
        const shell = shells.find((s) => s.id === row.id)
        if (shell) {
          shell.turn = idx
          const end = shell.completed ?? shell.created
          noteActivityEnd(current, end)
          noteWork(current, shell.created, end)
        }
      } else {
        noteActivityEnd(current, t)
      }
    } else {
      const step = item.step
      const t = step.created
      if (!idleMode && current && t > (current.lastActivityEnd ?? current.start) + TURN_BREAK_TOLERANCE_MS) {
        finalizeTurn(current, turns.length - 1, current.lastActivityEnd ?? current.start, "activity", null)
        current = null
      }
      if (!current) current = startTurn(t, "assistant")
      addStepToTurn(step, current, turns.length - 1)
    }
  }
  if (current) {
    const c: Current = current
    const end = c.lastActivityEnd
    finalizeTurn(c, turns.length - 1, end, end != null ? "activity" : "open", null)
  }

  return {
    session,
    steps,
    tools,
    compactions,
    shells,
    turns,
    warnings,
  }
}

/** Legacy v1 row normalization helpers live in `legacy.ts` to keep this module V2-first. */
export function tokensFromV1(raw: unknown): Tokens {
  const t = normalizeTokens(raw)
  return t
}

export function normalizeTokensLoose(raw: unknown): Tokens {
  if (!raw || typeof raw !== "object") return { ...EMPTY_TOKENS }
  const r = raw as Record<string, any>
  return {
    input: num(r.input),
    output: num(r.output),
    reasoning: num(r.reasoning),
    cacheRead: num(r.cache?.read),
    cacheWrite: num(r.cache?.write),
  }
}
