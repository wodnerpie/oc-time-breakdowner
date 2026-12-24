/**
 * Read-only access to OpenCode's own SQLite database.
 *
 * Design rules:
 *  - The OpenCode database is opened with `readonly: true`; this module never
 *    writes to it, never creates tables and never runs migrations on it.
 *  - Only the columns and JSON paths needed for timings are selected. Tool
 *    outputs, message text and attachments stay in the database: that keeps a
 *    multi-gigabyte history fast to scan and keeps conversation content out of
 *    the analytics cache.
 *  - Every schema version is probed before use so a future OpenCode upgrade
 *    degrades to partial coverage instead of crashing the plugin.
 */
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  TURN_BREAK_TOLERANCE_MS,
  buildSessionBundle,
  type RawAssistantRow,
  type RawMessageRow,
  type RawPartRow,
  type SourceSessionData,
} from "../core/extract.ts"
import {
  EMPTY_TOKENS,
  finiteOrNull,
  normalizeTokens,
  type SessionBundle,
  type SessionRecord,
} from "../core/types.ts"

export interface SourceSchema {
  hasSessionV2: boolean
  hasSessionMessage: boolean
  hasSessionPart: boolean
  hasSessionV1: boolean
  hasMessageV1: boolean
  hasPartV1: boolean
  hasEvent: boolean
  hasProject: boolean
  /** Ordered list of tables relevant to extraction that were found. */
  tables: string[]
}

export interface SourceStatus {
  path: string
  exists: boolean
  sizeBytes: number | null
  schema: SourceSchema
  /** Number of rows in the durable `event` table (usually 0 on local installs). */
  eventRows: number | null
  opencodeVersion: string | null
}

export function defaultOpencodeDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME
  if (xdg && xdg.trim()) return path.join(xdg, "opencode")
  return path.join(os.homedir(), ".local", "share", "opencode")
}

export function defaultDbPath(): string {
  const explicit = process.env.OC_TIME_BREAKDOWNER_DB || process.env.OPENCODE_DB
  if (explicit && explicit.trim()) return explicit
  if (process.env.OPENCODE_DATA_DIR) return path.join(process.env.OPENCODE_DATA_DIR, "opencode.db")
  return path.join(defaultOpencodeDataDir(), "opencode.db")
}

function parseJsonSafe<T = any>(value: unknown, fallback: T | null = null): T | null {
  if (value == null) return fallback
  if (typeof value !== "string") return value as T
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

const SESSION_MESSAGE_EXT_PATHS =
  "'$.time','$.outcome','$.status','$.reason','$.model','$.tokens','$.error.type','$.metadata.background','$.shellID','$.command','$.exit'"

function extMessage(ext: string | null): RawMessageRow["data"] {
  const arr = parseJsonSafe<any[]>(ext, []) ?? []
  const time = parseJsonSafe<Record<string, number>>(arr[0], null)
  const model = parseJsonSafe<Record<string, any>>(arr[4], null)
  const tokens = parseJsonSafe<Record<string, any>>(arr[5], null)
  return {
    time: time ?? {},
    outcome: arr[1] ?? undefined,
    status: arr[2] ?? undefined,
    reason: arr[3] ?? undefined,
    model: model ?? undefined,
    tokens: tokens ?? undefined,
    error: arr[6] ? { type: arr[6] } : undefined,
    metadata: arr[7] === 1 || arr[7] === true ? { background: true } : undefined,
    shellID: arr[8] ?? undefined,
    command: typeof arr[9] === "string" ? arr[9].slice(0, 300) : undefined,
    exit: typeof arr[10] === "number" ? arr[10] : undefined,
  }
}

export class SourceReader {
  readonly dbPath: string
  private db: Database | null = null
  private schemaCache: SourceSchema | null = null

  constructor(dbPath: string = defaultDbPath()) {
    this.dbPath = dbPath
  }

  close() {
    try {
      this.db?.close()
    } catch {
      // ignore
    }
    this.db = null
  }

  exists(): boolean {
    try {
      return fs.statSync(this.dbPath).isFile()
    } catch {
      return false
    }
  }

  private open(): Database {
    if (this.db) return this.db
    let db: Database
    try {
      db = new Database(this.dbPath, { readonly: true })
    } catch (error) {
      // Opening a WAL database readonly can fail when SQLite needs to recover the WAL.
      // Retry through a file: URI with mode=ro (still read-only).
      const uri = `file:${this.dbPath.replaceAll("\\", "/")}?mode=ro`
      db = new Database(uri, { readonly: true })
      void error
    }
    try {
      db.exec("PRAGMA busy_timeout = 4000")
    } catch {
      // pragma is best-effort
    }
    try {
      db.exec("PRAGMA query_only = ON")
    } catch {
      // read-only connections already reject writes
    }
    this.db = db
    return db
  }

  schema(): SourceSchema {
    if (this.schemaCache) return this.schemaCache
    const db = this.open()
    const names = new Set<string>()
    for (const row of db.query("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all() as Array<{ name: string }>) {
      names.add(row.name)
    }
    const schema: SourceSchema = {
      hasSessionV2: names.has("session_v2"),
      hasSessionMessage: names.has("session_message"),
      hasSessionPart: names.has("session_part"),
      hasSessionV1: names.has("session"),
      hasMessageV1: names.has("message"),
      hasPartV1: names.has("part"),
      hasEvent: names.has("event"),
      hasProject: names.has("project"),
      tables: ["session_v2", "session_message", "session_part", "session", "message", "part", "event", "project"].filter((t) => names.has(t)),
    }
    this.schemaCache = schema
    return schema
  }

  status(): SourceStatus {
    const exists = this.exists()
    const sizeBytes = exists ? (() => { try { return fs.statSync(this.dbPath).size } catch { return null } })() : null
    if (!exists) {
      return {
        path: this.dbPath,
        exists: false,
        sizeBytes: null,
        schema: {
          hasSessionV2: false,
          hasSessionMessage: false,
          hasSessionPart: false,
          hasSessionV1: false,
          hasMessageV1: false,
          hasPartV1: false,
          hasEvent: false,
          hasProject: false,
          tables: [],
        },
        eventRows: null,
        opencodeVersion: null,
      }
    }
    const schema = this.schema()
    let eventRows: number | null = null
    if (schema.hasEvent) {
      try {
        eventRows = (this.open().query("SELECT count(*) AS n FROM event").get() as { n: number }).n
      } catch {
        eventRows = null
      }
    }
    let opencodeVersion: string | null = null
    try {
      const row = this.open().query("SELECT max(version) AS v FROM session_v2").get() as { v: string | null } | null
      opencodeVersion = row?.v ?? null
      if (!opencodeVersion && schema.hasSessionV1) {
        const legacy = this.open().query("SELECT version AS v FROM session ORDER BY time_created DESC LIMIT 1").get() as { v: string | null } | null
        opencodeVersion = legacy?.v ?? null
      }
    } catch {
      opencodeVersion = null
    }
    return { path: this.dbPath, exists, sizeBytes, schema, eventRows, opencodeVersion }
  }

  /** All known sessions, newest first, with project metadata. Cheap: session tables only. */
  listSessions(): SessionRecord[] {
    const schema = this.schema()
    const db = this.open()
    const out = new Map<string, SessionRecord>()

    let legacyIds = new Set<string>()
    if (schema.hasSessionV1) {
      for (const row of db.query("SELECT id FROM session").all() as Array<{ id: string }>) legacyIds.add(row.id)
    }

    if (schema.hasSessionV2) {
      const rows = db
        .query(
          `SELECT s.id, s.parent_id, s.project_id, s.directory, s.title, s.agent, s.model, s.version,
                  s.time_created, s.time_updated, s.time_archived,
                  ${schema.hasProject ? "p.name AS project_name, p.worktree AS project_worktree" : "NULL AS project_name, NULL AS project_worktree"}
           FROM session_v2 s ${schema.hasProject ? "LEFT JOIN project p ON p.id = s.project_id" : ""}
           ORDER BY s.time_created DESC`,
        )
        .all() as any[]
      for (const r of rows) {
        const projectName = r.project_name || (r.project_worktree ? path.basename(String(r.project_worktree)) : null)
        out.set(r.id, {
          id: r.id,
          parentId: r.parent_id ?? null,
          projectId: r.project_id ?? null,
          projectName,
          directory: r.directory ?? null,
          title: r.title ?? null,
          agent: r.agent ?? null,
          model: serialiseModel(r.model),
          version: r.version ?? null,
          timeCreated: Number(r.time_created) || 0,
          timeUpdated: Number(r.time_updated) || Number(r.time_created) || 0,
          store: legacyIds.has(r.id) ? "v2+v1" : "v2",
        })
      }
    }

    // Legacy sessions that were never migrated to session_v2 (pre-V2 databases).
    if (schema.hasSessionV1) {
      const legacyOnly: any[] = []
      const rows = db
        .query(
          `SELECT s.id, s.parent_id, s.project_id, s.directory, s.title, s.agent, s.model, s.version, s.time_created, s.time_updated,
                  ${schema.hasProject ? "p.name AS project_name, p.worktree AS project_worktree" : "NULL AS project_name, NULL AS project_worktree"}
           FROM session s ${schema.hasProject ? "LEFT JOIN project p ON p.id = s.project_id" : ""}
           ORDER BY s.time_created DESC`,
        )
        .all() as any[]
      for (const r of rows) {
        if (out.has(r.id)) continue
        legacyOnly.push(r)
        const projectName = r.project_name || (r.project_worktree ? path.basename(String(r.project_worktree)) : null)
        out.set(r.id, {
          id: r.id,
          parentId: r.parent_id ?? null,
          projectId: r.project_id ?? null,
          projectName,
          directory: r.directory ?? null,
          title: r.title ?? null,
          agent: r.agent ?? null,
          model: serialiseModel(r.model),
          version: r.version ?? null,
          timeCreated: Number(r.time_created) || 0,
          timeUpdated: Number(r.time_updated) || Number(r.time_created) || 0,
          store: "v1",
        })
      }
    }

    return [...out.values()].sort((a, b) => b.timeCreated - a.timeCreated)
  }

  /** Read and normalize one session. Returns null when no source rows exist. */
  readSessionBundle(session: SessionRecord): SessionBundle | null {
    const schema = this.schema()
    const db = this.open()

    let hasV2Rows = false
    if (schema.hasSessionMessage && session.store !== "v1") {
      const row = db.query("SELECT 1 AS x FROM session_message WHERE session_id = ? LIMIT 1").get(session.id) as { x: number } | null
      hasV2Rows = !!row
    }

    if (hasV2Rows) {
      return this.readV2Session(session, schema)
    }
    if (schema.hasMessageV1) {
      return this.readLegacyV1Session(session, schema)
    }
    return null
  }

  private readV2Session(session: SessionRecord, schema: SourceSchema): SessionBundle | null {
    const db = this.open()
    const sid = session.id

    let usesParts = false
    let parts: RawPartRow[] = []
    if (schema.hasSessionPart) {
      const probe = db.query("SELECT 1 AS x FROM session_part WHERE session_id = ? LIMIT 1").get(sid) as { x: number } | null
      usesParts = !!probe
      if (usesParts) {
        const rows = db
          .query(
            `SELECT message_id, ordinal, type, time_created, time_updated,
                    json_extract(data, '$.type','$.name','$.time','$.state.status','$.id') AS ext
             FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal`,
          )
          .all(sid) as any[]
        for (const r of rows) {
          const ext = parseJsonSafe<any[]>(r.ext, []) ?? []
          const time = parseJsonSafe<Record<string, any>>(ext[2], null)
          const type = ext[0] ?? r.type ?? "unknown"
          parts.push({
            messageId: r.message_id,
            ordinal: Number(r.ordinal) || 0,
            type,
            rowCreated: Number(r.time_created) || 0,
            rowUpdated: Number(r.time_updated) || Number(r.time_created) || 0,
            created: finiteOrNull(time?.created),
            ran: finiteOrNull(time?.ran),
            completed: finiteOrNull(time?.completed),
            name: typeof ext[1] === "string" ? ext[1] : null,
            callId: typeof ext[4] === "string" ? ext[4] : null,
            status: typeof ext[3] === "string" ? ext[3] : null,
          })
        }
      }
    }

    // Assistant steps. Embedded content is only selected when the session predates session_part.
    const assistantPaths = usesParts
      ? "'$.time','$.agent','$.model','$.tokens','$.cost','$.finish','$.error.type'"
      : "'$.time','$.agent','$.model','$.tokens','$.cost','$.finish','$.error.type','$.content'"
    const aRows = db
      .query(
        `SELECT id, seq, time_created, time_updated, json_extract(data, ${assistantPaths}) AS ext
         FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq`,
      )
      .all(sid) as any[]
    const assistants: RawAssistantRow[] = aRows.map((r) => {
      const ext = parseJsonSafe<any[]>(r.ext, []) ?? []
      const time = parseJsonSafe<Record<string, any>>(ext[0], null) ?? {}
      const model = parseJsonSafe<Record<string, any>>(ext[2], null) ?? {}
      const tokens = parseJsonSafe<Record<string, any>>(ext[3], null)
      const content = usesParts ? null : (parseJsonSafe<any[]>(ext[7], null) ?? null)
      return {
        id: r.id,
        seq: typeof r.seq === "number" ? r.seq : null,
        rowCreated: Number(r.time_created) || 0,
        rowUpdated: Number(r.time_updated) || Number(r.time_created) || 0,
        timeCreated: finiteOrNull(time.created),
        timeFirstToken: finiteOrNull(time.firstToken),
        timeStreamed: finiteOrNull(time.streamed),
        timeCompleted: finiteOrNull(time.completed),
        agent: typeof ext[1] === "string" ? ext[1] : null,
        modelId: typeof model.id === "string" ? model.id : null,
        providerId: typeof model.providerID === "string" ? model.providerID : null,
        variant: typeof model.variant === "string" ? model.variant : null,
        tokens: normalizeTokens(tokens ?? EMPTY_TOKENS),
        cost: typeof ext[4] === "number" ? ext[4] : 0,
        finish: typeof ext[5] === "string" ? ext[5] : null,
        errorType: typeof ext[6] === "string" ? ext[6] : null,
        content,
      } satisfies RawAssistantRow
    })

    const oRows = db
      .query(
        `SELECT id, seq, type, time_created, time_updated, json_extract(data, ${SESSION_MESSAGE_EXT_PATHS}) AS ext
         FROM session_message WHERE session_id = ? AND type != 'assistant' ORDER BY seq`,
      )
      .all(sid) as any[]
    const messages: RawMessageRow[] = oRows.map((r) => ({
      id: r.id,
      seq: typeof r.seq === "number" ? r.seq : null,
      type: r.type,
      rowCreated: Number(r.time_created) || 0,
      rowUpdated: Number(r.time_updated) || Number(r.time_created) || 0,
      data: extMessage(r.ext),
    }))

    const data: SourceSessionData = {
      session,
      messages,
      assistants,
      parts,
      usesParts,
    }
    return buildSessionBundle(data)
  }

  /** Legacy v1 (`message` + `part`) extraction, used for databases or sessions without V2 projections. */
  private readLegacyV1Session(session: SessionRecord, schema: SourceSchema): SessionBundle | null {
    if (!schema.hasMessageV1) return null
    const db = this.open()
    const sid = session.id
    const messages: RawMessageRow[] = []
    const assistants: RawAssistantRow[] = []
    const assistantIds = new Set<string>()
    const compactionIds = new Set<string>()

    const mRows = db
      .query(
        `SELECT id, time_created, time_updated,
                json_extract(data, '$.role','$.time','$.modelID','$.providerID','$.variant','$.agent','$.mode','$.tokens','$.cost','$.finish','$.error.type','$.summary') AS ext
         FROM message WHERE session_id = ? ORDER BY time_created, id`,
      )
      .all(sid) as any[]
    for (const r of mRows) {
      const ext = parseJsonSafe<any[]>(r.ext, []) ?? []
      const role = ext[0]
      const time = parseJsonSafe<Record<string, any>>(ext[1], null) ?? {}
      const rowCreated = Number(r.time_created) || 0
      const rowUpdated = Number(r.time_updated) || rowCreated
      if (role === "user") {
        messages.push({
          id: r.id,
          seq: null,
          type: "user",
          rowCreated,
          rowUpdated,
          data: { time: { created: finiteOrNull(time.created) ?? rowCreated } },
        })
      } else if (role === "assistant") {
        if (ext[7] === "compaction" || ext[12] === true) {
          compactionIds.add(r.id)
          messages.push({
            id: r.id,
            seq: null,
            type: "compaction",
            rowCreated,
            rowUpdated,
            data: {
              time: { created: finiteOrNull(time.created) ?? rowCreated },
              status: "completed",
              reason: "auto",
              tokens: parseJsonSafe(ext[8], null) ?? undefined,
            },
          })
        } else {
          assistantIds.add(r.id)
          assistants.push({
            id: r.id,
            seq: null,
            rowCreated,
            rowUpdated,
            timeCreated: finiteOrNull(time.created) ?? rowCreated,
            timeFirstToken: null,
            timeStreamed: null,
            timeCompleted: finiteOrNull(time.completed),
            agent: typeof ext[6] === "string" ? ext[6] : null,
            modelId: typeof ext[2] === "string" ? ext[2] : null,
            providerId: typeof ext[3] === "string" ? ext[3] : null,
            variant: typeof ext[5] === "string" ? ext[5] : null,
            tokens: normalizeTokens(parseJsonSafe(ext[8], null) ?? EMPTY_TOKENS),
            cost: typeof ext[9] === "number" ? ext[9] : 0,
            finish: typeof ext[10] === "string" ? ext[10] : null,
            errorType: typeof ext[11] === "string" ? ext[11] : null,
          })
        }
      }
    }

    const parts: RawPartRow[] = []
    if (schema.hasPartV1) {
      const ordinalByMessage = new Map<string, number>()
      const pRows = db
        .query(
          `SELECT message_id, time_created, time_updated,
                  json_extract(data, '$.type','$.tool','$.state.time','$.state.status','$.time') AS ext
           FROM part WHERE session_id = ? ORDER BY time_created, id`,
        )
        .all(sid) as any[]
      for (const r of pRows) {
        if (compactionIds.has(r.message_id) || !assistantIds.has(r.message_id)) continue
        const ext = parseJsonSafe<any[]>(r.ext, []) ?? []
        const type = ext[0]
        if (type !== "tool" && type !== "reasoning" && type !== "text") continue
        const ordinal = ordinalByMessage.get(r.message_id) ?? 0
        ordinalByMessage.set(r.message_id, ordinal + 1)
        const rowCreated = Number(r.time_created) || 0
        const rowUpdated = Number(r.time_updated) || rowCreated
        if (type === "tool") {
          const time = parseJsonSafe<Record<string, any>>(ext[2], null)
          const start = finiteOrNull(time?.start)
          const end = finiteOrNull(time?.end)
          parts.push({
            messageId: r.message_id,
            ordinal,
            type: "tool",
            rowCreated,
            rowUpdated,
            created: start ?? rowCreated,
            ran: start,
            completed: end,
            name: typeof ext[1] === "string" ? ext[1] : null,
            callId: null,
            status: typeof ext[3] === "string" ? ext[3] : null,
          })
        } else if (type === "reasoning") {
          const time = parseJsonSafe<Record<string, any>>(ext[4], null)
          parts.push({
            messageId: r.message_id,
            ordinal,
            type: "reasoning",
            rowCreated,
            rowUpdated,
            created: finiteOrNull(time?.start),
            ran: null,
            completed: finiteOrNull(time?.end),
            name: null,
            callId: null,
            status: null,
          })
        } else {
          const time = parseJsonSafe<Record<string, any>>(ext[4], null)
          parts.push({
            messageId: r.message_id,
            ordinal,
            type: "text",
            rowCreated,
            rowUpdated,
            created: finiteOrNull(time?.start),
            ran: null,
            completed: finiteOrNull(time?.end),
            name: null,
            callId: null,
            status: null,
          })
        }
      }
    }

    if (messages.length === 0 && assistants.length === 0) return null
    return buildSessionBundle({
      session,
      messages,
      assistants,
      parts,
      usesParts: parts.length > 0,
      legacy: true,
    })
  }
}

function serialiseModel(value: unknown): string | null {
  if (value == null) return null
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

export const __testing = { parseJsonSafe, extMessage, TURN_BREAK_TOLERANCE_MS }
