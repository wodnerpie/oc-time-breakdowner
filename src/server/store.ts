/**
 * Incremental analytics cache owned by the plugin, stored in its own SQLite
 * file (never inside OpenCode's database). One row set per OpenCode session;
 * a session is re-extracted only when OpenCode reports it changed or when it
 * was active inside the recent-activity window, so steady-state syncs read a
 * handful of sessions instead of the whole history.
 */
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type {
  CompactionRecord,
  ExtractionSource,
  SessionBundle,
  SessionRecord,
  ShellMessageRecord,
  StepRecord,
  Tokens,
  ToolRecord,
  TurnRecord,
} from "../core/types.ts"
import { EMPTY_TOKENS } from "../core/types.ts"
import type { Dataset } from "../core/aggregate.ts"

export const CACHE_SCHEMA_VERSION = 4

export interface LiveStepRow {
  messageId: string
  sessionId: string
  created: number | null
  firstToken: number | null
  streamed: number | null
  completed: number | null
  finish: string | null
  tokens: Tokens | null
}

export interface LiveToolRow {
  id: string
  sessionId: string
  messageId: string
  created: number | null
  ran: number | null
  completed: number | null
  status: string | null
}

export function defaultCacheDir(): string {
  const explicit = process.env.OC_TIME_BREAKDOWNER_CACHE_DIR
  if (explicit && explicit.trim()) return explicit
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
    return path.join(base, "oc-time-breakdowner")
  }
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "oc-time-breakdowner")
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache")
  return path.join(base, "oc-time-breakdowner")
}

export class CacheStore {
  readonly db: Database
  readonly cachePath: string

  constructor(cacheDir: string = defaultCacheDir(), fileName = "cache.sqlite") {
    fs.mkdirSync(cacheDir, { recursive: true })
    this.cachePath = path.join(cacheDir, fileName)
    this.db = new Database(this.cachePath)
    this.db.exec("PRAGMA journal_mode = WAL")
    this.db.exec("PRAGMA synchronous = NORMAL")
    this.db.exec("PRAGMA busy_timeout = 5000")
    this.migrate()
  }

  close() {
    try {
      this.db.close()
    } catch {
      // ignore
    }
  }

  private migrate() {
    const version = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version
    if (version !== CACHE_SCHEMA_VERSION) {
      this.db.exec(`
        DROP TABLE IF EXISTS sessions;
        DROP TABLE IF EXISTS steps;
        DROP TABLE IF EXISTS tools;
        DROP TABLE IF EXISTS compactions;
        DROP TABLE IF EXISTS shells;
        DROP TABLE IF EXISTS turns;
        DROP TABLE IF EXISTS live_step_times;
        DROP TABLE IF EXISTS live_tool_times;
        DROP TABLE IF EXISTS meta;
      `)
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        project_id TEXT,
        project_name TEXT,
        directory TEXT,
        title TEXT,
        agent TEXT,
        model TEXT,
        version TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        store TEXT NOT NULL,
        synced_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS steps (
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        created INTEGER NOT NULL,
        first_token INTEGER,
        first_token_approx INTEGER,
        streamed INTEGER,
        completed INTEGER,
        finish TEXT,
        error_type TEXT,
        agent TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        variant TEXT,
        tokens TEXT NOT NULL,
        cost REAL NOT NULL,
        has_tools INTEGER NOT NULL,
        has_reasoning INTEGER NOT NULL,
        has_text INTEGER NOT NULL,
        source TEXT NOT NULL,
        live INTEGER NOT NULL DEFAULT 0,
        completed_stale INTEGER NOT NULL DEFAULT 0,
        turn INTEGER NOT NULL,
        PRIMARY KEY (session_id, id)
      );
      CREATE INDEX IF NOT EXISTS steps_created_idx ON steps(created);

      CREATE TABLE IF NOT EXISTS tools (
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        name TEXT NOT NULL,
        call_id TEXT,
        status TEXT NOT NULL,
        created INTEGER NOT NULL,
        ran INTEGER,
        completed INTEGER,
        source TEXT NOT NULL,
        live INTEGER NOT NULL DEFAULT 0,
        turn INTEGER NOT NULL,
        PRIMARY KEY (session_id, id)
      );
      CREATE INDEX IF NOT EXISTS tools_message_idx ON tools(message_id);

      CREATE TABLE IF NOT EXISTS compactions (
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        created INTEGER NOT NULL,
        completed INTEGER,
        status TEXT NOT NULL,
        reason TEXT,
        provider_id TEXT,
        model_id TEXT,
        variant TEXT,
        tokens TEXT,
        error_type TEXT,
        turn INTEGER NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      );

      CREATE TABLE IF NOT EXISTS shells (
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        shell_id TEXT,
        command TEXT,
        status TEXT NOT NULL,
        created INTEGER NOT NULL,
        completed INTEGER,
        exit_code INTEGER,
        background INTEGER NOT NULL,
        turn INTEGER NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      );

      CREATE TABLE IF NOT EXISTS turns (
        session_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        start INTEGER NOT NULL,
        end INTEGER,
        end_source TEXT NOT NULL,
        outcome TEXT,
        trigger TEXT NOT NULL,
        work_start INTEGER,
        work_end INTEGER,
        PRIMARY KEY (session_id, idx)
      );

      CREATE TABLE IF NOT EXISTS live_step_times (
        message_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        created INTEGER,
        first_token INTEGER,
        streamed INTEGER,
        completed INTEGER,
        finish TEXT,
        tokens TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS live_step_session_idx ON live_step_times(session_id);

      CREATE TABLE IF NOT EXISTS live_tool_times (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        created INTEGER,
        ran INTEGER,
        completed INTEGER,
        status TEXT,
        updated_at INTEGER NOT NULL
      );
    `)
    this.db.exec(`PRAGMA user_version = ${CACHE_SCHEMA_VERSION}`)
  }

  meta(key: string): string | null {
    const row = this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null
    return row?.value ?? null
  }

  metaNumber(key: string): number | null {
    const value = this.meta(key)
    if (value == null) return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }

  setMeta(key: string, value: string | number | null) {
    if (value == null) this.db.query("DELETE FROM meta WHERE key = ?").run(key)
    else
      this.db
        .query("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(key, String(value))
  }

  // ---- Writes -----------------------------------------------------------------------------------

  deleteSession(sessionId: string) {
    for (const table of ["sessions", "steps", "tools", "compactions", "shells", "turns"]) {
      this.db.query(`DELETE FROM ${table} WHERE ${table === "sessions" ? "id" : "session_id"} = ?`).run(sessionId)
    }
  }

  replaceSession(bundle: SessionBundle, syncedAt: number) {
    const tx = this.db.transaction((b: SessionBundle) => {
      const sid = b.session.id
      this.deleteSession(sid)
      const s = b.session
      this.db
        .query(
          `INSERT INTO sessions(id, parent_id, project_id, project_name, directory, title, agent, model, version, time_created, time_updated, store, synced_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(s.id, s.parentId, s.projectId, s.projectName, s.directory, s.title, s.agent, s.model, s.version, s.timeCreated, s.timeUpdated, s.store, syncedAt)

      const stepStmt = this.db.query(
        `INSERT INTO steps(session_id, id, seq, created, first_token, first_token_approx, streamed, completed, finish, error_type, agent, provider_id, model_id, variant, tokens, cost, has_tools, has_reasoning, has_text, source, live, completed_stale, turn)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      for (const st of b.steps) {
        stepStmt.run(
          st.sessionId, st.id, st.seq, st.created, st.firstToken, st.firstTokenApprox, st.streamed, st.completed, st.finish, st.errorType,
          st.agent, st.providerId, st.modelId, st.variant, JSON.stringify(st.tokens), st.cost, st.hasTools ? 1 : 0, st.hasReasoning ? 1 : 0,
          st.hasText ? 1 : 0, st.source, st.live ? 1 : 0, st.completedStale ? 1 : 0, st.turn,
        )
      }
      const toolStmt = this.db.query(
        `INSERT INTO tools(session_id, id, message_id, ordinal, name, call_id, status, created, ran, completed, source, live, turn)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      for (const t of b.tools) {
        toolStmt.run(t.sessionId, t.id, t.messageId, t.ordinal, t.name, t.callId, t.status, t.created, t.ran, t.completed, t.source, t.live ? 1 : 0, t.turn)
      }
      const compStmt = this.db.query(
        `INSERT INTO compactions(session_id, id, created, completed, status, reason, provider_id, model_id, variant, tokens, error_type, turn, source)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      for (const c of b.compactions) {
        compStmt.run(c.sessionId, c.id, c.created, c.completed, c.status, c.reason, c.providerId, c.modelId, c.variant, c.tokens ? JSON.stringify(c.tokens) : null, c.errorType, c.turn, c.source)
      }
      const shellStmt = this.db.query(
        `INSERT INTO shells(session_id, id, shell_id, command, status, created, completed, exit_code, background, turn, source)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      for (const sh of b.shells) {
        shellStmt.run(sh.sessionId, sh.id, sh.shellId, sh.command, sh.status, sh.created, sh.completed, sh.exitCode, sh.background ? 1 : 0, sh.turn, sh.source)
      }
      const turnStmt = this.db.query(
        `INSERT INTO turns(session_id, idx, start, end, end_source, outcome, trigger, work_start, work_end) VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      for (const t of b.turns) {
        turnStmt.run(t.sessionId, t.index, t.start, t.end, t.endSource, t.outcome, t.trigger, t.workStart, t.workEnd)
      }
    })
    tx(bundle)
  }

  /** Insert/replace a session row without touching its extracted records (used for incremental metadata). */
  upsertSessionRow(session: SessionRecord, syncedAt: number) {
    this.db
      .query(
        `INSERT INTO sessions(id, parent_id, project_id, project_name, directory, title, agent, model, version, time_created, time_updated, store, synced_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, project_id=excluded.project_id, project_name=excluded.project_name,
           directory=excluded.directory, title=excluded.title, agent=excluded.agent, model=excluded.model, version=excluded.version,
           time_created=excluded.time_created, time_updated=excluded.time_updated, store=excluded.store, synced_at=excluded.synced_at`,
      )
      .run(session.id, session.parentId, session.projectId, session.projectName, session.directory, session.title, session.agent, session.model, session.version, session.timeCreated, session.timeUpdated, session.store, syncedAt)
  }

  cachedSessionDigests(): Map<string, { timeUpdated: number; version: string | null; store: string }> {
    const map = new Map<string, { timeUpdated: number; version: string | null; store: string }>()
    for (const row of this.db.query("SELECT id, time_updated, version, store FROM sessions").all() as any[]) {
      map.set(row.id, { timeUpdated: Number(row.time_updated) || 0, version: row.version ?? null, store: row.store })
    }
    return map
  }

  // ---- Live overlays ----------------------------------------------------------------------------

  recordLiveStep(row: LiveStepRow, now: number) {
    this.db
      .query(
        `INSERT INTO live_step_times(message_id, session_id, created, first_token, streamed, completed, finish, tokens, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(message_id) DO UPDATE SET
           created=COALESCE(excluded.created, live_step_times.created),
           first_token=COALESCE(excluded.first_token, live_step_times.first_token),
           streamed=COALESCE(excluded.streamed, live_step_times.streamed),
           completed=COALESCE(excluded.completed, live_step_times.completed),
           finish=COALESCE(excluded.finish, live_step_times.finish),
           tokens=COALESCE(excluded.tokens, live_step_times.tokens),
           updated_at=excluded.updated_at`,
      )
      .run(row.messageId, row.sessionId, row.created, row.firstToken, row.streamed, row.completed, row.finish, row.tokens ? JSON.stringify(row.tokens) : null, now)
  }

  recordLiveTool(row: LiveToolRow, now: number) {
    this.db
      .query(
        `INSERT INTO live_tool_times(id, session_id, message_id, created, ran, completed, status, updated_at)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           created=COALESCE(excluded.created, live_tool_times.created),
           ran=COALESCE(excluded.ran, live_tool_times.ran),
           completed=COALESCE(excluded.completed, live_tool_times.completed),
           status=COALESCE(excluded.status, live_tool_times.status),
           updated_at=excluded.updated_at`,
      )
      .run(row.id, row.sessionId, row.messageId, row.created, row.ran, row.completed, row.status, now)
  }

  liveStepMap(sessionId: string): Map<string, any> {
    const map = new Map<string, any>()
    for (const r of this.db.query("SELECT * FROM live_step_times WHERE session_id = ?").all(sessionId) as any[]) map.set(r.message_id, r)
    return map
  }

  liveToolMap(sessionId: string): Map<string, any> {
    const map = new Map<string, any>()
    for (const r of this.db.query("SELECT * FROM live_tool_times WHERE session_id = ?").all(sessionId) as any[]) map.set(r.id, r)
    return map
  }

  /**
   * Fill timing fields that the database projection has not recorded (or only
   * approximated) with timestamps observed live by this plugin's event
   * collector. Returns how many fields were filled.
   */
  applyLiveOverlay(bundle: SessionBundle): number {
    const sid = bundle.session.id
    const liveSteps = this.liveStepMap(sid)
    const liveTools = this.liveToolMap(sid)
    let filled = 0
    for (const step of bundle.steps) {
      const live = liveSteps.get(step.id)
      if (!live) continue
      let touched = false
      if (step.firstToken == null && typeof live.first_token === "number") {
        step.firstToken = live.first_token
        touched = true
        filled++
      }
      if (step.streamed == null && typeof live.streamed === "number") {
        step.streamed = live.streamed
        touched = true
        filled++
      }
      if (step.completed == null && typeof live.completed === "number") {
        step.completed = live.completed
        step.finish = step.finish ?? live.finish ?? step.finish
        touched = true
        filled++
      }
      if (touched) step.live = true
    }
    for (const tool of bundle.tools) {
      const live = tool.callId ? liveTools.get(`${tool.messageId}|${tool.callId}`) : undefined
      if (!live) continue
      let touched = false
      if (tool.ran == null && typeof live.ran === "number") {
        tool.ran = live.ran
        touched = true
        filled++
      }
      if (tool.completed == null && typeof live.completed === "number") {
        tool.completed = live.completed
        tool.status = live.status ?? tool.status
        touched = true
        filled++
      }
      if (touched) tool.live = true
    }
    return filled
  }

  liveCounts(): { steps: number; tools: number } {
    const steps = (this.db.query("SELECT count(*) AS n FROM live_step_times").get() as { n: number }).n
    const tools = (this.db.query("SELECT count(*) AS n FROM live_tool_times").get() as { n: number }).n
    return { steps, tools }
  }

  // ---- Reads ------------------------------------------------------------------------------------

  sessionCount(): number {
    return (this.db.query("SELECT count(*) AS n FROM sessions").get() as { n: number }).n
  }

  loadDataset(): Dataset {
    const sessions: SessionRecord[] = (this.db.query("SELECT * FROM sessions").all() as any[]).map((r) => ({
      id: r.id,
      parentId: r.parent_id ?? null,
      projectId: r.project_id ?? null,
      projectName: r.project_name ?? null,
      directory: r.directory ?? null,
      title: r.title ?? null,
      agent: r.agent ?? null,
      model: r.model ?? null,
      version: r.version ?? null,
      timeCreated: Number(r.time_created) || 0,
      timeUpdated: Number(r.time_updated) || 0,
      store: r.store as SessionRecord["store"],
    }))

    const steps: StepRecord[] = (this.db.query("SELECT * FROM steps").all() as any[]).map((r) => ({
      sessionId: r.session_id,
      id: r.id,
      seq: Number(r.seq) || 0,
      created: Number(r.created) || 0,
      firstToken: r.first_token == null ? null : Number(r.first_token),
      firstTokenApprox: r.first_token_approx == null ? null : Number(r.first_token_approx),
      streamed: r.streamed == null ? null : Number(r.streamed),
      completed: r.completed == null ? null : Number(r.completed),
      finish: r.finish ?? null,
      errorType: r.error_type ?? null,
      agent: r.agent ?? "unknown",
      providerId: r.provider_id ?? "unknown",
      modelId: r.model_id ?? "unknown",
      variant: r.variant ?? null,
      tokens: parseTokens(r.tokens),
      cost: Number(r.cost) || 0,
      hasTools: !!r.has_tools,
      hasReasoning: !!r.has_reasoning,
      hasText: !!r.has_text,
      source: r.source as ExtractionSource,
      live: !!r.live,
      completedStale: !!r.completed_stale,
      turn: Number(r.turn) || 0,
    }))

    const tools: ToolRecord[] = (this.db.query("SELECT * FROM tools").all() as any[]).map((r) => ({
      sessionId: r.session_id,
      id: r.id,
      messageId: r.message_id,
      ordinal: Number(r.ordinal) || 0,
      name: r.name ?? "unknown",
      callId: r.call_id ?? null,
      status: r.status ?? "unknown",
      created: Number(r.created) || 0,
      ran: r.ran == null ? null : Number(r.ran),
      completed: r.completed == null ? null : Number(r.completed),
      source: r.source as ExtractionSource,
      live: !!r.live,
      turn: Number(r.turn) || 0,
    }))

    const compactions: CompactionRecord[] = (this.db.query("SELECT * FROM compactions").all() as any[]).map((r) => ({
      sessionId: r.session_id,
      id: r.id,
      created: Number(r.created) || 0,
      completed: r.completed == null ? null : Number(r.completed),
      status: r.status ?? "unknown",
      reason: r.reason ?? null,
      providerId: r.provider_id ?? null,
      modelId: r.model_id ?? null,
      variant: r.variant ?? null,
      tokens: r.tokens ? parseTokens(r.tokens) : null,
      errorType: r.error_type ?? null,
      turn: Number(r.turn) || 0,
      source: r.source as ExtractionSource,
    }))

    const shells: ShellMessageRecord[] = (this.db.query("SELECT * FROM shells").all() as any[]).map((r) => ({
      sessionId: r.session_id,
      id: r.id,
      shellId: r.shell_id ?? null,
      command: r.command ?? null,
      status: r.status ?? "unknown",
      created: Number(r.created) || 0,
      completed: r.completed == null ? null : Number(r.completed),
      exitCode: r.exit_code == null ? null : Number(r.exit_code),
      background: !!r.background,
      turn: Number(r.turn) || 0,
      source: r.source as ExtractionSource,
    }))

    const turns: TurnRecord[] = (this.db.query("SELECT * FROM turns").all() as any[]).map((r) => ({
      sessionId: r.session_id,
      index: Number(r.idx) || 0,
      start: Number(r.start) || 0,
      end: r.end == null ? null : Number(r.end),
      endSource: r.end_source as TurnRecord["endSource"],
      outcome: r.outcome ?? null,
      trigger: r.trigger ?? "unknown",
      workStart: r.work_start == null ? null : Number(r.work_start),
      workEnd: r.work_end == null ? null : Number(r.work_end),
    }))

    return { sessions, steps, tools, compactions, shells, turns }
  }
}

function parseTokens(value: unknown): Tokens {
  if (typeof value !== "string") return { ...EMPTY_TOKENS }
  try {
    const t = JSON.parse(value)
    return {
      input: Number(t.input) || 0,
      output: Number(t.output) || 0,
      reasoning: Number(t.reasoning) || 0,
      cacheRead: Number(t.cacheRead) || 0,
      cacheWrite: Number(t.cacheWrite) || 0,
    }
  } catch {
    return { ...EMPTY_TOKENS }
  }
}
