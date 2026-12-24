// Dashboard state, RPC access and refresh scheduling.
//
// The server plugin owns all persistence; this module only holds view state for
// the lifetime of the window's plugin instance. Network calls go through
// Server.RpcAsync (requires the "server-rpc" capability) and never block a
// render: results land in `state`, then the signal bumps for a redraw.

const fmt = require("./format.js");

const RPC_ID = "oc-time-breakdowner";
const DIALOG_ID = "dashboard";
const CONFIG = {
    refreshDebounceSec: 1.4,
    followUpRefreshSec: 2.2,
    retryUnavailableSec: 4,
    syncPollSec: 0.45,
    statusRetrySec: 1.5,
    staleMs: 2500,
    pickerDebounceSec: 0.22,
};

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
        loading: false,
        lastLoadedAt: 0,
        liveAt: 0,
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
        detail: null, // { id, loading, error, overview, timeline }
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

    function hasActiveFilters() {
        const f = state.filters;
        return !!(f.models || f.providers || f.efforts !== "" || f.projects || f.agents);
    }

    // ---- Loading --------------------------------------------------------------------------------

    function describeFailure(res) {
        if (res.unavailable) {
            return "The Time Breakdowner server plugin did not answer. Make sure oc-time-breakdowner is installed and enabled in OpenCode, then refresh.";
        }
        const text = res.error ? String(res.error) : "The request failed.";
        return text.length > 400 ? text.slice(0, 400) + "…" : text;
    }

    function scheduleSoftRefresh(delaySec) {
        if (debounceT.pending) return;
        debounceT.schedule(delaySec, () => {
            if (disposed || !isVisible()) return;
            if (state.phase === "syncing" || state.phase === "unavailable" || state.phase === "error") return;
            if (state.rangeKind === "current" || state.overview) loadOverview({ noAutoExpand: true });
        });
    }

    async function loadOverview(opts) {
        const options = opts || {};
        const seq = ++requestSeq;
        const query = buildQuery();
        state.loading = true;
        if (!state.overview) state.phase = "loading";
        bump();
        const res = await rpc("overview", query);
        if (disposed || seq !== requestSeq) return;
        state.loading = false;
        state.now = Date.now();
        if (res.ok && res.data) {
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
            state.phase = "ready";
            state.error = "";
            state.banner = "";
            state.lastLoadedAt = Date.now();
            if (state.detail && state.detail.id && data.live && data.live.inFlightSteps > 0 && options.live !== false) {
                scheduleSoftRefresh(CONFIG.followUpRefreshSec);
            }
            bump();
            return;
        }
        if (res.unavailable) {
            if (state.overview) {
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
        if (state.overview) {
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
        if (now - lastShownEnsureAt < 600) return;
        if (state.phase === "ready" && state.overview) {
            lastShownEnsureAt = now;
            if (now - state.lastLoadedAt > CONFIG.staleMs) loadOverview({ noAutoExpand: true });
            return;
        }
        if (state.phase === "syncing") return; // poll loop already running
        lastShownEnsureAt = now;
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

    /** Called by the live-event bridge; debounced so streaming turns refresh between steps. */
    function onLiveEvent() {
        state.liveAt = Date.now();
        if (!isVisible()) return;
        if (state.phase === "ready" || state.phase === "loading") scheduleSoftRefresh(CONFIG.refreshDebounceSec);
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
        if (state.phase === "unavailable" || state.phase === "error") {
            ensure(true);
            return;
        }
        if (state.phase === "ready" && state.overview) loadOverview({ noAutoExpand: true });
    }

    /** The routed session changed: a "current session" view follows it. */
    function onRoutedChanged() {
        if (!isVisible()) return;
        if (state.rangeKind === "current") loadOverview({ noAutoExpand: true });
    }

    // ---- Session drill-down ---------------------------------------------------------------------

    async function openSession(id) {
        if (!id) return;
        const detail = { id, loading: true, error: "", overview: null, timeline: null };
        state.detail = detail;
        state.tab = "sessions";
        bump();
        const [ov, tl] = await Promise.all([
            rpc("overview", { range: { kind: "session", sessionId: id }, filters: { includeSubagents: false } }),
            rpc("timeline", { sessionId: id, limit: 400 }),
        ]);
        if (disposed || state.detail !== detail) return;
        detail.loading = false;
        if (ov.ok && ov.data) detail.overview = ov.data;
        else detail.error = describeFailure(ov);
        if (tl.ok && tl.data) detail.timeline = tl.data;
        else if (!detail.error) detail.error = describeFailure(tl);
        bump();
    }

    function closeDetail() {
        state.detail = null;
        bump();
    }

    // ---- Visibility hooks -----------------------------------------------------------------------

    function dialogOpened() {
        onShown();
    }

    function dialogClosed() {
        debounceT.cancel();
    }

    function notePanel(props) {
        if (!props) return;
        if (props.directory) panelDirectory = props.directory;
        if (props.sessionId) panelSessionId = props.sessionId;
        if (props.active && !panelActive) {
            panelActive = true;
            lastShownEnsureAt = 0;
            alignPanelRange();
            // Called from render: defer the async load + redraw until after this frame commits.
            task.defer(() => {
                if (panelActive) onShown();
            });
        } else if (!props.active && panelActive) {
            panelActive = false;
            debounceT.cancel();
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
    }

    function dispose() {
        disposed = true;
        retryT.cancel();
        pollT.cancel();
        debounceT.cancel();
        pickerT.cancel();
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
