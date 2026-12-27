// Dashboard state, RPC access and refresh scheduling.
//
// The server plugin owns all persistence; this module only holds view state for
// the lifetime of the window's plugin instance. Network calls go through
// Server.RpcAsync (requires the "server-rpc" capability) and never block a
// render: results land in `state`, then the signal bumps for a redraw.

const fmt = require("./format.js");
const live = require("./live.js");

const RPC_ID = "oc-time-breakdowner";
const DIALOG_ID = "dashboard";
const CONFIG = {
    refreshDebounceSec: 0.25,
    historyRefreshSec: 0.8,
    liveDebounceSec: 0.12,
    followUpRefreshSec: 2.2,
    retryUnavailableSec: 4,
    syncPollSec: 0.45,
    statusRetrySec: 1.5,
    staleMs: 2500,
    pickerDebounceSec: 0.22,
    liveTickSec: 0.25,
    liveSafetyRefreshSec: 20,
};

function isHistoryEvent(type) {
    switch (type) {
        case "session.execution.started":
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
        case "session.step.ended":
        case "session.step.failed":
        case "session.tool.success":
        case "session.tool.failed":
        case "session.shell.started":
        case "session.shell.ended":
        case "session.compaction.started":
        case "session.compaction.ended":
        case "session.compaction.failed":
        case "session.created":
        case "session.deleted":
        case "session.idle":
            return true;
        default:
            return false;
    }
}

function makeTimer() {
    let handle = null;
    let cancelled = false;
    return {
        schedule(seconds, fn) {
            this.cancel();
            cancelled = false;
            handle = task.delay(seconds, () => {
                handle = null;
                if (!cancelled) fn();
            });
        },
        cancel() {
            cancelled = true;
            if (handle != null) {
                task.cancel(handle);
                handle = null;
            }
        },
        get pending() {
            return handle != null;
        },
    };
}

function createStore(env, ctx) {
    const { Server, Sessions, Store } = env;
    const changed = ctx.CreateSignal();
    let rev = 0;

    const prefs = Store.Value("prefs", { rangeKind: "last7d", tab: "overview", includeSubagents: true });
    const saved = prefs.Get() || {};
    const okRange = ["current", "last24h", "last7d", "last30d", "all", "custom", "session"];
    const okTab = ["overview", "models", "sessions", "reliability"];
    const okGroup = ["providers", "agents", "projects", "efforts"];

    const state = {
        phase: "idle", // idle | syncing | loading | ready | unavailable | error
        error: "",
        banner: "", // non-fatal problem while data is still on screen
        status: null,
        source: null,
        overview: null,
        overviewKey: "",
        overviewReceivedAt: 0,
        loading: false,
        lastLoadedAt: 0,
        lastOverviewMs: 0,
        liveAt: 0,
        hiddenDirty: false,
        liveRpcUnsupported: false,
        rangeKind: okRange.includes(saved.rangeKind) ? saved.rangeKind : "last7d",
        sessionId: typeof saved.sessionId === "string" && saved.sessionId ? saved.sessionId : null,
        sessionTitle: "",
        customFrom: typeof saved.customFrom === "string" ? saved.customFrom : "",
        customTo: typeof saved.customTo === "string" ? saved.customTo : "",
        customFromMs: null,
        customToMs: null,
        customDraftOpen: false,
        customError: "",
        filters: { models: "", providers: "", efforts: "", projects: "", agents: "" },
        includeSubagents: saved.includeSubagents !== false,
        tab: okTab.includes(saved.tab) ? saved.tab : "overview",
        groupBy: okGroup.includes(saved.groupBy) ? saved.groupBy : "providers",
        trendMode: saved.trendMode === "active" ? "active" : "stacked",
        pickerOpen: false,
        pickerKind: "session",
        pickerQuery: "",
        pickerResults: null,
        pickerLoading: false,
        detail: null, // { id, loading, error, overview, receivedAt, timeline }
        resyncing: false,
        autoExpanded: false,
        now: Date.now(),
    };

    // Restore a persisted custom range once so the first query is well-formed.
    if (state.rangeKind === "custom") {
        const from = fmt.parseDay(state.customFrom, false);
        const to = fmt.parseDay(state.customTo, true);
        if (from != null && to != null && from <= to) {
            state.customFromMs = from;
            state.customToMs = to;
        } else {
            state.rangeKind = "last7d";
        }
    }

    let panelActive = false;
    let panelDirectory = "";
    let panelSessionId = "";
    let requestSeq = 0;
    let bootSeq = 0;
    let disposed = false;
    let lastShownEnsureAt = 0;

    const retryT = makeTimer();
    const pollT = makeTimer();
    const debounceT = makeTimer();
    const pickerT = makeTimer();
    const liveT = makeTimer();
    const historyT = makeTimer();
    const liveDebounceT = makeTimer();
    let liveRefreshInFlight = false;
    let liveRefreshDirty = false;
    let historyTimerLastRun = 0;
    let inflightKey = "";

    function bump() {
        rev++;
        changed.Fire();
    }

    function savePrefs(patch) {
        try {
            prefs.Set({
                rangeKind: state.rangeKind,
                sessionId: state.sessionId || "",
                customFrom: state.customFrom || "",
                customTo: state.customTo || "",
                tab: state.tab,
                includeSubagents: state.includeSubagents,
                groupBy: state.groupBy,
                trendMode: state.trendMode,
                ...patch,
            });
        } catch (err) {
            // Preference persistence is best effort.
        }
    }

    // ---- RPC ------------------------------------------------------------------------------------

    function currentDirectory() {
        if (env.dialogShowing()) {
            const routed = Sessions.Routed();
            if (routed && routed.directory) return routed.directory;
        }
        if (panelDirectory) return panelDirectory;
        const routed = Sessions.Routed();
        return routed && routed.directory ? routed.directory : "";
    }

    async function callRpc(method, input, directory) {
        if (typeof Server.IsLive === "function" && !Server.IsLive()) {
            return { ok: false, status: 0, error: "The server is offline.", unavailable: true };
        }
        let res;
        try {
            res = await Server.RpcAsync(RPC_ID, method, input == null ? {} : input, directory ? { directory } : undefined);
        } catch (err) {
            return { ok: false, status: 0, error: String((err && err.message) || err), unavailable: true };
        }
        if (res && res.ok) {
            const json = res.json;
            const data = json && typeof json === "object" && Object.prototype.hasOwnProperty.call(json, "output") ? json.output : json;
            return { ok: true, status: res.status || 200, data };
        }
        const detail = res ? String(res.error || res.text || "") : "";
        const unavailable = !res || !res.status || res.status === 404 || /rpc\.unavailable|unavailable/i.test(detail);
        return { ok: false, status: res ? res.status : 0, error: detail || "Request failed", unavailable };
    }

    async function rpc(method, input) {
        const dir = currentDirectory();
        let res = await callRpc(method, input, dir);
        if (!res.ok && res.unavailable) {
            // Location scoping can differ between the default location and the routed workspace;
            // try the other one before declaring the plugin unavailable.
            const alt = dir ? "" : currentDirectory();
            if (alt !== dir) res = await callRpc(method, input, alt);
        }
        return res;
    }

    function isVisible() {
        return env.dialogShowing() || panelActive;
    }

    // ---- Query building -------------------------------------------------------------------------

    function routedSessionId() {
        const routed = Sessions.Routed();
        if (routed && routed.id) return routed.id;
        return panelSessionId || env.panelSessionId() || null;
    }

    function buildFilters() {
        const f = state.filters;
        const filters = { includeSubagents: state.includeSubagents };
        if (f.models) filters.models = [f.models];
        if (f.providers) filters.providers = [f.providers];
        if (f.efforts !== "") filters.efforts = [f.efforts];
        if (f.projects) filters.projects = [f.projects];
        if (f.agents) filters.agents = [f.agents];
        return filters;
    }

    function buildQuery() {
        const kind = state.rangeKind;
        const range = { kind };
        if (kind === "current") {
            const id = routedSessionId();
            if (id) range.sessionId = id;
        } else if (kind === "session") {
            range.sessionId = state.sessionId || null;
        } else if (kind === "custom") {
            range.from = state.customFromMs;
            range.to = state.customToMs;
        }
        return { range, filters: buildFilters() };
    }

    function queryKey(query) {
        return JSON.stringify(query);
    }

    function overviewMatchesScope() {
        if (!state.overview) return false;
        return state.overviewKey === queryKey(buildQuery());
    }

    function hasActiveFilters() {
        const f = state.filters;
        return !!(f.models || f.providers || f.efforts !== "" || f.projects || f.agents);
    }

    // ---- Live ticker ----------------------------------------------------------------------------
    // Between overview refreshes the dashboard extrapolates open intervals locally (gui/live.js)
    // and re-renders a few times per second so shares and bars grow in real time. The moving glow
    // itself is a GPU loop on the bar, so it stays smooth even with sparse ticks.

    function hasGrowingLive(localNow) {
        const views = [];
        if (state.overview) views.push([state.overview, state.overviewReceivedAt]);
        if (state.detail && state.detail.overview) views.push([state.detail.overview, state.detail.receivedAt]);
        for (const [ov, receivedAt] of views) {
            const info = live.liveState(ov, receivedAt, localNow);
            if (info.growing) return true;
        }
        return false;
    }

    function stopLiveTicker() {
        liveT.cancel();
    }

    function scheduleLiveTick() {
        liveT.cancel();
        if (disposed || !isVisible()) return;
        if (!hasGrowingLive(Date.now())) return;
        liveT.schedule(CONFIG.liveTickSec, liveTick);
    }

    function liveTick() {
        if (disposed || !isVisible()) return;
        const nowLocal = Date.now();
        if (!hasGrowingLive(nowLocal)) {
            // One last redraw at the cap end, then let the window go idle.
            bump();
            return;
        }
        bump();
        // Rolling ranges slowly lose their old left edge; re-anchor occasionally. Fixed ranges
        // only change when an event arrives, so no periodic full aggregation is needed.
        let rollingLive = false;
        for (const ov of [state.overview, state.detail && state.detail.overview]) {
            const tail = ov && ov.live && ov.live.tail;
            if (tail && tail.rolling) rollingLive = true;
        }
        if (rollingLive && state.lastLoadedAt && nowLocal - state.lastLoadedAt >= CONFIG.liveSafetyRefreshSec * 1000) {
            scheduleHistoryRefresh();
        }
        scheduleLiveTick();
    }

    // ---- Loading --------------------------------------------------------------------------------

    function describeFailure(res) {
        if (res.unavailable) {
            return "The Time Breakdowner server plugin did not answer. Make sure oc-time-breakdowner is installed and enabled in OpenCode, then refresh.";
        }
        const text = res.error ? String(res.error) : "The request failed.";
        return text.length > 400 ? text.slice(0, 400) + "…" : text;
    }

    function clearOverviewForScopeChange() {
        stopLiveTicker();
        historyT.cancel();
        liveDebounceT.cancel();
        state.overview = null;
        state.overviewKey = "";
        state.overviewReceivedAt = 0;
        state.banner = "";
        state.error = "";
        if (state.phase !== "syncing") state.phase = "loading";
    }

    function applyLivePatchTo(target, receivedAtKey, payload) {
        const ov = target.overview;
        if (!ov || !payload || !payload.live) return false;
        const oldNow = typeof ov.now === "number" ? ov.now : Date.now();
        const newNow = typeof payload.now === "number" ? payload.now : Date.now();
        const receivedAt = target[receivedAtKey];
        // Fold the extrapolated values up to the server time of this live answer, then re-anchor
        // the tail so the next ticks continue seamlessly from the new live state.
        const localAtServerNow = receivedAt > 0 ? receivedAt + Math.max(0, newNow - oldNow) : Date.now();
        const folded = live.applyLive(ov, receivedAt, localAtServerNow);
        const base = folded.overview || ov;
        target.overview = { ...base, now: newNow, live: payload.live };
        target[receivedAtKey] = Date.now();
        return true;
    }

    async function runLiveRefresh() {
        if (disposed || !isVisible()) return;
        if (state.phase !== "ready" || !state.overview || state.liveRpcUnsupported) return;
        if (liveRefreshInFlight) {
            liveRefreshDirty = true;
            return;
        }
        const query = buildQuery();
        const key = queryKey(query);
        const detail =
            state.tab === "sessions" && state.detail && !state.detail.loading && state.detail.overview ? state.detail : null;
        const detailQuery = detail ? { range: { kind: "session", sessionId: detail.id }, filters: { includeSubagents: false } } : null;
        liveRefreshInFlight = true;
        liveRefreshDirty = false;
        const [res, dres] = await Promise.all([
            rpc("live", query),
            detailQuery ? rpc("live", detailQuery) : Promise.resolve(null),
        ]);
        liveRefreshInFlight = false;
        if (disposed) return;
        let changed = false;
        if (res && res.ok && res.data && res.data.live && state.overview && state.overviewKey === key) {
            changed = applyLivePatchTo(state, "overviewReceivedAt", res.data) || changed;
        } else if (res && !res.ok && state.overview) {
            // The `live` method may be missing (older server plugin) or the connection briefly down:
            // fall back to debounced full overview refreshes and retry again after the next overview.
            state.liveRpcUnsupported = true;
            scheduleHistoryRefresh();
        }
        if (dres && dres.ok && dres.data && dres.data.live && state.detail === detail && detail.overview) {
            changed = applyLivePatchTo(detail, "receivedAt", dres.data) || changed;
        }
        if (changed) {
            scheduleLiveTick();
            bump();
        }
        if (liveRefreshDirty) runLiveRefresh();
    }

    function scheduleLiveRefresh(delaySec) {
        if (state.liveRpcUnsupported) return;
        if (liveDebounceT.pending) return;
        liveDebounceT.schedule(delaySec, runLiveRefresh);
    }

    function runHistoryRefresh() {
        if (disposed || !isVisible()) return;
        if (state.phase === "syncing" || state.phase === "unavailable" || state.phase === "error") return;
        if (state.phase !== "ready" && state.phase !== "loading") return;
        if (state.loading) {
            historyT.schedule(0.35, runHistoryRefresh);
            return;
        }
        const now = Date.now();
        // Large histories make a full aggregation expensive (especially All time): throttle
        // history refreshes based on how long the last overview actually took.
        const minGap = Math.max(900, Math.min(8000, (state.lastOverviewMs || 0) * 3));
        const wait = historyTimerLastRun + minGap - now;
        if (wait > 0) {
            historyT.schedule(wait / 1000, runHistoryRefresh);
            return;
        }
        historyTimerLastRun = now;
        loadOverview({ noAutoExpand: true });
        if (state.tab === "sessions" && state.detail && !state.detail.loading) refreshDetail();
    }

    function scheduleHistoryRefresh() {
        if (historyT.pending) return;
        historyT.schedule(CONFIG.historyRefreshSec, runHistoryRefresh);
    }

    function scheduleSoftRefresh(delaySec) {
        if (debounceT.pending) return;
        debounceT.schedule(delaySec, () => {
            if (disposed || !isVisible()) return;
            if (state.phase === "syncing" || state.phase === "unavailable" || state.phase === "error") return;
            if (state.phase === "ready" || state.phase === "loading") {
                loadOverview({ noAutoExpand: true });
                if (state.tab === "sessions" && state.detail && !state.detail.loading) refreshDetail();
            }
        });
    }

    async function loadOverview(opts) {
        const options = opts || {};
        const seq = ++requestSeq;
        const query = buildQuery();
        const key = queryKey(query);
        const sameScope = !!state.overview && state.overviewKey === key;
        if (!sameScope) {
            // A different session / range / filter set: never leave the previous snapshot on
            // screen while the new query loads.
            stopLiveTicker();
            liveDebounceT.cancel();
            historyT.cancel();
            if (state.overview) clearOverviewForScopeChange();
        }
        state.loading = true;
        if (!state.overview && state.phase !== "syncing") state.phase = "loading";
        inflightKey = key;
        bump();
        const startedAt = Date.now();
        const res = await rpc("overview", query);
        if (disposed || seq !== requestSeq) return;
        inflightKey = "";
        state.loading = false;
        state.now = Date.now();
        if (res.ok && res.data) {
            state.lastOverviewMs = Math.max(0, Date.now() - startedAt);
            const data = res.data;
            // A fresh install with the default 7-day range: if that window is empty but history
            // exists, widen once so the first impression shows real data instead of an empty state.
            if (
                !state.autoExpanded &&
                !options.noAutoExpand &&
                data.scope &&
                data.scope.sessions === 0 &&
                !hasActiveFilters() &&
                state.rangeKind === "last7d" &&
                data.coverage &&
                data.coverage.database &&
                data.coverage.database.sessions > 0
            ) {
                state.autoExpanded = true;
                state.rangeKind = "all";
                savePrefs({ rangeKind: "all" });
                return loadOverview({ noAutoExpand: true });
            }
            state.overview = data;
            state.overviewKey = key;
            state.overviewReceivedAt = Date.now();
            state.phase = "ready";
            state.error = "";
            state.banner = "";
            state.hiddenDirty = false;
            state.liveRpcUnsupported = false;
            state.lastLoadedAt = Date.now();
            if (state.detail && state.detail.id && data.live && data.live.inFlightSteps > 0 && options.live !== false) {
                scheduleSoftRefresh(CONFIG.followUpRefreshSec);
            }
            scheduleLiveTick();
            bump();
            return;
        }
        const stillSame = !!state.overview && state.overviewKey === key;
        if (res.unavailable) {
            if (stillSame) {
                state.banner = describeFailure(res);
                bump();
            } else {
                state.phase = "unavailable";
                state.error = describeFailure(res);
                bump();
            }
            retryT.schedule(CONFIG.retryUnavailableSec, retryTick);
            return;
        }
        if (stillSame) {
            state.banner = describeFailure(res);
            bump();
        } else {
            state.phase = "error";
            state.error = describeFailure(res);
            bump();
        }
    }

    function retryTick() {
        if (disposed || !isVisible()) return;
        ensure(true);
    }

    function scheduleSyncing(done) {
        pollT.schedule(CONFIG.syncPollSec, done);
    }

    async function pollSync(seq) {
        if (disposed || seq !== bootSeq) return;
        const st = await rpc("status", {});
        if (disposed || seq !== bootSeq) return;
        if (st.ok && st.data) {
            state.status = st.data;
            state.source = st.data.source;
            const sync = st.data.sync || {};
            if (sync.syncing) {
                state.phase = state.overview ? "syncing" : "syncing";
                bump();
                scheduleSyncing(() => pollSync(seq));
                return;
            }
            // Sync is no longer running: either it finished (fullSyncDone) or the source is unreadable.
            state.phase = state.overview ? "ready" : "loading";
            bump();
            await loadOverview();
            return;
        }
        // Plugin or server is briefly unavailable (reload/restart): try again while visible.
        scheduleSyncing(() => {
            if (isVisible()) ensure(true);
        });
    }

    async function ensure(force) {
        if (disposed) return;
        if (!isVisible() && !force) return;
        const seq = ++bootSeq;
        retryT.cancel();
        pollT.cancel();
        debounceT.cancel();
        historyT.cancel();
        liveDebounceT.cancel();
        const hadOverview = !!state.overview;
        if (!hadOverview) {
            state.phase = "loading";
            state.error = "";
        } else {
            state.loading = true;
        }
        bump();
        const st = await rpc("status", {});
        if (disposed || seq !== bootSeq) return;
        if (!st.ok || !st.data) {
            state.loading = false;
            if (st.unavailable) {
                if (state.overview) {
                    state.banner = describeFailure(st);
                    bump();
                } else {
                    state.phase = "unavailable";
                    state.error = describeFailure(st);
                    bump();
                }
                retryT.schedule(CONFIG.retryUnavailableSec, retryTick);
            } else if (state.overview) {
                state.banner = describeFailure(st);
                bump();
            } else {
                state.phase = "error";
                state.error = describeFailure(st);
                bump();
            }
            return;
        }
        state.status = st.data;
        state.source = st.data.source;
        const sync = st.data.sync || {};
        if (sync.syncing) {
            state.phase = "syncing";
            bump();
            pollSync(seq);
            return;
        }
        if (!sync.fullSyncDone) {
            // Cold or incomplete cache: ask the plugin to reconstruct history and follow its progress.
            state.phase = "syncing";
            bump();
            pollSync(seq);
            rpc("sync", {}).then(() => {
                if (disposed || seq !== bootSeq) return;
                // Wake the poller promptly; the next status call sees the finished sync.
                if (pollT.pending) {
                    pollT.cancel();
                    scheduleSyncing(() => pollSync(seq));
                }
            });
            return;
        }
        state.phase = hadOverview ? "ready" : "loading";
        bump();
        await loadOverview();
    }

    function onShown() {
        if (!isVisible()) return;
        const now = Date.now();
        if (state.phase === "syncing") {
            scheduleLiveTick();
            return; // poll loop already running
        }
        const key = queryKey(buildQuery());
        const same = !!state.overview && state.overviewKey === key;
        if (!same) lastShownEnsureAt = 0;
        if (same && state.phase === "ready") {
            if (state.hiddenDirty) {
                state.hiddenDirty = false;
                lastShownEnsureAt = now;
                scheduleLiveRefresh(0);
                loadOverview({ noAutoExpand: true });
                return;
            }
            if (now - lastShownEnsureAt < 600) {
                scheduleLiveTick();
                return;
            }
            lastShownEnsureAt = now;
            if (now - state.lastLoadedAt > CONFIG.staleMs) loadOverview({ noAutoExpand: true });
            else scheduleLiveTick();
            return;
        }
        if (state.loading && inflightKey === key) return;
        if (now - lastShownEnsureAt < 600) return;
        lastShownEnsureAt = now;
        if (state.overview && !same) {
            clearOverviewForScopeChange();
            bump();
        }
        const syncReady = !!(state.status && state.status.sync && state.status.sync.fullSyncDone && !state.status.sync.syncing);
        if (syncReady) {
            loadOverview({ noAutoExpand: true });
            return;
        }
        ensure(state.phase === "unavailable" || state.phase === "error");
    }

    /**
     * Called (deferred) after the dialog renders. Covers the case where the dialog became
     * visible without going through the store's open path, and kicks off the first load.
     */
    function onDialogRendered() {
        if (state.phase === "idle") {
            lastShownEnsureAt = 0;
            onShown();
        }
    }

    /** Called by the live-event bridge: patch live state immediately and refresh history on boundaries. */
    function onLiveEvent(event) {
        state.liveAt = Date.now();
        const type = event && typeof event === "object" ? event.type : typeof event === "string" ? event : "";
        if (!isVisible()) {
            state.hiddenDirty = true;
            return;
        }
        if (state.phase !== "ready" && state.phase !== "loading") return;
        if (!state.liveRpcUnsupported) scheduleLiveRefresh(CONFIG.liveDebounceSec);
        if (state.liveRpcUnsupported || (typeof type === "string" && isHistoryEvent(type))) {
            scheduleHistoryRefresh();
        }
    }

    function refresh() {
        if (state.resyncing) return;
        state.autoExpanded = true;
        if (state.phase === "unavailable" || state.phase === "error" || state.phase === "syncing") {
            ensure(true);
            return;
        }
        loadOverview({ noAutoExpand: true });
    }

    async function resync() {
        if (state.resyncing) return;
        state.resyncing = true;
        const seq = ++bootSeq;
        pollT.cancel();
        bump();
        pollSync(seq);
        const res = await rpc("sync", {});
        if (disposed || seq !== bootSeq) return;
        pollT.cancel();
        state.resyncing = false;
        if (res.ok) {
            const r = (res.data && res.data.result) || {};
            if (env.dialogShowing() && env.Toast) {
                env.Toast.Success("History rebuilt", `${r.extracted || 0} sessions re-read in ${Math.round((r.durationMs || 0) / 100) / 10}s`);
            }
            await ensure(true);
            return;
        }
        state.banner = res.error ? describeFailure(res) : "Resync failed";
        if (env.dialogShowing() && env.Toast) env.Toast.Error("Resync failed", describeFailure(res));
        bump();
    }

    // ---- User actions ---------------------------------------------------------------------------

    function setRange(kind) {
        if (!okRange.includes(kind)) return;
        if (kind === "current" && !routedSessionId()) {
            if (env.Toast && env.dialogShowing()) env.Toast.Info("No active session", "Open a session first, or pick another range.");
            return;
        }
        state.rangeKind = kind;
        state.pickerOpen = false;
        state.customDraftOpen = false;
        state.customError = "";
        state.autoExpanded = true;
        savePrefs({ rangeKind: state.rangeKind });
        loadOverview({ noAutoExpand: true });
    }

    function setSessionRange(id, title) {
        if (!id) return;
        state.rangeKind = "session";
        state.sessionId = id;
        state.sessionTitle = title || "";
        state.pickerOpen = false;
        state.customDraftOpen = false;
        state.autoExpanded = true;
        savePrefs({ rangeKind: "session", sessionId: id });
        loadOverview({ noAutoExpand: true });
    }

    function applyCustom(fromText, toText) {
        const from = fmt.parseDay(fromText, false);
        const to = fmt.parseDay(toText, true);
        if (from == null || to == null) {
            state.customError = "Enter both dates as YYYY-MM-DD, for example 2026-12-01.";
            state.customDraftOpen = true;
            bump();
            return false;
        }
        if (from > to) {
            state.customError = "The start date must be on or before the end date.";
            state.customDraftOpen = true;
            bump();
            return false;
        }
        state.customError = "";
        state.customDraftOpen = false;
        state.pickerOpen = false;
        state.customFrom = fmt.dayInput(from);
        state.customTo = fmt.dayInput(to);
        state.customFromMs = from;
        state.customToMs = to;
        state.rangeKind = "custom";
        state.autoExpanded = true;
        savePrefs({ rangeKind: "custom", customFrom: state.customFrom, customTo: state.customTo });
        loadOverview({ noAutoExpand: true });
        return true;
    }

    function setFilter(name, value) {
        if (!(name in state.filters)) return;
        const next = value == null ? "" : String(value);
        if (state.filters[name] === next) return;
        let filters = { ...state.filters, [name]: next };
        if (name === "providers" && filters.models && next) {
            // Keep the model filter only when it still belongs to the chosen provider.
            const opts = state.overview && state.overview.options ? state.overview.options.models || [] : [];
            const hit = opts.find((o) => o.value === filters.models);
            if (hit && !hit.value.startsWith(next + "/")) filters = { ...filters, models: "" };
        }
        state.filters = filters;
        state.autoExpanded = true;
        loadOverview({ noAutoExpand: true });
    }

    function clearFilters() {
        state.filters = { models: "", providers: "", efforts: "", projects: "", agents: "" };
        state.autoExpanded = true;
        loadOverview({ noAutoExpand: true });
    }

    function setIncludeSubagents(value) {
        const v = !!value;
        if (state.includeSubagents === v) return;
        state.includeSubagents = v;
        savePrefs({ includeSubagents: v });
        state.autoExpanded = true;
        loadOverview({ noAutoExpand: true });
    }

    function setTab(tab) {
        if (!okTab.includes(tab)) return;
        state.tab = tab;
        if (tab !== "sessions") state.detail = null;
        savePrefs({ tab });
        if (tab === "sessions" && state.pickerOpen) state.pickerOpen = false;
        scheduleLiveTick();
        bump();
    }

    function setGroupBy(group) {
        if (!okGroup.includes(group)) return;
        state.groupBy = group;
        savePrefs({ groupBy: group });
        bump();
    }

    function setTrendMode(mode) {
        state.trendMode = mode === "active" ? "active" : "stacked";
        savePrefs({ trendMode: state.trendMode });
        bump();
    }

    // ---- Session picker / custom range popover --------------------------------------------------

    function openPicker(kind) {
        const k = kind || "session";
        if (state.pickerOpen && state.pickerKind === k) {
            state.pickerOpen = false;
            bump();
            return;
        }
        state.pickerOpen = true;
        state.pickerKind = k;
        state.customError = "";
        if (k === "custom") {
            state.customDraftOpen = true;
            if (!state.customFrom || !state.customTo) {
                const now = Date.now();
                const to = fmt.dayInput(now);
                const from = fmt.dayInput(now - 6 * 86400000);
                state.customFrom = state.customFrom || from;
                state.customTo = state.customTo || to;
                env.setCustomEditors(state.customFrom, state.customTo);
            } else if (env.setCustomEditors) {
                env.setCustomEditors(state.customFrom, state.customTo);
            }
        }
        bump();
        if (k === "session") {
            if (env.editors && env.editors.search && env.editors.search.Text() !== "") env.editors.search.SetText("");
            pickerSearch(env.editors && env.editors.search ? env.editors.search.Text() : "");
        }
    }

    function pickerSearch(query) {
        state.pickerQuery = query || "";
        state.pickerLoading = true;
        bump();
        pickerT.schedule(CONFIG.pickerDebounceSec, async () => {
            const res = await rpc("findSessions", { query: state.pickerQuery, limit: 40 });
            if (disposed) return;
            state.pickerLoading = false;
            state.pickerResults = res.ok && res.data ? res.data.sessions || [] : [];
            bump();
        });
    }

    function closePicker() {
        state.pickerOpen = false;
        state.customDraftOpen = false;
        bump();
    }

    /** Server connection came back: refresh whatever is on screen (or retry a failed load). */
    function onReconnect() {
        if (!isVisible()) return;
        state.liveRpcUnsupported = false;
        if (state.phase === "unavailable" || state.phase === "error") {
            ensure(true);
            return;
        }
        if (state.phase === "ready" && state.overview) loadOverview({ noAutoExpand: true });
    }

    /** The routed session changed: a "current session" view follows it. */
    function onRoutedChanged() {
        if (!isVisible()) return;
        if (state.rangeKind === "current") {
            lastShownEnsureAt = 0;
            if (state.phase === "syncing") return; // the syncing poller loads the current session once ready
            // loadOverview drops the previous session's snapshot immediately when the scope changed.
            loadOverview({ noAutoExpand: true });
        }
    }

    // ---- Session drill-down ---------------------------------------------------------------------

    let detailSeq = 0;

    async function openSession(id) {
        if (!id) return;
        const seq = ++detailSeq;
        const detail = { id, loading: true, error: "", overview: null, receivedAt: 0, timeline: null };
        state.detail = detail;
        state.tab = "sessions";
        bump();
        const [ov, tl] = await Promise.all([
            rpc("overview", { range: { kind: "session", sessionId: id }, filters: { includeSubagents: false } }),
            rpc("timeline", { sessionId: id, limit: 400 }),
        ]);
        if (disposed || seq !== detailSeq || state.detail !== detail) return;
        detail.loading = false;
        if (ov.ok && ov.data) {
            detail.overview = ov.data;
            detail.receivedAt = Date.now();
        } else detail.error = describeFailure(ov);
        if (tl.ok && tl.data) detail.timeline = tl.data;
        else if (!detail.error) detail.error = describeFailure(tl);
        scheduleLiveTick();
        bump();
    }

    function refreshDetail() {
        const detail = state.detail;
        if (!detail || detail.loading || disposed) return;
        const seq = ++detailSeq;
        Promise.all([
            rpc("overview", { range: { kind: "session", sessionId: detail.id }, filters: { includeSubagents: false } }),
            rpc("timeline", { sessionId: detail.id, limit: 400 }),
        ]).then(([ov, tl]) => {
            if (disposed || seq !== detailSeq || state.detail !== detail) return;
            if (ov.ok && ov.data) {
                detail.overview = ov.data;
                detail.receivedAt = Date.now();
            }
            if (tl.ok && tl.data) detail.timeline = tl.data;
            scheduleLiveTick();
            bump();
        });
    }

    function closeDetail() {
        detailSeq++;
        state.detail = null;
        bump();
        scheduleLiveTick();
    }

    // ---- Visibility hooks -----------------------------------------------------------------------

    function dialogOpened() {
        onShown();
    }

    function dialogClosed() {
        if (!isVisible()) {
            debounceT.cancel();
            liveDebounceT.cancel();
            historyT.cancel();
            stopLiveTicker();
        }
    }

    function notePanel(props) {
        if (!props) return;
        const nextDirectory = props.directory || "";
        const nextSession = props.sessionId || "";
        const sessionChanged =
            (nextSession && nextSession !== panelSessionId) || (nextDirectory && nextDirectory !== panelDirectory);
        if (nextDirectory) panelDirectory = nextDirectory;
        if (nextSession) panelSessionId = nextSession;
        if (props.active && !panelActive) {
            panelActive = true;
            lastShownEnsureAt = 0;
            alignPanelRange();
            // Called from render: defer the async load + redraw until after this frame commits.
            task.defer(() => {
                if (panelActive) onShown();
            });
        } else if (props.active && panelActive && sessionChanged) {
            // The panel follows the open session: never leave the old session's breakdown on screen.
            alignPanelRange();
            lastShownEnsureAt = 0;
            task.defer(() => {
                if (panelActive) onShown();
            });
        } else if (!props.active && panelActive) {
            panelActive = false;
            if (!isVisible()) {
                debounceT.cancel();
                liveDebounceT.cancel();
                historyT.cancel();
                stopLiveTicker();
            }
        }
    }

    /** The side panel describes the open session: never inherit a pinned "session" range for another one. */
    function alignPanelRange() {
        const sid = panelSessionId || routedSessionId();
        if (state.rangeKind === "session" && sid && state.sessionId && state.sessionId !== sid) {
            state.rangeKind = "current";
            state.pickerOpen = false;
            savePrefs({ rangeKind: "current" });
        }
    }

    function panelFocus(props) {
        if (props) {
            if (props.directory) panelDirectory = props.directory;
            if (props.sessionId) panelSessionId = props.sessionId;
        }
        panelActive = true;
        lastShownEnsureAt = 0;
        alignPanelRange();
        onShown();
    }

    function panelClosed() {
        panelActive = false;
        if (!isVisible()) {
            debounceT.cancel();
            liveDebounceT.cancel();
            historyT.cancel();
            stopLiveTicker();
        }
    }

    function dispose() {
        disposed = true;
        retryT.cancel();
        pollT.cancel();
        debounceT.cancel();
        pickerT.cancel();
        liveT.cancel();
        historyT.cancel();
        liveDebounceT.cancel();
    }

    return {
        changed,
        state,
        CONFIG,
        version: () => rev,
        bump,
        isVisible,
        currentDirectory,
        routedSessionId,
        overviewMatchesScope,
        hasActiveFilters,
        ensure,
        refresh,
        resync,
        setRange,
        setSessionRange,
        applyCustom,
        setFilter,
        clearFilters,
        setIncludeSubagents,
        setTab,
        setGroupBy,
        setTrendMode,
        openPicker,
        pickerSearch,
        closePicker,
        openSession,
        closeDetail,
        onShown,
        onDialogRendered,
        dialogOpened,
        dialogClosed,
        notePanel,
        panelFocus,
        panelClosed,
        onLiveEvent,
        onReconnect,
        onRoutedChanged,
        dispose,
    };
}

module.exports = { createStore, RPC_ID, DIALOG_ID, CONFIG };
