# Methodology

This document describes how **oc-time-breakdowner** turns OpenCode's persisted session records and live events into the figures shown in the dashboard. The implementation lives in `src/core/extract.ts` (normalization and turns), `src/core/intervals.ts` (interval algebra and attribution) and `src/core/aggregate.ts` (windows, categories, statistics).

## 1. Data sources

The plugin reads OpenCode's SQLite database (`opencode.db`) **read-only**. Three storage generations are reconstructed:

| Source | Tables / fields used | Tag in the UI |
| --- | --- | --- |
| V2 with normalized parts | `session_message` (assistant rows + non-assistant rows), `session_part` (reasoning, text and tool parts with `data.time.created/ran/completed`), `session_v2`, `project` | `v2-parts` |
| V2 with embedded parts (OpenCode 2.0–2.3, and V1 sessions projected into V2) | `session_message.data.content[]` parts (reasoning/tool parts with embedded timestamps) | `v2-embedded` |
| V2 message rows without any parts | `session_message` only; message-level timestamps only | `v2-message` |
| Legacy V1 tables (databases not yet projected to V2) | `session`, `message`, `part` | `v1-legacy` |

Only the columns and JSON paths needed for timing are selected (`json_extract` of `time`, `model`, `tokens`, `state.status`, tool `name`/`id`, message types, outcomes). Large payloads — message text, tool inputs and tool outputs — stay in OpenCode's database and are never copied into the plugin cache.

Non-assistant session messages used for structure:

- `user`, `synthetic`, `skill`, `compaction`, `shell` — turn triggers; `compaction` and `shell` rows also carry their own work records (`time.created`, status, completion).
- `idle` — closes the currently open turn and carries its `outcome` (e.g. `completed`, `error`, `aborted`).

**Live events.** OpenCode's local server projects durable session events into `session_message` / `session_part` and does not keep event rows in the `event` table. The server plugin subscribes to `ctx.event` while it runs and records timing fields it sees (`session.step.started`, `session.step.first-token`, `session.step.streamed`, `session.step.ended/failed`, `session.tool.input.started`, `session.tool.called`, `session.tool.success/failed`, `session.shell.started/ended`, `session.compaction.started/ended/failed`, execution start/stop) into its own cache. On extraction, missing fields on a step or tool are filled from those observations and the record is marked `live` (shown as source `events`). Persisted data always wins when present.

The same event stream also maintains an in-memory live view of what is currently executing (steps in flight, running tools and shells, running compactions, and sessions waiting for the next step's first token). OpenCode publishes `session.step.started` only together with the first streamed output, so the plugin infers the pending first-token wait from `session.execution.started`, `session.step.ended/failed` and the next step/first-token or execution end; compaction starts and scheduled retries clear it. A lightweight `live` RPC combines that with the last synced dataset snapshot — no database read or full aggregation — and returns the active categories plus an extension tail (`caps` per category and `windowCap`). `overview` receives the same pending waits so a full refresh during a TTFT wait still shows and grows it. The Desktop UI extrapolates the current overview from that tail a few times per second (open intervals all started at or before the snapshot, so future growth is a per-category suffix attributed by priority) and updates it on every milestone event; full overview refreshes are reserved for history-changing events and throttled on large datasets.

## 2. Normalized records

For each session the extractor produces:

- **Step** (`session_message` type `assistant` / legacy assistant message): `created` (dispatch), `firstToken` (recorded), `firstTokenApprox` (derived when `firstToken` is absent), `streamed` (provider stream finished), `completed` (step settled), `finish`, `errorType`, agent, model `{providerId, modelId, variant}`, tokens `{input, output, reasoning, cacheRead, cacheWrite}`, source.
- **Tool** (from tool parts): `name`, `callId` (provider call id), `created` (part appeared), `ran` (execution start), `completed`, `status`.
- **Compaction** and **shell message** records.
- **Turns** (see below).

### 2.1 Approximated first token and stale completions

**First token approximation.** If `time.firstToken` is missing (storage formats before it existed), the earliest observable output part (reasoning start, or tool-call part creation) becomes `firstTokenApprox`, provided it lies between `created` and `streamed ?? completed`. TTFT computed from it is an upper bound on the real TTFT and is labelled *approximated* everywhere.

**Generation approximation.** Generation time uses `firstToken → streamed` when both exist (measured). When `streamed` is missing but the step has a first token and settled successfully, generation is approximated as `firstToken → completed` (upper bound; tool execution carved out later by attribution).

**Stale completion clamp.** In OpenCode 2.0–2.3 projections, `time.completed` of some steps was filled from a much later idle/interrupt event. If `completed` lies more than 5 minutes past every observable boundary (`streamed`, first token, and the latest tool end), it is clamped to that boundary and flagged `completedStale`. Counted in *Clamped completions* on the Reliability tab.

## 3. Turns and active execution time

A **turn** is an active execution window. It begins at a trigger and ends when the session goes idle.

- **Idle-marker sessions** (any `idle` message present): a turn starts at the first trigger (`user`, `synthetic`, `compaction`, `shell`, `skill`) or at an assistant step if no turn is open, and the next `idle` marker closes it. Steps and tool work between them belong to the turn.
- **Legacy sessions without idle markers** (older V1 data): the turn stays open while activity continues; a new trigger or step that arrives more than **1.5 s** after the last recorded activity end starts a new turn, and the previous turn is closed at its last activity end.
- **Work span** of a turn: earliest/latest timestamp among its steps, tools, compactions and shell messages. The step's effective end includes its tools.

When computing **active windows** for a query:

1. Each turn window `[start, end]` is clipped to the selected range `[from, to)`.
2. **Idle tail grace.** For turns closed by an idle marker, `end` is capped at `lastActivity + 120 s`. Idle markers that arrive promptly (the normal case) are unaffected; a marker that arrived much later (crashed server, session left open, delayed persistence) does not turn the gap into execution time.
3. **Open turns.** A turn without idle marker contributes up to its recorded end. Unsettled steps, running tools, running background shells and running compactions started within the last **15 minutes** extend the window up to `now` and count as live work; older dangling records only reach their own start timestamp and never invent time. While a step is in flight, its current phase is attributed live: before the first token the wait extends **Waiting for first token**, and between the first token and the streamed boundary it extends **Model generation**. Because OpenCode only persists a step when its first output arrives, a running session that has not produced a step yet carries a pending first-token wait from execution start or the previous step's end; compaction starts and scheduled retries pause that pending wait. Those live spans grow wall-clock attribution and shares only — TTFT/generation statistics and coverage still use recorded/settled values, and incomplete steps remain listed under *Incomplete*.
4. The active windows of the view are the **union** of all clipped turn windows (across sessions). Active execution time is the total length of that union: concurrent sessions, parallel tools and overlapping subagents are counted once.

**Range boundaries for records.** In timed ranges (`24h`, `7d`, `30d`, `custom`) a step, compaction or shell message is selected when its `created` time lies inside the range; its intervals are then clipped to the range. Session-scoped ranges (`Current`, `Session`) select sessions, not timestamps, and include the session's descendant subagent sessions unless *Include child sessions* is off.

**Time ranges** use the server's local timezone:

| Range | Window |
| --- | --- |
| `24h` | `now - 24h` → `now` |
| `7d` | local midnight 6 days ago → `now` (today plus six previous local days) |
| `30d` | local midnight 29 days ago → `now` |
| `All` | no bounds |
| `Custom` | `from 00:00:00.000` local of the first date → `to 23:59:59.999` local of the last date |

The overview payload carries the server's `tzOffsetMinutes` so the Desktop UI formats every timestamp in the same local timezone.

## 4. Category attribution

Every instant inside the active windows is assigned to **one** category, by priority:

| Priority | Category | Intervals | Notes |
| --- | --- | --- | --- |
| 1 | **Waiting for first token** (`ttft`) | `[step.created, firstToken]` (clipped by `streamed`/`completed`); an unsettled, non-failed step with no first token yet extends to `now` while recent, and a session executing without a step yet runs a pending wait from execution start or the previous step's end | Effective first token (recorded or approximated). |
| 2 | **Shell execution** (`shell`, executing) | shell/bash tool calls once executing (`ran != null` or settled): `[ran ?? created, completed]`; shell messages: `[created, completed]` | Background shell messages count as `shell (background)`. Outranks model generation so ACP/multi-turn and parallel tool executions are never hidden inside `[firstToken, streamed]`. |
| 3 | **Other tools** (`tools`, executing) | non-shell, non-delegated tool calls once executing (`ran != null` or settled): `[ran ?? created, completed]` | `subagent`/`task` calls follow the delegation rules below. |
| 4 | **Model generation** (`model`) | `[firstToken, firstToken + generationMs]`; an unsettled step after its first token but before `streamed` extends to `now` while recent | `generationMs = streamed - firstToken` (measured) or `completed - firstToken` (approximated). Includes reasoning, tool-argument tokens, and (for multi-turn ACP steps) any unseparated inter-tool waits. |
| 5 | **Tool argument streaming** (`shell`/`tools`, streaming) | unsettled `streaming`/`pending` tool calls with `ran == null` | Attributed below model generation so streaming tool arguments never steal time from generation. |
| 6 | **Context compaction** (`compaction`) | `[created, completed]` (or `created → now` while running and recent) | |
| — | **Other overhead** (`overhead`) | everything left in the active windows | Classified into failed waits, post-stream settlement/dispatch and unclassified gaps. |

**Formulas**

- `wallMs(category)` = length of the active windows attributed to the category. The six categories (`ttft`, `model`, `shell`, `tools`, `compaction`, `overhead`) partition the active windows: their wall times sum exactly to `active.ms`, and their shares sum to 1.
- `workMs(category)` = sum of raw interval lengths for the category, before overlap removal. For `overhead` it is the raw sum of failed-wait, settlement and unclassified intervals. Raw work can exceed wall time when work overlapped.
- `share(category) = wallMs / active.ms`.
- `active.workMs` = raw lengths of `ttft + model + shell + tools + compaction + failed + settlement`. `active.concurrency = active.workMs / active.ms` (can be below 1 when unattributed gaps exist inside turns).
- **Overhead kinds** partition the unattributed remainder exactly:
  - *Waits that produced no first token* — steps without any observable first token (e.g. failed/aborted before streaming);
  - *Post-stream settlement & dispatch* — `streamed → completed` after a response finished (provider-side settlement, persistence) and similar settlement spans;
  - *Unclassified gaps* — everything else inside turns (retries, rate limits, internal preparation, time between a prompt and its trigger handling, idle tails inside the turn).
- Compaction is reported both in its own category/field (`compaction.wallMs`) and — not included — in overhead.

## 5. Subagents and delegation

`subagent` and `task` tool calls delegate work to a child session (`parent_id` in `session_v2`; the tool metadata carries the child session id).

- A delegation call is **excluded** from tool time (`tools.delegated = {calls, workMs}`) only when its child session is part of the view (has selected steps) and plausibly overlaps the call (`child.created <= call.end + 60 s` and `child.updated >= call.start − 60 s`). The child's own steps then contribute TTFT, generation, tool and overhead time.
- The parent's turn window already spans the delegation wait, so the child's work is **merged on the wall clock**, not added to it.
- If the child session is missing (some older releases ran subagents without persisting a child session) or excluded from the view (*Include child sessions* off, or a session filter), the delegation call is **not** excluded: it is counted like an ordinary tool under *Other tools* so the wait does not silently disappear.
- *Include child sessions* is honoured for every range kind. For time ranges it removes sessions with a parent from the view (their parents' delegation waits become visible tool calls again); for `Current`/`Session` ranges it hides descendant sessions.

## 6. Filtered views

Filters by model, provider, reasoning effort and agent select **records** (steps). Project filter selects sessions.

When any record-level filter is active, active windows are no longer whole turns. Instead, for each turn the view builds the selected work spans:

- `[step.created, stepEffectiveEnd]` for every selected step, where `stepEffectiveEnd` covers `completed ?? openEnd(streamed ?? firstToken ?? created)`, the streamed boundary, the first token, and every selected tool of the step (`start → completed`, or recent open tools to `now`);
- `[ran ?? created, end]` for every selected tool;
- compactions and shell messages that pass the filter.

Those spans are merged per turn and clipped to the range. Attribution then runs over them, so unselected work is neither counted nor treated as overhead. A filtered view can therefore report less active time than the unfiltered one — by design.

## 7. Statistics

- **Summary statistics** (`count`, `sum`, `avg`, `min`, `median`, `p75`, `p90`, `p95`, `p99`, `max`) use linear-interpolation quantiles (R type 7). P50/P90/P95 are computed over per-step (or per-call) values, rounded to 0.1 ms in payloads.
- **Effective speed** = `Σ generated tokens / Σ generation ms` over steps that have both tokens and measured/approximated generation time (weighted, not an average of averages). **Step median speed** is the median of per-step `tokens / generationMs`. Generated tokens = `output + reasoning`.
- **TTFT histogram** buckets effective TTFT values into `<0.1 s, 0.1–0.25 s, 0.25–0.5 s, 0.5–1 s, 1–2 s, 2–4 s, 4–8 s, 8–15 s, 15–30 s, >30 s`.
- **Models** are grouped by `provider/model@effort` (effort = reasoning variant, `default` when none). `attributedMs` is the model's share of wall-clock attribution across `ttft + model + shell + tools + compaction`.
- **Groups** (provider, agent, project, effort) aggregate steps, tokens, TTFT, speed, attributed time and sessions.
- **Sessions** are ranked by active wall time in the view; sessions whose only activity is a running tool are included. At most 150 session rows are returned per query.
- **Trend buckets.** Granularity is chosen from the range: hourly for 24 h; daily for 7 d / 30 d; then hourly ≤ 2 days, daily ≤ 62 days, weekly ≤ 400 days, monthly beyond. Bucket edges are local-time boundaries capped at 800 buckets. Each bucket reports active wall time, per-category wall time (with compaction separate and overhead excluding compaction), steps, median TTFT and token speed.

## 8. Quality signals

| Signal | Where | Meaning |
| --- | --- | --- |
| `ttft.coverage` / `generation.coverage` | payload, Reliability tab | Steps with measured, approximated and unavailable timing in the view. |
| `ttft.quality` / `generation.quality` | TTFT / generation cards | `recorded` (all measured), `mixed`, `approx` (all approximated) or `unavailable`. |
| `coverage.staleCompletions` | Reliability, notes | Steps whose completion timestamp was clamped. |
| `coverage.incomplete` / `coverage.toolOpen` | Reliability | Steps/tools without a recorded completion. |
| `coverage.delegatedCalls` | Reliability, tool card | Delegation calls represented by child sessions. |
| `coverage.sources` | Reliability | Steps by reconstruction source (`v2-parts`, `v2-embedded`, `v2-message`, `v1-legacy`, `events`). |
| `notes` | Overview/Reliability | Plain-language caveats generated for the current view (approximation ratios, failed steps, clamps, delegation, pre-idle-marker data). |
| `live` | header badge, category bars | In-flight steps and tools seen in the active windows, active categories (whose bars show a moving live glow), and the extrapolation tail (`live.tail`) used for real-time ticking. |

## 9. Worked example

One session: prompt at `0 s`, step dispatched at `1 s`, first token at `3 s`, stream at end `13 s`, step settled at `20 s`. A shell tool runs `12.5 s → 25 s`; a `read` tool runs `26 s → 30 s`; the idle marker arrives at `42 s`.

- Active window: `[0, 42 s)` → **42 s**.
- TTFT: `[1, 3)` → **2 s** (measured).
- Shell: `[12.5, 25)` → **12.5 s** (raw work `workMs = 12.5 s`). Executing tools outrank generation so tool execution during a stream (parallel dispatch or ACP multi-turn steps) keeps its wall time.
- Model generation: `[3, 13)` minus `[12.5, 13)` → **9.5 s** (raw `generationMs = 10 s`).
- Other tools: `[26, 30)` → **4 s**.
- Overhead remainder: `[0, 1) + [25, 26) + [30, 42)` → **14 s** — the `[13, 20)` post-stream settlement is inside the shell interval and already attributed to shell.
- Check: `2 + 9.5 + 12.5 + 4 + 14 = 42 s`.
- Effective speed: `(100 + 20) tokens / 10 s = 12 tok/s`.

The unit tests in `test/aggregate.test.ts` encode this example and its variants (parallel tools, overlapping sessions, subagents, filtered views, idle tails, open work).
