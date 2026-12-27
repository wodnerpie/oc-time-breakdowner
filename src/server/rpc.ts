/**
 * RPC contract exposed to OpenCode Desktop: `POST /api/rpc/oc-time-breakdowner/<method>`.
 * The Desktop half calls these through `Server.RpcAsync("oc-time-breakdowner", method, input)`.
 *
 * Input/output validation is pass-through on purpose: OpenCode's RPC layer
 * requires a schema, while the payloads here are JSON produced and consumed by
 * this plugin's own UI. Handlers still validate the fields they rely on.
 */
import type { OverviewResult, QuerySpec } from "../core/aggregate.ts"
import type { Engine } from "./engine.ts"
import type { LiveCollector } from "./live.ts"

export const RPC_ID = "oc-time-breakdowner"
export const PLUGIN_VERSION = "0.1.0"

const PASS_THROUGH = {
  "~standard": {
    version: 1,
    vendor: "oc-time-breakdowner",
    validate(value: unknown) {
      return { value }
    },
  },
} as const

export const rpcDefinition = {
  id: RPC_ID,
  methods: {
    overview: { input: PASS_THROUGH, output: PASS_THROUGH },
    live: { input: PASS_THROUGH, output: PASS_THROUGH },
    status: { input: PASS_THROUGH, output: PASS_THROUGH },
    sync: { input: PASS_THROUGH, output: PASS_THROUGH },
    timeline: { input: PASS_THROUGH, output: PASS_THROUGH },
    findSessions: { input: PASS_THROUGH, output: PASS_THROUGH },
  },
  events: {},
} as const

export interface StatusResult {
  ok: boolean
  version: string
  pluginId: string
  source: {
    path: string
    exists: boolean
    sizeBytes: number | null
    opencodeVersion: string | null
    eventRows: number | null
    tables: string[]
  }
  sync: ReturnType<Engine["syncInfo"]>
  counts: { sessions: number; steps: number; tools: number; compactions: number; shells: number; turns: number }
  live: ReturnType<LiveCollector["snapshot"]>
  cachePath: string
  error?: string
}

/** Strip `undefined` members so the host's strict JSON response codec accepts the payload. */
function clean<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function sanitizeInput(input: unknown): QuerySpec {
  const raw = (input && typeof input === "object" ? input : {}) as any
  const range = raw.range && typeof raw.range === "object" ? raw.range : { kind: "all" }
  const kind = ["current", "last24h", "last7d", "last30d", "all", "custom", "session"].includes(range.kind) ? range.kind : "all"
  const filters = raw.filters && typeof raw.filters === "object" ? raw.filters : {}
  const arr = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, 64) : undefined
  return {
    range: {
      kind,
      from: typeof range.from === "number" && Number.isFinite(range.from) ? range.from : null,
      to: typeof range.to === "number" && Number.isFinite(range.to) ? range.to : null,
      sessionId: typeof range.sessionId === "string" ? range.sessionId : null,
    },
    filters: {
      models: arr(filters.models),
      providers: arr(filters.providers),
      efforts: arr(filters.efforts),
      projects: arr(filters.projects),
      agents: arr(filters.agents),
      includeSubagents: filters.includeSubagents !== false,
    },
  }
}

export function createHandlers(engine: Engine, collector: LiveCollector) {
  const liveDirty = () => collector.dirtySessionIds()
  return {
    async overview(input: unknown): Promise<OverviewResult> {
      const query = sanitizeInput(input)
      // A live event newer than the last sync may not be in the cache/projection yet:
      // don't let the short max-age skip return a stale snapshot during an active turn.
      const sync = engine.syncInfo()
      const lastSyncStarted = sync.lastSync ? sync.lastSync.startedAt : 0
      const lastLiveEvent = collector.snapshot().lastEventAt ?? 0
      const maxAgeMs = lastLiveEvent > lastSyncStarted ? 0 : 1200
      await engine.ensureSynced({ maxAgeMs, extraDirty: liveDirty() })
      return clean(engine.overview(query, Date.now(), collector.liveSnapshot()))
    },

    /** Fast live-state refresh from the dataset snapshot + in-memory collector events (no DB read). */
    async live(input: unknown) {
      const query = sanitizeInput(input)
      return clean(engine.liveState(collector.liveSnapshot(), query))
    },

    async status(): Promise<StatusResult> {
      let syncError: string | undefined
      try {
        // Never block a status poll behind an in-flight (initial) sync: the dashboard
        // polls status to draw reconstruction progress while `overview` waits for it.
        if (!engine.isSyncing()) {
          const sync = await engine.ensureSynced({ maxAgeMs: 2500, extraDirty: liveDirty() })
          if (!sync.ok) syncError = sync.error
        }
      } catch (error) {
        syncError = error instanceof Error ? error.message : String(error)
      }
      const source = engine.sourceStatus()
      const dataset = engine.dataset()
      return clean({
        ok: !syncError,
        version: PLUGIN_VERSION,
        pluginId: RPC_ID,
        source: {
          path: source.path,
          exists: source.exists,
          sizeBytes: source.sizeBytes,
          opencodeVersion: source.opencodeVersion,
          eventRows: source.eventRows,
          tables: source.schema.tables,
        },
        sync: engine.syncInfo(),
        counts: {
          sessions: dataset.sessions.length,
          steps: dataset.steps.length,
          tools: dataset.tools.length,
          compactions: dataset.compactions.length,
          shells: dataset.shells.length,
          turns: dataset.turns.length,
        },
        live: collector.snapshot(),
        cachePath: engine.cache.cachePath,
        error: syncError,
      })
    },

    async sync(_input?: unknown) {
      const result = await engine.ensureSynced({ force: true, extraDirty: liveDirty() })
      if (result.extracted > 0 || result.removed > 0) engine.reload()
      return clean({
        result,
        counts: {
          sessions: engine.dataset().sessions.length,
          steps: engine.dataset().steps.length,
          tools: engine.dataset().tools.length,
        },
      })
    },

    async timeline(input: unknown) {
      const raw = (input && typeof input === "object" ? input : {}) as any
      const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : ""
      const limit = typeof raw.limit === "number" ? raw.limit : 250
      await engine.ensureSynced({ maxAgeMs: 1500, extraDirty: liveDirty() })
      if (!sessionId) return { session: null, total: 0, steps: [] }
      return clean(engine.timeline(sessionId, limit))
    },

    async findSessions(input: unknown) {
      const raw = (input && typeof input === "object" ? input : {}) as any
      const query = typeof raw.query === "string" ? raw.query : ""
      const limit = typeof raw.limit === "number" ? raw.limit : 40
      await engine.ensureSynced({ maxAgeMs: 4000, extraDirty: liveDirty() })
      return clean(engine.findSessions(query, limit))
    },
  }
}
