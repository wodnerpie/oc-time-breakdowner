// Dashboard sections. Every function takes a render context `D`:
//   { view, env, store, colors, lay, ov, s, panel }
// and returns a UiNode. Nothing here performs I/O; handlers call back into the store.

const ui = require("@opencode/ui");
const fmt = require("./format.js");
const comp = require("./components.js");
const charts = require("./charts.js");
const theme = require("./theme.js");
const liveView = require("./live.js");

const { T, card, section, figure, figures, badge, dot, bar, kv, emptyState, icon, reliabilityBadge } = comp;

function liveActive(ov) {
    const map = {};
    const list = ov && ov.live && Array.isArray(ov.live.active) ? ov.live.active : [];
    for (const key of list) map[key] = true;
    return map;
}

function firstLive(activeMap, order) {
    for (const key of order || theme.CATEGORY_ORDER) {
        if (activeMap[key]) return key;
    }
    return null;
}

const QUALITY_BADGE = {
    recorded: ["measured", "success"],
    mixed: ["mixed", "subtle"],
    approx: ["approximate", "warning"],
    unavailable: ["no data", "neutral"],
};

const GROUP_ITEMS = [
    { id: "providers", label: "Provider" },
    { id: "agents", label: "Agent" },
    { id: "projects", label: "Project" },
    { id: "efforts", label: "Effort" },
];

const GRANULARITY_LABEL = { hour: "hourly", day: "daily", week: "weekly", month: "monthly" };

function arr(x) {
    return Array.isArray(x) ? x : [];
}

function catMap(ov) {
    const m = {};
    for (const c of arr(ov.categories)) m[c.key] = c;
    return m;
}

function n(x) {
    return typeof x === "number" && Number.isFinite(x) ? x : 0;
}

function qualityBadge(q) {
    const b = QUALITY_BADGE[q] || QUALITY_BADGE.unavailable;
    return badge(b[0], b[1]);
}

// ================================================================================================
// Hero KPI cards
// ================================================================================================

function kpiCard(D, opts) {
    const { env } = D;
    return ui.col(
        {
            key: "kpi-" + opts.key,
            grow: 1,
            minW: opts.minW || 172,
            fill: "surface-1",
            border: "border-weak",
            radius: 12,
            pad: 12,
            gap: 4,
            minH: 0,
            shrink: true,
        },
        [
            ui.row({ key: "top", w: "full", align: "center", gap: 6, minW: 0 }, [
                icon(opts.icon, 12, "icon-weak"),
                ui.text(opts.label, T.label, { noWrap: true, truncate: true, shrink: true, grow: 1, minW: 0 }),
                opts.badge ? ui.badge({ key: "badge", text: opts.badge, variant: opts.badgeVariant || "subtle" }) : null,
            ].filter(Boolean)),
            ui.metric({
                key: "val",
                value: opts.valueNumber || 0,
                text: opts.value,
                size: opts.size || 24,
                weight: "semibold",
                color: "text-strong",
                lineHeight: (opts.size || 24) + 5,
                tracking: -0.2,
                animate: !!opts.animate,
            }),
            ui.text(opts.sub, { key: "sub", size: 10.5, color: "text-weak", lineHeight: 14, noWrap: true, truncate: true }),
            opts.bar || null,
        ].filter(Boolean),
    );
}

function heroCards(D) {
    const { ov, colors, lay } = D;
    const cm = catMap(ov);
    const ttft = cm.ttft || {};
    const model = cm.model || {};
    const shell = cm.shell || {};
    const tools = cm.tools || {};
    const comp = cm.compaction || {};
    const over = cm.overhead || {};
    const active = ov.active || {};
    const gen = ov.generation || {};
    const minW = lay.narrow ? 168 : 184;
    const live = liveActive(ov);
    const liveAny = !!firstLive(live);
    const liveGlowColor = colors[firstLive(live) || "model"] || colors.model;

    const shareBar = (frac, color, key, isLive) => bar(frac, color, { height: 4, key: key, track: "surface-3", live: !!isLive });

    const activeStack = charts.coverageBar({
        key: "kpi-active-bar",
        height: 4,
        segments: theme.CATEGORY_ORDER.map((k) => ({ value: n((cm[k] || {}).share), color: colors[k] })),
        live: liveAny,
        glowColor: liveGlowColor,
        liveHelp: "Live — active execution time is still growing",
    });

    const cards = [
        kpiCard(D, {
            key: "active",
            icon: "clock",
            label: "Active execution time",
            value: fmt.durBig(n(active.ms)),
            valueNumber: n(active.ms),
            animate: true,
            sub: `${fmt.int(n(ov.scope && ov.scope.sessions))} sessions · ${fmt.int(n(active.steps))} steps`,
            bar: activeStack,
            minW: minW,
        }),
        kpiCard(D, {
            key: "ttft",
            icon: "clock",
            label: "Waiting for first token",
            value: fmt.dur((ov.ttft && ov.ttft.effective && ov.ttft.effective.median) != null ? ov.ttft.effective.median : null),
            badge: fmt.pct(n(ttft.share)),
            sub: `median · avg ${fmt.dur((ov.ttft.effective || {}).avg)} · P90 ${fmt.dur((ov.ttft.effective || {}).p90)}`,
            bar: shareBar(n(ttft.share), colors.ttft, "kpi-ttft-bar", live.ttft),
            minW: minW,
        }),
        kpiCard(D, {
            key: "model",
            icon: "active",
            label: "Model generation",
            value: fmt.dur((gen.effective || {}).median != null ? gen.effective.median : null),
            badge: fmt.pct(n(model.share)),
            sub: `median · ${fmt.speed(gen.speed)} effective`,
            bar: shareBar(n(model.share), colors.model, "kpi-model-bar", live.model),
            minW: minW,
        }),
        kpiCard(D, {
            key: "shell",
            icon: "terminal",
            label: "Shell execution",
            value: fmt.dur((ov.shell && ov.shell.summary && ov.shell.summary.median) != null ? ov.shell.summary.median : null),
            badge: fmt.pct(n(shell.share)),
            sub: `${fmt.int(n(ov.shell && ov.shell.calls))} calls${n(ov.shell && ov.shell.errors) ? ` · ${fmt.int(ov.shell.errors)} failed` : ""}`,
            bar: shareBar(n(shell.share), colors.shell, "kpi-shell-bar", live.shell),
            minW: minW,
        }),
        kpiCard(D, {
            key: "tools",
            icon: "console",
            label: "Other tools",
            value: fmt.dur((ov.tools && ov.tools.summary && ov.tools.summary.median) != null ? ov.tools.summary.median : null),
            badge: fmt.pct(n(tools.share)),
            sub: `${fmt.int(n(ov.tools && ov.tools.calls))} calls${n(ov.tools && ov.tools.errors) ? ` · ${fmt.int(ov.tools.errors)} failed` : ""}`,
            bar: shareBar(n(tools.share), colors.tools, "kpi-tools-bar", live.tools),
            minW: minW,
        }),
        kpiCard(D, {
            key: "overhead",
            icon: "info",
            label: "Compaction & overhead",
            value: fmt.durBig(n(comp.wallMs) + n(over.wallMs)),
            badge: fmt.pct(n(comp.share) + n(over.share)),
            sub: `compaction ${fmt.pct(n(comp.share))} · other ${fmt.pct(n(over.share))}`,
            bar: charts.coverageBar({
                key: "kpi-over-bar",
                height: 4,
                segments: [
                    { value: n(comp.share), color: colors.compaction },
                    { value: n(over.share), color: colors.overhead },
                ],
                live: !!(live.compaction || live.overhead),
                glowColor: live.compaction ? colors.compaction : colors.overhead,
            }),
            minW: minW,
        }),
    ];
    return ui.row({ key: "kpis", w: "full", gap: 10, wrap: true, align: "stretch", minW: 0 }, cards);
}

// ================================================================================================
// Breakdown: donut + legend + statistics table
// ================================================================================================

function breakdownDetail(D, key, c) {
    const { ov } = D;
    if (key === "ttft") {
        const approx = n(ov.ttft && ov.ttft.coverage && ov.ttft.coverage.approx);
        return `${fmt.int(n(c.count))} steps · median ${fmt.dur(c.medianMs)}${approx ? ` · ${fmt.int(approx)} approximated` : ""}`;
    }
    if (key === "model") {
        return `${fmt.int(n(c.count))} steps · ${fmt.speed(ov.generation && ov.generation.speed)} effective`;
    }
    if (key === "shell") {
        return `${fmt.int(n(ov.shell && ov.shell.calls))} calls · median ${fmt.dur(ov.shell && ov.shell.summary && ov.shell.summary.median)}`;
    }
    if (key === "tools") {
        return `${fmt.int(n(ov.tools && ov.tools.calls))} calls · median ${fmt.dur(ov.tools && ov.tools.summary && ov.tools.summary.median)}`;
    }
    if (key === "compaction") {
        return `${fmt.int(n(c.count))} compactions${n(ov.compaction && ov.compaction.errors) ? ` · ${fmt.int(ov.compaction.errors)} failed` : ""}`;
    }
    return "failed waits · settlement · unclassified gaps";
}

function reliabilityText(rel) {
    if (rel === "recorded") return "measured";
    if (rel === "approx") return "approx";
    if (rel === "mixed") return "mixed";
    return "—";
}

function breakdownSection(D) {
    const { ov, colors, lay } = D;
    const cm = catMap(ov);
    const total = n(ov.active && ov.active.ms);
    const order = theme.CATEGORY_ORDER;
    const live = liveActive(ov);

    const donut = charts.donut({
        slices: order.map((k) => ({ key: k, value: n((cm[k] || {}).wallMs), color: colors[k] })),
        size: lay.wide ? 204 : 176,
        centerValue: fmt.durBig(total),
        centerValueNumber: total,
        centerCaption: "active execution",
    });

    const legend = ui.col(
        { key: "legend", gap: 9, grow: 1, minW: 0 },
        order.map((k) => {
            const c = cm[k] || {};
            const m = theme.meta(k);
            return ui.col({ key: "lg-" + k, gap: 3, w: "full", minW: 0 }, [
                ui.row({ key: "r", w: "full", align: "center", gap: 7, minW: 0 }, [
                    dot(colors[k], 8),
                    ui.text(m.label, T.body, { weight: "medium", color: "text-strong", noWrap: true, truncate: true, shrink: true, grow: 1, minW: 0 }),
                    ui.text(fmt.pct(n(c.share)), { size: 12, weight: "semibold", color: "text-strong", tabular: true, noWrap: true }),
                    ui.text(fmt.dur(n(c.wallMs)), { size: 11, color: "text-weak", tabular: true, noWrap: true, w: 72, textAlign: "end" }),
                ]),
                bar(n(c.share), colors[k], { height: 4, key: "b-" + k, live: !!live[k] }),
                ui.text(breakdownDetail(D, k, c), T.caption, { noWrap: true, truncate: true }),
            ]);
        }),
    );

    const top = lay.mid
        ? ui.row({ key: "top", w: "full", gap: 22, align: "center", minW: 0 }, [donut, legend])
        : ui.col({ key: "top", w: "full", gap: 12, align: "center", minW: 0 }, [donut, ui.box({ w: "full" }, [legend])]);

    // Statistics table
    const rows = order.map((k) => {
        const c = cm[k] || {};
        return {
            id: k,
            category: theme.meta(k).label,
            wall: fmt.dur(n(c.wallMs)),
            share: fmt.pct(n(c.share)),
            work: fmt.dur(n(c.workMs)),
            count: fmt.int(n(c.count)),
            avg: fmt.dur(c.avgMs),
            median: fmt.dur(c.medianMs),
            p90: fmt.dur(c.p90Ms),
            p95: fmt.dur(c.p95Ms),
            max: fmt.dur(c.maxMs),
            quality: reliabilityText(c.reliability),
        };
    });
    const cols = lay.wide
        ? [
              { key: "category", title: "Category", width: "22%", minW: 160 },
              { key: "wall", title: "Wall time", width: 82, align: "end" },
              { key: "share", title: "Share", width: 62, align: "end" },
              { key: "work", title: "Raw work", width: 82, align: "end" },
              { key: "count", title: "Count", width: 60, align: "end" },
              { key: "avg", title: "Average", width: 76, align: "end" },
              { key: "median", title: "Median", width: 76, align: "end" },
              { key: "p90", title: "P90", width: 70, align: "end" },
              { key: "p95", title: "P95", width: 70, align: "end" },
              { key: "max", title: "Max", width: 70, align: "end" },
              { key: "quality", title: "Timing", width: 84, align: "start" },
          ]
        : lay.mid
          ? [
                { key: "category", title: "Category", width: "26%", minW: 140 },
                { key: "wall", title: "Wall", width: 72, align: "end" },
                { key: "share", title: "Share", width: 58, align: "end" },
                { key: "work", title: "Raw work", width: 74, align: "end" },
                { key: "count", title: "Count", width: 56, align: "end" },
                { key: "median", title: "Median", width: 68, align: "end" },
                { key: "p90", title: "P90", width: 62, align: "end" },
                { key: "quality", title: "Timing", width: 70, align: "start" },
            ]
          : [
                { key: "category", title: "Category", width: "36%", minW: 120 },
                { key: "share", title: "Share", width: 54, align: "end" },
                { key: "median", title: "Median", width: 62, align: "end" },
                { key: "p90", title: "P90", width: 56, align: "end" },
                { key: "quality", title: "Timing", width: 62, align: "start" },
            ];
    const table = ui.table({ key: "cat-table", columns: cols, rows, rowKey: "id", compact: true, striped: true, w: "full" });

    return section(
        {
            key: "breakdown",
            title: "Where the time went",
            icon: "status",
            sub: "Wall-clock attribution inside active turns. Overlapping tools and subagents count once; raw work sums every interval.",
            gap: 12,
        },
        [
            top,
            optsDivider(),
            ui.col({ key: "tbl", gap: 6, w: "full", minW: 0 }, [
                ui.text("Duration statistics by category", T.caption, { noWrap: true }),
                table,
            ]),
        ],
    );
}

function optsDivider() {
    return ui.box({ key: "div", w: "full", h: 1, fill: "border-weak" });
}

// ================================================================================================
// TTFT and generation cards
// ================================================================================================

function coverageLegend(items) {
    return ui.row({ key: "cov-legend", w: "full", gap: 12, wrap: true, align: "center", minW: 0 }, items.map((it, i) =>
        ui.row({ key: "cl" + i, align: "center", gap: 5, shrink: true }, [
            dot(it.color, 7),
            ui.text(`${fmt.int(it.value)} ${it.label}`, { size: 11, color: it.value > 0 ? "text-weak" : "text-weaker", tabular: true, noWrap: true }),
        ]),
    ));
}

function ttftCard(D) {
    const { ov, colors, lay } = D;
    const t = ov.ttft || {};
    const eff = t.effective || {};
    const cov = t.coverage || { recorded: 0, approx: 0, unavailable: 0, total: 0 };
    const approx = n(cov.approx);
    const recorded = n(cov.recorded);
    const unavailable = n(cov.unavailable);

    let note = "";
    if (recorded > 0 && approx === 0) note = `All ${fmt.int(recorded)} timed steps have a recorded first-token timestamp.`;
    else if (recorded > 0 && approx > 0) note = `${fmt.int(recorded)} steps measured from the first-token event; ${fmt.int(approx)} older steps approximated from their first output part (upper bound).`;
    else if (approx > 0) note = "Older storage format without first-token timestamps: approximated from the first output part (upper bound).";
    else note = "No step in this view recorded a time to first token.";

    return section(
        {
            key: "ttft",
            title: "Waiting for first token",
            stretch: true,
            icon: "clock",
            iconColor: "icon-base",
            sub: "Dispatch → first streamed token (time to first token)",
            right: qualityBadge(t.quality),
        },
        [
            figures(
                [
                    { label: "Median", value: fmt.dur(eff.median), valueNumber: eff.median || 0 },
                    { label: "Average", value: fmt.dur(eff.avg) },
                    { label: "P90", value: fmt.dur(eff.p90) },
                    { label: "P95", value: fmt.dur(eff.p95) },
                ],
                { key: "ttft-figs" },
            ),
            ui.col({ key: "ttft-cov", gap: 6, w: "full", minW: 0 }, [
                charts.coverageBar({
                    key: "ttft-cov-bar",
                    height: 6,
                    segments: [
                        { value: recorded, color: "status-success" },
                        { value: approx, color: "status-warning" },
                        { value: unavailable, color: "surface-4" },
                    ],
                }),
                coverageLegend([
                    { value: recorded, label: "measured", color: "status-success" },
                    { value: approx, label: "approximated", color: "status-warning" },
                    { value: unavailable, label: "unavailable", color: "surface-4" },
                ]),
            ]),
            ui.col({ key: "ttft-hist", gap: 4, w: "full", minW: 0 }, [
                ui.text("Steps by time to first token", T.caption, { noWrap: true }),
                charts.histogram({ bins: arr(t.histogram), color: colors.ttft, height: 104 }),
            ]),
            ui.text(note, T.caption, { wrap: true, maxLines: 3 }),
        ],
    );
}

function generationCard(D) {
    const { ov, colors } = D;
    const g = ov.generation || {};
    const eff = g.effective || {};
    const cov = g.coverage || { recorded: 0, approx: 0, unavailable: 0, total: 0 };
    let reasoning = 0;
    for (const m of arr(ov.models)) reasoning += n(m.tokens && m.tokens.reasoning);
    const recorded = n(cov.recorded);
    const approx = n(cov.approx);
    const unavailable = n(cov.unavailable);
    const note =
        recorded > 0 && approx === 0
            ? "First token to final token, including reasoning and tool-argument tokens."
            : approx > 0
              ? `${fmt.int(approx)} older steps approximated from the last streamed part; newer steps are measured from recorded timestamps.`
              : "First token to final token, including reasoning and tool-argument tokens.";

    return section(
        {
            key: "generation",
            title: "Model generation",
            stretch: true,
            icon: "active",
            iconColor: "icon-base",
            sub: "First token → final token, including reasoning and tool arguments",
            right: qualityBadge(g.quality),
        },
        [
            figures(
                [
                    { label: "Effective speed", value: fmt.speed(g.speed), color: "text-strong" },
                    { label: "Step median", value: fmt.speed(g.medianStepSpeed) },
                    { label: "Median time", value: fmt.dur(eff.median) },
                    { label: "P90 time", value: fmt.dur(eff.p90) },
                ],
                { key: "gen-figs" },
            ),
            ui.col({ key: "gen-cov", gap: 6, w: "full", minW: 0 }, [
                charts.coverageBar({
                    key: "gen-cov-bar",
                    height: 6,
                    segments: [
                        { value: recorded, color: "status-success" },
                        { value: approx, color: "status-warning" },
                        { value: unavailable, color: "surface-4" },
                    ],
                }),
                coverageLegend([
                    { value: recorded, label: "measured", color: "status-success" },
                    { value: approx, label: "approximated", color: "status-warning" },
                    { value: unavailable, label: "unavailable", color: "surface-4" },
                ]),
            ]),
            ui.row({ key: "gen-tok", w: "full", align: "center", gap: 8, minW: 0 }, [
                ui.box({ w: 30, h: 30, radius: 8, center: true, fill: "surface-2" }, [icon("active", 14, "icon-base")]),
                ui.col({ key: "gt", gap: 1, minW: 0, grow: 1 }, [
                    ui.text(`${fmt.compact(g.tokens)} tokens generated`, T.strong, { noWrap: true, truncate: true }),
                    ui.text(
                        reasoning > 0
                            ? `${fmt.compact(reasoning)} reasoning · ${fmt.dur(g.genMs)} total generation time`
                            : `${fmt.dur(g.genMs)} total generation time`,
                        T.caption,
                        { noWrap: true, truncate: true },
                    ),
                ]),
            ]),
            ui.text(note, T.caption, { wrap: true, maxLines: 3 }),
        ],
    );
}

// ================================================================================================
// Shell & tools
// ================================================================================================

function toolRows(list, limit) {
    return arr(list).slice(0, limit).map((t, i) => ({
        id: "t" + i + "-" + t.name,
        name: t.name,
        count: fmt.int(n(t.count)),
        total: fmt.dur(n(t.totalMs)),
        avg: fmt.dur(t.avgMs),
        errors: n(t.errors) ? fmt.int(t.errors) : "—",
    }));
}

function toolTable(D, list, keyPrefix, limit) {
    const { lay } = D;
    const cols = lay.narrow
        ? [
              { key: "name", title: "Tool", width: "46%", minW: 100 },
              { key: "count", title: "Calls", width: 56, align: "end" },
              { key: "total", title: "Total", width: 68, align: "end" },
              { key: "errors", title: "Failed", width: 54, align: "end" },
          ]
        : [
              { key: "name", title: "Tool", width: "38%", minW: 120 },
              { key: "count", title: "Calls", width: 60, align: "end" },
              { key: "total", title: "Total", width: 76, align: "end" },
              { key: "avg", title: "Average", width: 76, align: "end" },
              { key: "errors", title: "Failed", width: 60, align: "end" },
          ];
    const rows = toolRows(list, limit).map((r) => ({ ...r, id: keyPrefix + r.id }));
    if (rows.length === 0) return ui.text("No tool calls in this view.", T.caption, { noWrap: true });
    return ui.table({ key: keyPrefix + "table", columns: cols, rows, rowKey: "id", compact: true, w: "full" });
}

function shellCard(D) {
    const { ov, colors } = D;
    const sh = ov.shell || {};
    const sum = sh.summary || {};
    return section(
        {
            key: "shell",
            title: "Shell execution",
            stretch: true,
            icon: "terminal",
            sub: "Shell and bash commands executing during active turns",
            right: ui.row({ key: "rt", align: "center", gap: 6 }, [
                badge(fmt.pct(n(sh.share)) + " of active", "subtle"),
            ]),
        },
        [
            figures(
                [
                    { label: "Median", value: fmt.dur(sum.median) },
                    { label: "Average", value: fmt.dur(sum.avg) },
                    { label: "P90", value: fmt.dur(sum.p90) },
                    { label: "P95", value: fmt.dur(sum.p95) },
                ],
                { key: "shell-figs" },
            ),
            ui.row({ key: "meta", w: "full", align: "center", gap: 10, wrap: true, minW: 0 }, [
                ui.text(`${fmt.int(n(sh.calls))} calls`, T.muted, { noWrap: true }),
                ui.text(`${fmt.dur(n(sh.wallMs))} wall · ${fmt.dur(n(sh.workMs))} raw work`, T.caption, { noWrap: true }),
                n(sh.errors) > 0 ? badge(`${fmt.int(sh.errors)} failed`, "danger") : null,
                n(sh.open) > 0 ? badge(`${fmt.int(sh.open)} open`, "warning") : null,
            ].filter(Boolean)),
            toolTable(D, sh.byTool, "shell-", D.lay.narrow ? 5 : 7),
        ],
    );
}

function toolsCard(D) {
    const { ov } = D;
    const tl = ov.tools || {};
    const sum = tl.summary || {};
    const dl = tl.delegated || { calls: 0, workMs: 0 };
    return section(
        {
            key: "tools",
            title: "Other tools",
            stretch: true,
            icon: "console",
            sub: "File, search, web and MCP tools",
            right: ui.row({ key: "rt", align: "center", gap: 6 }, [badge(fmt.pct(n(tl.share)) + " of active", "subtle")]),
        },
        [
            figures(
                [
                    { label: "Median", value: fmt.dur(sum.median) },
                    { label: "Average", value: fmt.dur(sum.avg) },
                    { label: "P90", value: fmt.dur(sum.p90) },
                    { label: "P95", value: fmt.dur(sum.p95) },
                ],
                { key: "tools-figs" },
            ),
            ui.row({ key: "meta", w: "full", align: "center", gap: 10, wrap: true, minW: 0 }, [
                ui.text(`${fmt.int(n(tl.calls))} calls`, T.muted, { noWrap: true }),
                ui.text(`${fmt.dur(n(tl.wallMs))} wall · ${fmt.dur(n(tl.workMs))} raw work`, T.caption, { noWrap: true }),
                n(tl.errors) > 0 ? badge(`${fmt.int(tl.errors)} failed`, "danger") : null,
                n(dl.calls) > 0 ? badge(`${fmt.int(dl.calls)} delegated excluded`, "neutral") : null,
            ].filter(Boolean)),
            toolTable(D, tl.byName, "tools-", D.lay.narrow ? 6 : 7),
        ],
    );
}

function shellToolsRow(D) {
    const { lay } = D;
    if (lay.narrow) {
        return ui.col({ key: "shell-tools", w: "full", gap: 14, minW: 0 }, [shellCard(D), toolsCard(D)]);
    }
    return ui.row({ key: "shell-tools", w: "full", gap: 14, align: "stretch", minW: 0 }, [
        ui.col({ key: "c1", grow: 1, minW: 0 }, [shellCard(D)]),
        ui.col({ key: "c2", grow: 1, minW: 0 }, [toolsCard(D)]),
    ]);
}

// ================================================================================================
// Trend
// ================================================================================================

function trendSection(D) {
    const { ov, colors, lay, env, store } = D;
    const trend = ov.trend || { granularity: "day", buckets: [] };
    const buckets = arr(trend.buckets);
    const mode = store.state.trendMode;
    const totalActive = n(ov.active && ov.active.ms);

    let peak = null;
    let peakVal = 0;
    let sum = 0;
    for (const b of buckets) {
        const v = n(b.activeMs);
        sum += v;
        if (v > peakVal) {
            peakVal = v;
            peak = b;
        }
    }

    const toggle = ui.segmented({
        key: "trend-toggle",
        items: [
            { id: "stacked", label: "By category", icon: "status" },
            { id: "active", label: "Active time", icon: "active" },
        ],
        value: mode,
        showLabels: true,
        onChange: (ev) => store.setTrendMode(ev.value),
    });

    const chart =
        mode === "active"
            ? charts.activeLine({ buckets, color: colors.model, height: 168 })
            : charts.stackedBars({ buckets, colors, height: 168 });

    const labels = charts.axisLabels(buckets, lay.narrow ? 5 : 8);
    const labelRow = ui.row({ key: "xlabels", w: "full", justify: "between", align: "center", gap: 6, minW: 0 }, labels.map((l, i) =>
        ui.text(l, T.caption, { key: "xl" + i, noWrap: true, tabular: true }),
    ));

    const legendRow = ui.row(
        { key: "legend", w: "full", gap: 12, wrap: true, align: "center", minW: 0 },
        theme.CATEGORY_ORDER.map((k) =>
            ui.row({ key: "lg-" + k, align: "center", gap: 5, shrink: true }, [
                dot(colors[k], 7),
                ui.text(theme.meta(k).short, { size: 11, color: "text-weak", noWrap: true }),
            ]),
        ),
    );

    const count = buckets.length || 1;
    const avg = sum / count;
    const summaryText = peak
        ? `Peak ${peak.label} · ${fmt.dur(peakVal)} active · average ${fmt.dur(avg)} per ${trend.granularity || "bucket"}`
        : "No buckets in this range.";

    return section(
        {
            key: "trend",
            title: "Activity over time",
            icon: "clock",
            sub: `${GRANULARITY_LABEL[trend.granularity] || trend.granularity || "daily"} buckets · ${buckets.length} in this range`,
            right: toggle,
            gap: 10,
        },
        [
            chart,
            // The canvas stack has no text of its own; the native line chart draws its own axis labels.
            mode === "stacked" && buckets.length > 0 ? labelRow : null,
            mode === "stacked" ? legendRow : null,
            ui.text(summaryText, T.caption, { noWrap: true, truncate: true }),
        ].filter(Boolean),
    );
}

// ================================================================================================
// Models
// ================================================================================================

function modelRowsFor(ov, limit) {
    return arr(ov.models)
        .slice(0, limit || ov.models.length)
        .map((m, i) => ({
            id: m.key + "-" + i,
            model: `${m.provider}/${m.model}`,
            effort: m.effort || "default",
            steps: fmt.int(n(m.steps)),
            fail: n(m.errors) > 0 ? `${fmt.int(m.errors)} · ${fmt.pct(n(m.failRate), 0)}` : "—",
            ttft: (n(m.ttftRecordedShare) >= 0.98 ? "" : "~") + fmt.dur(m.ttftMedianMs),
            ttftP90: fmt.dur(m.ttftP90Ms),
            speed: m.genSpeed != null ? fmt.speedShort(m.genSpeed) : "—",
            gen: fmt.dur(m.genMedianMs),
            tokens: fmt.compact(n(m.tokens && m.tokens.generated)),
            attributed: fmt.dur(n(m.attributedMs)),
            share: fmt.pct(n(m.share)),
        }));
}

function modelColumns(lay) {
    if (lay.wide) {
        return [
            { key: "model", title: "Model", width: "25%", minW: 180 },
            { key: "effort", title: "Effort", width: 76 },
            { key: "steps", title: "Steps", width: 60, align: "end" },
            { key: "fail", title: "Failed", width: 76, align: "end" },
            { key: "ttft", title: "TTFT median", width: 88, align: "end" },
            { key: "ttftP90", title: "TTFT P90", width: 78, align: "end" },
            { key: "speed", title: "tok/s", width: 62, align: "end" },
            { key: "gen", title: "Gen median", width: 84, align: "end" },
            { key: "tokens", title: "Tokens", width: 68, align: "end" },
            { key: "attributed", title: "Attributed", width: 84, align: "end" },
            { key: "share", title: "Share", width: 60, align: "end" },
        ];
    }
    if (lay.mid) {
        return [
            { key: "model", title: "Model", width: "30%", minW: 150 },
            { key: "effort", title: "Effort", width: 68 },
            { key: "steps", title: "Steps", width: 58, align: "end" },
            { key: "ttft", title: "TTFT", width: 72, align: "end" },
            { key: "ttftP90", title: "P90", width: 64, align: "end" },
            { key: "speed", title: "tok/s", width: 58, align: "end" },
            { key: "attributed", title: "Time", width: 78, align: "end" },
            { key: "share", title: "Share", width: 58, align: "end" },
        ];
    }
    return [
        { key: "model", title: "Model", width: "42%", minW: 130 },
        { key: "steps", title: "Steps", width: 52, align: "end" },
        { key: "ttft", title: "TTFT", width: 64, align: "end" },
        { key: "speed", title: "tok/s", width: 54, align: "end" },
        { key: "share", title: "Share", width: 54, align: "end" },
    ];
}

function modelsSnapshot(D) {
    const { ov, lay, store } = D;
    const models = arr(ov.models);
    const rows = modelRowsFor(ov, lay.narrow ? 5 : 6);
    const cols = lay.narrow
        ? [
              { key: "model", title: "Model", width: "46%", minW: 130 },
              { key: "steps", title: "Steps", width: 52, align: "end" },
              { key: "ttft", title: "TTFT", width: 64, align: "end" },
              { key: "share", title: "Share", width: 54, align: "end" },
          ]
        : [
              { key: "model", title: "Model", width: "34%", minW: 170 },
              { key: "effort", title: "Effort", width: 74 },
              { key: "steps", title: "Steps", width: 60, align: "end" },
              { key: "ttft", title: "TTFT median", width: 86, align: "end" },
              { key: "speed", title: "tok/s", width: 62, align: "end" },
              { key: "attributed", title: "Attributed", width: 84, align: "end" },
              { key: "share", title: "Share", width: 60, align: "end" },
          ];
    return section(
        {
            key: "models-snapshot",
            title: "Models in this view",
            icon: "monitor",
            sub: `${models.length} model${models.length === 1 ? "" : "s"} by effort · ranked by attributed time`,
            right: ui.button({ key: "all", text: "All models", variant: "ghost", size: "small", onPress: () => store.setTab("models") }),
        },
        [
            models.length === 0
                ? ui.text("No model steps in this view.", T.caption, { noWrap: true })
                : ui.table({ key: "models-snap-table", columns: cols, rows, rowKey: "id", compact: true, w: "full" }),
        ],
    );
}

function modelsTab(D) {
    const { ov, lay } = D;
    const models = arr(ov.models);
    const rows = modelRowsFor(ov, 60);
    return [
        section(
            {
                key: "models-all",
                title: "Model comparison",
                icon: "monitor",
                sub: "Time to first token, generation speed and attributed wall time per model and reasoning effort. “~” marks partly approximated TTFT.",
            },
            [
                models.length === 0
                    ? ui.text("No model steps in this view.", T.caption, { noWrap: true })
                    : ui.table({ key: "models-table", columns: modelColumns(lay), rows, rowKey: "id", compact: true, striped: true, w: "full" }),
            ],
        ),
        groupsCard(D),
    ];
}

function groupsCard(D) {
    const { ov, colors, lay, store } = D;
    const groups = ov.groups || {};
    const key = store.state.groupBy;
    const list = arr(groups[key]).slice(0, lay.narrow ? 6 : 9);
    const dimLabel = { providers: "provider", agents: "agent", projects: "project", efforts: "reasoning effort" }[key] || key;
    const rows = list.map((g) => {
        return ui.col({ key: "grp-" + g.key, gap: 4, w: "full", minW: 0 }, [
            ui.row({ key: "t", w: "full", align: "center", gap: 8, minW: 0 }, [
                ui.text(g.label, T.body, { weight: "medium", color: "text-strong", noWrap: true, truncate: true, shrink: true, grow: 1, minW: 0 }),
                ui.text(fmt.dur(n(g.attributedMs)), { size: 11.5, color: "text-weak", tabular: true, noWrap: true }),
                ui.text(fmt.pct(n(g.share)), { size: 12, weight: "semibold", color: "text-strong", tabular: true, noWrap: true, w: 54, textAlign: "end" }),
            ]),
            bar(n(g.share), colors.model, { height: 5, key: "bar" }),
            ui.text(
                `${fmt.int(n(g.steps))} steps · TTFT ${fmt.dur(g.ttftMedianMs)} · ${fmt.speed(g.genSpeed)} · ${fmt.int(n(g.sessions))} sessions · ${fmt.compact(n(g.tokens))} tokens`,
                T.caption,
                { noWrap: true, truncate: true },
            ),
        ]);
    });
    return section(
        {
            key: "groups",
            title: `Breakdown by ${dimLabel}`,
            icon: "status",
            sub: "Attributed wall time and step performance across the selected dimension",
            gap: 10,
        },
        [
            ui.segmented({
                key: "group-toggle",
                items: GROUP_ITEMS,
                value: key,
                showLabels: true,
                onChange: (ev) => store.setGroupBy(ev.value),
            }),
            list.length === 0 ? ui.text("Nothing to group in this view.", T.caption, { noWrap: true }) : ui.col({ key: "rows", gap: 10, w: "full", minW: 0 }, rows),
        ],
    );
}

// ================================================================================================
// Sessions
// ================================================================================================

function sessionsTab(D) {
    const { ov, lay, store } = D;
    const sessions = arr(ov.sessions);
    const limit = store.sessionLimit || (lay.narrow ? 15 : 25);
    const shown = sessions.slice(0, limit);
    const rows = shown.map((x) => ({
        id: x.id,
        title: (x.isSubagent ? "↳ " : "") + fmt.title(x.title, lay.narrow ? 44 : 64),
        project: fmt.title(x.project || "—", 28),
        agent: x.agent || "—",
        model: fmt.title(x.modelLabel || "—", 34),
        active: fmt.dur(n(x.activeMs)),
        steps: fmt.int(n(x.steps)),
        fail: n(x.errors) > 0 ? fmt.int(n(x.errors)) : "—",
        ttft: (n(x.ttftCoverage) >= 0.98 ? "" : "~") + fmt.dur(x.ttftMedianMs),
        speed: x.speed != null ? fmt.speedShort(x.speed) : "—",
        tokens: fmt.compact(n(x.tokens)),
        updated: x.live ? "live now" : fmt.ago(x.updatedAt, ov.now || Date.now()),
    }));
    const cols = lay.wide
        ? [
              { key: "title", title: "Session", width: "27%", minW: 200 },
              { key: "project", title: "Project", width: "11%", minW: 90 },
              { key: "agent", title: "Agent", width: 106 },
              { key: "model", title: "Model", width: "18%", minW: 150 },
              { key: "active", title: "Active", width: 72, align: "end" },
              { key: "steps", title: "Steps", width: 52, align: "end" },
              { key: "fail", title: "Failed", width: 52, align: "end" },
              { key: "ttft", title: "TTFT", width: 64, align: "end" },
              { key: "speed", title: "tok/s", width: 52, align: "end" },
              { key: "tokens", title: "Tokens", width: 58, align: "end" },
              { key: "updated", title: "Updated", width: 74, align: "end" },
          ]
        : lay.mid
          ? [
                { key: "title", title: "Session", width: "34%", minW: 180 },
                { key: "project", title: "Project", width: "16%", minW: 90 },
                { key: "agent", title: "Agent", width: 78 },
                { key: "active", title: "Active", width: 72, align: "end" },
                { key: "steps", title: "Steps", width: 52, align: "end" },
                { key: "ttft", title: "TTFT", width: 62, align: "end" },
                { key: "updated", title: "Updated", width: 72, align: "end" },
            ]
          : [
                { key: "title", title: "Session", width: "48%", minW: 150 },
                { key: "active", title: "Active", width: 68, align: "end" },
                { key: "steps", title: "Steps", width: 50, align: "end" },
                { key: "updated", title: "Updated", width: 68, align: "end" },
            ];

    const scoped = ov.scope || {};
    const total = sessions.length;
    const children = [];
    children.push(
        ui.row({ key: "s-head", w: "full", align: "center", gap: 8, wrap: true, minW: 0 }, [
            ui.text(
                `${fmt.int(n(scoped.sessions))} sessions with activity${n(scoped.subagentSessions) ? ` · ${fmt.int(scoped.subagentSessions)} subagent` : ""}`,
                T.muted,
                { noWrap: true },
            ),
            ui.spacer(),
            total > limit
                ? ui.button({
                      key: "more",
                      text: `Show all ${fmt.int(total)}`,
                      variant: "ghost",
                      size: "small",
                      onPress: () => {
                          store.sessionLimit = 1000;
                          store.bump();
                      },
                  })
                : null,
        ].filter(Boolean)),
    );
    if (lay.narrow) {
        children.push(
            ui.col({ key: "s-list", gap: 6, w: "full", minW: 0 }, shown.map((x) =>
                ui.col(
                    {
                        key: "sc-" + x.id,
                        gap: 2,
                        w: "full",
                        minW: 0,
                        pad: 9,
                        radius: 8,
                        fill: "surface-2",
                        hover: "surface-hover",
                        onPress: () => store.openSession(x.id),
                    },
                    [
                        ui.row({ key: "r1", w: "full", align: "center", gap: 8, minW: 0 }, [
                            ui.text((x.isSubagent ? "↳ " : "") + fmt.title(x.title, 46), T.body, { weight: "medium", color: "text-strong", truncate: true, noWrap: true, shrink: true, grow: 1, minW: 0 }),
                            ui.text(fmt.dur(n(x.activeMs)), { size: 11.5, weight: "semibold", color: "text-strong", tabular: true, noWrap: true }),
                        ]),
                        ui.text(`${x.project || "—"} · ${x.agent || "—"} · ${fmt.int(n(x.steps))} steps · TTFT ${fmt.dur(x.ttftMedianMs)} · ${x.live ? "live now" : fmt.ago(x.updatedAt, ov.now || Date.now())}`, T.caption, { noWrap: true, truncate: true }),
                    ],
                ),
            )),
        );
    } else {
        children.push(
            rows.length === 0
                ? ui.text("No sessions with activity in this range.", T.caption, { noWrap: true })
                : ui.table({
                      key: "sessions-table",
                      columns: cols,
                      rows,
                      rowKey: "id",
                      compact: true,
                      striped: true,
                      stickyHeader: false,
                      onRowPress: (ev) => {
                          const id = (ev && (ev.key || (ev.row && ev.row.id))) || "";
                          if (id) store.openSession(id);
                      },
                      w: "full",
                  }),
        );
    }
    children.push(ui.text("Select a session to inspect its steps and where its time went.", T.caption, { noWrap: true, truncate: true }));
    return [
        section(
            {
                key: "sessions",
                title: "Sessions",
                icon: "comment",
                sub: `${ov.range ? ov.range.label : ""} · sessions with activity in this range, ranked by active execution time`,
                gap: 10,
            },
            children,
        ),
    ];
}

// ================================================================================================
// Session drill-down
// ================================================================================================

function stepStatus(st) {
    if (st.failed) return st.error ? `failed (${st.error})` : "failed";
    if (st.incomplete) return st.live ? "live" : "incomplete";
    if (st.stale) return "clamped";
    return "ok";
}

function sessionDetail(D) {
    const { s, lay, store, colors } = D;
    const detail = s.detail;
    if (!detail) return [];
    const back = ui.button({
        key: "back",
        text: "Back to sessions",
        icon: "outline-arrow-left",
        variant: "ghost",
        size: "small",
        onPress: () => store.closeDetail(),
    });
    if (detail.loading) {
        return [
            ui.row({ key: "det-loading", w: "full", align: "center", gap: 10, pad: 18 }, [ui.loader({}), ui.text("Loading session detail…", T.muted, { noWrap: true })]),
        ];
    }
    const tl = detail.timeline || { session: null, total: 0, steps: [] };
    const detailLive = liveView.applyLive(detail.overview, detail.receivedAt, Date.now());
    const ov = detailLive.overview;
    const liveMap = liveActive(ov);
    const liveAny = !!firstLive(liveMap);
    const sess = tl.session || {};
    const steps = arr(tl.steps);
    const headerCard = ui.col(
        { key: "det-head", w: "full", fill: "surface-1", border: "border-weak", radius: 12, pad: 16, gap: 9, minW: 0 },
        [
            ui.row({ key: "r1", w: "full", align: "center", gap: 8, minW: 0, wrap: true }, [
                back,
                ui.text(sess.title || (ov && ov.range && ov.range.label) || "Session", { key: "t", size: 15, weight: "semibold", color: "text-strong", noWrap: true, truncate: true, shrink: true, minW: 0, grow: 1 }),
                sess.parentId ? badge("subagent", "subtle") : null,
                sess.version ? badge("v" + sess.version, "neutral", null, true) : null,
                ui.button({
                    key: "pin",
                    text: "Use as range",
                    variant: "outline",
                    size: "small",
                    onPress: () => {
                        store.setSessionRange(detail.id, sess.title || "");
                        store.closeDetail();
                        store.setTab("overview");
                    },
                }),
            ].filter(Boolean)),
            ui.text(
                [sess.projectName || "Unknown project", sess.agent ? `agent ${sess.agent}` : "", sess.directory || "", `id ${detail.id}`].filter(Boolean).join("  ·  "),
                T.caption,
                { wrap: true, maxLines: 2, selectable: true },
            ),
            ui.text(
                [sess.timeCreated ? `created ${fmt.dateTime(sess.timeCreated)}` : "", sess.timeUpdated ? `updated ${fmt.dateTime(sess.timeUpdated)}` : ""].filter(Boolean).join("  ·  "),
                T.caption,
                { noWrap: true, truncate: true },
            ),
        ].filter(Boolean),
    );

    const out = [headerCard];
    if (detail.error) {
        out.push(ui.row({ key: "det-err", w: "full", pad: 10, radius: 10, fill: "status-warning-bg", gap: 8, align: "center" }, [icon("info", 14, "status-warning"), ui.text(detail.error, T.muted, { wrap: true, grow: 1, minW: 0 })]));
    }
    if (ov && ov.active) {
        out.push(ui.row({ key: "det-kpis", w: "full", gap: 10, wrap: true, align: "stretch", minW: 0 }, [
            kpiCard(D, {
                key: "d-active",
                icon: "clock",
                label: "Active execution time",
                value: fmt.durBig(n(ov.active.ms)),
                valueNumber: n(ov.active.ms),
                sub: `${fmt.int(n(ov.active.steps))} steps · ${fmt.int(n(ov.active.tools))} tool calls`,
                minW: lay.narrow ? 150 : 172,
                bar: charts.coverageBar({
                    key: "d-stack",
                    height: 4,
                    segments: theme.CATEGORY_ORDER.map((k) => ({ value: n(((catMap(ov))[k] || {}).share), color: colors[k] })),
                    live: liveAny,
                    glowColor: colors[firstLive(liveMap) || "model"] || colors.model,
                }),
            }),
            kpiCard(D, {
                key: "d-ttft",
                icon: "clock",
                label: "Waiting for first token",
                value: fmt.dur((ov.ttft.effective || {}).median),
                badge: fmt.pct(n(((catMap(ov)).ttft || {}).share)),
                sub: `avg ${fmt.dur((ov.ttft.effective || {}).avg)} · P90 ${fmt.dur((ov.ttft.effective || {}).p90)}`,
                minW: lay.narrow ? 150 : 172,
                bar: bar(n(((catMap(ov)).ttft || {}).share), colors.ttft, { height: 4, key: "d-ttft-bar", live: !!liveMap.ttft }),
            }),
            kpiCard(D, {
                key: "d-gen",
                icon: "active",
                label: "Model generation",
                value: fmt.speed(ov.generation.speed),
                badge: fmt.pct(n(((catMap(ov)).model || {}).share)),
                sub: `effective · median step ${fmt.dur((ov.generation.effective || {}).median)}`,
                minW: lay.narrow ? 150 : 172,
                bar: bar(n(((catMap(ov)).model || {}).share), colors.model, { height: 4, key: "d-gen-bar", live: !!liveMap.model }),
            }),
            kpiCard(D, {
                key: "d-tools",
                icon: "terminal",
                label: "Shell & tools",
                value: fmt.dur(n(((catMap(ov)).shell || {}).wallMs) + n(((catMap(ov)).tools || {}).wallMs)),
                badge: fmt.pct(n(((catMap(ov)).shell || {}).share) + n(((catMap(ov)).tools || {}).share)),
                sub: `${fmt.int(n(ov.active.shellCalls))} shell calls · ${fmt.int(n(ov.tools.calls))} tool calls`,
                minW: lay.narrow ? 150 : 172,
                bar: charts.coverageBar({
                    key: "d-tools-bar",
                    height: 4,
                    segments: [
                        { value: n(((catMap(ov)).shell || {}).share), color: colors.shell },
                        { value: n(((catMap(ov)).tools || {}).share), color: colors.tools },
                    ],
                    live: !!(liveMap.shell || liveMap.tools),
                    glowColor: liveMap.shell ? colors.shell : colors.tools,
                }),
            }),
            kpiCard(D, {
                key: "d-over",
                icon: "info",
                label: "Compaction & overhead",
                value: fmt.dur(n(((catMap(ov)).compaction || {}).wallMs) + n(((catMap(ov)).overhead || {}).wallMs)),
                badge: fmt.pct(n(((catMap(ov)).compaction || {}).share) + n(((catMap(ov)).overhead || {}).share)),
                sub: `compaction ${fmt.pct(n(((catMap(ov)).compaction || {}).share))} · other ${fmt.pct(n(((catMap(ov)).overhead || {}).share))}`,
                minW: lay.narrow ? 150 : 172,
                bar: charts.coverageBar({
                    key: "d-over-bar",
                    height: 4,
                    segments: [
                        { value: n(((catMap(ov)).compaction || {}).share), color: colors.compaction },
                        { value: n(((catMap(ov)).overhead || {}).share), color: colors.overhead },
                    ],
                    live: !!(liveMap.compaction || liveMap.overhead),
                    glowColor: liveMap.compaction ? colors.compaction : colors.overhead,
                }),
            }),
        ]));
    }

    const rows = steps.map((st) => {
        const tok = st.tokens || {};
        let toolsText = "—";
        if (n(st.toolCount) > 0) {
            const own = Math.max(0, n(st.toolCount) - n(st.delegated));
            const parts = [];
            if (own > 0) parts.push(`${fmt.int(own)} · ${fmt.dur(n(st.toolMs))}`);
            if (n(st.delegated) > 0) parts.push(`${fmt.int(st.delegated)} delegated`);
            toolsText = parts.join(" · ");
        }
        return {
            id: st.id,
            time: fmt.dateTime(st.created, { year: false, seconds: true }),
            model: st.model + (st.effort ? ` · ${st.effort}` : ""),
            ttft: (st.ttftMs == null ? "—" : (st.ttftSource === "approx" ? "~" : "") + fmt.dur(st.ttftMs)),
            gen: (st.genMs == null ? "—" : (st.genSource === "approx" ? "~" : "") + fmt.dur(st.genMs)),
            speed: st.speed != null ? fmt.speedShort(st.speed) : "—",
            tokens: `${fmt.compact(n(tok.generated))} / ${fmt.compact(n(tok.input))}`,
            tools: toolsText,
            total: n(st.incomplete) && n(st.totalMs) === 0 ? "open" : fmt.dur(st.totalMs),
            status: stepStatus(st),
        };
    });
    const cols = lay.wide
        ? [
              { key: "time", title: "Started", width: 128 },
              { key: "model", title: "Model · effort", width: "20%", minW: 150 },
              { key: "ttft", title: "TTFT", width: 68, align: "end" },
              { key: "gen", title: "Generation", width: 84, align: "end" },
              { key: "speed", title: "tok/s", width: 56, align: "end" },
              { key: "tokens", title: "Gen / input", width: 92, align: "end" },
              { key: "tools", title: "Tools", width: 118, align: "end" },
              { key: "total", title: "Total", width: 70, align: "end" },
              { key: "status", title: "Status", width: 88 },
          ]
        : lay.mid
          ? [
                { key: "time", title: "Started", width: 118 },
                { key: "model", title: "Model", width: "26%", minW: 130 },
                { key: "ttft", title: "TTFT", width: 62, align: "end" },
                { key: "gen", title: "Gen", width: 72, align: "end" },
                { key: "speed", title: "tok/s", width: 52, align: "end" },
                { key: "total", title: "Total", width: 66, align: "end" },
                { key: "status", title: "Status", width: 82 },
            ]
          : [
                { key: "time", title: "Started", width: 112 },
                { key: "ttft", title: "TTFT", width: 60, align: "end" },
                { key: "gen", title: "Gen", width: 68, align: "end" },
                { key: "total", title: "Total", width: 62, align: "end" },
                { key: "status", title: "Status", width: "full" },
            ];

    out.push(
        section(
            {
                key: "det-steps",
                title: "Step timeline",
                icon: "clock",
                sub: `Newest first · ${fmt.int(steps.length)} of ${fmt.int(n(tl.total))} steps${approxAny(steps) ? " · “~” marks approximated timing" : ""}`,
            },
            [
                rows.length === 0
                    ? ui.text("No steps recorded for this session.", T.caption, { noWrap: true })
                    : ui.table({ key: "steps-table", columns: cols, rows, rowKey: "id", compact: true, striped: true, w: "full" }),
            ],
        ),
    );
    return out;
}

function approxAny(steps) {
    for (const st of steps) {
        if (st.ttftSource === "approx" || st.genSource === "approx") return true;
    }
    return false;
}

// ================================================================================================
// Reliability tab
// ================================================================================================

function coverageBlock(D, title, cov, extraNote) {
    const recorded = n(cov.recorded);
    const approx = n(cov.approx);
    const unavailable = n(cov.unavailable);
    return ui.col({ key: "cov-" + title, gap: 6, w: "full", minW: 0 }, [
        ui.row({ key: "t", w: "full", align: "center", gap: 8, minW: 0 }, [
            ui.text(title, T.strong, { noWrap: true, shrink: true }),
            ui.spacer(),
            ui.text(fmt.pct(recorded / Math.max(1, recorded + approx + unavailable)), T.caption, { noWrap: true }),
        ]),
        charts.coverageBar({
            key: "covbar-" + title,
            height: 7,
            segments: [
                { value: recorded, color: "status-success" },
                { value: approx, color: "status-warning" },
                { value: unavailable, color: "surface-4" },
            ],
        }),
        coverageLegend([
            { value: recorded, label: "measured", color: "status-success" },
            { value: approx, label: "approximated", color: "status-warning" },
            { value: unavailable, label: "unavailable", color: "surface-4" },
        ]),
        extraNote ? ui.text(extraNote, T.caption, { wrap: true, maxLines: 3 }) : null,
    ].filter(Boolean));
}

function reliabilityTab(D) {
    const { ov, s, lay, colors, store } = D;
    const cov = ov.coverage || {};
    const db = cov.database || {};
    const tCov = (ov.ttft && ov.ttft.coverage) || { recorded: 0, approx: 0, unavailable: 0 };
    const gCov = (ov.generation && ov.generation.coverage) || { recorded: 0, approx: 0, unavailable: 0 };
    const status = s.status || {};
    const src = status.source || s.source || {};
    const sync = status.sync || {};
    const last = sync.lastSync || {};
    const counts = status.counts || {};
    const live = status.live || {};

    const coverageCard = section(
        {
            key: "coverage",
            title: "Timing coverage",
            icon: "info",
            sub: "How much of the timing in this view is measured versus approximated or missing",
        },
        [
            figures(
                [
                    { label: "Steps in view", value: fmt.int(n(cov.steps)) },
                    { label: "Completed", value: fmt.int(n(cov.completed)) },
                    { label: "Failed", value: fmt.int(n(cov.failed)) },
                    { label: "Incomplete", value: fmt.int(n(cov.incomplete)) },
                    { label: "Clamped completions", value: fmt.int(n(cov.staleCompletions)) },
                ],
                { key: "cov-figs", wrap: true },
            ),
            ui.row({ key: "cov-grid", w: "full", gap: 22, wrap: true, align: "start", minW: 0 }, [
                ui.col({ key: "c1", grow: 1, minW: 260 }, [
                    coverageBlock(D, "Time to first token", tCov, "Measured from the step's first-token event. Older steps without that timestamp use the first persisted output part as an upper bound."),
                ]),
                ui.col({ key: "c2", grow: 1, minW: 260 }, [
                    coverageBlock(D, "Model generation", gCov, "Measured from first token to the final streamed token. Very old projections are approximated from the last persisted part; implausible completion timestamps are clamped."),
                ]),
            ]),
            ui.col({ key: "tools-cov", gap: 4, w: "full", minW: 0 }, [
                ui.text("Tool calls", T.strong, { noWrap: true }),
                ui.text(
                    `${fmt.int(n(cov.toolCalls))} calls in view · ${fmt.int(n(cov.toolEnded))} have an end time · ${fmt.int(n(cov.toolOpen))} still open · ${fmt.int(n(cov.delegatedCalls))} delegated subagent calls counted through their child sessions`,
                    T.muted,
                    { wrap: true, maxLines: 3 },
                ),
            ]),
        ],
    );

    const noteRows = arr(ov.notes).map((text, i) =>
        ui.row({ key: "note" + i, w: "full", gap: 8, align: "start", minW: 0 }, [
            ui.box({ w: 6, h: 6, radius: 3, fill: "status-info", mt: 5, shrink: false }),
            ui.text(String(text), T.muted, { wrap: true, grow: 1, minW: 0 }),
        ]),
    );
    const notesCard = section(
        {
            key: "notes",
            title: "Notes for this view",
            icon: "info",
            sub: "Automatic caveats about the selected range, filters and data quality",
        },
        [noteRows.length ? ui.col({ key: "nl", gap: 7, w: "full", minW: 0 }, noteRows) : ui.text("No caveats for this view.", T.caption, { noWrap: true })],
    );

    const sourceRows = Object.keys(cov.sources || {})
        .sort()
        .map((k, i) => kv(SQ_LABELS[k] || k, fmt.int(n(cov.sources[k])) + " steps", { key: "src" + i }));
    const dbRows = [
        kv("OpenCode database size", fmt.bytes(src.sizeBytes != null ? src.sizeBytes : null), { key: "dbsize" }),
        kv("OpenCode version", sync.opencodeVersion || src.opencodeVersion || "unknown", { key: "ver" }),
        kv("Storage formats", arr(db.formats).length ? arr(db.formats).join(", ") : "—", { key: "fmt" }),
        kv("History span", db.dataStart ? `${fmt.date(db.dataStart)} → ${db.dataEnd ? fmt.date(db.dataEnd) : "?"}` : "—", { key: "span" }),
        kv("Sessions cached", fmt.int(n(db.sessions) || n(sync.sessionCount)), { key: "sess" }),
        kv("Projects", fmt.int(n(db.projects)), { key: "proj" }),
        kv("Live events captured", fmt.int(n(db.liveEvents)), { key: "live" }),
        kv("Cache database", status.cachePath || sync.cachePath || "—", { key: "cache", mono: true, selectable: true }),
        kv("Cache age", db.cacheAgeMs != null ? fmt.ago(Date.now() - n(db.cacheAgeMs)) : "—", { key: "age" }),
        kv("Last sync", last.startedAt ? `${fmt.dur(n(last.durationMs))} · ${fmt.int(n(last.extracted))} sessions ${last.full ? "(full rebuild)" : last.mode === "noop" ? "(up to date)" : "(incremental)"}` : "not yet run", { key: "last" }),
        kv("Live collector", live.running ? `running · ${fmt.int(n(live.events))} events observed · ${fmt.int(n(live.touchedSessions))} sessions tracked` : "not running", { key: "collector" }),
    ];

    const dataCard = section(
        {
            key: "data",
            title: "Data sources & cache",
            icon: "folder",
            sub: "The OpenCode database is opened read-only. Everything else lives in the plugin's own cache.",
        },
        [
            ui.col({ key: "db", gap: 6, w: "full", minW: 0 }, [
                ui.text("OpenCode database file", T.caption, { noWrap: true }),
                ui.text(src.path || "—", T.mono, { wrap: true, maxLines: 2, selectable: true }),
            ]),
            ui.col({ key: "dbr", gap: 7, w: "full", minW: 0 }, dbRows),
            ui.box({ key: "sep", w: "full", h: 1, fill: "border-weak" }),
            ui.col({ key: "src", gap: 6, w: "full", minW: 0 }, [
                ui.text("Steps by reconstruction source", T.caption, { noWrap: true }),
                sourceRows.length ? ui.col({ key: "srcl", gap: 6, w: "full", minW: 0 }, sourceRows) : ui.text("No steps in this view.", T.caption, { noWrap: true }),
            ]),
            ui.row({ key: "actions", w: "full", gap: 8, align: "center", wrap: true, minW: 0 }, [
                ui.button({ key: "rebuild", text: "Rebuild history", icon: "refresh", variant: "outline", size: "small", loading: !!s.resyncing, onPress: () => store.resync() }),
                ui.button({ key: "refresh", text: "Refresh view", icon: "refresh", variant: "ghost", size: "small", disabled: !!s.resyncing, onPress: () => store.refresh() }),
                s.resyncing && sync.progress ? ui.text(resyncProgressText(sync.progress), T.caption, { noWrap: true }) : null,
            ].filter(Boolean)),
            ui.text(
                "Rebuild re-reads every session into the plugin cache (useful after upgrading or if history looks wrong). Normal refreshes only re-read sessions that changed.",
                T.caption,
                { wrap: true, maxLines: 3 },
            ),
        ],
    );

    const methodCard = section(
        {
            key: "method",
            title: "How the numbers are computed",
            icon: "info",
            sub: "A short tour of the attribution model; the full methodology lives in docs/methodology.md",
            gap: 9,
        },
        [
            methodRow("Active execution time", "Union of turn windows: from a prompt being admitted until the session goes idle (or until its last recorded activity when no idle marker exists). Time between turns — you reading, thinking or away — is never counted."),
            methodRow("Category attribution", "Every instant inside a turn goes to one category by priority: waiting for first token → executing shell → executing other tools → model generation → tool argument streaming → compaction. Whatever remains (failed waits, post-stream settlement, unclassified gaps) is overhead."),
            methodRow("Parallel work", "Parallel tools, and subagent sessions running alongside their parent, are merged on the wall clock so they count once. Raw work sums each interval separately and can exceed wall time."),
            methodRow("Time to first token", "Measured from step dispatch to the first streamed token. Steps stored by older versions without that timestamp are approximated from the first output part and flagged as approximations."),
            methodRow("Tokens & speed", "Generated tokens are output + reasoning tokens. Effective speed divides generated tokens by generation time; the step median is the median of per-step rates."),
            methodRow("Filters", "Project, agent, model, provider and reasoning-effort filters restrict attribution to the selected records' spans inside each turn, so work by other models or agents is never reported as overhead."),
            methodRow("History formats", "OpenCode V2 messages with normalized parts, older V2 messages with embedded parts, and legacy V1 tables are all reconstructed on a best-effort basis. Live events supplement timing for steps as they happen."),
        ],
    );

    return [coverageCard, notesCard, dataCard, methodCard];
}

const SQ_LABELS = {
    "v2-parts": "V2 normalized parts (session_part)",
    "v2-embedded": "V2 messages with embedded parts",
    "v2-message": "V2 message rows (timestamps only)",
    "v1-legacy": "Legacy V1 tables (message / part)",
    events: "Live event capture",
};

function methodRow(title, text) {
    return ui.row({ key: "m-" + title, w: "full", gap: 10, align: "start", minW: 0 }, [
        ui.box({ w: 5, h: 5, radius: 2.5, fill: "accent", mt: 6, shrink: false }),
        ui.col({ key: "c", gap: 1, grow: 1, minW: 0 }, [
            ui.text(title, T.strong, { noWrap: true }),
            ui.text(text, T.muted, { wrap: true }),
        ]),
    ]);
}

function resyncProgressText(progress) {
    const p = progress || {};
    if (p.running && p.total > 0) return `${fmt.int(p.done)} / ${fmt.int(p.total)} sessions`;
    if (p.running) return "starting…";
    return "";
}

module.exports = {
    heroCards,
    breakdownSection,
    ttftCard,
    generationCard,
    shellToolsRow,
    trendSection,
    modelsSnapshot,
    modelsTab,
    groupsCard,
    sessionsTab,
    sessionDetail,
    reliabilityTab,
    catMap,
    qualityBadge,
};
