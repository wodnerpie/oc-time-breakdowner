# Compatibility

## Tested environment

| Component | Version tested | Notes |
| --- | --- | --- |
| OpenCode server (CLI + managed service) | **2.6.7** (channel `latest`, Windows 11, Bun runtime embedded) | Plugin loaded through the `plugins` entry of `opencode.jsonc`; hot-reloaded on config changes and on server file edits. |
| OpenCode Desktop (Rune) | **2.6.7**, Rune plugin contract **1.22** (Windows) | Dashboard adopted as a package plugin (`./gui-experimental` → `gui/plugin.toml`), capability `server-rpc`. |
| Local history used for verification | ~2,500 sessions, ~142k assistant steps, ~195k tool calls, ~415 compactions, 12 GB database | Mix of V2 normalized-part sessions, V2 embedded-part sessions (OpenCode 2.0–2.3 projections) and sessions that also have legacy V1 rows (OpenCode 1.18.x). |

The plugin talks to OpenCode through documented extension points only:

- Server: Promise plugin API (`Plugin.define` from `@opencode/plugin`), `ctx.rpc.register`, `ctx.event.subscribe`, cleanup function. No internal imports from OpenCode.
- Desktop: `plugin.defineWindow`, services `Server` (`RpcAsync`, `OnEvent`, `Connected`, `IsLive`), `Sessions`, `Dialog`, `Store`, `Theme`, `Toast`, `Layout`; contributions `AddDialog`, `AddPanel`, `AddCommand`, `AddTitlebarItem`; UI nodes from contract 1.22.

## Storage format coverage

| Format | How it is recognised | Timing available |
| --- | --- | --- |
| V2 normalized parts (OpenCode 2.4+ writes) | `session_message` rows plus `session_part` rows for the session | Measured TTFT (`time.firstToken`), measured stream end (`time.streamed`), step settlement (`time.completed`), tool `time.ran`/`time.completed`. |
| V2 embedded parts (2.0–2.3 projections and projected V1 sessions) | `session_message` assistant rows with `data.content[]`, no `session_part` rows | `firstToken`/`streamed` usually absent → approximated from parts; tool timestamps from embedded parts; implausibly late `completed` values clamped. |
| V2 message rows only | `session_message` rows without parts | Message-level `created`/`completed` only; no TTFT/generation split (counted as overhead / unavailable). |
| Legacy V1 tables | `session` / `message` / `part` rows for sessions not in `session_v2`, or databases without V2 tables | Step `time.created`/`time.completed`, reasoning `time.start/end`, tool `state.time.start/end`; no provider call id, no first token/streamed boundaries. |
| Legacy V1 rows for a V2 session | `store` is `v2+v1` when both tables contain the session | V2 projection is preferred; V1 is not double counted. |
| `event` table | Counted for status only | Empty on local installs (OpenCode does not persist local session events); see [research notes](research-v2-storage.md). |
| Live events | `ctx.event` subscription | Fills missing `firstToken`, `streamed`, `completed`, tool `ran`/`completed` for steps observed while the plugin runs; marked as `events` source. |

The reader tolerates missing tables (`session_part`, `event`, `project`) and falls back to the legacy path where possible. An unrecognised schema never throws inside the RPC handler; `status` reports the tables it found.

## Desktop requirements

- Contract **1.22** or newer for `ui.chart`, `ui.canvas`, `ui.table`, `ui.tabs`, `ui.progressBar`, `ui.segmented` with labels and `ui.badge` variants (all added in 1.22).
- `Server.RpcAsync` (available since contract 1.15) with the `server-rpc` capability declared in `gui/plugin.toml`.
- The desktop half uses only semantic color tokens, so it follows light/dark themes; verified on the default dark scheme.

## Installation paths

| Scenario | Server half | Desktop half |
| --- | --- | --- |
| Installed as a package (`github:wodnerpie/oc-time-breakdowner` in `opencode.jsonc`, or `opencode plugin add …`) | OpenCode installs and loads `index.ts`. | Desktop adopts the package's `./gui-experimental` export (`gui/plugin.toml` + files); you confirm the trust prompt once. |
| Local directory plugin (`"E:/path/to/oc-time-breakdowner"`) | Loaded from the directory; file edits hot-reload automatically. | Desktop also picks up the sibling `gui/` folder as a package plugin while the local plugin is active; edits trigger a new trust prompt. `node scripts/install.mjs` copies `gui/` into the Desktop user plugin folder as an alternative. |
| Dashboard only (server plugin unavailable) | — | The dashboard loads but shows the "The server plugin isn't answering" state with a checklist until the server half is enabled. |

## Platform notes

- **Windows:** OpenCode data lives under `%USERPROFILE%\.local\share\opencode` (or `%XDG_DATA_HOME%`); the cache defaults to `%LOCALAPPDATA%\oc-time-breakdowner`; Desktop data lives in `%APPDATA%\rune-opencode.stable` for the stable channel (the installer targets that folder; `--channel` selects beta/dev).
- **macOS / Linux:** default paths follow XDG / platform conventions (`~/Library/Caches/oc-time-breakdowner`, `$XDG_CACHE_HOME/oc-time-breakdowner`); override the cache with `OC_TIME_BREAKDOWNER_CACHE_DIR` and the database with `OC_TIME_BREAKDOWNER_DB` / `OPENCODE_DB` / `OPENCODE_DATA_DIR`.
- **Large databases:** the initial extraction reads every session once (indexed per-session ranges on `session_message` and `session_part`). A 12 GB database with 2,500 sessions took ~18–20 s in our environment; incremental syncs take ~0.5–1 s and re-read only changed or recently active sessions.

## Version history

| Plugin version | Notes |
| --- | --- |
| 0.1.0 | First public release. Server analytics + RPC + Desktop dashboard (dialog and session panel). |
