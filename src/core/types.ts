/**
 * Normalized records shared by the extractor, the cache store and the
 * aggregation engine. Everything is plain JSON so it can cross the RPC
 * boundary and live in SQLite rows.
 */

export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export const EMPTY_TOKENS: Tokens = Object.freeze({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
});

export type ExtractionSource = "v2-parts" | "v2-embedded" | "v2-message" | "v1-legacy" | "events";

export interface SessionRecord {
  id: string;
  parentId: string | null;
  projectId: string | null;
  projectName: string | null;
  directory: string | null;
  title: string | null;
  agent: string | null;
  /** JSON string `{id, providerID, variant?}` from the session row, or null. */
  model: string | null;
  version: string | null;
  timeCreated: number;
  timeUpdated: number;
  /** Which storage backed this session: v2 projection tables, legacy v1 tables, or both. */
  store: "v2" | "v1" | "v2+v1";
}

export interface StepRecord {
  sessionId: string;
  id: string;
  seq: number;
  /** Request dispatch time (`time.created` of the assistant message). */
  created: number;
  /** Recorded time of the first provider token (`time.firstToken`). */
  firstToken: number | null;
  /** Derived time of the first observable content part (only used when firstToken is absent). */
  firstTokenApprox: number | null;
  /** End of the provider response body (`time.streamed`). */
  streamed: number | null;
  /** Step settlement time (`time.completed`). */
  completed: number | null;
  finish: string | null;
  errorType: string | null;
  agent: string;
  providerId: string;
  modelId: string;
  variant: string | null;
  tokens: Tokens;
  cost: number;
  hasTools: boolean;
  hasReasoning: boolean;
  hasText: boolean;
  source: ExtractionSource;
  /** True when a timing field missing from the database was filled from the live event collector. */
  live?: boolean;
  /** True when `completed` lagged far behind every observable activity boundary and was clamped to it. */
  completedStale?: boolean;
  turn: number;
}

export interface ToolRecord {
  sessionId: string;
  /** Stable id within the session. */
  id: string;
  messageId: string;
  ordinal: number;
  name: string;
  /** Provider tool-call id (e.g. `call_...`), used to join live event timings. */
  callId: string | null;
  /** completed | error | running | streaming | unknown */
  status: string;
  /** When the tool-call part first appeared (for v2: while tool arguments were streaming). */
  created: number;
  /** When the tool actually started executing (`time.ran` or legacy `time.start`). */
  ran: number | null;
  /** When the tool settled (`time.completed` or legacy `time.end`). */
  completed: number | null;
  source: ExtractionSource;
  live?: boolean;
  turn: number;
}

export interface CompactionRecord {
  sessionId: string;
  id: string;
  created: number;
  completed: number | null;
  status: string;
  reason: string | null;
  providerId: string | null;
  modelId: string | null;
  variant: string | null;
  tokens: Tokens | null;
  errorType: string | null;
  turn: number;
  source: ExtractionSource;
}

export interface ShellMessageRecord {
  sessionId: string;
  id: string;
  shellId: string | null;
  command: string | null;
  status: string;
  created: number;
  completed: number | null;
  exitCode: number | null;
  background: boolean;
  turn: number;
  source: ExtractionSource;
}

export interface TurnRecord {
  sessionId: string;
  index: number;
  /** Start of the active execution window (first trigger of the turn). */
  start: number;
  /** End of the active window: idle marker, last activity, or null when still open. */
  end: number | null;
  /** Where `end` came from: an explicit idle marker, the last activity end, or open. */
  endSource: "idle" | "activity" | "open";
  outcome: string | null;
  trigger: string;
  /** Earliest model step / compaction / shell start inside the turn. */
  workStart: number | null;
  /** Latest end among the turn's steps, tools, compactions and shells. */
  workEnd: number | null;
}

export interface SessionBundle {
  session: SessionRecord;
  steps: StepRecord[];
  tools: ToolRecord[];
  compactions: CompactionRecord[];
  shells: ShellMessageRecord[];
  turns: TurnRecord[];
  /** Non-fatal extraction notes, e.g. rows skipped because timestamps were unusable. */
  warnings: string[];
}

export interface IssueNote {
  sessionId: string;
  kind: string;
  message: string;
}

/** Normalize token objects from either storage generation. */
export function normalizeTokens(raw: unknown): Tokens {
  if (!raw || typeof raw !== "object") return { ...EMPTY_TOKENS };
  const t = raw as Record<string, any>;
  const cache = (t.cache ?? {}) as Record<string, any>;
  return {
    input: num(t.input),
    output: num(t.output),
    reasoning: num(t.reasoning),
    cacheRead: num(cache.read ?? t.cacheRead),
    cacheWrite: num(cache.write ?? t.cacheWrite),
  };
}

export function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
