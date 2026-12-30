# oc-time-breakdowner

**Where does your agent's time actually go?**
An open-source performance analytics plugin for [OpenCode](https://opencode.ai) that measures waiting for the first token, model generation, shell execution, other tools, compaction and unclassified overhead — live and across your entire local history — and shows it in a native OpenCode Desktop dashboard.

![Time Breakdowner dashboard](screenshots/overview.png)

- **Dual plugin, one package.** `index.ts` is an OpenCode server plugin (analytics engine, incremental cache, live event capture, RPC methods). `gui/` is a native OpenCode Desktop (Rune) plugin: a fullscreen dashboard plus a session side panel. Installing the package gives you both; the desktop half is adopted automatically through `./gui-experimental`.
- **Read-only by construction.** OpenCode's own SQLite database is opened read-only. Nothing is written back, no migrations are run, no conversation text or tool output is copied into the cache.
- **History without re-running anything.** Existing sessions are reconstructed from OpenCode's persisted messages/parts (V2 normalized parts, older V2 embedded parts, and legacy V1 tables). Live events fill in timing gaps as steps happen.
- **Honest about precision.** Every view carries coverage and quality: measured vs approximated TTFT, clamped completions, incomplete steps, delegated subagents and unattributed overhead are all visible, never hidden in an average.

## What it measures

| Question | Answer in the dashboard |
| --- | --- |
| How much time did the agent actually work? | **Active execution time** — the union of turn windows (prompt → idle), so your own reading/thinking time between turns is excluded and overlapping work counts once. |
| How long did the model take to start answering? | **Waiting for first token (TTFT)** — median, average, P90, P95, distribution histogram, and measured/approximated coverage. |
| How fast did the model write? | **Model generation** — first token → final token (including reasoning and tool-argument tokens), effective tokens/s, median step speed and time. |
| How much time went to running commands? | **Shell execution** — wall time, share, median/average/P90/P95 and a per-command table with failures. |
| What about file edits, search, web and MCP tools? | **Other tools** — wall time, distribution, per-tool table, with delegated subagent calls counted once through their child sessions. |
| What else is in the turn? | **Context compaction** and **Other overhead** (failed waits, post-stream settlement, retries/rate limits/unclassified gaps). |
| Which models and reasoning efforts are fastest? | **Models** tab — TTFT, speed, failure rate, tokens and attributed time per model × effort; breakdowns by provider, agent, project and effort. |
| Which sessions cost the most? | **Sessions** tab — ranked sessions with a click-through **step timeline** showing every step's TTFT, generation time, tokens, tools, total and status. |
| Can I trust the numbers? | **Reliability** tab — timing coverage, data sources, notes for the current view, cache/database info, and how the attribution works. |

Every card follows the active range (Current session, 24 h, 7 days, 30 days, All time, custom local-date range, or any picked session) and the active filters (project, agent, provider, model, reasoning effort, include child sessions). Trend buckets, quantiles and shares are recomputed server-side for the selected slice.

## Install

**Requirements:** OpenCode 2.6.x (tested with OpenCode 2.6.7, server + Desktop/Rune on Windows). The plugin uses the Promise plugin API (`@opencode/plugin`), `ctx.rpc`, `ctx.event` and the Desktop Psychoscript contract 1.22.

### 1. Add the plugin to OpenCode

Either run:

```sh
opencode plugin add github:wodnerpie/oc-time-breakdowner
```

or add it to the `plugins` array in `opencode.jsonc`:

```jsonc
{
  "plugins": [
    "github:wodnerpie/oc-time-breakdowner"
  ]
}
```

OpenCode installs the package, loads the server half and exposes the dashboard's RPC methods. No configuration is required. Optional plugin options:

| Option | Meaning |
| --- | --- |
| `dbPath` | Path to OpenCode's database if it is not in the default location (`~/.local/share/opencode/opencode.db`, or `OPENCODE_DB` / `OPENCODE_DATA_DIR`). |
| `cacheDir` | Folder for the plugin's own analytics cache (default `%LOCALAPPDATA%/oc-time-breakdowner` on Windows, `~/Library/Caches/oc-time-breakdowner` on macOS, `$XDG_CACHE_HOME/oc-time-breakdowner` elsewhere; override with `OC_TIME_BREAKDOWNER_CACHE_DIR`). |

### 2. Enable the Desktop dashboard

When the plugin is active, OpenCode Desktop offers **"Enable plugin 'Time Breakdowner'?"** with a single requested capability: `server-rpc` (*call server plugin RPC methods*). Choose **Enable** once. The desktop source comes straight from the installed package (`./gui-experimental` → `gui/plugin.toml`); there is no build step.

If the dashboard does not show up automatically (for example when loading the plugin from a local checkout instead of an installed package), copy the desktop half into the Desktop plugin folder:

```sh
git clone https://github.com/wodnerpie/oc-time-breakdowner
cd oc-time-breakdowner
node scripts/install.mjs            # copies gui/ to <Desktop data>/plugins/oc-time-breakdowner
# node scripts/install.mjs --uninstall   to remove it again
```

### Open it

- Click the **Time** pill in the titlebar (`Time Breakdowner — where agent time goes`).
- Press <kbd>Ctrl/Cmd</kbd>+<kbd>Alt</kbd>+<kbd>T</kbd> or run **Time Breakdowner: Open dashboard** from the command palette.
- Type `/timebreakdowner` in the composer.
- For the **session side panel**: open the side panel region (toggle at the top right of a session), press **+** and choose **Time Breakdowner** — or run **Time Breakdowner: Toggle side panel**. The panel is scoped to the open session and follows it as you switch sessions.

On the very first run the plugin reconstructs history from your existing OpenCode database (one background pass, typically a few seconds to ~20 s for thousands of sessions and a multi-gigabyte database; the dashboard shows a progress bar). Every later open is incremental: only sessions that changed are re-read.

### Uninstall

1. Remove the plugin from `plugins` in `opencode.jsonc` (or `opencode plugin remove github:wodnerpie/oc-time-breakdowner`).
2. Optional: delete the Desktop copy with `node scripts/install.mjs --uninstall` (only needed if you installed it manually).
3. Optional: delete the cache folder (`%LOCALAPPDATA%/oc-time-breakdowner`, `~/Library/Caches/oc-time-breakdowner` or `$XDG_CACHE_HOME/oc-time-breakdowner`).

Your OpenCode data is untouched — the plugin never modified it.

## Using the dashboard

| Area | What it does |
| --- | --- |
| **Range chips** | `Current` (the session open in the window), `24h`, `7d` (default; automatically widens to all time once if that window is empty), `30d`, `All`, `Custom…` (inclusive local calendar days), `Session…` (search by title, project, agent or id). |
| **Filters** | Project, agent, provider, model and reasoning effort selects, plus *Include child sessions*. Filtered views attribute only the selected records' spans inside each turn, so work by other models/agents is never reported as overhead. |
| **Overview** | Six KPI cards; the *Where the time went* donut, legend and statistics table; TTFT and model generation cards with coverage bars and a TTFT histogram; shell and tool cards with per-tool tables; *Activity over time* (stacked category bars, or a native line chart of active hours); top models snapshot. |
| **Models** | Full model × effort comparison table and a breakdown by provider / agent / project / effort. |
| **Sessions** | Ranked sessions — click a row for the session drill-down: its KPIs, a stacked breakdown and its step timeline (newest first) with TTFT, generation, speed, tokens, tools, total and status per step. |
| **Reliability** | Timing coverage (measured / approximated / unavailable), clamped completions, notes for the current view, step reconstruction sources, database and cache details, *Rebuild history* and *Refresh view*, and a short methodology summary. |
| **Live badge** | Shows how many steps/tools are in flight right now. While live work exists, the dashboard ticks in real time: the category bar for whatever is running now (TTFT, generation, shell, tools, compaction or overhead) shows a glow moving left to right as its share grows, across the Current session or every session in the selected range. Milestone events patch the live state immediately; history totals refresh on boundaries. Switching the open session clears the previous session's snapshot at once and shows **Loading…** until the new breakdown arrives. |

> **Tip:** Building the dashboard for the first time? Open the **Reliability** tab to see exactly how much of the selected view is measured versus reconstructed for your OpenCode version.

### More screenshots

| | |
| --- | --- |
| ![TTFT, generation, shell and tools](screenshots/overview-distributions.png) TTFT and generation coverage, TTFT histogram, shell and tool tables | ![Activity over time](screenshots/overview-trend.png) Stacked category timeline and model snapshot |
| ![Models tab](screenshots/models.png) Model comparison and breakdowns | ![Session drill-down](screenshots/session-detail.png) Step timeline for one session |
| ![Reliability tab](screenshots/reliability.png) Coverage, notes, data sources and cache | ![Custom date range](screenshots/custom-range.png) Custom local-date range picker |
| ![Side panel](screenshots/panel.png) The same dashboard as a session side panel | ![Sessions tab](screenshots/sessions.png) Session list (filtered to one project) |

## How the numbers are computed (short version)

- **Turns.** A turn starts at a user prompt (or a synthetic/compact/shell trigger) and ends at OpenCode's `idle` marker. Idle tails far past the last activity are capped (120 s grace). Data that predates idle markers falls back to activity gaps (> 1.5 s break tolerance).
- **Active execution time** is the union of turn windows clipped to the range. Overlapping sessions, parallel tools and concurrent subagents merge on the wall clock.
- **Categories** attribute every instant inside the active windows by priority: *waiting for first token → executing shell → executing other tools → model generation → tool argument streaming → compaction*; what remains is **overhead** (failed waits, post-stream settlement, unclassified gaps).
- **Raw work** sums every interval separately and may exceed wall time (that is real parallelism, shown as `workMs`). `share` always refers to wall time.
- **TTFT** is measured from step dispatch to the recorded first token (`time.firstToken`). Steps stored by older versions without that timestamp are approximated from the first observable output part and flagged (`~`, coverage bars, notes).
- **Generation** is first token → final streamed token; generated tokens are output + reasoning tokens; effective speed = generated tokens ÷ generation time.
- **Subagents.** A `subagent`/`task` tool call is excluded from tool time when its child session is part of the view and overlaps it — the child's own steps are attributed in its place. When child sessions are excluded (or missing in old data), the parent's wait stays visible as a tool call.
- **Stale data.** Implausible completion timestamps (far past every observable boundary) are clamped to the last observed boundary and counted under *Clamped completions*. Unfinished steps count as live work only while they started within the last 15 minutes.

Read the full model, formulas and edge cases in [docs/methodology.md](docs/methodology.md), and the caveats in [docs/limitations.md](docs/limitations.md).

## Privacy and safety

- **Read-only source.** The OpenCode database (`opencode.db`) is opened with `readonly: true` and `PRAGMA query_only = ON`. The plugin never writes, migrates or vacuums it. Tests verify the source file is byte-identical after syncs.
- **Local and offline.** No network requests, no telemetry, no accounts. The Desktop half only talks to your own OpenCode server via its plugin RPC.
- **Minimal data in the cache.** The plugin's own SQLite cache stores session metadata (ids, titles, project/agent/model labels) and timing records (timestamps, durations, token counts, tool names, finish/error types). Conversation text, tool inputs and tool outputs are never copied.
- **Least privilege on Desktop.** The desktop half requests one capability, `server-rpc`, declared in `gui/plugin.toml`. It reads no files and runs no processes.

## Compatibility and limitations

See [docs/compatibility.md](docs/compatibility.md) for the tested matrix and [docs/limitations.md](docs/limitations.md) for the full list. Highlights:

- Tested with **OpenCode 2.6.7** (server + OpenCode Desktop / Rune contract 1.22) against a real multi-gigabyte local history containing V2 normalized-part sessions, older V2 embedded-part sessions and sessions with legacy V1 tables.
- Older storage formats lack `firstToken` / `streamed` boundaries; those values are reconstructed as upper bounds and flagged.
- OpenCode's local SQLite `event` table does not retain session events. Live timings therefore come from the plugin's event subscription and only cover steps observed while the plugin was loaded; the persisted database remains the source of truth for history.
- User inactivity between turns is excluded; idle markers that arrived late are capped, which means a turn's wall time can be slightly shorter than the literal prompt → idle interval.
- The plugin is an analytics viewer, not a profiler: it reconstructs where wall-clock time went from persisted timestamps and events. It does not instrument provider network calls or CPU.

## Development

```sh
bun install
bun test            # unit/integration tests (intervals, stats, extraction, aggregation, engine + RPC, live state, store, GUI formatting/rendering)
bun run typecheck   # tsc --noEmit
bun run sync        # developer CLI: incremental sync + printed report against your local OpenCode DB
```

Useful environment variables for development and tests: `OC_TIME_BREAKDOWNER_DB` / `OPENCODE_DB` (source database), `OC_TIME_BREAKDOWNER_CACHE_DIR` (cache folder), `OPENCODE_DATA_DIR` (OpenCode data directory).

### Repository layout

```
index.ts               OpenCode server plugin entry (shared runtime, RPC registration, live subscription)
src/core/              pure analytics: intervals, statistics, extraction from OpenCode rows, aggregation
src/server/            read-only source reader, SQLite cache, incremental engine, live collector, RPC handlers
gui/                   OpenCode Desktop plugin (Psychoscript, no build step)
  plugin.toml          manifest: id, contract 1.22, capabilities ["server-rpc"], store "prefs"
  init.js              window half: dialog, panel, commands, titlebar pill, live refresh hooks
  store.js             state, RPC calls via Server.RpcAsync, polling, debounce, session drill-down
  dashboard.js         root layout: header, range chips, filters, pickers, tabs, empty/loading/error states
  sections.js          overview cards, breakdown, models, sessions, session detail, reliability
  charts.js            ui.canvas donut & stacked bars, native ui.chart line/histogram, coverage bars
  components.js        cards, figures, badges, bars, states
  theme.js / format.js category metadata and formatting helpers
scripts/install.mjs    optional Desktop-side installer/uninstaller
scripts/sync.ts        developer sync + report CLI
test/                  bun:test suites, synthetic OpenCode database, GUI format checks
docs/                  methodology, limitations, compatibility, storage research notes
screenshots/           dashboard screenshots
```

### Docs

- [Methodology](docs/methodology.md) — turns, active windows, attribution priority, subagents, filters, quality signals
- [Limitations](docs/limitations.md) — what is approximated, excluded or dependent on OpenCode's storage behavior
- [Compatibility](docs/compatibility.md) — tested versions, storage format coverage, deployment paths
- [OpenCode V2 storage research notes](docs/research-v2-storage.md) — the schema and event findings this plugin is built on

## License

[MIT](LICENSE) © wodnerpie
