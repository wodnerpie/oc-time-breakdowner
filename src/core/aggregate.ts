/**
 * Aggregation engine: turns normalized session bundles into the dashboard
 * payload. Pure and synchronous: the cache store loads records, this module
 * decides how they add up.
 *
 * Wall-clock model
 * ----------------
 * 1. Every execution belongs to a *turn*: the span from the first trigger
 *    (user prompt, synthetic wake-up, compaction, shell, or a step dispatched
 *    on its own) until OpenCode records the session going idle (or, in older
 *    data without idle markers, until the last activity in that turn ends).
 *    Gaps between turns are user inactivity and are excluded from active time.
 * 2. Turn windows are clipped to the selected time range and merged; their
 *    union is the *Total active execution time*.
 * 3. Category intervals (TTFT, executing shell, executing other tools, model
 *    generation, streaming tool arguments, compaction) are laid over the active
 *    windows in priority order:
 *    ttft > shell (executing) > tools (executing) > model > shell/tools
 *    (streaming args) > compaction. Each instant is attributed at most once, so
 *    parallel tool calls, background shells, subagents, multi-turn ACP steps
 *    and concurrent sessions never double count wall-clock time. Anything still
 *    uncovered inside the windows is *other overhead*.
 * 4. Sums of raw intervals ("work volume") are reported separately, so
 *    concurrency is visible rather than hidden.
 */
import {
  attribute,
  bucketOverlap,
  intersectDisjoint,
  merge,
  subtractDisjoint,
  totalLength,
  windowUnion,
  type CategoryIntervals,
  type Interval,
  type TaggedInterval,
} from "./intervals.ts"
import {
  EMPTY_SUMMARY,
  histogram,
  quantileSorted,
  round,
  roundSummary,
  summarize,
  tokensPerSecond,
  type Summary,
} from "./stats.ts"
import {
  EMPTY_TOKENS,
  type CompactionRecord,
  type SessionRecord,
  type ShellMessageRecord,
  type StepRecord,
  type ToolRecord,
  type TurnRecord,
} from "./types.ts"
import { SHELL_TOOL_NAMES, SUBAGENT_TOOL_NAMES } from "./extract.ts"

// ------------------------------------------------------------------------------------------------
// Public query / response types
// ------------------------------------------------------------------------------------------------

export type RangeKind = "current" | "last24h" | "last7d" | "last30d" | "all" | "custom" | "session"

export interface RangeSpec {
  kind: RangeKind
  /** Custom range bounds, epoch ms, `to` exclusive. */
  from?: number | null
  to?: number | null
  /** Session selected for `current` / `session`. */
  sessionId?: string | null
}

export interface QueryFilters {
  /** Base model keys `${providerID}/${modelID}`. */
  models?: string[]
  providers?: string[]
  /** Reasoning effort / variant values; `""` means no variant recorded. */
  efforts?: string[]
  projects?: string[]
  agents?: string[]
  /** Include descendant (subagent) sessions of the selected session. Defaults to true. */
  includeSubagents?: boolean
}

export interface QuerySpec {
  range: RangeSpec
  filters?: QueryFilters
}

export interface Dataset {
  sessions: SessionRecord[]
  steps: StepRecord[]
  tools: ToolRecord[]
  compactions: CompactionRecord[]
  shells: ShellMessageRecord[]
  turns: TurnRecord[]
}

export type CategoryKey = "ttft" | "model" | "shell" | "tools" | "overhead"
export type LiveCategory = "ttft" | "model" | "shell" | "tools" | "compaction"
export type LiveActiveCategory = LiveCategory | "overhead"
export const LIVE_CATEGORY_ORDER: readonly LiveCategory[] = ["ttft", "shell", "tools", "model", "compaction"]

/**
 * Cheap live tail: enough to extend this snapshot to a later instant without re-aggregating.
 * Every open interval counted in the snapshot started at or before `at`, so at a future time T
 * each category covers `(at, min(T, caps[category])]` and the open active windows cover
 * `(at, min(T, windowCap)]`. Priority attribution over those suffixes is O(categories).
 */
export interface LiveTail {
  /** Unix ms when this snapshot was computed. */
  at: number
  /** Latest time until which an open active window keeps extending; equals `at` when none is open. */
  windowCap: number
  /** Per-category latest extension time (>= `at`); a value equal to `at` means no live interval. */
  caps: Record<LiveCategory, number>
  /** Extension times for tool parts still streaming arguments (attributed below `model`). */
  streamCaps?: { shell: number; tools: number }
  /** Like `caps`, but only intervals that are actually executing right now (used for the live glow). */
  glowCaps: Record<LiveCategory, number>
  /** True for rolling time ranges whose `to` bound advances with `now` (24h, 7d, 30d). */
  rolling: boolean
  /** Fixed range lower bound, or null. Null for rolling ranges. */
  rangeFrom: number | null
  /** Fixed range upper bound, or null. Null for rolling ranges. */
  rangeTo: number | null
}

export interface CategoryRow {
  key: "ttft" | "model" | "shell" | "tools" | "compaction" | "overhead"
  label: string
  /** Wall-clock time attributed to this category inside active windows. */
  wallMs: number
  /** Share of total active execution time (0..1). */
  share: number
  /** Sum of raw interval durations; can exceed wallMs when work overlapped. */
  workMs: number
  count: number
  avgMs: number | null
  medianMs: number | null
  p90Ms: number | null
  p95Ms: number | null
  maxMs: number | null
  reliability: "recorded" | "mixed" | "approx" | "n/a"
  hint: string
}

export interface ModelRow {
  key: string
  provider: string
  model: string
  effort: string
  steps: number
  errors: number
  failRate: number
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; generated: number }
  ttftMedianMs: number | null
  ttftP90Ms: number | null
  ttftAvgMs: number | null
  ttftRecordedShare: number
  genMedianMs: number | null
  genSpeed: number | null
  tokensPerSecMedian: number | null
  attributedMs: number
  share: number
  toolWorkMs: number
  cost: number
  sessions: number
}

export interface GroupRow {
  key: string
  label: string
  steps: number
  tokens: number
  ttftMedianMs: number | null
  genSpeed: number | null
  attributedMs: number
  share: number
  sessions: number
}

export interface TrendBucket {
  label: string
  from: number
  to: number
  activeMs: number
  wall: Record<CategoryKey, number>
  steps: number
  ttftMedianMs: number | null
  tokensPerSec: number | null
  ttftCoverage: number | null
}

export interface SessionRow {
  id: string
  title: string
  parentId: string | null
  rootId: string
  projectId: string | null
  project: string
  directory: string | null
  agent: string
  modelLabel: string
  version: string | null
  isSubagent: boolean
  startedAt: number | null
  updatedAt: number | null
  activeMs: number
  steps: number
  errors: number
  tools: number
  shells: number
  tokens: number
  ttftMedianMs: number | null
  ttftCoverage: number | null
  speed: number | null
  live: boolean
}

export interface FilterOption {
  value: string
  label: string
  count: number
}

export interface CoverageInfo {
  /** Directly measured, approximated, or missing counts for the current view. */
  steps: number
  ttftRecorded: number
  ttftApprox: number
  ttftMissing: number
  genRecorded: number
  genApprox: number
  genMissing: number
  completed: number
  incomplete: number
  failed: number
  /** Steps whose persisted completion time lagged far past every observable boundary and was clamped. */
  staleCompletions: number
  toolCalls: number
  toolEnded: number
  toolOpen: number
  delegatedCalls: number
  sources: Record<string, number>
  database: {
    sessions: number
    projects: number
    dataStart: number | null
    dataEnd: number | null
    formats: string[]
    stateRows: number
    liveEvents: number
    cacheAgeMs: number | null
  }
}

export interface OverviewResult {
  generatedAt: number
  now: number
  /** Server-local timezone offset at `now`, in minutes east of UTC negated (Date#getTimezoneOffset). */
  tzOffsetMinutes: number
  range: { kind: RangeKind; from: number | null; to: number | null; label: string; days: number | null }
  scope: {
    sessions: number
    rootSessions: number
    subagentSessions: number
    includeSubagents: boolean
    filtered: boolean
    filters: Required<Pick<QueryFilters, "models" | "providers" | "efforts" | "projects" | "agents">>
  }
  active: {
    ms: number
    workMs: number
    concurrency: number | null
    turns: number
    prompts: number
    steps: number
    tools: number
    shellCalls: number
    compactions: number
  }
  categories: CategoryRow[]
  ttft: {
    effective: Summary
    recorded: Summary
    approx: Summary
    coverage: { recorded: number; approx: number; unavailable: number; total: number }
    quality: "recorded" | "mixed" | "approx" | "unavailable"
    histogram: Array<{ from: number; to: number | null; label: string; count: number }>
  }
  generation: {
    effective: Summary
    recorded: Summary
    approx: Summary
    tokens: number
    genMs: number
    speed: number | null
    medianStepSpeed: number | null
    quality: "recorded" | "mixed" | "approx" | "unavailable"
    coverage: { recorded: number; approx: number; unavailable: number; total: number }
  }
  shell: {
    summary: Summary
    wallMs: number
    share: number
    workMs: number
    errors: number
    calls: number
    open: number
    byTool: Array<{ name: string; count: number; totalMs: number; avgMs: number | null; errors: number }>
  }
  tools: {
    summary: Summary
    wallMs: number
    share: number
    workMs: number
    calls: number
    errors: number
    byName: Array<{ name: string; count: number; totalMs: number; avgMs: number | null; errors: number }>
    delegated: { calls: number; workMs: number }
  }
  compaction: {
    count: number
    wallMs: number
    share: number
    summary: Summary
    errors: number
  }
  overhead: {
    wallMs: number
    share: number
    kinds: Array<{ key: string; label: string; ms: number; share: number }>
    failedSteps: number
    failedStepMs: number
    retryLikeSteps: number
  }
  models: ModelRow[]
  groups: {
    providers: GroupRow[]
    agents: GroupRow[]
    projects: GroupRow[]
    efforts: GroupRow[]
  }
  trend: { granularity: "hour" | "day" | "week" | "month"; buckets: TrendBucket[] }
  sessions: SessionRow[]
  coverage: CoverageInfo
  options: {
    models: FilterOption[]
    providers: FilterOption[]
    efforts: FilterOption[]
    agents: FilterOption[]
    projects: FilterOption[]
  }
  live: {
    inFlightSteps: number
    inFlightTools: number
    /** Categories with live work in the view at `now` (glow indicators, in priority order). */
    active: LiveActiveCategory[]
    /** Snapshot tail for client-side real-time extrapolation between refreshes. */
    tail: LiveTail
  }
  notes: string[]
}

// ------------------------------------------------------------------------------------------------
// Constants and small helpers
// ------------------------------------------------------------------------------------------------

export const ACTIVE_CAP_MS = 15 * 60_000
/**
 * An idle marker normally lands within seconds of the last recorded activity.
 * When it lands much later (crashed server, session left open, delayed
 * persistence), the gap after the last activity is not execution time; the
 * turn window is capped to this grace period past its last activity.
 */
export const IDLE_TAIL_GRACE_MS = 120_000
export const CATEGORY_LABELS = {
  ttft: "Waiting for first token",
  model: "Model generation",
  shell: "Shell execution",
  tools: "Other tools",
  compaction: "Context compaction",
  overhead: "Other overhead",
} as const

const EMPTY_FILTERS = {
  models: [] as string[],
  providers: [] as string[],
  efforts: [] as string[],
  projects: [] as string[],
  agents: [] as string[],
}

export function baseModelKey(providerId: string, modelId: string): string {
  return `${providerId || "unknown"}/${modelId || "unknown"}`
}

export function fullModelKey(providerId: string, modelId: string, variant: string | null | undefined): string {
  const base = baseModelKey(providerId, modelId)
  return variant ? `${base}@${variant}` : base
}

export function effortKey(variant: string | null | undefined): string {
  return variant ?? ""
}

export function effortLabel(variant: string): string {
  return variant === "" ? "default" : variant
}

export function parseSessionModel(session: SessionRecord): { providerId: string; modelId: string; variant: string | null } | null {
  if (!session.model) return null
  try {
    const parsed = JSON.parse(session.model) as any
    if (parsed && typeof parsed === "object" && (parsed.id || parsed.modelID)) {
      return {
        providerId: parsed.providerID ?? parsed.providerId ?? "unknown",
        modelId: parsed.id ?? parsed.modelID ?? "unknown",
        variant: parsed.variant ?? null,
      }
    }
  } catch {
    // Some old rows store `provider/model` as plain text.
    const text = session.model.trim()
    if (text.includes("/")) {
      const [providerId, ...rest] = text.split("/")
      return { providerId, modelId: rest.join("/"), variant: null }
    }
  }
  return null
}

export function isFailedStep(step: StepRecord): boolean {
  if (step.errorType) return true
  return step.finish === "error" || step.finish === "aborted"
}

export function effectiveFirstToken(step: StepRecord): { at: number; source: "recorded" | "approx" } | null {
  if (step.firstToken != null && Number.isFinite(step.firstToken) && step.firstToken >= step.created) {
    return { at: step.firstToken, source: "recorded" }
  }
  if (
    step.firstTokenApprox != null &&
    Number.isFinite(step.firstTokenApprox) &&
    step.firstTokenApprox >= step.created
  ) {
    const ceiling = step.streamed ?? step.completed ?? Number.POSITIVE_INFINITY
    if (step.firstTokenApprox <= ceiling) return { at: step.firstTokenApprox, source: "approx" }
  }
  return null
}

interface GenInfo {
  ms: number
  source: "recorded" | "approx"
}

/** Generation (post-first-token streaming) duration for a step, with its provenance. */
export function generationOf(step: StepRecord): GenInfo | null {
  const first = effectiveFirstToken(step)
  if (first) {
    if (step.streamed != null && step.streamed >= first.at) {
      return { ms: step.streamed - first.at, source: first.source === "recorded" ? "recorded" : "approx" }
    }
    if (step.streamed == null && step.completed != null && step.completed >= first.at && !isFailedStep(step)) {
      // Legacy steps did not record the response-body boundary: approximate generation
      // from the first observable output until the step settled (tool execution is
      // carved out of this span by wall-clock attribution).
      return { ms: step.completed - first.at, source: "approx" }
    }
    return null
  }
  return null
}

function effectiveToolStart(tool: ToolRecord): number {
  return tool.ran ?? tool.created
}

function isOpenTool(tool: ToolRecord): boolean {
  return tool.completed == null && (tool.status === "running" || tool.status === "streaming")
}

/** True once a tool has begun executing (or settled), not while still streaming its arguments. */
export function isExecutingTool(tool: Pick<ToolRecord, "ran" | "status">): boolean {
  return tool.ran != null || (tool.status !== "streaming" && tool.status !== "pending")
}

/**
 * End of an interval that has no recorded completion yet. It only counts as
 * live work while it is recent (`now - start <= ACTIVE_CAP_MS`); an older
 * dangling interval (crashed run, lost completion event) contributes nothing
 * beyond its start instead of inventing time.
 */
function openEnd(start: number, now: number): number {
  return now - start <= ACTIVE_CAP_MS ? Math.max(start, now) : start
}

/** Future time at which a recent open interval stops extending (mirrors `openEnd`). */
function openCap(start: number, now: number): number {
  return now - start <= ACTIVE_CAP_MS ? start + ACTIVE_CAP_MS : start
}

interface ModelInfo {
  key: string
  base: string
  providerId: string
  modelId: string
  effort: string
}

function stepModel(step: StepRecord): ModelInfo {
  const effort = effortKey(step.variant)
  return {
    key: fullModelKey(step.providerId, step.modelId, step.variant),
    base: baseModelKey(step.providerId, step.modelId),
    providerId: step.providerId,
    modelId: step.modelId,
    effort,
  }
}

// ------------------------------------------------------------------------------------------------
// Range and bucket helpers (local time zone of the machine running OpenCode)
// ------------------------------------------------------------------------------------------------

const HOUR = 3_600_000
const DAY = 86_400_000

export function startOfLocalHour(ts: number): number {
  const d = new Date(ts)
  d.setMinutes(0, 0, 0)
  return d.getTime()
}

export function startOfLocalDay(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function addLocalDays(ts: number, days: number): number {
  const d = new Date(ts)
  d.setDate(d.getDate() + days)
  return d.getTime()
}

export function addLocalMonths(ts: number, months: number): number {
  const d = new Date(ts)
  d.setDate(1)
  d.setHours(0, 0, 0, 0)
  d.setMonth(d.getMonth() + months)
  return d.getTime()
}

export function startOfLocalMonth(ts: number): number {
  const d = new Date(ts)
  d.setDate(1)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export interface ResolvedRange {
  kind: RangeKind
  from: number | null
  to: number | null
  label: string
  /** Session ids explicitly selected for current/session kinds (before descendant expansion). */
  selectedSessionIds: string[] | null
}

export function resolveRange(range: RangeSpec, now: number, dataStart: number | null): ResolvedRange {
  const kind = range.kind ?? "all"
  switch (kind) {
    case "current": {
      const id = range.sessionId ?? null
      return { kind, from: null, to: null, label: "Current session", selectedSessionIds: id ? [id] : [] }
    }
    case "session": {
      const ids = range.sessionId ? [range.sessionId] : []
      return { kind, from: null, to: null, label: "Session", selectedSessionIds: ids }
    }
    case "last24h": {
      return { kind, from: now - DAY, to: now, label: "Last 24 hours", selectedSessionIds: null }
    }
    case "last7d": {
      const from = addLocalDays(startOfLocalDay(now), -6)
      return { kind, from, to: now, label: "Last 7 days", selectedSessionIds: null }
    }
    case "last30d": {
      const from = addLocalDays(startOfLocalDay(now), -29)
      return { kind, from, to: now, label: "Last 30 days", selectedSessionIds: null }
    }
    case "custom": {
      const from = range.from != null && Number.isFinite(range.from) ? range.from : null
      const to = range.to != null && Number.isFinite(range.to) ? range.to : null
      return { kind, from, to, label: "Custom range", selectedSessionIds: null }
    }
    case "all":
    default: {
      return { kind: "all", from: null, to: null, label: "All time", selectedSessionIds: null }
    }
  }
}

interface BucketSpec {
  granularity: "hour" | "day" | "week" | "month"
  edges: number[]
  labels: string[]
}

function formatHourLabel(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, "0")
  return `${hh}:00`
}

function formatDayLabel(ts: number, withYear = false): string {
  const d = new Date(ts)
  const month = d.toLocaleString("en-US", { month: "short" })
  return withYear ? `${month} ${d.getDate()}, ${d.getFullYear()}` : `${month} ${d.getDate()}`
}

function formatMonthLabel(ts: number): string {
  const d = new Date(ts)
  const month = d.toLocaleString("en-US", { month: "short" })
  return `${month} ${String(d.getFullYear()).slice(2)}`
}

export function buildBuckets(
  from: number,
  to: number,
  granularity: "hour" | "day" | "week" | "month",
  spanMs: number,
): BucketSpec {
  const edges: number[] = []
  const labels: string[] = []
  if (to <= from) return { granularity, edges: [from, from], labels: [] }
  const withYear = spanMs > 300 * DAY
  if (granularity === "hour") {
    let cursor = startOfLocalHour(from)
    while (cursor < to) {
      const next = startOfLocalHour(cursor + HOUR + HOUR / 2)
      edges.push(cursor)
      labels.push(formatHourLabel(cursor))
      cursor = next
      if (edges.length > 800) break
    }
    edges.push(Math.min(to, cursor))
    // trim buckets that start after `to`
    while (labels.length && edges[edges.length - 2] >= to) {
      edges.pop()
      labels.pop()
    }
  } else if (granularity === "day") {
    let cursor = startOfLocalDay(from)
    while (cursor < to) {
      edges.push(cursor)
      labels.push(formatDayLabel(cursor, withYear))
      cursor = addLocalDays(cursor, 1)
      if (edges.length > 800) break
    }
    edges.push(to)
  } else if (granularity === "week") {
    let cursor = startOfLocalDay(from)
    while (cursor < to) {
      edges.push(cursor)
      labels.push(formatDayLabel(cursor, withYear))
      cursor = addLocalDays(cursor, 7)
      if (edges.length > 800) break
    }
    edges.push(to)
  } else {
    let cursor = startOfLocalMonth(from)
    while (cursor < to) {
      edges.push(cursor)
      labels.push(formatMonthLabel(cursor))
      cursor = addLocalMonths(cursor, 1)
      if (edges.length > 800) break
    }
    edges.push(to)
  }
  return { granularity, edges, labels }
}

function pickGranularity(kind: RangeKind, from: number, to: number): "hour" | "day" | "week" | "month" {
  const span = Math.max(0, to - from)
  if (kind === "last24h") return "hour"
  if (kind === "last7d" || kind === "last30d") return "day"
  if (span <= 2 * DAY) return "hour"
  if (span <= 62 * DAY) return "day"
  if (span <= 400 * DAY) return "week"
  return "month"
}

// ------------------------------------------------------------------------------------------------
// Aggregation
// ------------------------------------------------------------------------------------------------

export interface AggregateContext {
  now?: number
  /** Global filter options (from the whole cache) for the UI dropdowns. */
  options?: OverviewResult["options"]
  database?: CoverageInfo["database"]
  /**
   * Sessions currently waiting for the next step's first token (OpenCode publishes
   * `session.step.started` only together with the first token, so the pending wait
   * is known from live events rather than persisted steps).
   */
  pendingFirstToken?: readonly PendingFirstToken[]
}

export interface PendingFirstToken {
  sessionId: string
  /** When the wait began (execution start or previous step end). */
  at: number
}

function normalizeFilters(filters: QueryFilters | undefined): Required<QueryFilters> & { includeSubagents: boolean } {
  return {
    models: [...(filters?.models ?? [])],
    providers: [...(filters?.providers ?? [])],
    efforts: [...(filters?.efforts ?? [])],
    projects: [...(filters?.projects ?? EMPTY_FILTERS.projects)],
    agents: [...(filters?.agents ?? EMPTY_FILTERS.agents)],
    includeSubagents: filters?.includeSubagents !== false,
  }
}

function descendantClosure(sessions: readonly SessionRecord[], roots: readonly string[], includeSubagents: boolean): Set<string> {
  const out = new Set<string>(roots.filter((id) => sessions.some((s) => s.id === id)))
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

function rootOf(sessionsById: Map<string, SessionRecord>, id: string): string {
  let current = id
  let guard = 0
  while (guard++ < 1000) {
    const s = sessionsById.get(current)
    if (!s || !s.parentId) return current
    current = s.parentId
  }
  return current
}

function inRange(start: number, from: number | null, to: number | null): boolean {
  if (from != null && start < from) return false
  if (to != null && start >= to) return false
  return true
}

function statFromValues(values: readonly number[]): Summary {
  return summarize(values)
}

export function aggregate(dataset: Dataset, query: QuerySpec, ctx: AggregateContext = {}): OverviewResult {
  const now = ctx.now ?? Date.now()
  const filters = normalizeFilters(query.filters)
  const sessionsById = new Map(dataset.sessions.map((s) => [s.id, s]))
  const globalDataStart = dataset.sessions.reduce<number | null>(
    (min, s) => (min == null || s.timeCreated < min ? s.timeCreated : min),
    null,
  )
  const range = resolveRange(query.range ?? { kind: "all" }, now, globalDataStart)

  // ---- 1. Session scope -------------------------------------------------------------------------
  let scopeIds: Set<string>
  let scopeLabel = range.label
  if (range.selectedSessionIds) {
    scopeIds = descendantClosure(dataset.sessions, range.selectedSessionIds, filters.includeSubagents)
    const first = range.selectedSessionIds[0]
    if (range.kind === "session" && first) {
      const s = sessionsById.get(first)
      scopeLabel = s?.title ? s.title : "Session"
    }
  } else {
    // Time ranges cover every top-level session; "include subagents" decides whether delegated
    // child sessions are part of the view (when excluded, a parent's delegation wait stays visible
    // as a tool call instead of disappearing from the wall clock).
    scopeIds = new Set(dataset.sessions.filter((s) => filters.includeSubagents || !s.parentId).map((s) => s.id))
  }
  if (filters.projects.length > 0) {
    const projects = new Set(filters.projects)
    for (const id of [...scopeIds]) {
      const s = sessionsById.get(id)
      if (!s || !s.projectId || !projects.has(s.projectId)) scopeIds.delete(id)
    }
  }

  const recordFiltersActive =
    filters.models.length > 0 ||
    filters.providers.length > 0 ||
    filters.efforts.length > 0 ||
    filters.agents.length > 0

  const modelFilter = new Set(filters.models)
  const providerFilter = new Set(filters.providers)
  const effortFilter = new Set(filters.efforts)
  const agentFilter = new Set(filters.agents)

  // ---- 2. Indexes -----------------------------------------------------------------------------
  const stepsById = new Map<string, StepRecord>()
  const stepsBySession = new Map<string, StepRecord[]>()
  for (const step of dataset.steps) {
    stepsById.set(step.id, step)
    if (!scopeIds.has(step.sessionId)) continue
    const list = stepsBySession.get(step.sessionId)
    if (list) list.push(step)
    else stepsBySession.set(step.sessionId, [step])
  }

  // Step selection depends only on the record-level filters and (for timed ranges) its start time.
  const selectedStep = new Set<string>()
  for (const step of dataset.steps) {
    if (!scopeIds.has(step.sessionId)) continue
    if (!inRange(step.created, range.from, range.to)) continue
    if (recordFiltersActive) {
      const info = stepModel(step)
      if (modelFilter.size > 0 && !modelFilter.has(info.base)) continue
      if (providerFilter.size > 0 && !providerFilter.has(info.providerId)) continue
      if (effortFilter.size > 0 && !effortFilter.has(info.effort)) continue
      if (agentFilter.size > 0 && !agentFilter.has(step.agent)) continue
    }
    selectedStep.add(step.id)
  }

  const stepsSelected: StepRecord[] = []
  for (const id of selectedStep) stepsSelected.push(stepsById.get(id)!)
  stepsSelected.sort((a, b) => a.created - b.created)

  // Tools follow their parent step; compactions and shells use their own or the session's model tags.
  const sessionsWithSelectedSteps = new Set<string>(stepsSelected.map((s) => s.sessionId))
  const childrenByParent = new Map<string, SessionRecord[]>()
  for (const s of dataset.sessions) {
    if (!s.parentId) continue
    const list = childrenByParent.get(s.parentId)
    if (list) list.push(s)
    else childrenByParent.set(s.parentId, [s])
  }
  /**
   * A delegation call is "covered" only when its child session is part of this
   * view (it has selected steps) and overlaps the call. Otherwise the parent's
   * wait would vanish from the wall clock when the child is filtered out.
   */
  const hasChildSession = (sessionId: string, start: number, end: number): boolean => {
    const kids = childrenByParent.get(sessionId)
    if (!kids || kids.length === 0) return false
    for (const k of kids) {
      if (!sessionsWithSelectedSteps.has(k.id)) continue
      if (k.timeCreated <= end + 60_000 && k.timeUpdated >= start - 60_000) return true
    }
    return false
  }

  const selectedTools: Array<{ tool: ToolRecord; step: StepRecord }> = []
  const selectedToolsByMessage = new Map<string, ToolRecord[]>()
  let delegatedCalls = 0
  let delegatedWorkMs = 0
  let uncoveredSubagentCalls = 0
  for (const tool of dataset.tools) {
    if (!scopeIds.has(tool.sessionId)) continue
    const step = stepsById.get(tool.messageId)
    if (!step) continue
    if (!selectedStep.has(step.id)) continue
    if (SUBAGENT_TOOL_NAMES.has(tool.name)) {
      const start = effectiveToolStart(tool)
      const end = tool.completed ?? (isOpenTool(tool) ? openEnd(start, now) : start)
      if (hasChildSession(tool.sessionId, start, end)) {
        delegatedCalls++
        delegatedWorkMs += Math.max(0, end - start)
        continue
      }
      // No child session was persisted for this delegation (older releases ran some
      // subagents without a separate session): keep it as a tool wait so its wall
      // time is still attributed instead of leaking into overhead.
      uncoveredSubagentCalls++
    }
    selectedTools.push({ tool, step })
    const list = selectedToolsByMessage.get(tool.messageId)
    if (list) list.push(tool)
    else selectedToolsByMessage.set(tool.messageId, [tool])
  }

  const compactionsAll = dataset.compactions.filter((c) => scopeIds.has(c.sessionId))
  const compactionsSelected: Array<{ comp: CompactionRecord; model: ModelInfo; agent: string }> = []
  for (const comp of compactionsAll) {
    if (!inRange(comp.created, range.from, range.to)) continue
    const session = sessionsById.get(comp.sessionId)!
    const sessionModel = parseSessionModel(session)
    const providerId = comp.providerId ?? sessionModel?.providerId ?? "unknown"
    const modelId = comp.modelId ?? sessionModel?.modelId ?? "unknown"
    const variant = comp.providerId || comp.modelId ? (comp.variant ?? null) : (sessionModel?.variant ?? null)
    const info: ModelInfo = {
      key: fullModelKey(providerId, modelId, variant),
      base: baseModelKey(providerId, modelId),
      providerId,
      modelId,
      effort: effortKey(variant),
    }
    const agent = session.agent ?? "unknown"
    if (recordFiltersActive) {
      if (modelFilter.size > 0 && !modelFilter.has(info.base)) continue
      if (providerFilter.size > 0 && !providerFilter.has(info.providerId)) continue
      if (effortFilter.size > 0 && !effortFilter.has(info.effort)) continue
      if (agentFilter.size > 0 && !agentFilter.has(agent)) continue
    }
    compactionsSelected.push({ comp, model: info, agent })
  }

  const shellsAll = dataset.shells.filter((s) => scopeIds.has(s.sessionId))
  const shellsSelected: Array<{ shell: ShellMessageRecord; model: ModelInfo; agent: string }> = []
  for (const shell of shellsAll) {
    if (!inRange(shell.created, range.from, range.to)) continue
    const session = sessionsById.get(shell.sessionId)!
    const sm = parseSessionModel(session)
    const providerId = sm?.providerId ?? "unknown"
    const modelId = sm?.modelId ?? "unknown"
    const variant = sm?.variant ?? null
    const info: ModelInfo = {
      key: fullModelKey(providerId, modelId, variant),
      base: baseModelKey(providerId, modelId),
      providerId,
      modelId,
      effort: effortKey(variant),
    }
    const agent = session.agent ?? "unknown"
    if (recordFiltersActive) {
      if (modelFilter.size > 0 && !modelFilter.has(info.base)) continue
      if (providerFilter.size > 0 && !providerFilter.has(info.providerId)) continue
      if (effortFilter.size > 0 && !effortFilter.has(info.effort)) continue
      if (agentFilter.size > 0 && !agentFilter.has(agent)) continue
    }
    shellsSelected.push({ shell, model: info, agent })
  }

  // ---- 3. Effective ends and category intervals --------------------------------------------------
  const ttftTagged: TaggedInterval[] = []
  const modelTagged: TaggedInterval[] = []
  const shellExecTagged: TaggedInterval[] = []
  const shellStreamTagged: TaggedInterval[] = []
  const toolsExecTagged: TaggedInterval[] = []
  const toolsStreamTagged: TaggedInterval[] = []
  const compactionTagged: TaggedInterval[] = []
  const failedTagged: TaggedInterval[] = []
  const settleTagged: TaggedInterval[] = []
  const genSpanByStep = new Map<string, Interval>()
  const overlappingToolSteps = new Set<string>()

  const ttftRecordedValues: number[] = []
  const ttftApproxValues: number[] = []
  const genRecordedValues: number[] = []
  const genApproxValues: number[] = []
  const shellDurations: number[] = []
  const toolDurations: number[] = []
  const compactionDurations: number[] = []
  const stepSpeedSamples: number[] = []
  const speedPairs: Array<{ ms: number; tokens: number }> = []

  const toolStats = new Map<string, { count: number; totalMs: number; errors: number }>()
  const shellStats = new Map<string, { count: number; totalMs: number; errors: number }>()

  // Models / groups accumulators
  interface ModelAcc {
    info: ModelInfo
    steps: number
    errors: number
    tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
    ttftAll: number[]
    ttftRecorded: number
    ttftKnown: number
    genRecords: number
    genMsSum: number
    genTokensSum: number
    genSpeeds: number[]
    cost: number
    sessions: Set<string>
    toolWorkMs: number
  }
  const models = new Map<string, ModelAcc>()
  const modelAcc = (info: ModelInfo): ModelAcc => {
    let acc = models.get(info.key)
    if (!acc) {
      acc = {
        info,
        steps: 0,
        errors: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        ttftAll: [],
        ttftRecorded: 0,
        ttftKnown: 0,
        genRecords: 0,
        genMsSum: 0,
        genTokensSum: 0,
        genSpeeds: [],
        cost: 0,
        sessions: new Set(),
        toolWorkMs: 0,
      }
      models.set(info.key, acc)
    }
    return acc
  }

  // Coverage counters
  const cov = {
    ttftRecorded: 0,
    ttftApprox: 0,
    ttftMissing: 0,
    genRecorded: 0,
    genApprox: 0,
    genMissing: 0,
    completed: 0,
    incomplete: 0,
    failed: 0,
    stale: 0,
    toolCalls: 0,
    toolEnded: 0,
    toolOpen: 0,
    sources: {} as Record<string, number>,
  }

  let inFlightSteps = 0
  let inFlightTools = 0
  let shellOpen = 0

  const liveCaps: Record<LiveCategory, number> = { ttft: 0, model: 0, shell: 0, tools: 0, compaction: 0 }
  const liveStreamCaps: { shell: number; tools: number } = { shell: 0, tools: 0 }
  const liveGlowCaps: Record<LiveCategory, number> = { ttft: 0, model: 0, shell: 0, tools: 0, compaction: 0 }
  let liveWindowCap = 0
  const noteCap = (category: LiveCategory, cap: number) => {
    if (cap > liveCaps[category]) liveCaps[category] = cap
  }
  const noteStreamCap = (category: "shell" | "tools", cap: number) => {
    if (cap > liveStreamCaps[category]) liveStreamCaps[category] = cap
  }
  const noteGlowCap = (category: LiveCategory, cap: number) => {
    if (cap > liveGlowCaps[category]) liveGlowCaps[category] = cap
  }
  const noteWindowCap = (cap: number) => {
    if (cap > liveWindowCap) liveWindowCap = cap
  }

  const clipRange = (start: number, end: number): Interval | null => {
    let s = start
    let e = Math.max(start, end)
    if (range.from != null && s < range.from) s = range.from
    if (range.to != null && e > range.to) e = range.to
    if (e <= s) return null
    return { start: s, end: e }
  }

  // Pending first-token waits inferred from live events (execution start / previous step end).
  // OpenCode only persists a step once its first output arrives, so without this the TTFT wait
  // of a running step would not appear until it is already over.
  const pendingFirstTokenBySession = new Map<string, { at: number; cap: number; turnIndex: number | null }>()
  const latestTurnBySession = new Map<string, number>()
  for (const turn of dataset.turns) {
    const prev = latestTurnBySession.get(turn.sessionId)
    if (prev == null || turn.index > prev) latestTurnBySession.set(turn.sessionId, turn.index)
  }
  const openStepSessions = new Set<string>()
  for (const step of stepsSelected) if (step.completed == null) openStepSessions.add(step.sessionId)
  for (const pending of ctx.pendingFirstToken ?? []) {
    const sessionId = pending?.sessionId
    if (!sessionId || !Number.isFinite(pending.at)) continue
    if (!scopeIds.has(sessionId) || openStepSessions.has(sessionId)) continue
    const session = sessionsById.get(sessionId)
    if (!session) continue
    const sm = parseSessionModel(session)
    const providerId = sm?.providerId ?? "unknown"
    const modelId = sm?.modelId ?? "unknown"
    const variant = sm?.variant ?? null
    const agent = session.agent ?? "unknown"
    if (recordFiltersActive) {
      if (modelFilter.size > 0 && !modelFilter.has(baseModelKey(providerId, modelId))) continue
      if (providerFilter.size > 0 && !providerFilter.has(providerId)) continue
      if (effortFilter.size > 0 && !effortFilter.has(effortKey(variant))) continue
      if (agentFilter.size > 0 && !agentFilter.has(agent)) continue
    }
    const at = Math.min(pending.at, now)
    if (!inRange(at, range.from, range.to)) continue
    const turnIndex = latestTurnBySession.get(sessionId) ?? null
    if (turnIndex != null) {
      const turn = dataset.turns.find((t) => t.sessionId === sessionId && t.index === turnIndex)
      if (turn && turn.endSource === "idle") continue
    }
    const tag = fullModelKey(providerId, modelId, variant)
    const cap = openCap(at, now)
    const iv = clipRange(at, openEnd(at, now))
    if (iv) ttftTagged.push({ ...iv, tag })
    noteCap("ttft", cap)
    noteGlowCap("ttft", cap)
    if (!pendingFirstTokenBySession.has(sessionId)) {
      pendingFirstTokenBySession.set(sessionId, { at, cap, turnIndex })
    }
  }

  for (const step of stepsSelected) {
    const info = stepModel(step)
    const acc = modelAcc(info)
    acc.steps++
    acc.sessions.add(step.sessionId)
    cov.sources[step.live ? "events" : step.source] = (cov.sources[step.live ? "events" : step.source] ?? 0) + 1
    if (isFailedStep(step)) {
      acc.errors++
      cov.failed++
    }
    if (step.completed == null) {
      cov.incomplete++
      inFlightSteps++
    } else cov.completed++
    if (step.completedStale) cov.stale++
    acc.cost += step.cost
    acc.tokens.input += step.tokens.input
    acc.tokens.output += step.tokens.output
    acc.tokens.reasoning += step.tokens.reasoning
    acc.tokens.cacheRead += step.tokens.cacheRead
    acc.tokens.cacheWrite += step.tokens.cacheWrite

    const created = step.created
    const first = effectiveFirstToken(step)
    const completed = step.completed
    const streamed = step.streamed
    const openStepBase = streamed ?? first?.at ?? created
    const openStepEnd = completed == null ? openEnd(openStepBase, now) : completed
    const openStepCap = completed == null ? openCap(openStepBase, now) : 0
    const failed = isFailedStep(step)

    // --- TTFT -----------------------------------------------------------------------------------
    if (first) {
      const ttftMs = Math.max(0, first.at - created)
      if (first.source === "recorded") {
        ttftRecordedValues.push(ttftMs)
        acc.ttftRecorded++
        cov.ttftRecorded++
      } else {
        ttftApproxValues.push(ttftMs)
        cov.ttftApprox++
      }
      acc.ttftAll.push(ttftMs)
      acc.ttftKnown++
      const iv = clipRange(created, Math.min(first.at, streamed ?? completed ?? first.at))
      if (iv) ttftTagged.push({ ...iv, tag: info.key })
    } else {
      cov.ttftMissing++
      if (completed == null && !failed) {
        // In-flight step waiting for its first token: its current wait is live TTFT work.
        // TTFT statistics/coverage stay untouched; only wall-clock attribution grows.
        const iv = clipRange(created, openStepEnd)
        if (iv) ttftTagged.push({ ...iv, tag: info.key })
        noteCap("ttft", openStepCap)
        noteGlowCap("ttft", openStepCap)
      } else {
        // Failed or text-only steps with no observable first token wait in overhead.
        const iv = clipRange(created, openStepEnd)
        if (iv) failedTagged.push({ ...iv, tag: info.key })
      }
    }

    // --- Generation -----------------------------------------------------------------------------
    const gen = generationOf(step)
    if (gen) {
      if (gen.source === "recorded") {
        genRecordedValues.push(gen.ms)
        cov.genRecorded++
      } else {
        genApproxValues.push(gen.ms)
        cov.genApprox++
      }
      const startGen = first?.at ?? created
      const iv = clipRange(startGen, startGen + gen.ms)
      if (iv) modelTagged.push({ ...iv, tag: info.key })
      genSpanByStep.set(step.id, { start: startGen, end: startGen + gen.ms })
      const genTokens = step.tokens.output + step.tokens.reasoning
      acc.genRecords++
      acc.genMsSum += gen.ms
      acc.genTokensSum += genTokens
      if (gen.ms > 0 && genTokens > 0) {
        speedPairs.push({ ms: gen.ms, tokens: genTokens })
        const speed = tokensPerSecond(genTokens, gen.ms)
        if (speed != null) {
          acc.genSpeeds.push(speed)
          stepSpeedSamples.push(speed)
        }
      }
      if (streamed != null && completed != null && completed > streamed) {
        const settle = clipRange(streamed, completed)
        if (settle) settleTagged.push({ ...settle, tag: info.key })
      }
      if (completed == null && streamed != null) {
        // Stream finished, settlement still running: remainder until now is overhead/settlement.
        const settle = clipRange(streamed, openStepEnd)
        if (settle) settleTagged.push({ ...settle, tag: info.key })
      }
    } else {
      cov.genMissing++
      if (!first) {
        // Already represented as live TTFT wait or failed overhead above.
      } else if (completed == null && streamed == null && !failed) {
        // First token arrived but the response body has not ended: live model generation.
        // Generation statistics/speed stay untouched until the streamed boundary is recorded.
        const iv = clipRange(first.at, openStepEnd)
        if (iv) modelTagged.push({ ...iv, tag: info.key })
        genSpanByStep.set(step.id, { start: first.at, end: openStepEnd })
        noteCap("model", openStepCap)
        noteGlowCap("model", openStepCap)
      } else {
        const iv = clipRange(first.at, openStepEnd)
        if (iv) settleTagged.push({ ...iv, tag: info.key })
      }
    }
  }

  // Tools (selected, non-delegated)
  for (const { tool, step } of selectedTools) {
    const info = stepModel(step)
    const acc = modelAcc(info)
    const start = effectiveToolStart(tool)
    const open = isOpenTool(tool)
    const end = tool.completed ?? (open ? openEnd(start, now) : start)
    const duration = Math.max(0, end - start)
    const isShell = SHELL_TOOL_NAMES.has(tool.name)
    const executing = isExecutingTool(tool)
    cov.toolCalls++
    if (tool.completed != null) cov.toolEnded++
    else if (open) {
      cov.toolOpen++
      if (isShell) shellOpen++
    }
    if (tool.status === "error") cov.failed += 0

    const spark = isShell ? shellStats : toolStats
    const entry = spark.get(tool.name) ?? { count: 0, totalMs: 0, errors: 0 }
    entry.count++
    entry.totalMs += duration
    if (tool.status === "error") entry.errors++
    spark.set(tool.name, entry)

    const settled = tool.completed != null || tool.status === "completed" || tool.status === "error"
    if (settled) {
      if (isShell) shellDurations.push(duration)
      else toolDurations.push(duration)
    }
    acc.toolWorkMs += duration
    if (open) {
      inFlightTools++
      const category: "shell" | "tools" = isShell ? "shell" : "tools"
      const cap = openCap(start, now)
      if (executing) {
        noteCap(category, cap)
        noteGlowCap(category, cap)
      } else {
        // A tool part that is still streaming its arguments is not executing yet: attribute it
        // below model generation and do not glow as running.
        noteStreamCap(category, cap)
      }
    }
    const genSpan = genSpanByStep.get(step.id)
    if (executing && genSpan && end > start && start < genSpan.end && end > genSpan.start) {
      overlappingToolSteps.add(step.id)
    }
    const iv = clipRange(start, end)
    if (iv) {
      const target = isShell
        ? executing ? shellExecTagged : shellStreamTagged
        : executing ? toolsExecTagged : toolsStreamTagged
      target.push({ ...iv, tag: info.key })
    }
  }

  // Shell messages (background shells opened outside the shell tool)
  for (const { shell, model: info } of shellsSelected) {
    const acc = modelAcc(info)
    const open = shell.completed == null && shell.status === "running"
    const end = shell.completed ?? (open ? openEnd(shell.created, now) : shell.created)
    const duration = Math.max(0, end - shell.created)
    const entry = shellStats.get("shell (background)") ?? { count: 0, totalMs: 0, errors: 0 }
    entry.count++
    entry.totalMs += duration
    if (shell.exitCode != null && shell.exitCode !== 0) entry.errors++
    shellStats.set("shell (background)", entry)
    if (!open) shellDurations.push(duration)
    acc.toolWorkMs += duration
    const iv = clipRange(shell.created, end)
    if (iv) shellExecTagged.push({ ...iv, tag: info.key })
    if (open) {
      shellOpen++
      const cap = openCap(shell.created, now)
      noteCap("shell", cap)
      noteGlowCap("shell", cap)
    }
  }

  // Compactions
  for (const { comp, model: info, agent } of compactionsSelected) {
    const acc = modelAcc(info)
    const open = comp.completed == null && comp.status === "running"
    const end = comp.completed ?? (open ? openEnd(comp.created, now) : comp.created)
    const duration = Math.max(0, end - comp.created)
    if (!open) compactionDurations.push(duration)
    const iv = clipRange(comp.created, end)
    if (iv) compactionTagged.push({ ...iv, tag: info.key })
    if (open) {
      const cap = openCap(comp.created, now)
      noteCap("compaction", cap)
      noteGlowCap("compaction", cap)
    }
    void agent
  }

  // ---- 4. Turn windows --------------------------------------------------------------------------
  const windows: Interval[] = []
  const sessionWindows = new Map<string, Interval[]>()
  const activeSessionIds = new Set<string>()
  let turnsCounted = 0
  const windowTagIntervals = new Map<string, { start: number; end: number; minStart: number; maxEnd: number }>()
  const turnsInScope = dataset.turns.filter((t) => scopeIds.has(t.sessionId))

  // Record-filtered views: active windows are the selected records themselves
  // (each step spans dispatch → effective end, merged with its selected tools,
  // compactions and shells). Unselected work never turns into "overhead".
  const selectedSpansByTurn = new Map<string, Interval[]>()
  const selectedTurnCaps = new Map<string, number>()
  if (recordFiltersActive) {
    const add = (sessionId: string, turn: number, start: number, end: number, cap?: number) => {
      const k = `${sessionId}#${turn}`
      const spanEnd = Math.max(start, end)
      const list = selectedSpansByTurn.get(k)
      const span = { start, end: spanEnd }
      if (list) list.push(span)
      else selectedSpansByTurn.set(k, [span])
      const ext = Math.max(spanEnd, cap == null ? spanEnd : cap)
      if (ext > (selectedTurnCaps.get(k) ?? 0)) selectedTurnCaps.set(k, ext)
    }
    for (const step of stepsSelected) {
      const base = step.streamed ?? effectiveFirstToken(step)?.at ?? step.created
      let end = step.completed ?? openEnd(base, now)
      let stepCap = step.completed == null ? Math.max(end, openCap(base, now)) : end
      if (step.streamed != null && step.streamed > end) end = step.streamed
      const first = effectiveFirstToken(step)
      if (first && first.at > end) end = first.at
      if (end > stepCap) stepCap = end
      for (const tool of selectedToolsByMessage.get(step.id) ?? []) {
        const start = effectiveToolStart(tool)
        const tEnd = tool.completed ?? (isOpenTool(tool) ? openEnd(start, now) : start)
        const tCap = isOpenTool(tool) ? openCap(start, now) : tEnd
        if (tEnd > end) end = tEnd
        add(step.sessionId, step.turn, start, tEnd, tCap)
      }
      if (end > stepCap) stepCap = end
      add(step.sessionId, step.turn, step.created, end, stepCap)
    }
    for (const { comp } of compactionsSelected) {
      const open = comp.completed == null && comp.status === "running"
      const end = comp.completed ?? (open ? openEnd(comp.created, now) : comp.created)
      add(comp.sessionId, comp.turn, comp.created, end, open ? openCap(comp.created, now) : end)
    }
    for (const { shell } of shellsSelected) {
      const open = shell.completed == null && shell.status === "running"
      const end = shell.completed ?? (open ? openEnd(shell.created, now) : shell.created)
      add(shell.sessionId, shell.turn, shell.created, end, open ? openCap(shell.created, now) : end)
    }
    for (const [sessionId, pending] of pendingFirstTokenBySession) {
      if (pending.turnIndex == null) continue
      add(sessionId, pending.turnIndex, pending.at, openEnd(pending.at, now), pending.cap)
    }
  }

  // Running background shells / compactions extend their open turn window too.
  const openWorkByTurn = new Map<string, Array<{ base: number }>>()
  if (!recordFiltersActive) {
    const addOpenWork = (sessionId: string, turn: number, base: number) => {
      const key = `${sessionId}#${turn}`
      const list = openWorkByTurn.get(key)
      if (list) list.push({ base })
      else openWorkByTurn.set(key, [{ base }])
    }
    for (const { comp } of compactionsSelected) {
      if (comp.completed == null && comp.status === "running") addOpenWork(comp.sessionId, comp.turn, comp.created)
    }
    for (const { shell } of shellsSelected) {
      if (shell.completed == null && shell.status === "running") addOpenWork(shell.sessionId, shell.turn, shell.created)
    }
  }

  for (const turn of turnsInScope) {
    let spans: Interval[]
    let turnCap = 0
    if (recordFiltersActive) {
      const key = `${turn.sessionId}#${turn.index}`
      const list = selectedSpansByTurn.get(key)
      if (!list || list.length === 0) continue
      spans = merge(list)
      turnCap = selectedTurnCaps.get(key) ?? 0
    } else {
      let start = turn.start
      let end: number
      if (turn.endSource === "idle") {
        end = turn.end ?? turn.start
        // Guard against delayed/stale idle markers: the idle gap past the last recorded
        // activity is not execution time.
        const lastActivity = Math.max(turn.start, turn.workEnd ?? turn.start)
        end = Math.min(end, lastActivity + IDLE_TAIL_GRACE_MS)
      } else {
        end = Math.max(turn.start, turn.end ?? turn.start)
        turnCap = end
        // Open activity at the tail of a turn: an unsettled step, running tool, background shell
        // or running compaction that started recently extends the window up to `now`.
        for (const step of stepsBySession.get(turn.sessionId) ?? []) {
          if (step.turn !== turn.index) continue
          if (step.completed == null) {
            const base = step.streamed ?? effectiveFirstToken(step)?.at ?? step.created
            const oe = openEnd(base, now)
            if (oe > end) end = oe
            const c = openCap(base, now)
            if (c > turnCap) turnCap = c
          }
          for (const tool of selectedToolsByMessage.get(step.id) ?? []) {
            if (isOpenTool(tool)) {
              const toolBase = effectiveToolStart(tool)
              const oe = openEnd(toolBase, now)
              if (oe > end) end = oe
              const c = openCap(toolBase, now)
              if (c > turnCap) turnCap = c
            }
          }
        }
        for (const item of openWorkByTurn.get(`${turn.sessionId}#${turn.index}`) ?? []) {
          const oe = openEnd(item.base, now)
          if (oe > end) end = oe
          const c = openCap(item.base, now)
          if (c > turnCap) turnCap = c
        }
        const pending = pendingFirstTokenBySession.get(turn.sessionId)
        if (pending && pending.turnIndex === turn.index) {
          const oe = openEnd(pending.at, now)
          if (oe > end) end = oe
          if (pending.cap > turnCap) turnCap = pending.cap
        }
      }
      spans = [{ start, end }]
    }
    let counted = false
    for (const span of spans) {
      const iv = clipRange(span.start, span.end)
      if (!iv) continue
      windows.push(iv)
      counted = true
      activeSessionIds.add(turn.sessionId)
      const list = sessionWindows.get(turn.sessionId)
      if (list) list.push(iv)
      else sessionWindows.set(turn.sessionId, [iv])
    }
    if (counted) {
      turnsCounted++
      if (turnCap > 0) noteWindowCap(turnCap)
    }
  }

  // A pending first-token wait whose session has no persisted turn yet (projection lag or a brand-new
  // session) still needs an active window so its live TTFT wait is counted.
  for (const [sessionId, pending] of pendingFirstTokenBySession) {
    if (pending.turnIndex != null) continue
    const iv = clipRange(pending.at, openEnd(pending.at, now))
    if (!iv) continue
    windows.push(iv)
    activeSessionIds.add(sessionId)
    const list = sessionWindows.get(sessionId)
    if (list) list.push(iv)
    else sessionWindows.set(sessionId, [iv])
    noteWindowCap(pending.cap)
  }

  const activeWindows = windowUnion(windows)
  const activeMs = totalLength(activeWindows)

  // ---- 5. Attribution ---------------------------------------------------------------------------
  const categories: CategoryIntervals[] = [
    { key: "ttft", intervals: ttftTagged },
    { key: "shell", intervals: shellExecTagged },
    { key: "tools", intervals: toolsExecTagged },
    { key: "model", intervals: modelTagged },
    { key: "shell_stream", intervals: shellStreamTagged },
    { key: "tools_stream", intervals: toolsStreamTagged },
    { key: "compaction", intervals: compactionTagged },
  ]
  const attribution = attribute(activeWindows, categories)
  const mergedWall = (primary: string, extra?: string) => {
    const a = attribution.wall[primary] ?? { total: 0, byTag: {} }
    const b = extra ? attribution.wall[extra] : undefined
    if (!b || b.total === 0) return a
    const byTag: Record<string, number> = { ...a.byTag }
    for (const [tag, ms] of Object.entries(b.byTag)) byTag[tag] = (byTag[tag] ?? 0) + ms
    return { total: a.total + b.total, byTag }
  }
  const attr = (key: string) =>
    key === "shell" ? mergedWall("shell", "shell_stream") : key === "tools" ? mergedWall("tools", "tools_stream") : (attribution.wall[key] ?? { total: 0, byTag: {} })
  const shellWorkMs = totalLength(shellExecTagged) + totalLength(shellStreamTagged)
  const toolsWorkMs = totalLength(toolsExecTagged) + totalLength(toolsStreamTagged)

  // Overhead detail: classify the remainder (active time not covered by the five measured categories).
  const remaining = attribution.remaining
  const failedCovered = intersectDisjoint(remaining, merge(failedTagged))
  const afterFailed = subtractDisjoint(remaining, failedCovered)
  const settleCovered = intersectDisjoint(afterFailed, merge(settleTagged))
  const otherCovered = subtractDisjoint(afterFailed, settleCovered)

  const ws = (values: number[]) => statFromValues(values)
  const ttftAll = [...ttftRecordedValues, ...ttftApproxValues]
  const ttftEff = statFromValues(ttftAll)
  const genAll = [...genRecordedValues, ...genApproxValues]
  const genEff = statFromValues(genAll)

  const shellSummary = ws(shellDurations)
  const toolsSummary = ws(toolDurations)
  const compSummary = ws(compactionDurations)

  // Weighted effective generation speed
  let speedTokens = 0
  let speedMs = 0
  for (const pair of speedPairs) {
    speedTokens += pair.tokens
    speedMs += pair.ms
  }
  const effectiveSpeed = tokensPerSecond(speedTokens, speedMs)
  const medianStepSpeed = quantileSorted(stepSpeedSamples.slice().sort((a, b) => a - b), 0.5)

  const shellErrors = [...shellStats.values()].reduce((sum, e) => sum + e.errors, 0)
  const shellCalls = [...shellStats.values()].reduce((sum, e) => sum + e.count, 0)
  const toolsErrors = [...toolStats.values()].reduce((sum, e) => sum + e.errors, 0)
  const toolsCalls = [...toolStats.values()].reduce((sum, e) => sum + e.count, 0)

  const share = (ms: number) => (activeMs > 0 ? ms / activeMs : 0)

  const compactionWall = attr("compaction").total
  // `remaining` is what the five measured categories (ttft, model, shell, tools, compaction) did not cover.
  const overheadWall = totalLength(remaining)
  const overheadTotal = overheadWall

  const categoryRows: CategoryRow[] = [
    {
      key: "ttft",
      label: CATEGORY_LABELS.ttft,
      wallMs: attr("ttft").total,
      share: share(attr("ttft").total),
      workMs: totalLength(ttftTagged),
      count: ttftEff.count,
      avgMs: round(ttftEff.avg, 1),
      medianMs: round(ttftEff.median, 1),
      p90Ms: round(ttftEff.p90, 1),
      p95Ms: round(ttftEff.p95, 1),
      maxMs: round(ttftEff.max, 1),
      reliability: ttftApproxValues.length === 0 ? (ttftRecordedValues.length ? "recorded" : "n/a") : ttftRecordedValues.length === 0 ? "approx" : "mixed",
      hint: `${ttftRecordedValues.length} measured · ${ttftApproxValues.length} approximated`,
    },
    {
      key: "model",
      label: CATEGORY_LABELS.model,
      wallMs: attr("model").total,
      share: share(attr("model").total),
      workMs: totalLength(modelTagged),
      count: genEff.count,
      avgMs: round(genEff.avg, 1),
      medianMs: round(genEff.median, 1),
      p90Ms: round(genEff.p90, 1),
      p95Ms: round(genEff.p95, 1),
      maxMs: round(genEff.max, 1),
      reliability: genApproxValues.length === 0 ? (genRecordedValues.length ? "recorded" : "n/a") : genRecordedValues.length === 0 ? "approx" : "mixed",
      hint: `${genRecordedValues.length} measured · ${genApproxValues.length} approximated`,
    },
    {
      key: "shell",
      label: CATEGORY_LABELS.shell,
      wallMs: attr("shell").total,
      share: share(attr("shell").total),
      workMs: shellWorkMs,
      count: shellSummary.count,
      avgMs: round(shellSummary.avg, 1),
      medianMs: round(shellSummary.median, 1),
      p90Ms: round(shellSummary.p90, 1),
      p95Ms: round(shellSummary.p95, 1),
      maxMs: round(shellSummary.max, 1),
      reliability: shellSummary.count > 0 ? "recorded" : "n/a",
      hint: `${shellCalls} calls · ${shellErrors} errors`,
    },
    {
      key: "tools",
      label: CATEGORY_LABELS.tools,
      wallMs: attr("tools").total,
      share: share(attr("tools").total),
      workMs: toolsWorkMs,
      count: toolsSummary.count,
      avgMs: round(toolsSummary.avg, 1),
      medianMs: round(toolsSummary.median, 1),
      p90Ms: round(toolsSummary.p90, 1),
      p95Ms: round(toolsSummary.p95, 1),
      maxMs: round(toolsSummary.max, 1),
      reliability: toolsSummary.count > 0 ? "recorded" : "n/a",
      hint: `${toolsCalls} calls · ${toolsErrors} errors`,
    },
    {
      key: "compaction",
      label: CATEGORY_LABELS.compaction,
      wallMs: compactionWall,
      share: share(compactionWall),
      workMs: totalLength(compactionTagged),
      count: compactionsSelected.length,
      avgMs: round(compSummary.avg, 1),
      medianMs: round(compSummary.median, 1),
      p90Ms: round(compSummary.p90, 1),
      p95Ms: round(compSummary.p95, 1),
      maxMs: round(compSummary.max, 1),
      reliability: compactionsSelected.length > 0 ? "recorded" : "n/a",
      hint: `${compactionsSelected.filter((c) => c.comp.status === "failed").length} failed`,
    },
    {
      key: "overhead",
      label: CATEGORY_LABELS.overhead,
      wallMs: overheadTotal,
      share: share(overheadTotal),
      workMs: totalLength(failedTagged) + totalLength(settleTagged) + totalLength(otherCovered),
      count: failedCovered.length + settleCovered.length + otherCovered.length,
      avgMs: null,
      medianMs: null,
      p90Ms: null,
      p95Ms: null,
      maxMs: null,
      reliability: "mixed",
      hint: "Failed waits, post-stream settlement and unclassified gaps",
    },
  ]

  // ---- 6. Models & groups -----------------------------------------------------------------------
  const modelRows: ModelRow[] = []
  const attrByModel = new Map<string, number>()
  for (const key of ["ttft", "model", "shell", "tools", "compaction"]) {
    for (const [tag, ms] of Object.entries(attr(key).byTag)) {
      attrByModel.set(tag, (attrByModel.get(tag) ?? 0) + ms)
    }
  }
  for (const acc of models.values()) {
    if (acc.steps === 0 && acc.toolWorkMs === 0) continue
    const ttftSorted = acc.ttftAll.slice().sort((a, b) => a - b)
    const info = acc.info
    const tokensGenerated = acc.tokens.output + acc.tokens.reasoning
    modelRows.push({
      key: info.key,
      provider: info.providerId,
      model: info.modelId,
      effort: effortLabel(info.effort),
      steps: acc.steps,
      errors: acc.errors,
      failRate: acc.steps > 0 ? acc.errors / acc.steps : 0,
      tokens: { ...acc.tokens, generated: tokensGenerated },
      ttftMedianMs: round(quantileSorted(ttftSorted, 0.5), 1),
      ttftP90Ms: round(quantileSorted(ttftSorted, 0.9), 1),
      ttftAvgMs: round(ttftSorted.length ? ttftSorted.reduce((a, b) => a + b, 0) / ttftSorted.length : null, 1),
      ttftRecordedShare: acc.ttftKnown > 0 ? acc.ttftRecorded / acc.ttftKnown : 0,
      genMedianMs: null,
      genSpeed: tokensPerSecond(acc.genTokensSum, acc.genMsSum),
      tokensPerSecMedian: round(quantileSorted(acc.genSpeeds.slice().sort((a, b) => a - b), 0.5), 2),
      attributedMs: attrByModel.get(info.key) ?? 0,
      share: share(attrByModel.get(info.key) ?? 0),
      toolWorkMs: acc.toolWorkMs,
      cost: acc.cost,
      sessions: acc.sessions.size,
    })
  }
  // Per-model generation medians require per-step samples; recompute cheaply from stepsSelected.
  {
    const genByModel = new Map<string, number[]>()
    for (const step of stepsSelected) {
      const gen = generationOf(step)
      if (!gen) continue
      const key = stepModel(step).key
      const list = genByModel.get(key)
      if (list) list.push(gen.ms)
      else genByModel.set(key, [gen.ms])
    }
    for (const row of modelRows) {
      const list = genByModel.get(row.key)
      row.genMedianMs = list && list.length ? round(quantileSorted(list.slice().sort((a, b) => a - b), 0.5), 1) : null
    }
  }
  modelRows.sort((a, b) => b.attributedMs - a.attributedMs || b.steps - a.steps || a.key.localeCompare(b.key))

  interface GroupAcc {
    steps: number
    tokens: number
    ttft: number[]
    genMs: number
    genTokens: number
    attributedMs: number
    sessions: Set<string>
  }
  const makeGroups = (keyOf: (step: StepRecord, info: ModelInfo, session: SessionRecord | undefined) => string) => {
    const map = new Map<string, GroupAcc>()
    for (const step of stepsSelected) {
      const info = stepModel(step)
      const k = keyOf(step, info, sessionsById.get(step.sessionId))
      let acc = map.get(k)
      if (!acc) {
        acc = { steps: 0, tokens: 0, ttft: [], genMs: 0, genTokens: 0, attributedMs: 0, sessions: new Set() }
        map.set(k, acc)
      }
      acc.steps++
      acc.tokens += step.tokens.input + step.tokens.output + step.tokens.reasoning + step.tokens.cacheRead + step.tokens.cacheWrite
      acc.sessions.add(step.sessionId)
      const first = effectiveFirstToken(step)
      if (first) acc.ttft.push(Math.max(0, first.at - step.created))
      const gen = generationOf(step)
      const gt = step.tokens.output + step.tokens.reasoning
      if (gen && gt > 0 && gen.ms > 0) {
        acc.genMs += gen.ms
        acc.genTokens += gt
      }
    }
    return map
  }
  const providerGroups = makeGroups((_s, info) => info.providerId)
  const agentGroups = makeGroups((s) => s.agent || "unknown")
  const projectGroups = makeGroups((_s, _i, session) => session?.projectId ?? "unknown")
  const effortGroups = makeGroups((_s, info) => info.effort)
  const projectNames = new Map<string, string>()
  for (const s of dataset.sessions) {
    if (s.projectId) projectNames.set(s.projectId, s.projectName || s.directory || s.projectId.slice(0, 8))
  }
  const modelAttrByProvider = new Map<string, number>()
  for (const row of modelRows) {
    modelAttrByProvider.set(row.provider, (modelAttrByProvider.get(row.provider) ?? 0) + row.attributedMs)
  }
  const groupRows = (map: Map<string, GroupAcc>, labelOf: (key: string) => string, attributed?: (key: string) => number): GroupRow[] => {
    const rows: GroupRow[] = []
    for (const [key, acc] of map) {
      const ttftSorted = acc.ttft.slice().sort((a, b) => a - b)
      const attrMs = attributed ? attributed(key) : 0
      rows.push({
        key: key || "default",
        label: labelOf(key),
        steps: acc.steps,
        tokens: acc.tokens,
        ttftMedianMs: round(quantileSorted(ttftSorted, 0.5), 1),
        genSpeed: tokensPerSecond(acc.genTokens, acc.genMs),
        attributedMs: attrMs,
        share: share(attrMs),
        sessions: acc.sessions.size,
      })
    }
    rows.sort((a, b) => b.attributedMs - a.attributedMs || b.steps - a.steps || a.key.localeCompare(b.key))
    return rows
  }

  // ---- 7. Trend ---------------------------------------------------------------------------------
  let trendFrom = range.from
  let trendTo = range.to ?? now
  if (trendFrom == null) {
    // all-time or session scope: span the data present in the view
    let minT: number | null = null
    let maxT: number | null = null
    for (const w of activeWindows) {
      if (minT == null || w.start < minT) minT = w.start
      if (maxT == null || w.end > maxT) maxT = w.end
    }
    if (minT == null) {
      trendFrom = startOfLocalDay(now)
      trendTo = Math.max(now, trendTo)
    } else {
      trendFrom = minT
      trendTo = Math.min(now, Math.max(maxT ?? minT, minT + 1))
    }
  }
  const granularity = pickGranularity(range.kind, trendFrom, trendTo)
  const buckets = buildBuckets(trendFrom, trendTo, granularity, Math.max(0, trendTo - trendFrom))
  const bucketCount = buckets.labels.length

  // Attributed intervals per category (union across tags).
  const attributedByCategory = new Map<string, Interval[]>()
  for (const entry of attribution.attributed) {
    const key = entry.key === "shell_stream" ? "shell" : entry.key === "tools_stream" ? "tools" : entry.key
    const list = attributedByCategory.get(key)
    if (list) list.push(...entry.intervals)
    else attributedByCategory.set(key, [...entry.intervals])
  }
  const trendActive = bucketOverlap(activeWindows, buckets.edges)
  const trendWall = new Map<string, number[]>()
  for (const key of ["ttft", "model", "shell", "tools", "compaction"]) {
    trendWall.set(key, bucketOverlap(merge(attributedByCategory.get(key) ?? []), buckets.edges))
  }
  const trendOverhead = bucketOverlap(remaining, buckets.edges)

  // Per-bucket step stats
  const bucketStepCount = new Array<number>(bucketCount).fill(0)
  const bucketTtft = Array.from({ length: bucketCount }, () => [] as number[])
  const bucketTtftRecorded = new Array<number>(bucketCount).fill(0)
  const bucketGenMs = new Array<number>(bucketCount).fill(0)
  const bucketGenTokens = new Array<number>(bucketCount).fill(0)
  const findBucket = (ts: number): number => {
    if (bucketCount === 0) return -1
    if (ts < buckets.edges[0] || ts >= buckets.edges[bucketCount]) return -1
    let lo = 0
    let hi = bucketCount
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (buckets.edges[mid + 1] <= ts) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  for (const step of stepsSelected) {
    const idx = findBucket(step.created)
    if (idx < 0) continue
    bucketStepCount[idx]++
    const first = effectiveFirstToken(step)
    if (first) {
      bucketTtft[idx].push(Math.max(0, first.at - step.created))
      if (first.source === "recorded") bucketTtftRecorded[idx]++
    }
    const gen = generationOf(step)
    if (gen) {
      const gt = step.tokens.output + step.tokens.reasoning
      bucketGenMs[idx] += gen.ms
      bucketGenTokens[idx] += gt
    }
  }
  const trendBuckets: TrendBucket[] = buckets.labels.map((label, i) => {
    const comp = trendWall.get("compaction")?.[i] ?? 0
    const overhead = trendOverhead[i] + comp
    const ttftValues = bucketTtft[i].slice().sort((a, b) => a - b)
    return {
      label,
      from: buckets.edges[i],
      to: buckets.edges[i + 1],
      activeMs: Math.round(trendActive[i] ?? 0),
      wall: {
        ttft: Math.round(trendWall.get("ttft")?.[i] ?? 0),
        model: Math.round(trendWall.get("model")?.[i] ?? 0),
        shell: Math.round(trendWall.get("shell")?.[i] ?? 0),
        tools: Math.round(trendWall.get("tools")?.[i] ?? 0),
        overhead: Math.round(overhead),
      },
      steps: bucketStepCount[i],
      ttftMedianMs: round(quantileSorted(ttftValues, 0.5), 1),
      tokensPerSec: tokensPerSecond(bucketGenTokens[i], bucketGenMs[i]),
      ttftCoverage: bucketStepCount[i] > 0 ? bucketTtftRecorded[i] / bucketStepCount[i] : null,
    }
  })

  // ---- 8. Session rows --------------------------------------------------------------------------
  const sessionRows: SessionRow[] = []
  const sessionStepStats = new Map<
    string,
    { steps: number; errors: number; tokens: number; ttft: number[]; ttftRecorded: number; genMs: number; genTokens: number; shells: number; tools: number; models: Set<string>; first: number | null; last: number | null; live: boolean }
  >()
  const ensureStats = (id: string) => {
    let s = sessionStepStats.get(id)
    if (!s) {
      s = { steps: 0, errors: 0, tokens: 0, ttft: [], ttftRecorded: 0, genMs: 0, genTokens: 0, shells: 0, tools: 0, models: new Set(), first: null, last: null, live: false }
      sessionStepStats.set(id, s)
    }
    return s
  }
  for (const step of stepsSelected) {
    const s = ensureStats(step.sessionId)
    s.steps++
    if (isFailedStep(step)) s.errors++
    s.tokens += step.tokens.input + step.tokens.output + step.tokens.reasoning + step.tokens.cacheRead + step.tokens.cacheWrite
    const first = effectiveFirstToken(step)
    if (first) {
      s.ttft.push(Math.max(0, first.at - step.created))
      if (first.source === "recorded") s.ttftRecorded++
    }
    const gen = generationOf(step)
    if (gen) {
      s.genMs += gen.ms
      s.genTokens += step.tokens.output + step.tokens.reasoning
    }
    const info = stepModel(step)
    s.models.add(info.key)
    if (s.first == null || step.created < s.first) s.first = step.created
    const end = step.completed ?? step.streamed ?? step.created
    if (s.last == null || end > s.last) s.last = end
    if (step.completed == null) s.live = true
  }
  for (const { tool, step } of selectedTools) {
    const s = ensureStats(step.sessionId)
    const start = effectiveToolStart(tool)
    const end = tool.completed ?? (isOpenTool(tool) ? openEnd(start, now) : start)
    if (SHELL_TOOL_NAMES.has(tool.name)) s.shells++
    s.tools++
    if (s.last == null || end > s.last) s.last = end
    if (isOpenTool(tool)) s.live = true
  }
  for (const sessionId of activeSessionIds) {
    const stats = sessionStepStats.get(sessionId)
    const wins = sessionWindows.get(sessionId)
    const sessionActive = wins ? totalLength(windowUnion(wins)) : 0
    if (!stats && sessionActive === 0) continue
    const session = sessionsById.get(sessionId)!
    const ttftSorted = (stats?.ttft ?? []).slice().sort((a, b) => a - b)
    const modelLabels = [...(stats?.models ?? [])].map((key) => {
      const at = key.lastIndexOf("@")
      return at > key.indexOf("/") ? `${key.slice(0, at)} · ${key.slice(at + 1)}` : key
    })
    if (modelLabels.length === 0 && session.model) {
      const sm = parseSessionModel(session)
      if (sm) modelLabels.push(`${baseModelKey(sm.providerId, sm.modelId)}${sm.variant ? ` · ${sm.variant}` : ""}`)
    }
    sessionRows.push({
      id: session.id,
      title: session.title || "(untitled session)",
      parentId: session.parentId,
      rootId: rootOf(sessionsById, session.id),
      projectId: session.projectId,
      project: session.projectName || (session.directory ? session.directory.split(/[\\/]/).filter(Boolean).pop() ?? "" : ""),
      directory: session.directory,
      agent: session.agent ?? "unknown",
      modelLabel: modelLabels.slice(0, 3).join(", ") + (modelLabels.length > 3 ? ` +${modelLabels.length - 3}` : ""),
      version: session.version,
      isSubagent: session.parentId != null,
      startedAt: stats?.first ?? (wins ? Math.min(...wins.map((w) => w.start)) : null),
      updatedAt: stats?.last ?? session.timeUpdated,
      activeMs: Math.round(sessionActive),
      steps: stats?.steps ?? 0,
      errors: stats?.errors ?? 0,
      tools: stats?.tools ?? 0,
      shells: stats?.shells ?? 0,
      tokens: stats?.tokens ?? 0,
      ttftMedianMs: round(quantileSorted(ttftSorted, 0.5), 1),
      ttftCoverage: stats && stats.steps > 0 ? stats.ttftRecorded / stats.steps : null,
      speed: stats ? tokensPerSecond(stats.genTokens, stats.genMs) : null,
      live: stats?.live ?? false,
    })
  }
  sessionRows.sort((a, b) => b.activeMs - a.activeMs || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const sessionLimit = 150
  const trimmedSessions = sessionRows.slice(0, sessionLimit)

  // ---- 9. Coverage & notes ----------------------------------------------------------------------
  const selectedStepsCount = stepsSelected.length
  const ttftQuality: OverviewResult["ttft"]["quality"] =
    cov.ttftRecorded === 0 && cov.ttftApprox === 0
      ? "unavailable"
      : cov.ttftApprox === 0
        ? "recorded"
        : cov.ttftRecorded === 0
          ? "approx"
          : "mixed"
  const genQuality: OverviewResult["generation"]["quality"] =
    cov.genRecorded === 0 && cov.genApprox === 0
      ? "unavailable"
      : cov.genApprox === 0
        ? "recorded"
        : cov.genRecorded === 0
          ? "approx"
          : "mixed"

  const formats = [...new Set(dataset.sessions.map((s) => s.store))].sort()
  const database: CoverageInfo["database"] = ctx.database ?? {
    sessions: dataset.sessions.length,
    projects: new Set(dataset.sessions.map((s) => s.projectId).filter(Boolean)).size,
    dataStart: globalDataStart,
    dataEnd: dataset.sessions.reduce<number | null>((max, s) => (max == null || s.timeUpdated > max ? s.timeUpdated : max), null),
    formats,
    stateRows: 0,
    liveEvents: 0,
    cacheAgeMs: null,
  }

  const coverage: CoverageInfo = {
    steps: selectedStepsCount,
    ttftRecorded: cov.ttftRecorded,
    ttftApprox: cov.ttftApprox,
    ttftMissing: cov.ttftMissing,
    genRecorded: cov.genRecorded,
    genApprox: cov.genApprox,
    genMissing: cov.genMissing,
    completed: cov.completed,
    incomplete: cov.incomplete,
    failed: cov.failed,
    staleCompletions: cov.stale,
    toolCalls: cov.toolCalls,
    toolEnded: cov.toolEnded,
    toolOpen: cov.toolOpen,
    delegatedCalls,
    sources: cov.sources,
    database,
  }

  const notes: string[] = []
  if (selectedStepsCount > 0) {
    const pct = Math.round((cov.ttftRecorded / selectedStepsCount) * 100)
    if (cov.ttftApprox > 0) {
      notes.push(
        `TTFT is directly recorded for ${cov.ttftRecorded} of ${selectedStepsCount} steps in this view (${pct}%). ${cov.ttftApprox} steps use the first observable output part as an approximation (an upper bound).`,
      )
    }
    if (cov.genApprox > 0) {
      notes.push(
        `Generation speed is measured from the streamed boundary for ${cov.genRecorded} steps; ${cov.genApprox} older steps are approximated from step settlement.`,
      )
    }
    if (cov.incomplete > 0) notes.push(`${cov.incomplete} step(s) have no recorded completion; an unsettled step only counts as live work while it started within the last 15 minutes (older dangling steps are ignored beyond their last recorded timestamp).`)
    if (cov.failed > 0) notes.push(`${cov.failed} failed or aborted step(s) are included; waits before a first token are counted as overhead.`)
    if (cov.stale > 0) notes.push(`${cov.stale} step(s) had a completion time far past every recorded activity boundary (delayed idle persistence in older releases); those completion times were clamped to the last observed boundary.`)
    if (delegatedCalls > 0) notes.push(`${delegatedCalls} subagent delegation call(s) are excluded from tool time and represented by their child sessions instead.`)
    if (uncoveredSubagentCalls > 0) notes.push(`${uncoveredSubagentCalls} subagent call(s) had no separate child session recorded (older releases); their wait time is counted under other tools.`)
    if (overlappingToolSteps.size > 0) {
      notes.push(
        `${overlappingToolSteps.size} step(s) executed tools before the stream ended (such as ACP/multi-turn steps or parallel tool dispatch); executing tool intervals are attributed to shell/tools rather than model generation, while raw generation spans and tok/s may still include tool time or inter-tool waits.`,
      )
    }
    if (dataset.turns.length > 0 && !dataset.turns.some((t) => t.endSource === "idle") && dataset.sessions.some((s) => s.store === "v1" || (!!s.version && s.version.startsWith("1.")))) {
      notes.push("This data predates OpenCode's idle markers; turn windows are reconstructed from prompt and activity timestamps.")
    }
  }
  if (activeMs === 0 && selectedStepsCount > 0) {
    notes.push("Selected steps fall outside the active windows (for example when filtering by a model that was only used in gaps).")
  }

  const workMs = totalLength(ttftTagged) + totalLength(modelTagged) + shellWorkMs + toolsWorkMs + totalLength(compactionTagged) + totalLength(failedTagged) + totalLength(settleTagged)
  const rootIds = new Set([...activeSessionIds].map((id) => rootOf(sessionsById, id)))
  const subagentCount = [...activeSessionIds].filter((id) => sessionsById.get(id)?.parentId != null).length

  const options = ctx.options ?? { models: [], providers: [], efforts: [], agents: [], projects: [] }

  // ---- Live tail --------------------------------------------------------------------------------
  // Open intervals counted above all start at or before `now`, so at any future instant T each
  // category covers `(now, min(T, cap)]` and the open turn windows cover `(now, min(T, windowCap)]`.
  // Clients extrapolate growth from this in O(categories) until the next overview refresh.
  const rolling = range.kind === "last24h" || range.kind === "last7d" || range.kind === "last30d"
  const liveTailCaps: Record<LiveCategory, number> = {
    ttft: Math.max(now, liveCaps.ttft),
    model: Math.max(now, liveCaps.model),
    shell: Math.max(now, liveCaps.shell),
    tools: Math.max(now, liveCaps.tools),
    compaction: Math.max(now, liveCaps.compaction),
  }
  const liveTailStreamCaps = {
    shell: Math.max(now, liveStreamCaps.shell),
    tools: Math.max(now, liveStreamCaps.tools),
  }
  const liveTailGlowCaps: Record<LiveCategory, number> = {
    ttft: Math.max(now, liveGlowCaps.ttft),
    model: Math.max(now, liveGlowCaps.model),
    shell: Math.max(now, liveGlowCaps.shell),
    tools: Math.max(now, liveGlowCaps.tools),
    compaction: Math.max(now, liveGlowCaps.compaction),
  }
  const liveTailWindowCap = Math.max(now, liveWindowCap)
  const nowInRange = rolling || ((range.from == null || now >= range.from) && (range.to == null || now < range.to))
  const liveActive: LiveActiveCategory[] = []
  if (nowInRange && liveTailWindowCap > now) {
    // Glow for every category with work actually executing, plus the highest-priority category
    // whose wall-clock share is growing at this instant (covers streaming tool-argument tails).
    const activeSet = new Set<LiveCategory>()
    for (const category of LIVE_CATEGORY_ORDER) {
      if (liveTailGlowCaps[category] > now) activeSet.add(category)
    }
    const capOrder: Array<[LiveCategory, number]> = [
      ["ttft", liveTailCaps.ttft],
      ["shell", liveTailCaps.shell],
      ["tools", liveTailCaps.tools],
      ["model", liveTailCaps.model],
      ["shell", liveTailStreamCaps.shell],
      ["tools", liveTailStreamCaps.tools],
      ["compaction", liveTailCaps.compaction],
    ]
    for (const [category, cap] of capOrder) {
      if (cap > now) {
        activeSet.add(category)
        break
      }
    }
    for (const category of LIVE_CATEGORY_ORDER) {
      if (activeSet.has(category)) liveActive.push(category)
    }
    if (liveActive.length === 0) liveActive.push("overhead")
  }
  const liveTail: LiveTail = {
    at: now,
    windowCap: liveTailWindowCap,
    caps: liveTailCaps,
    streamCaps: liveTailStreamCaps,
    glowCaps: liveTailGlowCaps,
    rolling,
    rangeFrom: rolling ? null : range.from,
    rangeTo: rolling ? null : range.to,
  }

  return {
    generatedAt: Date.now(),
    now,
    tzOffsetMinutes: new Date(now).getTimezoneOffset(),
    range: {
      kind: range.kind,
      from: range.from,
      to: range.to,
      label: scopeLabel,
      days: range.from != null && range.to != null ? Math.max(0.01, Math.round(((range.to - range.from) / DAY) * 10) / 10) : null,
    },
    scope: {
      sessions: activeSessionIds.size,
      rootSessions: rootIds.size,
      subagentSessions: subagentCount,
      includeSubagents: filters.includeSubagents,
      filtered: recordFiltersActive,
      filters: {
        models: filters.models,
        providers: filters.providers,
        efforts: filters.efforts,
        projects: filters.projects,
        agents: filters.agents,
      },
    },
    active: {
      ms: Math.round(activeMs),
      workMs: Math.round(workMs),
      concurrency: activeMs > 0 ? round(workMs / activeMs, 2) : null,
      turns: turnsCounted,
      prompts: turnsInScope.filter((t) => t.trigger === "user").length,
      steps: selectedStepsCount,
      tools: selectedTools.length,
      shellCalls,
      compactions: compactionsSelected.length,
    },
    categories: categoryRows,
    ttft: {
      effective: roundSummary(ttftEff),
      recorded: roundSummary(ws(ttftRecordedValues)),
      approx: roundSummary(ws(ttftApproxValues)),
      coverage: {
        recorded: cov.ttftRecorded,
        approx: cov.ttftApprox,
        unavailable: cov.ttftMissing,
        total: selectedStepsCount,
      },
      quality: ttftQuality,
      histogram: histogram(ttftAll),
    },
    generation: {
      effective: roundSummary(genEff),
      recorded: roundSummary(ws(genRecordedValues)),
      approx: roundSummary(ws(genApproxValues)),
      tokens: speedTokens,
      genMs: Math.round(speedMs),
      speed: round(effectiveSpeed, 2),
      medianStepSpeed: round(medianStepSpeed, 2),
      quality: genQuality,
      coverage: {
        recorded: cov.genRecorded,
        approx: cov.genApprox,
        unavailable: cov.genMissing,
        total: selectedStepsCount,
      },
    },
    shell: {
      summary: roundSummary(shellSummary),
      wallMs: Math.round(attr("shell").total),
      share: share(attr("shell").total),
      workMs: Math.round(shellWorkMs),
      errors: shellErrors,
      calls: shellCalls,
      open: shellOpen,
      byTool: [...shellStats.entries()]
        .map(([name, e]) => ({ name, count: e.count, totalMs: Math.round(e.totalMs), avgMs: round(e.count ? e.totalMs / e.count : null, 1), errors: e.errors }))
        .sort((a, b) => b.totalMs - a.totalMs),
    },
    tools: {
      summary: roundSummary(toolsSummary),
      wallMs: Math.round(attr("tools").total),
      share: share(attr("tools").total),
      workMs: Math.round(toolsWorkMs),
      calls: toolsCalls,
      errors: toolsErrors,
      byName: [...toolStats.entries()]
        .map(([name, e]) => ({ name, count: e.count, totalMs: Math.round(e.totalMs), avgMs: round(e.count ? e.totalMs / e.count : null, 1), errors: e.errors }))
        .sort((a, b) => b.totalMs - a.totalMs)
        .slice(0, 14),
      delegated: { calls: delegatedCalls, workMs: Math.round(delegatedWorkMs) },
    },
    compaction: {
      count: compactionsSelected.length,
      wallMs: Math.round(compactionWall),
      share: share(compactionWall),
      summary: roundSummary(compSummary),
      errors: compactionsSelected.filter((c) => c.comp.status === "failed").length,
    },
    overhead: {
      wallMs: Math.round(overheadTotal),
      share: share(overheadTotal),
      kinds: [
        { key: "failed", label: "Waits that produced no first token", ms: Math.round(totalLength(failedCovered)), share: share(totalLength(failedCovered)) },
        { key: "settle", label: "Post-stream settlement & dispatch", ms: Math.round(totalLength(settleCovered)), share: share(totalLength(settleCovered)) },
        { key: "other", label: "Unclassified gaps (retries, rate limits, internal prep)", ms: Math.round(totalLength(otherCovered)), share: share(totalLength(otherCovered)) },
      ],
      failedSteps: cov.failed,
      failedStepMs: Math.round(totalLength(failedTagged)),
      retryLikeSteps: cov.ttftMissing + cov.failed,
    },
    models: modelRows,
    groups: {
      providers: groupRows(providerGroups, (key) => key || "unknown", (key) => modelAttrByProvider.get(key) ?? 0),
      agents: groupRows(agentGroups, (key) => key || "unknown"),
      projects: groupRows(projectGroups, (key) => projectNames.get(key) ?? (key === "unknown" ? "Unknown project" : key.slice(0, 8))),
      efforts: groupRows(effortGroups, (key) => effortLabel(key)),
    },
    trend: { granularity, buckets: trendBuckets },
    sessions: trimmedSessions,
    coverage,
    options,
    live: { inFlightSteps, inFlightTools, active: liveActive, tail: liveTail },
    notes,
  }
}

// ------------------------------------------------------------------------------------------------
// Filter option extraction (whole cache)
// ------------------------------------------------------------------------------------------------

export function buildOptions(dataset: Dataset): OverviewResult["options"] {
  const models = new Map<string, FilterOption>()
  const providers = new Map<string, FilterOption>()
  const efforts = new Map<string, FilterOption>()
  const agents = new Map<string, FilterOption>()
  const projects = new Map<string, FilterOption>()
  const bump = (map: Map<string, FilterOption>, value: string, label: string) => {
    const cur = map.get(value)
    if (cur) cur.count++
    else map.set(value, { value, label, count: 1 })
  }
  for (const step of dataset.steps) {
    const info = stepModel(step)
    bump(models, info.base, info.base)
    bump(providers, info.providerId, info.providerId)
    bump(efforts, info.effort, effortLabel(info.effort))
    bump(agents, step.agent || "unknown", step.agent || "unknown")
  }
  for (const s of dataset.sessions) {
    if (s.projectId) bump(projects, s.projectId, s.projectName || s.directory || s.projectId.slice(0, 8))
  }
  const sorted = (map: Map<string, FilterOption>) => [...map.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
  return {
    models: sorted(models),
    providers: sorted(providers),
    efforts: sorted(efforts),
    agents: sorted(agents),
    projects: sorted(projects),
  }
}

export { DAY, HOUR }
