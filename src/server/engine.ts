/**
 * Engine: wires the read-only OpenCode source, the incremental analytics
 * cache, live-event overlays and the aggregation engine together. One engine
 * instance lives in the server plugin process and serializes syncs.
 */
import {
  aggregate,
  buildOptions,
  effectiveFirstToken,
  generationOf,
  isFailedStep,
  type Dataset,
  type OverviewResult,
  type QuerySpec,
} from "../core/aggregate.ts"
import { SHELL_TOOL_NAMES, SUBAGENT_TOOL_NAMES } from "../core/extract.ts"
import { buildDbLiveSnapshot, computeLiveState, pendingFirstTokens, type CollectorLiveSnapshot, type DbLiveSnapshot } from "../core/live.ts"
import type { SessionBundle } from "../core/types.ts"
import { SourceReader, defaultDbPath, type SourceStatus } from "./source.ts"
import { CacheStore, defaultCacheDir } from "./store.ts"

export interface EngineOptions {
  dbPath?: string
  cacheDir?: string
  /** Sessions touched within this window are always re-read (covers projections whose session row lags). */
  recentWindowMs?: number
}

export interface SyncResult {
  ok: boolean
  skipped: boolean
  error?: string
  startedAt: number
  durationMs: number
  totalSessions: number
  cachedSessions: number
  dirtySessions: number
  extracted: number
  failed: number
  removed: number
  liveFieldsFilled: number
  full: boolean
  mode: "noop" | "incremental" | "full"
}

export class Engine {
  readonly source: SourceReader
  readonly cache: CacheStore
  readonly recentWindowMs: number
  private data: Dataset | null = null
  private optionsCache: OverviewResult["options"] | null = null
  private liveDbCache: DbLiveSnapshot | null = null
  private syncing: Promise<SyncResult> | null = null
  private lastSync: SyncResult | null = null
  private lastFullSyncAt: number | null = null
  private progress: { running: boolean; done: number; total: number; startedAt: number | null } = {
    running: false,
    done: 0,
    total: 0,
    startedAt: null,
  }

  constructor(options: EngineOptions = {}) {
    this.source = new SourceReader(options.dbPath ?? defaultDbPath())
    this.cache = new CacheStore(options.cacheDir ?? defaultCacheDir())
    this.recentWindowMs = options.recentWindowMs ?? 20 * 60_000
  }

  close() {
    this.source.close()
    this.cache.close()
  }

  /** True while a sync (initial reconstruction or incremental refresh) is running. */
  isSyncing(): boolean {
    return this.syncing != null
  }

  /** Run an incremental sync unless the last one finished within `maxAgeMs`. */
  async ensureSynced(options: { maxAgeMs?: number; force?: boolean; extraDirty?: Iterable<string>; onProgress?: (done: number, total: number) => void } = {}): Promise<SyncResult> {
    const maxAgeMs = options.maxAgeMs ?? 2000
    if (this.syncing) return this.syncing
    const lastAt = this.cache.metaNumber("lastSyncAt")
    const now = Date.now()
    if (!options.force && lastAt != null && now - lastAt < maxAgeMs && this.lastSync && this.data) {
      return { ...this.lastSync, skipped: true, mode: "noop" }
    }
    this.syncing = this.runSync(options.force ?? false, options.extraDirty ?? [], options.onProgress).finally(() => {
      this.syncing = null
    })
    return this.syncing
  }

  private async runSync(force: boolean, extraDirty: Iterable<string>, onProgress?: (done: number, total: number) => void): Promise<SyncResult> {
    const startedAt = Date.now()
    const result: SyncResult = {
      ok: false,
      skipped: false,
      startedAt,
      durationMs: 0,
      totalSessions: 0,
      cachedSessions: 0,
      dirtySessions: 0,
      extracted: 0,
      failed: 0,
      removed: 0,
      liveFieldsFilled: 0,
      full: false,
      mode: "incremental",
    }
    try {
      if (!this.source.exists()) {
        result.error = `OpenCode database not found at ${this.source.dbPath}`
        result.durationMs = Date.now() - startedAt
        this.lastSync = result
        this.progress = { running: false, done: 0, total: 0, startedAt: null }
        return result
      }
      const status = this.source.status()
      const sessions = this.source.listSessions()
      result.totalSessions = sessions.length
      const incoming = new Map(sessions.map((s) => [s.id, s]))
      const cached = this.cache.cachedSessionDigests()
      result.cachedSessions = cached.size
      const full = force || cached.size === 0 || this.cache.meta("fullSyncDone") !== "1"
      result.full = full
      const extra = new Set(extraDirty)
      const cutoff = Date.now() - this.recentWindowMs
      const lastExtracted = this.cache.metaNumber("lastSyncStartedAt") ?? 0

      const dirty: typeof sessions = []
      for (const session of sessions) {
        const digest = cached.get(session.id)
        if (!digest) {
          dirty.push(session)
          continue
        }
        if (digest.timeUpdated !== session.timeUpdated || digest.version !== session.version || digest.store !== session.store) {
          dirty.push(session)
          continue
        }
        if (session.timeUpdated >= cutoff || extra.has(session.id)) dirty.push(session)
      }
      if (extra.has("*") && !full) {
        // Live collector saw a session we do not know yet: nothing more to do, new sessions are caught above.
      }
      // Orphans: cached sessions no longer present in the source database.
      const orphanIds = [...cached.keys()].filter((id) => !incoming.has(id))
      for (const id of orphanIds) {
        this.cache.deleteSession(id)
        result.removed++
      }

      result.dirtySessions = dirty.length
      this.cache.setMeta("lastSyncStartedAt", startedAt)
      this.progress = { running: true, done: 0, total: dirty.length, startedAt }
      let lastProgress = 0
      const applied: SessionBundle[] = []
      for (const session of dirty) {
        try {
          const bundle = this.source.readSessionBundle(session)
          if (bundle) {
            result.liveFieldsFilled += this.cache.applyLiveOverlay(bundle)
            this.cache.replaceSession(bundle, Date.now())
            applied.push(bundle)
          } else {
            this.cache.upsertSessionRow(session, Date.now())
            applied.push({ session, steps: [], tools: [], compactions: [], shells: [], turns: [], warnings: [] })
          }
          result.extracted++
        } catch (error) {
          result.failed++
          // Keep going: one malformed session must not block the rest of the history.
          if (result.failed <= 3) console.error("[oc-time-breakdowner] failed to extract session", session.id, error)
        }
        const done = result.extracted + result.failed
        this.progress.done = done
        if (onProgress && done - lastProgress >= 25) {
          lastProgress = done
          try {
            onProgress(done, dirty.length)
          } catch {
            // progress callbacks are best effort
          }
        }
      }
      const finishedAt = Date.now()
      this.cache.setMeta("lastSyncAt", finishedAt)
      if (full && result.failed === 0) this.cache.setMeta("fullSyncDone", "1")
      this.cache.setMeta("dataStart", sessions.reduce<number | null>((m, s) => (m == null || s.timeCreated < m ? s.timeCreated : m), null))
      this.cache.setMeta("dataEnd", sessions.reduce<number | null>((m, s) => (m == null || s.timeUpdated > m ? s.timeUpdated : m), null))
      this.cache.setMeta("stateRows", status.eventRows ?? 0)
      this.cache.setMeta("opencodeVersion", status.opencodeVersion ?? "")

      if (result.extracted > 0 || result.removed > 0 || !this.data) {
        // Full rebuilds (cold start / explicit resync) reload everything from the cache.
        // Incremental syncs update the in-memory dataset in place from the bundles just
        // extracted: reloading all rows from SQLite would cost far more than the sync itself.
        if (!this.data || full) this.reload()
        else this.applyDatasetChanges(applied, orphanIds)
      }
      result.ok = true
      result.mode = result.extracted > 0 || result.removed > 0 || result.failed > 0 ? (full ? "full" : "incremental") : "noop"
      result.durationMs = Date.now() - startedAt
      this.lastSync = result
      this.progress = { running: false, done: dirty.length, total: dirty.length, startedAt }
      return result
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error)
      result.durationMs = Date.now() - startedAt
      this.lastSync = result
      this.progress = { ...this.progress, running: false }
      return result
    }
  }

  reload() {
    this.data = this.cache.loadDataset()
    this.optionsCache = buildOptions(this.data)
    this.liveDbCache = buildDbLiveSnapshot(this.data)
  }

  /** Update the in-memory dataset for a few incrementally synced sessions without a full SQLite reload. */
  private applyDatasetChanges(applied: SessionBundle[], removedIds: string[]) {
    if (!this.data) {
      this.reload()
      return
    }
    const touched = new Set<string>(removedIds)
    for (const bundle of applied) touched.add(bundle.session.id)
    if (touched.size === 0) return
    const data = this.data
    const keepSession = <T extends { sessionId: string }>(rows: T[]): T[] => {
      let dirty = false
      for (const row of rows) {
        if (touched.has(row.sessionId)) {
          dirty = true
          break
        }
      }
      return dirty ? rows.filter((row) => !touched.has(row.sessionId)) : rows
    }
    const hadSessions = data.sessions.some((s) => touched.has(s.id))
    const nextSessions = [...(hadSessions ? data.sessions.filter((s) => !touched.has(s.id)) : data.sessions)]
    const nextSteps = [...keepSession(data.steps)]
    const nextTools = [...keepSession(data.tools)]
    const nextCompactions = [...keepSession(data.compactions)]
    const nextShells = [...keepSession(data.shells)]
    const nextTurns = [...keepSession(data.turns)]
    for (const bundle of applied) {
      nextSessions.push(bundle.session)
      nextSteps.push(...bundle.steps)
      nextTools.push(...bundle.tools)
      nextCompactions.push(...bundle.compactions)
      nextShells.push(...bundle.shells)
      nextTurns.push(...bundle.turns)
    }
    data.sessions = nextSessions
    data.steps = nextSteps
    data.tools = nextTools
    data.compactions = nextCompactions
    data.shells = nextShells
    data.turns = nextTurns
    this.optionsCache = buildOptions(data)
    this.liveDbCache = buildDbLiveSnapshot(data)
  }

  dataset(): Dataset {
    if (!this.data) this.reload()
    return this.data!
  }

  liveDb(): DbLiveSnapshot {
    if (!this.liveDbCache) this.reload()
    return this.liveDbCache!
  }

  /** Fast live state (open categories + extrapolation tail) from the dataset snapshot + collector events. */
  liveState(collectorState: CollectorLiveSnapshot, query: QuerySpec, now: number = Date.now()): { now: number; live: OverviewResult["live"] } {
    this.dataset()
    return { now, live: computeLiveState(this.liveDb(), collectorState, query, now) }
  }

  options(): OverviewResult["options"] {
    if (!this.optionsCache) this.reload()
    return this.optionsCache!
  }

  sourceStatus(): SourceStatus {
    return this.source.exists()
      ? this.source.status()
      : { path: this.source.dbPath, exists: false, sizeBytes: null, schema: { hasSessionV2: false, hasSessionMessage: false, hasSessionPart: false, hasSessionV1: false, hasMessageV1: false, hasPartV1: false, hasEvent: false, hasProject: false, tables: [] }, eventRows: null, opencodeVersion: null }
  }

  overview(query: QuerySpec, now: number = Date.now(), collectorState?: CollectorLiveSnapshot): OverviewResult {
    const dataset = this.dataset()
    const live = this.cache.liveCounts()
    const status = this.sourceStatus()
    const projects = new Set(dataset.sessions.map((s) => s.projectId).filter(Boolean)).size
    const result = aggregate(dataset, query, {
      now,
      options: this.options(),
      pendingFirstToken: collectorState ? pendingFirstTokens(collectorState) : undefined,
      database: {
        sessions: dataset.sessions.length,
        projects,
        dataStart: dataset.sessions.reduce<number | null>((m, s) => (m == null || s.timeCreated < m ? s.timeCreated : m), null),
        dataEnd: dataset.sessions.reduce<number | null>((m, s) => (m == null || s.timeUpdated > m ? s.timeUpdated : m), null),
        formats: [...new Set(dataset.sessions.map((s) => s.store))].sort(),
        stateRows: status.eventRows ?? 0,
        liveEvents: live.steps + live.tools,
        cacheAgeMs: null,
      },
    })
    result.coverage.database.cacheAgeMs =
      this.cache.metaNumber("lastSyncAt") != null ? Date.now() - (this.cache.metaNumber("lastSyncAt") as number) : null
    return result
  }

  /** Per-step detail for one session (newest first) used by the session drill-down view. */
  timeline(sessionId: string, limit = 250) {
    const dataset = this.dataset()
    const session = dataset.sessions.find((s) => s.id === sessionId) ?? null
    if (!session) return { session: null, total: 0, steps: [] as any[] }
    const steps = dataset.steps.filter((s) => s.sessionId === sessionId)
    const toolsByMessage = new Map<string, typeof dataset.tools>()
    for (const tool of dataset.tools) {
      if (tool.sessionId !== sessionId) continue
      const list = toolsByMessage.get(tool.messageId)
      if (list) list.push(tool)
      else toolsByMessage.set(tool.messageId, [tool])
    }
    const rows = steps
      .slice()
      .sort((a, b) => b.created - a.created)
      .slice(0, Math.max(1, Math.min(1000, limit)))
      .map((step) => {
        const first = effectiveFirstToken(step)
        const gen = generationOf(step)
        const tools = toolsByMessage.get(step.id) ?? []
        let toolMs = 0
        let shellMs = 0
        let shellCount = 0
        let delegated = 0
        for (const tool of tools) {
          if (SUBAGENT_TOOL_NAMES.has(tool.name)) {
            delegated++
            continue
          }
          const start = tool.ran ?? tool.created
          const end = tool.completed ?? start
          const d = Math.max(0, end - start)
          toolMs += d
          if (SHELL_TOOL_NAMES.has(tool.name)) {
            shellMs += d
            shellCount++
          }
        }
        const genTokens = step.tokens.output + step.tokens.reasoning
        const speed = gen && gen.ms > 0 && genTokens > 0 ? genTokens / (gen.ms / 1000) : null
        return {
          id: step.id,
          created: step.created,
          turn: step.turn,
          agent: step.agent,
          model: `${step.providerId}/${step.modelId}`,
          effort: step.variant ?? "",
          ttftMs: first ? Math.max(0, first.at - step.created) : null,
          ttftSource: first?.source ?? null,
          genMs: gen?.ms ?? null,
          genSource: gen?.source ?? null,
          streamedMs: step.streamed != null ? step.streamed - step.created : null,
          totalMs: step.completed != null ? step.completed - step.created : null,
          finish: step.finish,
          error: step.errorType,
          failed: isFailedStep(step),
          incomplete: step.completed == null,
          stale: !!step.completedStale,
          live: !!step.live || step.completed == null,
          tokens: { input: step.tokens.input, output: step.tokens.output, reasoning: step.tokens.reasoning, cacheRead: step.tokens.cacheRead, cacheWrite: step.tokens.cacheWrite, generated: genTokens },
          speed: speed != null ? Math.round(speed * 100) / 100 : null,
          toolCount: tools.length,
          shellCount,
          toolMs: Math.round(toolMs),
          shellMs: Math.round(shellMs),
          delegated,
          toolNames: [...new Set(tools.filter((t) => !SUBAGENT_TOOL_NAMES.has(t.name)).map((t) => t.name))].slice(0, 6),
          source: step.source,
        }
      })
    return {
      session: {
        id: session.id,
        title: session.title,
        projectId: session.projectId,
        projectName: session.projectName,
        directory: session.directory,
        agent: session.agent,
        model: session.model,
        version: session.version,
        parentId: session.parentId,
        timeCreated: session.timeCreated,
        timeUpdated: session.timeUpdated,
        store: session.store,
      },
      total: steps.length,
      steps: rows,
    }
  }

  /** Search cached sessions by title, id, project, agent or model. */
  findSessions(query: string, limit = 40) {
    const q = (query ?? "").trim().toLowerCase()
    const tokens = q.split(/\s+/).filter(Boolean)
    const rows = this.dataset()
      .sessions.map((s) => ({ s, hay: `${s.title ?? ""} ${s.id} ${s.projectName ?? ""} ${s.directory ?? ""} ${s.agent ?? ""} ${s.model ?? ""}`.toLowerCase() }))
      .filter((r) => tokens.every((t) => r.hay.includes(t)))
      .sort((a, b) => b.s.timeUpdated - a.s.timeUpdated)
      .slice(0, Math.max(1, Math.min(200, limit)))
      .map((r) => ({
        id: r.s.id,
        title: r.s.title || "(untitled session)",
        projectId: r.s.projectId,
        project: r.s.projectName,
        agent: r.s.agent,
        version: r.s.version,
        parentId: r.s.parentId,
        timeCreated: r.s.timeCreated,
        timeUpdated: r.s.timeUpdated,
      }))
    return { sessions: rows, total: rows.length }
  }

  syncInfo() {
    return {
      lastSync: this.lastSync,
      lastSyncAt: this.cache.metaNumber("lastSyncAt"),
      fullSyncDone: this.cache.meta("fullSyncDone") === "1",
      syncing: this.syncing != null,
      progress: { ...this.progress, running: this.syncing != null && this.progress.running },
      cachePath: this.cache.cachePath,
      live: this.cache.liveCounts(),
      sessionCount: this.cache.sessionCount(),
      opencodeVersion: this.cache.meta("opencodeVersion") || null,
      dataStart: this.cache.metaNumber("dataStart"),
      dataEnd: this.cache.metaNumber("dataEnd"),
    }
  }
}
