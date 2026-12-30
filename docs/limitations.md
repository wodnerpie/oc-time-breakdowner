# Limitations and caveats

`oc-time-breakdowner` reconstructs where time went from timestamps that OpenCode persisted for its own purposes plus live events it observes. It is accurate about wall-clock attribution, but some inputs are approximations. This page lists what to keep in mind; the dashboard repeats the most relevant points per view on the **Reliability** tab.

## Data coverage

- **History depth depends on the storage format.** Sessions written by OpenCode 2.4+ persist `time.firstToken`, which makes TTFT measured. Sessions from 2.0–2.3 (embedded parts) and V1-era sessions often lack it; their TTFT is approximated from the first persisted output part and is an **upper bound**. Generation time for those steps is approximated from the last streamed boundary or step settlement. Approximated values are flagged (`~`, coverage bars, quality badges, notes).
- **Sessions without any persisted output parts** (`v2-message` source) have no TTFT or generation timing. Their step wait is counted as overhead, and they are reported as unavailable in coverage.
- **The durable `event` table is empty on local installs.** OpenCode does not retain session events there, so live timing capture only covers steps/tools that started or finished while the plugin was loaded in the server process (it is loaded with your plugins, so normally the whole session). The persisted database remains the source of truth for history.
- **V1 legacy tables** are read only for sessions that were never projected into `session_v2`/`session_message`. V1 `part` rows do not carry a provider call id or `firstToken`/`streamed`, and their timestamps are sometimes row creation/update times rather than provider timings.
- **Schema drift.** Future OpenCode versions can rename tables or change event shapes. The reader probes for every table/column it uses and degrades to partial coverage instead of failing; an unknown schema shows up as fewer sources on the Reliability tab and as `No activity` if nothing is readable. Always review the Reliability tab after an OpenCode upgrade.

## Turn windows and active time

- **Active time is the time OpenCode considered the turn active**, from prompt to `idle` marker, not "time the model or tools were busy". Gaps inside a turn (retries, queueing, internal preparation, delay before dispatch, trailing time before the idle marker) are real wall time of the turn and are reported as **overhead** so they are visible rather than silently dropped.
- **Late idle markers.** Idle markers sometimes arrive long after the last activity (crashed server, session left open or delayed persistence). Idle tails are capped at **last activity + 120 s**; a turn's wall time can therefore be shorter than the literal prompt → idle interval. The cap itself is a heuristic.
- **Sessions without idle markers** (older data) are segmented by a **1.5 s** inactivity tolerance. If two prompts are followed by work within that tolerance they merge into one turn; a slow start after a prompt is attributed to the new trigger rather than to idle time.
- **Unfinished work** (step or tool without a completion timestamp) only counts as live while it started within the last **15 minutes**. Older dangling records are ignored beyond their start so a crashed run does not accrue hours of fake active time. A legitimate step running longer than 15 minutes without any persisted update will stop growing.
- **Open turns at the end of the range** grow to `now` only while they have recent unfinished steps or tools; otherwise they end at their last recorded activity.
- **Overlapping sessions** are merged into one active timeline. If you run several agents at once, active execution time is total wall-clock coverage, not the sum of each session's duration. Per-session cards and the sessions list still show each session's own active time.

## Attribution

- **Priority over simultaneity.** When two categories overlap in real time, only the higher-priority one receives the wall time (TTFT → executing shell → executing other tools → model generation → tool argument streaming → compaction → overhead). Tools that start executing before `step.streamed` finishes (such as ACP/multi-turn providers like `agy` or parallel tool dispatch) keep their wall-clock execution time; tools still streaming arguments (`ran == null`, `status == "streaming"`) stay below generation. Raw execution spans remain visible as `workMs` and in the per-tool tables. Raw generation duration and effective `tok/s` still measure `firstToken → streamed`, which on multi-turn ACP steps can include tool execution or inter-tool waits.
- **Raw work vs wall time.** `workMs` and tool tables sum each interval separately (parallel calls double count there by design). Use `wallMs`/`share` for "where did the wall clock go" and `workMs` (or the tool table totals) for "how much execution happened".
- **Compaction** is its own category and is not part of *Other overhead*. `overhead.kinds` (failed waits, settlement, unclassified) partition *Other overhead* exactly.
- **Subagent delegation.** A `subagent`/`task` call is only recognised as delegated when a child session exists in the database (or the live stream) and overlaps it. Some releases ran subagents without persisting a separate child session; those calls remain under *Other tools*. Overlap with the child is checked with a ±60 s tolerance on session timestamps — a very short delegation to a long-lived child session can be classified as delegated when it was not, or vice versa.
- **Compactions and background shells** inherit the session's model/agent for filtering and attribution because they carry no model of their own.
- **Filtered views** are not additive: filtering by model or agent attributes only the selected records' spans inside each turn, so active time and shares are relative to that subset. Summing filtered views will not reproduce the unfiltered total.

## Statistics

- **Effective speed** is a token-weighted average over steps with tokens and generation time; steps with zero generated tokens or no generation boundary are excluded. Median step speed is the median of per-step values. The two can differ substantially on heterogeneous sessions.
- **Token counts** are taken from OpenCode's persisted usage (`output + reasoning` for generated tokens; cache read/write tokens are stored but not displayed as "generated"). Provider token accounting for reasoning varies, so speeds are comparable within a provider more than across providers.
- **Failed steps** are included. A step that failed before producing a first token contributes its whole wait to overhead (`failed` kind) and zero to TTFT; a failed step that produced tokens keeps its TTFT/generation. Their failure counts appear on coverage, tool tables and session rows.
- **Clamped completions** are a heuristic with a 5-minute grace beyond the last observable boundary. Legitimately long settlement (> 5 minutes after the stream with no tool activity) would be clamped too — this has not been observed, but it is a threshold, not a proof.
- **Histograms and buckets** use fixed edges. Trend granularity is chosen from the range and capped at 800 buckets.

## Time zones and clock

- Ranges such as *Last 7 days* and *Custom* are computed in the **server machine's local timezone**. The overview payload includes `tzOffsetMinutes` and the Desktop UI formats timestamps with that offset (its own `Date` runs in UTC). If the server and a remote Desktop client are in different timezones, displayed wall-clock times follow the server's zone.
- Timestamps come from OpenCode's persisted millisecond epoch values. Clock changes (NTP jumps, manual clock changes) can produce negative or huge durations; intervals are clamped to non-negative and stale completions are clamped as described above.

## Plugin runtime

- **Desktop half.** The dashboard is an OpenCode Desktop (Rune) plugin written in Psychoscript against contract `1.22`. It requires `server-rpc` and relies on `ctx.AddDialog`, `ctx.AddPanel`, `ctx.AddCommand`, `ctx.AddTitlebarItem`, `ui.canvas`, `ui.chart`, `ui.table`, `ui.tabs`, `ui.segmented`, `ui.select`, `ui.progressBar` and `ui.field`/`Editor` from that contract. Older Desktop builds that do not implement contract 1.22 cannot load it.
- **Trust prompts.** Desktop asks before running third-party plugins and again whenever their files change. The content hash covers the dashboard files; each update of this package that changes `gui/` triggers a new prompt.
- **RPC location scoping.** RPC methods are registered per Location (workspace). The desktop half forwards the active session's directory and falls back to the server default, so the dashboard works from any project; a custom setup with plugins disabled for a workspace will show the "server plugin isn't answering" state there.
- **Shared runtime.** OpenCode activates config plugins once per Location. All activations in one server process share a single engine, cache connection and live collector; the runtime closes when the last activation is disposed. Reloading the plugin after editing its server files builds a fresh runtime and closes the old one.
- **Idle I/O.** Nothing polls when the dashboard is closed: the cache is read and written only during RPC calls (which happen when the dashboard is visible) and the one-time initial sync. While the dashboard is open and a session is active, live events trigger a debounced refresh, which performs an incremental sync of the recently active sessions. A full rebuild reads every session again (button on the Reliability tab; normally only needed after upgrades).
- **Cache size and format.** The cache is the plugin's own SQLite file (roughly 15–20 MB per 2,500 sessions / 140k steps; it contains no conversation text). Its schema is versioned; a version mismatch drops and rebuilds the tables. The cache can be deleted at any time.
- **Multi-machine / remote servers.** The engine reads the database of the machine running the OpenCode server. A remote Desktop client sees that server's data; local databases of other machines are not merged.

## What this plugin is not

- Not a provider-level network profiler: TTFT and generation boundaries come from OpenCode's recorded timestamps/events, not from packet captures.
- Not a CPU or memory profiler for OpenCode itself.
- Not a cost tracker: token counts are stored per step and shown, but cost figures are not part of the dashboard.
- Not a replacement for OpenCode's own session UI: it never modifies sessions, and its only writes go to its own cache and the optional `prefs` store (selected range/tab).
