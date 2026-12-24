# OpenCode V2 storage research notes

These notes summarise how OpenCode 2.6.x stores session timing on a local install and why `oc-time-breakdowner` is built the way it is. They come from inspecting an OpenCode 2.6.7 sparse checkout (schema, event bus, projections), probing a real local database read-only, and capturing live server-sent events from the running server. No conversation content is reproduced here.

## 1. Where session data lives

OpenCode's local database is `opencode.db` (SQLite, WAL) under the OpenCode data directory (`~/.local/share/opencode`, or `$XDG_DATA_HOME/opencode`). Tables relevant to timing in 2.6.7:

| Table | Notes |
| --- | --- |
| `session_v2` | Session metadata: `parent_id`, `project_id`, `directory`, `title`, `agent`, `model` JSON `{id, providerID, variant?}`, `version`, `time_created`, `time_updated`, `time_archived`. Indexed by `project_id`, `parent_id`, `workspace_id`, `time_updated`. |
| `project` | `id`, `name`, `worktree`. |
| `session_message` | One row per message: `session_id`, `seq` (unique per session), `type` (`assistant`, `user`, `idle`, `compaction`, `shell`, `synthetic`, `system`, `skill`, `switch`), `time_created`, `time_updated`, `data` JSON. Indexed by `(session_id, seq)`. |
| `session_part` | Normalised parts since OpenCode 2.4: `session_id`, `message_id`, `ordinal`, `type` (`reasoning`, `text`, `tool`, …), `data` JSON carrying `time` and tool `state`. Indexed by `(session_id, message_id, ordinal)`. |
| `session`, `message`, `part` | Legacy V1 tables (OpenCode 1.x). Still present for old sessions; the V2 projection also contains V1-era sessions with embedded parts. |
| `event`, `event_sequence` | Durable event log. **`event` had zero rows on the local install**; `event_sequence` only tracks sequence numbers. |

Tables are large because `data` holds full message text, tool inputs and outputs. In our environment the file was ~12 GB for ~2,500 sessions. Any query that reads whole `data` blobs or scans without an index is expensive; the plugin selects only extracted JSON paths (timestamps, model, tokens, status, tool name/call id) and always filters by `session_id`.

## 2. Timestamps that matter

Assistant messages (`session_message.type = 'assistant'`) carry in `data`:

```jsonc
{
  "time": { "created": 0, "firstToken": 0, "streamed": 0, "completed": 0 },
  "agent": "build",
  "model": { "id": "…", "providerID": "…", "variant": "…" },
  "tokens": { "input": 0, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } },
  "finish": "stop", "error": { "type": "…" }
}
```

- `created` — step dispatch (the model request starts).
- `firstToken` — first provider token. **Only present in newer format rows** (~63k of ~142k steps in our history; essentially all steps since OpenCode 2.4). This is the measured TTFT boundary.
- `streamed` — provider response body finished (end of generation). Present for most 2.0+ steps.
- `completed` — step settled (after its tools finished). Present for completed steps; `null` while running.

Tool parts (`session_part.type = 'tool'`, or `data.content[]` in older projections) carry `data.name` (tool name, e.g. `shell`, `read`, `edit`, `grep`, `task`/`subagent`), `data.id` (provider call id, e.g. `call_…`), `data.state.status` (`pending`/`streaming`/`running`/`completed`/`error`) and `data.time`:

- `created` — tool-call arguments began streaming (inside generation).
- `ran` — execution started.
- `completed` — execution finished.

Because `created` (argument streaming) precedes `ran`, tool execution time must start at `ran`, otherwise generation would be double counted.

Structural messages: `user` rows carry `time.created` (prompt admitted); `idle` rows carry `time.created` and `outcome` (closes the turn); `compaction` and `shell` rows carry their own `time` and status.

## 3. Event bus vs. persisted events

From `packages/core/src/bus.ts`, events are persisted only when a bus is created with `{ persist: true }` — in 2.6.7 only the workerd (cloud) entry does that. The local server projects session events into `session_message`/`session_part` via `message-updater.ts` and does not retain them in `event`, which matches the zero-row `event` table.

A plugin can still observe events live through `ctx.event.subscribe()` (server-sent events over `/api/event`). Captured during a running step:

| Event | Useful payload fields |
| --- | --- |
| `session.step.started` | `data.started` (dispatch time, also `created`) |
| `session.step.first-token` | `created` = first-token time |
| `session.step.streamed` | `created` = stream-end time |
| `session.step.ended` / `session.step.failed` | `created` = completion time, `data.finish`, `data.tokens` |
| `session.tool.input.started` | `data.id` (call id), `created` (arguments streaming start) |
| `session.tool.called` | `created` = execution start (`ran`) |
| `session.tool.success` / `session.tool.failed` | `created` = completion (`completed`), final status |
| `session.reasoning.started/ended`, `session.tool.input.ended` | reasoning/streaming boundaries |
| `session.compaction.started/ended/failed`, `session.execution.started/succeeded/failed/interrupted`, `session.idle` | turn lifecycle |

Persisted `session_message.time_created` / `session_part.time_created` match the event `created` timestamps, so live-captured values and database values describe the same instants. The plugin uses live capture only to fill fields the database is missing at extraction time, and to know which sessions to re-read.

## 4. Data quality findings in a real history

Observations from a long-lived local database (2,480 sessions, ~142k assistant steps, ~195k tool calls, ~415 compactions, versions from OpenCode 1.18 through 2.6.7):

1. **Three storage shapes coexist.** Newest sessions use `session_part`; older V2 sessions embed parts in `session_message.data.content`; some sessions have V1 `message`/`part` rows as well. The sessions list reports `store` as `v2`, `v1` or `v2+v1`.
2. **`firstToken` coverage follows the version.** ~63k steps have a recorded `firstToken`; ~78k steps (older formats) have none but usually do have an output part to approximate from.
3. **Stale `completed` timestamps occur in 2.0–2.3 projections.** Some steps had `completed` hours after `streamed` and after the last tool had ended — apparently filled from a later idle/interrupt event. The plugin clamps such completions to the last observable boundary once they exceed it by more than 5 minutes. On noisy old sessions this changed the all-time picture from "tens of hours of phantom overhead" to a small, credible overhead share.
4. **Idle markers usually land promptly**, but a small number arrive long after the last activity (crashed server, reopened session). Active windows are capped at last activity + 120 s for those.
5. **Subagent tool calls** (`task`/`subagent`) carry the child session id in their metadata. ~2,320 of ~2,416 delegation calls had a child session whose time range overlapped the call; ~94 did not (older releases ran some subagents without a separate session). Excluding only covered calls avoids making those waits vanish from the parent.
6. **Mixed-model turns happen.** A single turn can contain steps from several models (e.g. a main agent switching models mid-turn or running a long autonomous loop). Record-level filters therefore attribute only the selected records' spans inside a turn instead of treating the rest of the turn as overhead.
7. **Some sessions have no `idle` marker and no V2 idle rows** (legacy). Their turns are segmented by activity gaps.
8. **`session_v2.time_updated` lags.** It does not necessarily change when a message is appended. Incremental sync therefore re-reads sessions whose `time_updated` is recent (last 20 minutes) and sessions touched by live events, in addition to changed session rows.

## 5. Design consequences

- Read OpenCode's database **read-only**, per session, through existing `(session_id, …)` indexes, selecting JSON paths only. Never copy message text or tool output.
- Keep a **plugin-owned cache** so dashboard queries (aggregation over 2,500 sessions takes 0.1–2.3 s in pure JS) never touch the 12 GB file, and so rebuilding is incremental.
- Treat the **persisted database as the source of truth** and live events as gap fillers plus a change signal.
- Make every approximation **visible**: first-token and generation approximations, clamped completions, incomplete steps, delegated calls and reconstruction sources all flow into coverage fields, quality badges and per-view notes.
- Segment time into **turn windows** first; attribute inside them by priority; report raw work separately; union everything on the wall clock.
