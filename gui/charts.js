// Chart primitives for the Time Breakdowner dashboard:
//  - donut(): ring chart on ui.canvas with a KPI stacked in the middle
//  - stackedBars(): canvas stacked-bar timeline by category
//  - activeLine(): native ui.chart line of active hours per bucket
//  - histogram(): native ui.chart bar histogram
//  - coverageBar(): thin stacked proportion bar (recorded / approx / missing)

const ui = require("@opencode/ui");
const { STACK_ORDER, meta } = require("./theme.js");
const comp = require("./components.js");

const TAU = Math.PI * 2;

function emptyHint(text) {
    return ui.col({ w: "full", h: "full", center: true, fill: "surface-2", radius: 8 }, [
        ui.text(text, { size: 11.5, color: "text-weaker", textAlign: "center" }),
    ]);
}

/** Ring chart. slices: [{ key, value, color }]; colors are ui.hex values. */
function donut(opts) {
    const size = opts.size || 196;
    const slices = (opts.slices || []).filter((s) => s.value > 0);
    const total = slices.reduce((a, s) => a + s.value, 0);
    const shapes = [];
    const R = 41;
    const SW = 12.5;
    shapes.push({ kind: "circle", center: [50, 50], radius: R, stroke: "surface-3", strokeWidth: SW });
    if (total > 0) {
        if (slices.length === 1) {
            shapes.push({ kind: "circle", center: [50, 50], radius: R, stroke: slices[0].color, strokeWidth: SW });
        } else {
            const GAP = 0.022;
            let cursor = -Math.PI / 2;
            for (const s of slices) {
                const sweep = (s.value / total) * TAU;
                const gap = Math.min(GAP, sweep * 0.35);
                const start = cursor + gap / 2;
                const end = cursor + sweep - gap / 2;
                if (end - start > 0.004) {
                    shapes.push({
                        kind: "arc",
                        center: [50, 50],
                        radius: R,
                        startAngle: start,
                        endAngle: end,
                        stroke: s.color,
                        strokeWidth: SW,
                        cap: "butt",
                    });
                }
                cursor += sweep;
            }
        }
    }
    const center = [
        ui.metric({
            key: "donut-value",
            value: opts.centerValueNumber || 0,
            text: opts.centerValue || "—",
            size: size >= 180 ? 21 : 17,
            weight: "semibold",
            color: "text-strong",
            lineHeight: size >= 180 ? 25 : 21,
        }),
        ui.text(opts.centerCaption || "", { key: "donut-cap", size: 10, color: "text-weak", textAlign: "center", noWrap: true }),
        opts.centerSub
            ? ui.text(opts.centerSub, { key: "donut-sub", size: 10, color: "text-weaker", textAlign: "center", noWrap: true })
            : null,
    ].filter(Boolean);
    return ui.canvas(
        {
            key: "donut-canvas",
            w: size,
            h: size,
            viewBox: [100, 100],
            shapes,
        },
        [ui.col({ key: "donut-center", w: "full", h: "full", center: true, gap: 1, align: "center" }, center)],
    );
}

/**
 * Stacked bars: one bar per bucket, stacked bottom-up in category order.
 * buckets: [{ label, wall: { ttft, model, shell, tools, compaction, overhead }, activeMs }]
 */
function stackedBars(opts) {
    const W = 1000;
    const H = opts.height || 170;
    const buckets = opts.buckets || [];
    const colors = opts.colors;
    const top = 6;
    const bottom = 2;
    const plotH = H - top - bottom;
    let max = 0;
    const totals = [];
    for (const b of buckets) {
        let sum = 0;
        for (const key of STACK_ORDER) sum += Math.max(0, (b.wall && b.wall[key]) || 0);
        totals.push(sum);
        if (sum > max) max = sum;
    }
    const shapes = [];
    // horizontal grid lines at 25 / 50 / 75 / 100 %
    for (let i = 1; i <= 4; i++) {
        const y = top + plotH - (plotH * i) / 4;
        const grid = { kind: "line", from: [0, y], to: [W, y], color: "border-weak", width: 1 };
        if (i < 4) grid.dash = [4, 5];
        shapes.push(grid);
    }
    if (max > 0 && buckets.length > 0) {
        const n = buckets.length;
        const gap = n > 48 ? 1.5 : n > 24 ? 2.5 : n > 10 ? 4 : 7;
        const barW = Math.max(1, (W - gap * (n - 1)) / n);
        for (let i = 0; i < n; i++) {
            const b = buckets[i];
            if (totals[i] <= 0) continue;
            const x = i * (barW + gap);
            let cursor = top + plotH;
            let topDone = false;
            for (let k = STACK_ORDER.length - 1; k >= 0; k--) {
                const key = STACK_ORDER[k];
                const v = Math.max(0, (b.wall && b.wall[key]) || 0);
                if (v <= 0) continue;
                const h = (v / max) * plotH;
                cursor -= h;
                const isTop = !topDone;
                topDone = true;
                const segH = Math.max(0.6, isTop ? h : h - Math.min(1.2, h * 0.25));
                shapes.push({
                    kind: "rect",
                    rect: [x, cursor + (isTop ? 0 : Math.min(1.2, h * 0.25)), barW, segH],
                    radius: isTop && barW >= 3 ? [2.5, 2.5, 0, 0] : 0,
                    fill: colors[key] || meta(key).token,
                });
            }
        }
    }
    if (max <= 0) {
        return ui.col({ key: "trend-empty", w: "full", h: H, center: true, fill: "surface-2", radius: 8 }, [
            ui.text("No activity in this range", { size: 11.5, color: "text-weaker" }),
        ]);
    }
    return ui.canvas({ key: "trend-canvas", w: "full", h: H, viewBox: [W, H], shapes });
}

function axisLabels(buckets, maxLabels) {
    const n = buckets.length;
    if (n === 0) return [];
    const limit = maxLabels || 7;
    if (n <= limit) return buckets.map((b) => b.label);
    const out = [];
    for (let i = 0; i < limit; i++) {
        const idx = Math.round((i * (n - 1)) / (limit - 1));
        out.push(buckets[idx].label);
    }
    return out;
}

/** Native line chart of active hours per bucket. */
function activeLine(opts) {
    const buckets = opts.buckets || [];
    const labels = buckets.map((b) => b.label);
    const values = buckets.map((b) => Math.round((b.activeMs / 3600000) * 1000) / 1000);
    const max = Math.max(0.001, ...values);
    // The native line chart thins the full label list to its own tick count, so pass every label.
    return ui.chart({
        key: "trend-line",
        kind: "line",
        labels,
        series: [{ name: "Active hours", values, color: opts.color }],
        range: [0, max * 1.12],
        height: opts.height || 170,
        w: "full",
    });
}

/** Native bar histogram. bins: [{ label, count }] */
function histogram(opts) {
    const bins = opts.bins || [];
    if (bins.length === 0 || bins.every((b) => b.count === 0)) {
        return ui.col({ key: "hist-empty", w: "full", h: opts.height || 104, center: true, fill: "surface-2", radius: 8 }, [
            ui.text("Not enough recorded steps for a distribution", { size: 11.5, color: "text-weaker" }),
        ]);
    }
    const values = bins.map((b) => b.count);
    const max = Math.max(1, ...values);
    // Show labels at every other bin when crowded; keep the unit in the caption.
    const crowd = bins.length > 9;
    const labels = bins.map((b, i) => (crowd && i % 2 === 1 ? "" : b.label));
    return ui.chart({
        key: "hist",
        kind: "bar",
        labels,
        series: [{ name: "Steps", values, color: opts.color }],
        range: [0, max * 1.1],
        height: opts.height || 104,
        w: "full",
    });
}

/** Thin proportion bar: segments [{ value, color, label }]. opts.live adds a moving glow. */
function coverageBar(opts) {
    const segs = (opts.segments || []).filter((s) => s.value > 0);
    const total = segs.reduce((a, s) => a + s.value, 0);
    const height = opts.height || 6;
    const live = !!opts.live;
    const trackProps = { key: opts.key || "cov", w: "full", h: height, gap: 0, radius: height / 2, clip: true };
    if (live) trackProps.help = opts.liveHelp || "Live — this share is updating in real time";
    if (total <= 0) {
        if (live) {
            trackProps.fill = "surface-3";
            return ui.row(trackProps, [comp.glowLayer(opts.glowColor || "accent", height, { key: "glow" })]);
        }
        return ui.box({ key: opts.key || "cov", w: "full", h: height, radius: height / 2, fill: "surface-3" });
    }
    const children = segs.map((s, i) => {
        const pctW = Math.max(2, Math.round((s.value / total) * 1000) / 10);
        return ui.box({ key: "seg" + i, h: height, w: pctW + "%", fill: s.color, radius: height / 2 });
    });
    if (live) children.push(comp.glowLayer(opts.glowColor || segs[0].color, height, { key: "glow" }));
    return ui.row(trackProps, children);
}

module.exports = { donut, stackedBars, axisLabels, activeLine, histogram, coverageBar, TAU };
