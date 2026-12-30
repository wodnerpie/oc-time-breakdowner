/**
 * Lightweight live state for real-time UI updates.
 *
 * The full overview aggregation has to replay every persisted record, which is too
 * expensive to run on every event for large histories. The live collector observes
 * session events as they happen, so the current open work can be derived from the
 * last synced dataset snapshot plus those in-memory events in a few milliseconds.
 * The result uses the same `live` shape as `aggregate()` (active categories + tail
 * caps) with identical scope, filter, range and attribution rules.
 */
import {
  ACTIVE_CAP_MS,
  LIVE_CATEGORY_ORDER,
  baseModelKey,
  effortKey,
  parseSessionModel,
  resolveRange,
  type Dataset,
  type LiveActiveCategory,
  type LiveCategory,
  type LiveTail,
  type OverviewResult,
  type PendingFirstToken,
  type QuerySpec,
} from "./aggregate.ts"
import { SHELL_TOOL_NAMES, SUBAGENT_TOOL_NAMES } from "./extract.ts"
import type { CompactionRecord, SessionRecord, ShellMessageRecord, StepRecord, ToolRecord, TurnRecord } from "./types.ts"

function isFailedStepType(finish: string | null, errorType: string | null): boolean {
  if (errorType) return true
  return finish === "error" || finish === "aborted"
}

export interface LiveCollectorSession {
  sessionId: string
  parentId: string | null
  projectId: string | null
  agent: string | null
  model: string | null
  deleted?: boolean
  /** False once the execution ended; null/undefined when unknown. */
  executing?: boolean | null
  /** When the wait for the next step's first token began, if one is pending. */
  pendingTtftAt?: number | null
}

export interface LiveCollectorStep {
  id: string
  sessionId: string
  created: number | null
  firstToken: number | null
  streamed: number | null
  completed: number | null
  failed: boolean
  agent: string | null
  providerId: string | null
  modelId: string | null
  variant: string | null
}

export interface LiveCollectorTool {
  key: string
  sessionId: string
  messageId: string
  callId: string
  name: string | null
  status: string
  created: number | null
  ran: number | null
  completed: number | null
}

export interface LiveCollectorShell {
  shellId: string
  sessionId: string
  created: number
  completed: number | null
  status: string
}

export interface LiveCollectorCompaction {
  key: string
  sessionId: string
  created: number
  completed: number | null
  status: string
  providerId: string | null
  modelId: string | null
  variant: string | null
}

export interface CollectorLiveSnapshot {
  sessions: LiveCollectorSession[]
  steps: LiveCollectorStep[]
  tools: LiveCollectorTool[]
  shells: LiveCollectorShell[]
  compactions: LiveCollectorCompaction[]
}

/** Sessions currently waiting for the next step's first token (no step record exists yet). */
export function pendingFirstTokens(collector: CollectorLiveSnapshot): PendingFirstToken[] {
  const busy = new Set<string>()
  for (const s of collector.steps) if (s.completed == null) busy.add(s.sessionId)
  for (const t of collector.tools) {
    if (t.completed == null && (t.status === "running" || t.status === "streaming")) busy.add(t.sessionId)
  }
  for (const sh of collector.shells) if (sh.completed == null) busy.add(sh.sessionId)
  for (const c of collector.compactions) if (c.completed == null) busy.add(c.sessionId)
  const out: PendingFirstToken[] = []
  for (const s of collector.sessions) {
    if (s.deleted) continue
    if (s.pendingTtftAt == null || s.executing === false) continue
    if (busy.has(s.sessionId)) continue
    out.push({ sessionId: s.sessionId, at: s.pendingTtftAt })
  }
  return out
}

/** Pre-indexed open records from the persisted dataset snapshot (rebuilt when the dataset reloads). */
export interface DbLiveSnapshot {
  sessions: SessionRecord[]
  openSteps: StepRecord[]
  openTools: ToolRecord[]
  openShells: ShellMessageRecord[]
  openCompactions: CompactionRecord[]
  /** Steps referenced by open records (open steps + parent steps of open tools), keyed `sessionId|id`. */
  stepsMeta: Map<string, StepRecord>
  /** Turns keyed `sessionId#index` (to ignore dangling open records in idle-closed turns). */
  turns: Map<string, TurnRecord>
}

export function buildDbLiveSnapshot(dataset: Dataset): DbLiveSnapshot {
  const openSteps: StepRecord[] = []
  const openTools: ToolRecord[] = []
  const openShells: ShellMessageRecord[] = []
  const openCompactions: CompactionRecord[] = []
  for (const step of dataset.steps) if (step.completed == null) openSteps.push(step)
  const neededStepKeys = new Set<string>()
  for (const step of openSteps) neededStepKeys.add(`${step.sessionId}|${step.id}`)
  for (const tool of dataset.tools) {
    if (tool.completed == null && (tool.status === "running" || tool.status === "streaming")) {
      openTools.push(tool)
      neededStepKeys.add(`${tool.sessionId}|${tool.messageId}`)
    }
  }
  for (const shell of dataset.shells) {
    if (shell.completed == null && shell.status === "running") openShells.push(shell)
  }
  for (const comp of dataset.compactions) {
    if (comp.completed == null && comp.status === "running") openCompactions.push(comp)
  }
  const stepsMeta = new Map<string, StepRecord>()
  for (const step of dataset.steps) {
    const key = `${step.sessionId}|${step.id}`
    if (neededStepKeys.has(key)) stepsMeta.set(key, step)
  }
  const turns = new Map<string, TurnRecord>()
  for (const turn of dataset.turns) turns.set(`${turn.sessionId}#${turn.index}`, turn)
  return {
    sessions: dataset.sessions,
    openSteps,
    openTools,
    openShells,
    openCompactions,
    stepsMeta,
    turns,
  }
}

interface SessionView {
  id: string
  parentId: string | null
  projectId: string | null
  agent: string | null
  model: string | null
}

function descendantClosure(sessions: readonly SessionView[], roots: readonly string[], includeSubagents: boolean): Set<string> {
  const exists = new Set(sessions.map((s) => s.id))
  const out = new Set<string>(roots.filter((id) => exists.has(id)))
  if (!includeSubagents) return out
  let changed = true
  while (changed) {
    changed = false
    for (const s of sessions) {
      if (s.parentId && out.has(s.parentId) && !out.has(s.id)) {
        out.add(s.id)
        changed = true
      }
    }
  }
  return out
}

function inRange(start: number, from: number | null, to: number | null): boolean {
  if (from != null && start < from) return false
  if (to != null && start >= to) return false
  return true
}

export function computeLiveState(
  db: DbLiveSnapshot,
  collector: CollectorLiveSnapshot,
  query: QuerySpec,
  now: number,
): OverviewResult["live"] {
  const filtersRaw = query.filters ?? {}
  const filters = {
    models: filtersRaw.models ?? [],
    providers: filtersRaw.providers ?? [],
    efforts: filtersRaw.efforts ?? [],
    projects: filtersRaw.projects ?? [],
    agents: filtersRaw.agents ?? [],
    includeSubagents: filtersRaw.includeSubagents !== false,
  }
  const range = resolveRange(query.range ?? { kind: "all" }, now, null)
  const rolling = range.kind === "last24h" || range.kind === "last7d" || range.kind === "last30d"
  const rangeFrom = range.from
  const rangeTo = range.to

  // ---- Sessions, scope and filters --------------------------------------------------------------
  const deleted = new Set<string>()
  const sessionMap = new Map<string, SessionView>()
  for (const s of db.sessions) {
    sessionMap.set(s.id, { id: s.id, parentId: s.parentId, projectId: s.projectId, agent: s.agent, model: s.model })
  }
  for (const s of collector.sessions) {
    if (s.deleted) {
      deleted.add(s.sessionId)
      sessionMap.delete(s.sessionId)
      continue
    }
    const existing = sessionMap.get(s.sessionId)
    if (existing) {
      if (s.parentId != null) existing.parentId = s.parentId
      if (s.projectId != null) existing.projectId = s.projectId
      if (s.agent != null) existing.agent = s.agent
      if (s.model != null) existing.model = s.model
    } else {
      sessionMap.set(s.sessionId, {
        id: s.sessionId,
        parentId: s.parentId,
        projectId: s.projectId,
        agent: s.agent,
        model: s.model,
      })
    }
  }
  const sessions = [...sessionMap.values()]
  let scopeIds: Set<string>
  if (range.selectedSessionIds) {
    scopeIds = descendantClosure(sessions, range.selectedSessionIds, filters.includeSubagents)
  } else {
    scopeIds = new Set()
    for (const s of sessions) if (filters.includeSubagents || !s.parentId) scopeIds.add(s.id)
  }
  if (filters.projects.length > 0) {
    const allowed = new Set(filters.projects)
    for (const id of [...scopeIds]) {
      const s = sessionMap.get(id)
      if (!s || !s.projectId || !allowed.has(s.projectId)) scopeIds.delete(id)
    }
  }

  const recordFiltersActive =
    filters.models.length > 0 || filters.providers.length > 0 || filters.efforts.length > 0 || filters.agents.length > 0
  const modelFilter = new Set(filters.models)
  const providerFilter = new Set(filters.providers)
  const effortFilter = new Set(filters.efforts)
  const agentFilter = new Set(filters.agents)
  const recordAllowed = (agent: string, providerId: string, modelId: string, variant: string | null): boolean => {
    if (!recordFiltersActive) return true
    if (modelFilter.size > 0 && !modelFilter.has(baseModelKey(providerId, modelId))) return false
    if (providerFilter.size > 0 && !providerFilter.has(providerId)) return false
    if (effortFilter.size > 0 && !effortFilter.has(effortKey(variant))) return false
    if (agentFilter.size > 0 && !agentFilter.has(agent)) return false
    return true
  }
  const sessionRecordInfo = (session: SessionView | undefined) => {
    const parsed = session ? parseSessionModel(session as unknown as SessionRecord) : null
    return {
      agent: session?.agent ?? "unknown",
      providerId: parsed?.providerId ?? "unknown",
      modelId: parsed?.modelId ?? "unknown",
      variant: parsed?.variant ?? null,
    }
  }

  // ---- Open item accumulation -------------------------------------------------------------------
  const caps: Record<LiveCategory, number> = { ttft: now, model: now, shell: now, tools: now, compaction: now }
  const streamCaps = { shell: now, tools: now }
  const glowCaps: Record<LiveCategory, number> = { ttft: now, model: now, shell: now, tools: now, compaction: now }
  let windowCap = now
  const noteCap = (category: LiveCategory, cap: number) => {
    if (cap > caps[category]) caps[category] = cap
  }
  const noteStreamCap = (category: "shell" | "tools", cap: number) => {
    if (cap > streamCaps[category]) streamCaps[category] = cap
  }
  const noteGlow = (category: LiveCategory, cap: number) => {
    if (cap > glowCaps[category]) glowCaps[category] = cap
  }
  const noteWindow = (cap: number) => {
    if (cap > windowCap) windowCap = cap
  }
  const openCap = (base: number) => (now - base <= ACTIVE_CAP_MS ? base + ACTIVE_CAP_MS : base)

  // Collector steps keyed sessionId|id, collector tools keyed messageId|callId.
  const collectorStepsByKey = new Map<string, LiveCollectorStep>()
  for (const s of collector.steps) collectorStepsByKey.set(`${s.sessionId}|${s.id}`, s)
  const collectorToolsByKey = new Map<string, LiveCollectorTool>()
  for (const t of collector.tools) collectorToolsByKey.set(`${t.messageId}|${t.callId}`, t)
  const collectorShellsById = new Map<string, LiveCollectorShell>()
  for (const sh of collector.shells) collectorShellsById.set(`${sh.sessionId}|${sh.shellId}`, sh)
  const collectorCompactionsBySession = new Map<string, LiveCollectorCompaction[]>()
  for (const c of collector.compactions) {
    const list = collectorCompactionsBySession.get(c.sessionId)
    if (list) list.push(c)
    else collectorCompactionsBySession.set(c.sessionId, [c])
  }
  const pendingCandidates = new Map<string, number>()
  for (const s of collector.sessions) {
    if (s.deleted) continue
    if (s.pendingTtftAt != null && s.executing !== false) {
      pendingCandidates.set(s.sessionId, Math.min(s.pendingTtftAt, now))
    }
  }
  const collectorBusySessions = new Set<string>()

  // DB tool map keyed messageId|callId (for merging metadata into collector events).
  const dbToolsByKey = new Map<string, ToolRecord>()
  for (const t of db.openTools) if (t.callId) dbToolsByKey.set(`${t.messageId}|${t.callId}`, t)

  // Parent step metadata for tools: DB steps + all collector steps.
  const stepMeta = new Map<string, StepRecord>()
  for (const [key, step] of db.stepsMeta) stepMeta.set(key, step)
  const collectorStepMeta = new Map<string, { agent: string | null; providerId: string | null; modelId: string | null; variant: string | null; created: number | null }>()
  for (const [key, s] of collectorStepsByKey) {
    collectorStepMeta.set(key, { agent: s.agent, providerId: s.providerId, modelId: s.modelId, variant: s.variant, created: s.created })
  }

  const stepContext = (
    sessionId: string,
    messageId: string,
  ): { created: number | null; agent: string; providerId: string; modelId: string; variant: string | null } | null => {
    const key = `${sessionId}|${messageId}`
    const dbStep = stepMeta.get(key)
    const cs = collectorStepMeta.get(key)
    const sessionInfo = sessionRecordInfo(sessionMap.get(sessionId))
    const created = cs?.created ?? dbStep?.created ?? null
    if (created == null && !cs && !dbStep) return null
    const hasCollectorModel = cs?.providerId != null || cs?.modelId != null
    return {
      created: created ?? now,
      agent: cs?.agent ?? dbStep?.agent ?? sessionInfo.agent,
      providerId: cs?.providerId ?? dbStep?.providerId ?? sessionInfo.providerId,
      modelId: cs?.modelId ?? dbStep?.modelId ?? sessionInfo.modelId,
      variant: hasCollectorModel ? cs?.variant ?? null : dbStep ? dbStep.variant : sessionInfo.variant,
    }
  }

  const turnAllowsWindow = (sessionId: string, turn: number): boolean => {
    if (recordFiltersActive) return true
    const t = db.turns.get(`${sessionId}#${turn}`)
    return !t || t.endSource !== "idle"
  }

  // ---- Steps ------------------------------------------------------------------------------------
  const dbStepKeys = new Set<string>()
  let inFlightSteps = 0
  for (const step of db.openSteps) {
    const key = `${step.sessionId}|${step.id}`
    dbStepKeys.add(key)
    const cs = collectorStepsByKey.get(key)
    const sessionId = step.sessionId
    if (deleted.has(sessionId) || !scopeIds.has(sessionId)) continue
    if (cs && cs.completed != null) {
      // The collector saw this open DB step settle after the last sync.
      continue
    }
    const created = cs?.created ?? step.created
    if (created == null || !inRange(created, rangeFrom, rangeTo)) continue
    const first = (cs?.firstToken != null && cs.firstToken >= created ? cs.firstToken : null) ?? (step.firstToken != null && step.firstToken >= created ? step.firstToken : null) ?? (step.firstTokenApprox != null && step.firstTokenApprox >= created ? step.firstTokenApprox : null)
    const streamed = cs?.streamed != null && cs.streamed >= created ? cs.streamed : step.streamed != null && step.streamed >= created ? step.streamed : null
    const failed = step.errorType != null || step.finish === "error" || step.finish === "aborted" || !!cs?.failed
    const agent = cs?.agent ?? step.agent
    const providerId = cs?.providerId ?? step.providerId
    const modelId = cs?.modelId ?? step.modelId
    const variant = cs?.providerId != null || cs?.modelId != null ? cs.variant : step.variant
    if (!recordAllowed(agent, providerId, modelId, variant)) continue
    inFlightSteps++
    const allowWindow = cs ? true : turnAllowsWindow(sessionId, step.turn)
    if (!allowWindow) continue
    const base = streamed ?? first ?? created
    noteWindow(openCap(base))
    if (!failed) {
      if (first == null) {
        const cap = openCap(created)
        noteCap("ttft", cap)
        noteGlow("ttft", cap)
      } else if (streamed == null) {
        const cap = openCap(first)
        noteCap("model", cap)
        noteGlow("model", cap)
      }
    }
  }
  for (const cs of collectorStepsByKey.values()) {
    const key = `${cs.sessionId}|${cs.id}`
    if (deleted.has(cs.sessionId) || !scopeIds.has(cs.sessionId)) continue
    if (cs.completed != null && !dbStepKeys.has(key)) continue
    const dbStep = stepMeta.get(key)
    const created = cs.created ?? dbStep?.created ?? null
    if (created == null || !inRange(created, rangeFrom, rangeTo)) continue
    const first = cs.firstToken != null && cs.firstToken >= created ? cs.firstToken : dbStep?.firstToken != null && dbStep.firstToken >= created ? dbStep.firstToken : null
    const streamed = cs.streamed != null && cs.streamed >= created ? cs.streamed : dbStep?.streamed != null && dbStep.streamed >= created ? dbStep.streamed : null
    const failed = cs.failed || (dbStep ? isFailedStepType(dbStep.finish, dbStep.errorType) : false)
    const info = stepContext(cs.sessionId, cs.id)
    const sessionInfo = sessionRecordInfo(sessionMap.get(cs.sessionId))
    const agent = cs.agent ?? dbStep?.agent ?? info?.agent ?? sessionInfo.agent
    const providerId = cs.providerId ?? dbStep?.providerId ?? info?.providerId ?? sessionInfo.providerId
    const modelId = cs.modelId ?? dbStep?.modelId ?? info?.modelId ?? sessionInfo.modelId
    const variant = cs.providerId != null || cs.modelId != null ? cs.variant : dbStep ? dbStep.variant : sessionInfo.variant
    if (!recordAllowed(agent, providerId, modelId, variant)) continue
    if (cs.completed != null) {
      // Open in the DB snapshot, settled by the collector: only the raw in-flight count remains.
      inFlightSteps++
      continue
    }
    collectorBusySessions.add(cs.sessionId)
    if (!dbStepKeys.has(key)) inFlightSteps++
    const base = streamed ?? first ?? created
    noteWindow(openCap(base))
    if (!failed) {
      if (first == null) {
        const cap = openCap(created)
        noteCap("ttft", cap)
        noteGlow("ttft", cap)
      } else if (streamed == null) {
        const cap = openCap(first)
        noteCap("model", cap)
        noteGlow("model", cap)
      }
    }
  }

  // ---- Tools ------------------------------------------------------------------------------------
  let inFlightTools = 0
  const dbToolKeys = new Set<string>()
  const handleTool = (opts: {
    key: string
    sessionId: string
    messageId: string
    callId: string | null
    name: string
    status: string
    created: number | null
    ran: number | null
    completed: number | null
    fromCollector: boolean
    turn?: number
    skipIdleTurn?: boolean
  }) => {
    const { sessionId } = opts
    if (deleted.has(sessionId) || !scopeIds.has(sessionId)) return
    const open = opts.completed == null && (opts.status === "running" || opts.status === "streaming")
    if (!open) return
    const ctx = opts.messageId ? stepContext(sessionId, opts.messageId) : null
    const start = opts.ran ?? opts.created ?? ctx?.created ?? null
    if (start == null || !inRange(ctx?.created ?? start, rangeFrom, rangeTo)) return
    const sessionInfo = sessionRecordInfo(sessionMap.get(sessionId))
    const agent = ctx?.agent ?? sessionInfo.agent
    const providerId = ctx?.providerId ?? sessionInfo.providerId
    const modelId = ctx?.modelId ?? sessionInfo.modelId
    const variant = ctx?.variant ?? sessionInfo.variant
    if (!recordAllowed(agent, providerId, modelId, variant)) return
    if (SUBAGENT_TOOL_NAMES.has(opts.name) && filters.includeSubagents) return
    inFlightTools++
    const allowWindow = opts.fromCollector || !opts.skipIdleTurn
    if (!allowWindow) return
    const cap = openCap(opts.ran ?? opts.created ?? ctx?.created ?? start)
    noteWindow(cap)
    const category: "shell" | "tools" = SHELL_TOOL_NAMES.has(opts.name) ? "shell" : "tools"
    const executing = opts.ran != null || (opts.status !== "streaming" && opts.status !== "pending")
    if (executing) {
      noteCap(category, cap)
      noteGlow(category, cap)
    } else {
      noteStreamCap(category, cap)
    }
  }
  for (const tool of db.openTools) {
    const key = tool.callId ? `${tool.messageId}|${tool.callId}` : `db:${tool.sessionId}|${tool.id}`
    dbToolKeys.add(key)
    const ct = tool.callId ? collectorToolsByKey.get(`${tool.messageId}|${tool.callId}`) : undefined
    const combinedKey = ct ? `${ct.messageId}|${ct.callId}` : key
    if (ct && ct.completed != null) {
      // Collector saw the tool settle after the last sync.
      continue
    }
    const name = (ct?.name && ct.name !== "unknown" ? ct.name : null) ?? tool.name
    const status = ct ? ct.status : tool.status
    const created = ct?.created ?? tool.created
    const ran = ct?.ran ?? tool.ran
    const turn = db.turns.get(`${tool.sessionId}#${tool.turn}`)
    handleTool({
      key: combinedKey,
      sessionId: tool.sessionId,
      messageId: tool.messageId,
      callId: tool.callId,
      name,
      status,
      created,
      ran,
      completed: ct ? ct.completed : tool.completed,
      fromCollector: !!ct,
      skipIdleTurn: !ct && !recordFiltersActive && !!turn && turn.endSource === "idle",
    })
  }
  for (const ct of collectorToolsByKey.values()) {
    if (ct.completed != null) continue
    if (ct.status === "running" || ct.status === "streaming") collectorBusySessions.add(ct.sessionId)
    const key = `${ct.messageId}|${ct.callId}`
    if (dbToolKeys.has(key)) continue
    const dbTool = dbToolsByKey.get(key)
    const name = ct.name && ct.name !== "unknown" ? ct.name : dbTool?.name ?? "unknown"
    handleTool({
      key,
      sessionId: ct.sessionId,
      messageId: ct.messageId,
      callId: ct.callId,
      name,
      status: ct.status,
      created: ct.created ?? dbTool?.created ?? null,
      ran: ct.ran ?? dbTool?.ran ?? null,
      completed: null,
      fromCollector: true,
    })
  }

  // ---- Shell messages (background shells) -------------------------------------------------------
  const shellKeys = new Set<string>()
  for (const shell of db.openShells) {
    const sessionId = shell.sessionId
    if (deleted.has(sessionId) || !scopeIds.has(sessionId)) continue
    const cs = shell.shellId ? collectorShellsById.get(`${sessionId}|${shell.shellId}`) : undefined
    shellKeys.add(`${sessionId}|${shell.shellId ?? shell.id}`)
    if (cs && cs.completed != null) continue
    const created = cs?.created ?? shell.created
    if (!inRange(created, rangeFrom, rangeTo)) continue
    const info = sessionRecordInfo(sessionMap.get(sessionId))
    if (!recordAllowed(info.agent, info.providerId, info.modelId, info.variant)) continue
    const turn = db.turns.get(`${sessionId}#${shell.turn}`)
    if (!cs && !recordFiltersActive && turn && turn.endSource === "idle") continue
    const cap = openCap(created)
    noteWindow(cap)
    noteCap("shell", cap)
    noteGlow("shell", cap)
  }
  for (const cs of collectorShellsById.values()) {
    if (cs.completed != null) continue
    collectorBusySessions.add(cs.sessionId)
    if (deleted.has(cs.sessionId) || !scopeIds.has(cs.sessionId)) continue
    if (shellKeys.has(`${cs.sessionId}|${cs.shellId}`)) continue
    if (!inRange(cs.created, rangeFrom, rangeTo)) continue
    const info = sessionRecordInfo(sessionMap.get(cs.sessionId))
    if (!recordAllowed(info.agent, info.providerId, info.modelId, info.variant)) continue
    const cap = openCap(cs.created)
    noteWindow(cap)
    noteCap("shell", cap)
    noteGlow("shell", cap)
  }

  // ---- Compactions ------------------------------------------------------------------------------
  const compactionKeys = new Set<string>()
  for (const comp of db.openCompactions) {
    const sessionId = comp.sessionId
    if (deleted.has(sessionId) || !scopeIds.has(sessionId)) continue
    const list = collectorCompactionsBySession.get(sessionId) ?? []
    const match = list.find((c) => Math.abs(c.created - comp.created) < 5_000) ?? list.find((c) => c.completed == null)
    if (match) compactionKeys.add(match.key)
    if (match && match.completed != null) continue
    const created = match?.created ?? comp.created
    if (!inRange(created, rangeFrom, rangeTo)) continue
    const session = sessionMap.get(sessionId)
    const sm = session ? parseSessionModel(session as unknown as SessionRecord) : null
    const providerId = comp.providerId ?? sm?.providerId ?? "unknown"
    const modelId = comp.modelId ?? sm?.modelId ?? "unknown"
    const variant = comp.providerId || comp.modelId ? comp.variant ?? null : sm?.variant ?? null
    if (!recordAllowed(session?.agent ?? "unknown", providerId, modelId, variant)) continue
    const turn = db.turns.get(`${sessionId}#${comp.turn}`)
    if (!match && !recordFiltersActive && turn && turn.endSource === "idle") continue
    const cap = openCap(created)
    noteWindow(cap)
    noteCap("compaction", cap)
    noteGlow("compaction", cap)
  }
  for (const cs of collector.compactions) {
    if (cs.completed != null) continue
    collectorBusySessions.add(cs.sessionId)
    if (deleted.has(cs.sessionId) || !scopeIds.has(cs.sessionId)) continue
    if (compactionKeys.has(cs.key)) continue
    if (!inRange(cs.created, rangeFrom, rangeTo)) continue
    const session = sessionMap.get(cs.sessionId)
    const sm = session ? parseSessionModel(session as unknown as SessionRecord) : null
    const providerId = cs.providerId ?? sm?.providerId ?? "unknown"
    const modelId = cs.modelId ?? sm?.modelId ?? "unknown"
    const variant = cs.providerId || cs.modelId ? cs.variant ?? null : sm?.variant ?? null
    if (!recordAllowed(session?.agent ?? "unknown", providerId, modelId, variant)) continue
    const cap = openCap(cs.created)
    noteWindow(cap)
    noteCap("compaction", cap)
    noteGlow("compaction", cap)
  }

  // ---- Pending first-token waits ----------------------------------------------------------------
  // OpenCode publishes `session.step.started` together with the first token, so a session that is
  // executing with no open step/tool/compaction yet is still waiting for first-token output.
  for (const [sessionId, pendingAt] of pendingCandidates) {
    if (deleted.has(sessionId) || !scopeIds.has(sessionId)) continue
    if (collectorBusySessions.has(sessionId)) continue
    if (!inRange(pendingAt, rangeFrom, rangeTo)) continue
    const info = sessionRecordInfo(sessionMap.get(sessionId))
    if (!recordAllowed(info.agent, info.providerId, info.modelId, info.variant)) continue
    const cap = openCap(pendingAt)
    noteWindow(cap)
    noteCap("ttft", cap)
    noteGlow("ttft", cap)
  }

  // ---- Active list + tail -----------------------------------------------------------------------
  const nowInRange = rolling || ((rangeFrom == null || now >= rangeFrom) && (rangeTo == null || now < rangeTo))
  const active: LiveActiveCategory[] = []
  if (nowInRange && windowCap > now) {
    const activeSet = new Set<LiveCategory>()
    for (const category of LIVE_CATEGORY_ORDER) {
      if (glowCaps[category] > now) activeSet.add(category)
    }
    const capOrder: Array<[LiveCategory, number]> = [
      ["ttft", caps.ttft],
      ["shell", caps.shell],
      ["tools", caps.tools],
      ["model", caps.model],
      ["shell", streamCaps.shell],
      ["tools", streamCaps.tools],
      ["compaction", caps.compaction],
    ]
    for (const [category, cap] of capOrder) {
      if (cap > now) {
        activeSet.add(category)
        break
      }
    }
    for (const category of LIVE_CATEGORY_ORDER) {
      if (activeSet.has(category)) active.push(category)
    }
    if (active.length === 0) active.push("overhead")
  }
  const tail: LiveTail = {
    at: now,
    windowCap,
    caps,
    streamCaps,
    glowCaps,
    rolling,
    rangeFrom: rolling ? null : rangeFrom,
    rangeTo: rolling ? null : rangeTo,
  }
  return { inFlightSteps, inFlightTools, active, tail }
}
