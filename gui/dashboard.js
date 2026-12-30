// Root renderer of the Time Breakdowner dashboard, shared by the fullscreen
// dialog and the session side panel. Screens differ only by available width
// and padding; every section adapts through `D.lay`.

const ui = require("@opencode/ui");
const fmt = require("./format.js");
const comp = require("./components.js");
const charts = require("./charts.js");
const theme = require("./theme.js");
const sections = require("./sections.js");
const live = require("./live.js");

const { T, card, icon, badge, emptyState, dot } = comp;

const RANGE_CHIPS = [
    { id: "current", label: "Current" },
    { id: "last24h", label: "24h" },
    { id: "last7d", label: "7d" },
    { id: "last30d", label: "30d" },
    { id: "all", label: "All" },
];

const TAB_ITEMS = [
    { id: "overview", label: "Overview", icon: "clock" },
    { id: "models", label: "Models", icon: "monitor" },
    { id: "sessions", label: "Sessions", icon: "comment" },
    { id: "reliability", label: "Reliability", icon: "info" },
];

const ALL_SENTINEL = "__all__";
const VALUE_PREFIX = "__v__";

function optValue(v) {
    return VALUE_PREFIX + v;
}
function selValue(v) {
    return v === "" || v == null ? ALL_SENTINEL : VALUE_PREFIX + v;
}
function unselValue(v) {
    if (v == null || v === ALL_SENTINEL) return null;
    const s = String(v);
    return s.startsWith(VALUE_PREFIX) ? s.slice(VALUE_PREFIX.length) : s;
}

function layoutFor(screen) {
    const width = screen.width || 1000;
    return { width, wide: width >= 1060, mid: width >= 720, narrow: width < 720, panel: screen.kind === "panel" };
}

// ------------------------------------------------------------------------------------------------
// Header + toolbar
// ------------------------------------------------------------------------------------------------

function renderHeader(D) {
    const { env, store, s, panel } = D;
    const ov = D.ov;
    const inflight = ov && ov.live ? (ov.live.inFlightSteps || 0) + (ov.live.inFlightTools || 0) : 0;
    const liveActive = ov && ov.live && Array.isArray(ov.live.active) ? ov.live.active : [];
    const actions = [];
    if (inflight > 0 || liveActive.length > 0) {
        const liveText = inflight > 0 ? inflight + " live" : "live";
        actions.push(ui.badge({ key: "live", text: liveText, variant: "accent", icon: "active" }));
    }
    if (s.loading) actions.push(ui.loader({ key: "spin" }));
    actions.push(
        ui.iconButton({
            key: "refresh",
            icon: "refresh",
            label: "Refresh",
            help: "Refresh analytics",
            variant: "ghost",
            size: "small",
            disabled: s.loading || s.resyncing || s.phase === "syncing",
            onPress: () => store.refresh(),
        }),
    );
    if (!panel) {
        actions.push(
            ui.iconButton({
                key: "close",
                icon: "close",
                label: "Close",
                help: "Close",
                variant: "ghost",
                size: "small",
                onPress: () => env.closeDialog(),
            }),
        );
    }
    return ui.row({ key: "header", w: "full", align: "center", gap: 10, minW: 0 }, [
        ui.box({ key: "logo", w: 34, h: 34, radius: 10, center: true, fill: "accent-subtle", shrink: false }, [icon("clock", 18, "accent")]),
        ui.col({ key: "titles", gap: 1, grow: 1, minW: 0 }, [
            ui.text("Time Breakdowner", T.h1, { noWrap: true, truncate: true }),
            panel
                ? ui.text("Where this session's time goes", T.caption, { noWrap: true, truncate: true })
                : ui.text("Where your agent time goes — reconstructed read-only from your local OpenCode history and live events.", T.muted, { noWrap: true, truncate: true }),
        ]),
        ui.row({ key: "actions", align: "center", gap: 4, shrink: false }, actions),
    ]);
}

function chip(opts) {
    return ui.row(
        {
            key: opts.key,
            h: 26,
            px: 10,
            radius: 8,
            align: "center",
            gap: 5,
            role: "button",
            label: opts.label || opts.text,
            fill: opts.active ? "accent-subtle" : "surface-2",
            border: opts.active ? "accent" : "border-weak",
            hover: opts.active ? "accent-subtle" : "surface-hover",
            onPress: opts.onPress,
            shrink: false,
        },
        [
            opts.active ? dot("accent", 5) : null,
            ui.text(opts.text, {
                size: 11.5,
                weight: opts.active ? "medium" : "regular",
                color: opts.active ? "text-strong" : "text-weak",
                noWrap: true,
                lineHeight: 16,
            }),
            opts.caret ? icon("chevron-down", 11, "icon-weak") : null,
        ].filter(Boolean),
    );
}

function renderRangeChips(D) {
    const { store, s, panel } = D;
    const chips = [];
    for (const it of RANGE_CHIPS) {
        if (it.id === "current" && !store.routedSessionId()) continue;
        chips.push(
            chip({
                key: "rg-" + it.id,
                text: it.label,
                label: "Range: " + it.label,
                active: s.rangeKind === it.id && !(s.pickerOpen && s.pickerKind === "custom"),
                onPress: () => store.setRange(it.id),
            }),
        );
    }
    const customActive = s.rangeKind === "custom" || (s.pickerOpen && s.pickerKind === "custom");
    const customText =
        s.rangeKind === "custom" && s.customFromMs != null && s.customToMs != null
            ? "Custom: " + fmt.date(s.customFromMs, { year: false }) + " – " + fmt.date(s.customToMs, { year: false })
            : "Custom…";
    chips.push(
        chip({
            key: "rg-custom",
            text: customText,
            label: "Custom date range",
            active: customActive,
            caret: true,
            onPress: () => store.openPicker("custom"),
        }),
    );
    const sessionText =
        s.rangeKind === "session" && s.sessionId
            ? "Session: " + fmt.title(s.sessionTitle || s.sessionId, panel ? 18 : 32)
            : "Session…";
    chips.push(
        chip({
            key: "rg-session",
            text: sessionText,
            label: "Pick a session range",
            active: s.rangeKind === "session" || (s.pickerOpen && s.pickerKind === "session"),
            caret: true,
            onPress: () => store.openPicker("session"),
        }),
    );
    return ui.row({ key: "ranges", w: "full", gap: 6, wrap: true, align: "center", minW: 0 }, chips);
}

function buildSelectOptions(allLabel, options, mapLabel) {
    const out = [{ value: ALL_SENTINEL, label: allLabel }];
    for (const o of options || []) {
        out.push({ value: optValue(o.value), label: mapLabel ? mapLabel(o) : o.label });
    }
    return out;
}

function filterSelect(D, opts) {
    const { s, store } = D;
    const current = s.filters[opts.name] || "";
    return ui.col({ key: "f-" + opts.name, gap: 3, w: opts.width, minW: 0, shrink: true }, [
        ui.text(opts.caption, T.caption, { noWrap: true }),
        ui.select({
            key: "sel-" + opts.name,
            value: selValue(current),
            options: opts.options,
            w: "full",
            onChange: (ev) => {
                const v = unselValue(ev.value);
                if (v != null) store.setFilter(opts.name, v);
            },
        }),
    ]);
}

function renderFilters(D) {
    const { store, s, panel, ov } = D;
    const opts = (ov && ov.options) || { models: [], providers: [], efforts: [], agents: [], projects: [] };
    const width = panel ? 164 : 178;

    const projectOptions = buildSelectOptions("All projects", (opts.projects || []).slice(0, 150));
    const agentOptions = buildSelectOptions("All agents", (opts.agents || []).slice(0, 80));
    const providerOptions = buildSelectOptions("All providers", (opts.providers || []).slice(0, 80));
    const provider = s.filters.providers;
    const modelList = (opts.models || []).filter((m) => !provider || m.value.startsWith(provider + "/"));
    const modelOptions = buildSelectOptions("All models", modelList.slice(0, 200));
    const effortOptions = buildSelectOptions("All efforts", (opts.efforts || []).slice(0, 40));

    const selects = [
        filterSelect(D, { name: "projects", caption: "Project", options: projectOptions, width }),
        filterSelect(D, { name: "agents", caption: "Agent", options: agentOptions, width }),
        filterSelect(D, { name: "providers", caption: "Provider", options: providerOptions, width }),
        filterSelect(D, { name: "models", caption: "Model", options: modelOptions, width }),
        filterSelect(D, { name: "efforts", caption: "Reasoning effort", options: effortOptions, width }),
    ];

    const scopeCol = ui.col({ key: "f-sub", gap: 3, shrink: true }, [
        ui.text("Subagents", T.caption, { noWrap: true }),
        ui.row({ key: "cb", h: 28, align: "center" }, [
            ui.checkbox({
                key: "include-subagents",
                text: "Include child sessions",
                checked: !!s.includeSubagents,
                onChange: (ev) => store.setIncludeSubagents(ev.checked),
            }),
        ]),
    ]);

    const right = [];
    if (store.hasActiveFilters() || !s.includeSubagents) {
        right.push(
            ui.button({
                key: "clear",
                text: "Clear filters",
                icon: "close",
                variant: "ghost",
                size: "small",
                onPress: () => store.clearFilters(),
            }),
        );
    }

    return ui.row({ key: "filters", w: "full", gap: 10, wrap: true, align: "end", minW: 0 }, selects.concat([scopeCol], right));
}

// ---- Popovers (inline panels under the toolbar) ----------------------------------------------

function renderPicker(D) {
    const { env, store, s, panel, lay } = D;
    if (!s.pickerOpen) return null;
    if (s.pickerKind === "custom") {
        const fromEd = env.editors.from;
        const toEd = env.editors.to;
        const apply = () => store.applyCustom(fromEd.Text(), toEd.Text());
        return card(
            { key: "picker-custom", pad: 12, gap: 8, fill: "surface-2", radius: 10 },
            [
                ui.row({ key: "row", w: "full", gap: 10, wrap: true, align: "end", minW: 0 }, [
                    ui.col({ key: "from", gap: 3 }, [
                        ui.text("From (local date)", T.caption, { noWrap: true }),
                        ui.field({ key: "from-field", editor: fromEd, placeholder: "YYYY-MM-DD", size: "small", w: 136, mono: true, label: "From date" }),
                    ]),
                    ui.col({ key: "to", gap: 3 }, [
                        ui.text("To (local date)", T.caption, { noWrap: true }),
                        ui.field({ key: "to-field", editor: toEd, placeholder: "YYYY-MM-DD", size: "small", w: 136, mono: true, label: "To date" }),
                    ]),
                    ui.button({ key: "apply", text: "Apply range", variant: "primary", size: "small", icon: "check", onPress: apply }),
                    ui.spacer(),
                    ui.button({ key: "close-custom", text: "Cancel", variant: "ghost", size: "small", onPress: () => store.closePicker() }),
                ]),
                s.customError
                    ? ui.text(s.customError, { size: 11.5, color: "status-danger", wrap: true })
                    : ui.text("Whole local days, inclusive. Example: 2026-12-01 to 2026-12-24.", T.caption, { wrap: true }),
            ],
        );
    }

    const results = s.pickerResults || [];
    const rows = results.slice(0, lay.narrow ? 6 : 9).map((x) => ({
        id: x.id,
        title: (x.parentId ? "↳ " : "") + fmt.title(x.title, panel ? 46 : 90),
        project: fmt.title(x.project || "—", 26),
        updated: fmt.ago(x.timeUpdated, Date.now()),
    }));
    return card(
        { key: "picker-session", pad: 12, gap: 8, fill: "surface-2", radius: 10 },
        [
            ui.row({ key: "search-row", w: "full", gap: 8, align: "center", minW: 0 }, [
                ui.field({
                    key: "session-search",
                    editor: env.editors.search,
                    placeholder: "Search sessions by title, project, agent or id…",
                    icon: "magnifying-glass",
                    size: "small",
                    grow: 1,
                    w: "full",
                    label: "Search sessions",
                }),
                s.pickerLoading ? ui.loader({ key: "pl" }) : null,
                ui.button({ key: "close-picker", text: "Close", variant: "ghost", size: "small", onPress: () => store.closePicker() }),
            ].filter(Boolean)),
            results.length === 0
                ? ui.text(s.pickerLoading ? "Searching…" : "No sessions match that search.", T.caption, { noWrap: true })
                : ui.col({ key: "results", gap: 4, w: "full", minW: 0 }, rows.map((r) =>
                      ui.row(
                          {
                              key: "pr-" + r.id,
                              w: "full",
                              align: "center",
                              gap: 8,
                              pad: 8,
                              radius: 7,
                              fill: "surface-1",
                              hover: "surface-hover",
                              onPress: () => store.setSessionRange(r.id, r.title),
                              minW: 0,
                          },
                          [
                              ui.col({ key: "c", gap: 1, grow: 1, minW: 0 }, [
                                  ui.text(r.title, T.body, { weight: "medium", color: "text-strong", noWrap: true, truncate: true }),
                                  ui.text(`${r.project} · updated ${r.updated} · ${r.id}`, T.caption, { noWrap: true, truncate: true }),
                              ]),
                              icon("arrow-up-right", 12, "icon-weaker"),
                          ],
                      ),
                  )),
            ui.text("Pick a session to scope every card and chart to it. Subagent sessions count as part of their parent.", T.caption, { wrap: true }),
        ],
    );
}

// ------------------------------------------------------------------------------------------------
// States
// ------------------------------------------------------------------------------------------------

function centeredState(node) {
    return ui.col({ key: "state-wrap", w: "full", align: "center", pt: 18 }, [ui.col({ key: "state", w: "full", maxW: 640, gap: 12 }, [node])]);
}

function loadingState(D) {
    const { s, panel } = D;
    const current = s.rangeKind === "current";
    const title = current ? (panel ? "Loading session…" : "Loading current session…") : "Loading analytics…";
    const message = current
        ? "Fetching the latest time breakdown for the active session."
        : "Reading the plugin cache and aggregating the selected range.";
    return centeredState(
        card({ key: "loading", pad: 24, gap: 10, align: "center" }, [
            ui.loader({ key: "ldr" }),
            ui.text(title, T.h2, { textAlign: "center" }),
            ui.text(message, T.muted, { textAlign: "center" }),
        ]),
    );
}

function syncingState(D) {
    const { s } = D;
    const status = s.status || {};
    const sync = status.sync || {};
    const progress = sync.progress || {};
    const done = typeof progress.done === "number" ? progress.done : 0;
    const total = typeof progress.total === "number" ? progress.total : 0;
    const running = !!sync.syncing;
    const frac = total > 0 ? Math.min(1, done / total) : null;
    const elapsed = progress.startedAt ? Math.max(0, Date.now() - progress.startedAt) : 0;
    const cached = typeof sync.sessionCount === "number" ? sync.sessionCount : 0;

    const barNode =
        running && frac != null
            ? ui.progressBar({ key: "pbar", value: Math.round(frac * 1000) / 10, max: 100, height: 8, tone: "accent", label: "Reconstruction progress" })
            : ui.progressBar({ key: "pbar", indeterminate: true, height: 8, tone: "accent", label: "Reconstruction in progress" });

    return centeredState(
        card({ key: "syncing", pad: 24, gap: 13 }, [
            ui.row({ key: "hd", w: "full", align: "center", gap: 10, minW: 0 }, [
                ui.box({ key: "tile", w: 38, h: 38, radius: 11, center: true, fill: "accent-subtle", shrink: false }, [icon("clock", 19, "accent")]),
                ui.col({ key: "tt", gap: 2, grow: 1, minW: 0 }, [
                    ui.text(running ? "Reconstructing history" : "Preparing history reconstruction", { size: 15, weight: "semibold", color: "text-strong", lineHeight: 20 }),
                    ui.text("One-time pass over your local OpenCode database. Future opens only re-read sessions that changed.", T.muted, { wrap: true }),
                ]),
            ]),
            barNode,
            ui.row({ key: "stats", w: "full", gap: 16, wrap: true, align: "center", minW: 0 }, [
                total > 0
                    ? ui.text(`${fmt.int(done)} / ${fmt.int(total)} sessions processed`, T.strong, { noWrap: true })
                    : ui.text("Scanning sessions…", T.strong, { noWrap: true }),
                ui.text(`${fmt.dur(elapsed)} elapsed`, T.muted, { noWrap: true }),
                cached > 0 ? ui.text(`${fmt.int(cached)} sessions cached`, T.muted, { noWrap: true }) : null,
            ].filter(Boolean)),
            ui.text("The dashboard opens by itself as soon as the cache is ready. You can close this window; reconstruction keeps running in the background.", T.caption, { wrap: true }),
        ]),
    );
}

function unavailableState(D) {
    const { store, s } = D;
    return centeredState(
        ui.col({ key: "unavailable", gap: 12, w: "full" }, [
            emptyState({
                icon: "info",
                title: "The server plugin isn't answering",
                message: s.error || "Install and enable oc-time-breakdowner in OpenCode, then retry.",
                action: ui.button({ key: "retry", text: "Retry now", icon: "refresh", variant: "primary", size: "small", onPress: () => store.refresh() }),
            }),
            card({ key: "hint", pad: 14, gap: 6 }, [
                ui.text("Checklist", T.h3, { noWrap: true }),
                ui.text("1. Add \"github:wodnerpie/oc-time-breakdowner\" to the plugins list in opencode.jsonc (or run `opencode plugin add github:wodnerpie/oc-time-breakdowner`) and restart OpenCode.", T.muted, { wrap: true }),
                ui.text("2. The Desktop dashboard needs this plugin's gui/ folder installed in the Desktop plugins directory (npm run install:gui) and enabled once in Settings › Extensions › Plugins.", T.muted, { wrap: true }),
                ui.text("3. This plugin only reads OpenCode's local database; it never modifies it. The cache lives in its own SQLite file.", T.caption, { wrap: true }),
            ]),
        ]),
    );
}

function errorState(D) {
    const { store, s, env } = D;
    return centeredState(
        card({ key: "error", pad: 22, gap: 10, align: "center" }, [
            ui.box({ w: 38, h: 38, radius: 11, center: true, fill: "status-danger-bg" }, [icon("info", 18, "status-danger")]),
            ui.text("Couldn't load analytics", T.h2, { textAlign: "center" }),
            ui.text(s.error || "The request failed.", T.muted, { textAlign: "center", wrap: true }),
            ui.button({ key: "retry", text: "Try again", icon: "refresh", variant: "primary", size: "small", onPress: () => store.refresh() }),
        ]),
    );
}

function emptyDataState(D) {
    const { store, s, env, ov } = D;
    if (store.hasActiveFilters()) {
        return centeredState(
            emptyState({
                icon: "info",
                title: "No activity matches these filters",
                message: "Nothing in this range fits the selected project, agent, provider, model or effort. Clear a filter or widen the range.",
                action: ui.row({ key: "a", gap: 8 }, [
                    ui.button({ key: "clear", text: "Clear filters", variant: "primary", size: "small", onPress: () => store.clearFilters() }),
                ]),
            }),
        );
    }
    if (s.rangeKind === "current") {
        return centeredState(
            emptyState({
                icon: "comment",
                title: "No active session",
                message: "Open a session to see where its time goes, or choose a range above.",
                action: ui.button({ key: "w", text: "Show last 7 days", variant: "primary", size: "small", onPress: () => store.setRange("last7d") }),
            }),
        );
    }
    const label = (ov && ov.range && ov.range.label) || "this range";
    return centeredState(
        emptyState({
            icon: "clock",
            title: "No agent activity in " + (label === "Custom range" ? "this date range" : label.toLowerCase()),
            message: "No sessions or steps were recorded in the selected window. Widen the range or pick specific dates.",
            action: ui.row({ key: "a", gap: 8 }, [
                ui.button({ key: "all", text: "Show all time", icon: "clock", variant: "primary", size: "small", onPress: () => store.setRange("all") }),
                ui.button({ key: "p", text: "Pick a session…", icon: "comment", variant: "outline", size: "small", onPress: () => store.openPicker("session") }),
            ]),
        }),
    );
}

// ------------------------------------------------------------------------------------------------
// Body & tabs
// ------------------------------------------------------------------------------------------------

function tabsRow(D) {
    const { store, s, ov, lay } = D;
    const tabs = ui.tabs({
        key: "tabs",
        items: TAB_ITEMS.map((t) =>
            t.id === "sessions" && ov && ov.scope && ov.scope.sessions ? { ...t, badge: String(ov.scope.sessions) } : t,
        ),
        value: s.tab,
        variant: "pill",
        size: "small",
        onChange: (ev) => {
            if (ev.value === "sessions" && s.tab === "sessions" && s.detail) store.closeDetail();
            store.setTab(ev.value);
        },
    });
    if (lay.narrow) return ui.row({ key: "tabs-row", w: "full", align: "center", minW: 0 }, [tabs]);
    const range = ov && ov.range ? ov.range : null;
    const isSessionScope = !!(range && (range.kind === "current" || range.kind === "session"));
    let sessionStart = null;
    let sessionEnd = null;
    if (ov && isSessionScope && Array.isArray(ov.sessions)) {
        for (const row of ov.sessions) {
            if (typeof row.startedAt === "number" && (sessionStart == null || row.startedAt < sessionStart)) sessionStart = row.startedAt;
            if (typeof row.updatedAt === "number" && (sessionEnd == null || row.updatedAt > sessionEnd)) sessionEnd = row.updatedAt;
        }
    }
    const isLive = !!(ov && ov.live && ((Array.isArray(ov.live.active) && ov.live.active.length > 0) || ov.live.inFlightSteps > 0 || ov.live.inFlightTools > 0));
    const fromTs = ov
        ? range && range.from != null
            ? range.from
            : isSessionScope && sessionStart != null
              ? sessionStart
              : ov.coverage.database.dataStart || ov.now
        : null;
    const toLabel = ov
        ? range && range.to != null
            ? fmt.dateTime(range.to)
            : isSessionScope && !isLive && sessionEnd != null
              ? fmt.dateTime(sessionEnd)
              : "now"
        : "";
    const rangeInfo = ov ? `${range ? range.label : ""} · ${fmt.dateTime(fromTs)} → ${toLabel}` : "";
    return ui.row({ key: "tabs-row", w: "full", align: "center", gap: 12, minW: 0 }, [
        tabs,
        ui.spacer(),
        ui.text(rangeInfo, T.caption, { noWrap: true, truncate: true, tabular: true, shrink: true, minW: 0 }),
    ]);
}

function staleBanner(D) {
    const { s, store } = D;
    if (!s.banner) return null;
    return ui.row({ key: "banner", w: "full", pad: 10, radius: 10, fill: "status-warning-bg", gap: 8, align: "center", minW: 0 }, [
        icon("info", 14, "status-warning"),
        ui.text(s.banner, T.muted, { wrap: true, grow: 1, minW: 0, maxLines: 2 }),
        ui.button({ key: "retry", text: "Retry", variant: "ghost", size: "small", onPress: () => store.refresh() }),
    ]);
}

function footer(D) {
    const { s, env } = D;
    const ov = D.ov;
    const db = (ov && ov.coverage && ov.coverage.database) || {};
    const version = (s.status && s.status.version) || "";
    const left = [];
    if (db.dataStart) left.push(`history ${fmt.date(db.dataStart)} → ${fmt.date(db.dataEnd)}`);
    left.push("read-only source · plugin cache");
    if (db.cacheAgeMs != null) left.push(`cache updated ${fmt.ago(Date.now() - db.cacheAgeMs)}`);
    return ui.row({ key: "footer", w: "full", align: "center", gap: 8, wrap: true, minW: 0, pt: 2 }, [
        ui.text(left.join(" · "), T.caption, { noWrap: true, truncate: true }),
        ui.spacer(),
        version ? ui.text("oc-time-breakdowner v" + version, { ...T.caption, mono: true }, { noWrap: true }) : null,
    ].filter(Boolean));
}

function tabContent(D) {
    const { s, ov, lay } = D;
    if (s.tab === "models") return sections.modelsTab(D);
    if (s.tab === "reliability") return sections.reliabilityTab(D);
    if (s.tab === "sessions") {
        if (s.detail) return sections.sessionDetail(D);
        return sections.sessionsTab(D);
    }
    const wide = !lay.narrow;
    const ttftGen = wide
        ? ui.row({ key: "ttft-gen", w: "full", gap: 14, align: "stretch", minW: 0 }, [
              ui.col({ key: "c1", grow: 1, minW: 0 }, [sections.ttftCard(D)]),
              ui.col({ key: "c2", grow: 1, minW: 0 }, [sections.generationCard(D)]),
          ])
        : ui.col({ key: "ttft-gen", w: "full", gap: 14, minW: 0 }, [sections.ttftCard(D), sections.generationCard(D)]);
    return [
        sections.heroCards(D),
        sections.breakdownSection(D),
        ttftGen,
        sections.shellToolsRow(D),
        sections.trendSection(D),
        sections.modelsSnapshot(D),
    ];
}

function bodyContent(D) {
    const { s, env, store } = D;
    const nodes = [];
    const banner = staleBanner(D);
    if (banner) nodes.push(banner);

    if (s.phase === "syncing") {
        nodes.push(syncingState(D));
        return nodes;
    }
    if (s.phase === "unavailable") {
        nodes.push(unavailableState(D));
        return nodes;
    }
    if (s.phase === "error") {
        nodes.push(errorState(D));
        return nodes;
    }
    const ov = D.ov;
    if (!ov) {
        nodes.push(loadingState(D));
        return nodes;
    }
    const empty = (ov.scope ? ov.scope.sessions : 0) === 0 && !(s.tab === "sessions" && s.detail);
    nodes.push(tabsRow(D));
    if (empty) {
        nodes.push(emptyDataState(D));
        nodes.push(footer(D));
        return nodes;
    }
    const content = tabContent(D);
    if (Array.isArray(content)) {
        for (const c of content) if (c) nodes.push(c);
    } else if (content) {
        nodes.push(content);
    }
    nodes.push(footer(D));
    return nodes;
}

function build(view, env, store, screen, colors) {
    const s = store.state;
    // Never draw the previous scope's snapshot after the routed session / range / filters changed:
    // render a loading state until the overview for the new query arrives.
    const scopeStale = !!(s.overview && !store.overviewMatchesScope());
    const liveResult = live.applyLive(scopeStale ? null : s.overview, s.overviewReceivedAt, Date.now());
    const ov = liveResult.overview;
    // Format every timestamp in the server's local timezone (Desktop's Date runs in UTC).
    const tzSource = s.overview || ov;
    fmt.setTz(tzSource && typeof tzSource.tzOffsetMinutes === "number" ? tzSource.tzOffsetMinutes : 0);
    const lay = layoutFor(screen);
    const D = { view, env, store, colors, lay, s, ov, live: liveResult, panel: screen.kind === "panel" };
    const px = screen.kind === "panel" ? 12 : 24;
    const maxW = screen.kind === "panel" ? undefined : 1280;

    const headerParts = [
        renderHeader(D),
        renderRangeChips(D),
        s.phase === "ready" && ov && !scopeStale ? renderFilters(D) : null,
        renderPicker(D),
    ].filter(Boolean);

    const contentParts = bodyContent(D);
    const contentInner = ui.col({ key: "content", w: "full", gap: 14, minW: 0 }, contentParts);
    const headerInner = ui.col({ key: "hdr-in", w: "full", gap: 9, minW: 0, maxW }, headerParts);

    const headerWrap = ui.col(
        { key: "hdr-wrap", w: "full", align: "center", px, pt: screen.kind === "panel" ? 10 : 14, pb: 10, gap: 0, shrink: false },
        [headerInner],
    );

    const body = ui.col(
        {
            key: "body",
            w: "full",
            grow: 1,
            minH: 0,
            scrollY: true,
            align: "center",
            px,
            pb: screen.kind === "panel" ? 20 : 26,
            pt: 2,
            gap: 0,
        },
        [contentInner],
    );

    // Divider between sticky header and scrolling body.
    return ui.col({ key: "root", w: "full", h: "full", fill: "bg-base", gap: 0, minH: 0, clip: true }, [
        headerWrap,
        ui.box({ key: "rule", w: "full", h: 1, fill: "border-weak", shrink: false }),
        body,
    ]);
}

/** Entry point used by init.js for both the dialog and the panel. */
function render(view, env, store, screen) {
    const themeInfo = env.Theme.Current();
    const themeKey = `${themeInfo.id}:${themeInfo.scheme}`;
    const version = `${store.version()}|${screen.kind}|${screen.width}|${themeKey}`;
    return view.Memo("tb-dashboard", version, () => {
        const colors = env.resolveColors();
        return build(view, env, store, screen, colors);
    });
}

module.exports = { render, layoutFor };
