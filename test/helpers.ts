/** Shared builders for the test-suite: synthetic sessions, datasets and an OpenCode-shaped SQLite file. */
import { Database } from "bun:sqlite"
import { buildSessionBundle } from "../src/core/extract.ts"
import type {
  RawAssistantRow,
  RawMessageRow,
  RawPartRow,
  SourceSessionData,
} from "../src/core/extract.ts"
import {
  EMPTY_TOKENS,
  type CompactionRecord,
  type SessionBundle,
  type SessionRecord,
  type ShellMessageRecord,
  type StepRecord,
  type Tokens,
  type ToolRecord,
  type TurnRecord,
} from "../src/core/types.ts"
import type { Dataset } from "../src/core/aggregate.ts"

export function makeSession(over: Partial<SessionRecord> & { id: string }): SessionRecord {
  return {
    parentId: null,
    projectId: "p1",
    projectName: "Project One",
    directory: "/work/one",
    title: `Session ${over.id}`,
    agent: "build",
    model: JSON.stringify({ id: "model-a", providerID: "prov" }),
    version: "2.6.7",
    timeCreated: 0,
    timeUpdated: 600_000,
    store: "v2",
    ...over,
  }
}

export function userMsg(id: string, seq: number, at: number): RawMessageRow {
  return { id, seq, type: "user", rowCreated: at, rowUpdated: at, data: { time: { created: at } } }
}

export function idleMsg(id: string, seq: number, at: number, outcome = "completed"): RawMessageRow {
  return { id, seq, type: "idle", rowCreated: at, rowUpdated: at, data: { time: { created: at }, outcome } }
}

export function assistantRow(over: Partial<RawAssistantRow> & { id: string; timeCreated: number }): RawAssistantRow {
  const created = over.timeCreated
  return {
    seq: over.seq ?? 1,
    rowCreated: created,
    rowUpdated: over.timeCompleted ?? created,
    timeFirstToken: null,
    timeStreamed: null,
    timeCompleted: null,
    agent: "build",
    modelId: "model-a",
    providerId: "prov",
    variant: null,
    tokens: { ...EMPTY_TOKENS },
    cost: 0,
    finish: "stop",
    errorType: null,
    ...over,
  }
}

export function partRow(over: Partial<RawPartRow> & { messageId: string; ordinal: number; type: string }): RawPartRow {
  return {
    rowCreated: over.created ?? 0,
    rowUpdated: over.completed ?? over.ran ?? over.created ?? 0,
    created: null,
    ran: null,
    completed: null,
    name: null,
    callId: null,
    status: null,
    ...over,
  }
}

export function source(
  session: SessionRecord,
  rows: {
    messages?: RawMessageRow[]
    assistants?: RawAssistantRow[]
    parts?: RawPartRow[]
    usesParts?: boolean
    legacy?: boolean
  },
): SourceSessionData {
  return {
    session,
    messages: rows.messages ?? [],
    assistants: rows.assistants ?? [],
    parts: rows.parts ?? [],
    usesParts: rows.usesParts ?? (rows.parts ? rows.parts.length > 0 : false),
    legacy: rows.legacy,
  }
}

export function bundlesToDataset(bundles: SessionBundle[]): Dataset {
  const dataset: Dataset = { sessions: [], steps: [], tools: [], compactions: [], shells: [], turns: [] }
  for (const b of bundles) {
    dataset.sessions.push(b.session)
    dataset.steps.push(...b.steps)
    dataset.tools.push(...b.tools)
    dataset.compactions.push(...b.compactions)
    dataset.shells.push(...b.shells)
    dataset.turns.push(...b.turns)
  }
  return dataset
}

// ---- Direct dataset spec builders (for aggregation rules) --------------------------------------

export function tokens(over: Partial<Tokens> = {}): Tokens {
  return { ...EMPTY_TOKENS, ...over }
}

export function specTurn(sessionId: string, index: number, start: number, end: number | null, over: Partial<TurnRecord> = {}): TurnRecord {
  return {
    sessionId,
    index,
    start,
    end,
    endSource: end == null ? "open" : "idle",
    outcome: null,
    trigger: "user",
    workStart: null,
    workEnd: null,
    ...over,
  }
}

export function specStep(over: Partial<StepRecord> & { sessionId: string; id: string; created: number }): StepRecord {
  return {
    seq: 1,
    firstToken: null,
    firstTokenApprox: null,
    streamed: null,
    completed: null,
    finish: null,
    errorType: null,
    agent: "build",
    providerId: "prov",
    modelId: "model-a",
    variant: null,
    tokens: tokens(),
    cost: 0,
    hasTools: false,
    hasReasoning: false,
    hasText: true,
    source: "v2-parts",
    turn: 0,
    ...over,
  }
}

export function specTool(
  over: Partial<ToolRecord> & { sessionId: string; messageId: string; name: string; created: number },
): ToolRecord {
  return {
    id: `${over.messageId}|${over.name}|${over.created}`,
    ordinal: 0,
    callId: null,
    status: "completed",
    ran: null,
    completed: null,
    source: "v2-parts",
    turn: 0,
    ...over,
  }
}

export function specCompaction(over: Partial<CompactionRecord> & { sessionId: string; id: string; created: number }): CompactionRecord {
  return {
    completed: null,
    status: "completed",
    reason: "auto",
    providerId: null,
    modelId: null,
    variant: null,
    tokens: null,
    errorType: null,
    turn: 0,
    source: "v2-message",
    ...over,
  }
}

export function specShell(over: Partial<ShellMessageRecord> & { sessionId: string; id: string; created: number }): ShellMessageRecord {
  return {
    shellId: null,
    command: null,
    status: "completed",
    completed: null,
    exitCode: 0,
    background: false,
    turn: 0,
    source: "v2-message",
    ...over,
  }
}

export { buildSessionBundle }

// ---- Synthetic OpenCode database ----------------------------------------------------------------

export interface DbSessionSpec {
  session: SessionRecord
  /** Raw rows exactly as OpenCode stores them (data JSON is serialized). */
  messages: Array<{ id: string; seq: number; type: string; created: number; updated?: number; data: any }>
  parts?: Array<{ id?: string; messageId: string; ordinal: number; type: string; created: number; updated?: number; data: any }>
}

export function createOpencodeDb(dbPath: string, sessions: DbSessionSpec[], projects: Array<{ id: string; name: string }> = []) {
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, name TEXT, worktree TEXT);
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, parent_id TEXT, project_id TEXT, directory TEXT, title TEXT, agent TEXT, model TEXT,
      version TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE session_part (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE event (id TEXT PRIMARY KEY, created INTEGER);
  `)
  const insProject = db.prepare("INSERT INTO project (id, name, worktree) VALUES (?, ?, ?)")
  for (const p of projects) insProject.run(p.id, p.name, `/work/${p.id}`)
  const insSession = db.prepare(
    `INSERT INTO session_v2 (id, parent_id, project_id, directory, title, agent, model, version, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  )
  const insMessage = db.prepare(
    "INSERT INTO session_message (id, session_id, seq, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
  const insPart = db.prepare(
    "INSERT INTO session_part (id, session_id, message_id, ordinal, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
  db.transaction(() => {
    for (const spec of sessions) {
      const s = spec.session
      insSession.run(
        s.id,
        s.parentId,
        s.projectId,
        s.directory,
        s.title,
        s.agent,
        s.model,
        s.version,
        s.timeCreated,
        s.timeUpdated,
      )
      for (const m of spec.messages) {
        insMessage.run(m.id, s.id, m.seq, m.type, m.created, m.updated ?? m.created, JSON.stringify(m.data))
      }
      for (const p of spec.parts ?? []) {
        insPart.run(
          p.id ?? `${p.messageId}:part:${p.ordinal}`,
          s.id,
          p.messageId,
          p.ordinal,
          p.type,
          p.created,
          p.updated ?? p.created,
          JSON.stringify(p.data),
        )
      }
    }
  })()
  db.close()
}

/** Build an assistant `session_message` row payload in OpenCode's V2 shape. */
export function assistantMessageData(opts: {
  created: number
  firstToken?: number | null
  streamed?: number | null
  completed?: number | null
  agent?: string
  model?: { id: string; providerID: string; variant?: string }
  tokens?: Partial<Tokens>
  finish?: string
  error?: string
  content?: any[]
}) {
  const time: Record<string, number> = { created: opts.created }
  if (opts.firstToken != null) time.firstToken = opts.firstToken
  if (opts.streamed != null) time.streamed = opts.streamed
  if (opts.completed != null) time.completed = opts.completed
  const data: Record<string, any> = {
    time,
    agent: opts.agent ?? "build",
    model: opts.model ?? { id: "model-a", providerID: "prov" },
    tokens: {
      input: opts.tokens?.input ?? 100,
      output: opts.tokens?.output ?? 50,
      reasoning: opts.tokens?.reasoning ?? 10,
      cache: { read: opts.tokens?.cacheRead ?? 0, write: opts.tokens?.cacheWrite ?? 0 },
    },
    cost: 0.001,
    finish: opts.finish ?? "stop",
  }
  if (opts.error) data.error = { type: opts.error }
  if (opts.content) data.content = opts.content
  return data
}
