// Shared presentational building blocks. Every node is declarative; colors use
// semantic tokens so the dashboard follows the active light or dark theme.

const ui = require("@opencode/ui");
const fmt = require("./format.js");

const CARD = Object.freeze({
    w: "full",
    fill: "surface-1",
    border: "border-weak",
    radius: 12,
    pad: 16,
    gap: 12,
    minW: 0,
    shrink: true,
});

const T = {
    h1: Object.freeze({ size: 17, weight: "semibold", color: "text-strong", lineHeight: 23 }),
    h2: Object.freeze({ size: 13, weight: "semibold", color: "text-strong", lineHeight: 18 }),
    h3: Object.freeze({ size: 12, weight: "semibold", color: "text-strong", lineHeight: 16 }),
    body: Object.freeze({ size: 12, color: "text-base", lineHeight: 17 }),
    strong: Object.freeze({ size: 12, weight: "medium", color: "text-strong", lineHeight: 17 }),
    muted: Object.freeze({ size: 11.5, color: "text-weak", lineHeight: 16 }),
    caption: Object.freeze({ size: 10.5, color: "text-weaker", lineHeight: 14 }),
    label: Object.freeze({ size: 10.5, weight: "medium", color: "text-weak", lineHeight: 14, tracking: 0.2 }),
    mono: Object.freeze({ size: 11, color: "text-base", mono: true, lineHeight: 15 }),
    monoWeak: Object.freeze({ size: 10.5, color: "text-weak", mono: true, lineHeight: 14 }),
};

function card(props, children) {
    return ui.col(CARD, props || {}, children || []);
}

function icon(name, size, color) {
    return ui.icon(name, { size: size || 14, color: color || "icon-weak" });
}

/** Standard card with an icon + title header and an optional trailing control. */
function section(opts, children) {
    const header = ui.row({ key: "hd", w: "full", align: "center", gap: 7, minW: 0 }, [
        opts.icon ? icon(opts.icon, opts.iconSize || 14, opts.iconColor) : null,
        ui.col({ key: "titles", gap: 1, minW: 0, grow: 1 }, [
            ui.text(opts.title, T.h2, { noWrap: true, truncate: true }),
            opts.sub ? ui.text(opts.sub, T.caption, { truncate: true, maxLines: 2, wrap: true }) : null,
        ].filter(Boolean)),
        opts.right ? ui.row({ key: "right", align: "center", gap: 6, shrink: false }, [opts.right]) : null,
    ].filter(Boolean));
    const col = [header].concat((children || []).filter(Boolean));
    const props = { key: opts.key || opts.title, gap: opts.gap == null ? 11 : opts.gap, pad: opts.pad == null ? 16 : opts.pad };
    if (opts.stretch) props.h = "full";
    return ui.col(CARD, props, col);
}

/** A labelled figure: caption on top, prominent value, optional footnote. */
function figure(opts) {
    const valStyle = {
        size: opts.size || 17,
        weight: "semibold",
        color: opts.color || "text-strong",
        lineHeight: (opts.size || 17) + 5,
        noWrap: true,
    };
    const valueNode =
        opts.valueNumber != null
            ? ui.metric({ key: "v", value: opts.valueNumber, text: opts.value, animate: !!opts.animate, ...valStyle })
            : ui.text(opts.value, valStyle);
    return ui.col({ key: opts.key || opts.label, gap: 1, minW: 0, grow: opts.grow == null ? 1 : opts.grow, shrink: true }, [
        ui.text(opts.label, T.caption, { noWrap: true, truncate: true }),
        valueNode,
        opts.sub ? ui.text(opts.sub, T.caption, { noWrap: true, truncate: true, color: "text-weak" }) : null,
    ].filter(Boolean));
}

/** Horizontal strip of figures separated by generous gaps. */
function figures(items, opts) {
    const cells = [];
    items.forEach((it, i) => {
        if (i > 0) cells.push(ui.box({ key: "sep" + i, w: 1, h: 30, fill: "border-weak", shrink: false }));
        cells.push(figure({ ...it, key: "fig" + i, grow: 1 }));
    });
    return ui.row({ key: (opts && opts.key) || "figures", w: "full", align: "center", gap: 14, minW: 0, wrap: !!(opts && opts.wrap) }, cells);
}

function badge(text, variant, iconName, mono) {
    const p = { text: String(text), variant: variant || "neutral" };
    if (iconName) p.icon = iconName;
    if (mono) p.mono = true;
    return ui.badge(p);
}

function dot(color, size) {
    const s = size || 8;
    return ui.box({ key: "dot", w: s, h: s, radius: s / 2, fill: color, shrink: false });
}

function parseHexColor(color) {
    if (typeof color !== "string") return null;
    const m = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(color.trim());
    if (!m) return null;
    return {
        r: parseInt(m[1].slice(0, 2), 16),
        g: parseInt(m[1].slice(2, 4), 16),
        b: parseInt(m[1].slice(4, 6), 16),
    };
}

function hexWithAlpha(rgb, alpha) {
    const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
    const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255);
    return "#" + h(rgb.r) + h(rgb.g) + h(rgb.b) + h(a);
}

function mixWithWhite(rgb, t) {
    return { r: rgb.r + (255 - rgb.r) * t, g: rgb.g + (255 - rgb.g) * t, b: rgb.b + (255 - rgb.b) * t };
}

/** Glow gradient stops for a moving sheen, derived from the category color when it is a hex literal. */
function sheenGradient(color) {
    const rgb = parseHexColor(color);
    if (!rgb) {
        return [ui.hex("#FFFFFF00"), ui.hex("#FFFFFF38"), ui.hex("#FFFFFFD0"), ui.hex("#FFFFFF38"), ui.hex("#FFFFFF00")];
    }
    const soft = ui.hex(hexWithAlpha(mixWithWhite(rgb, 0.35), 0.38));
    const bright = ui.hex(hexWithAlpha(mixWithWhite(rgb, 0.72), 0.94));
    return [ui.hex(hexWithAlpha(rgb, 0)), soft, bright, soft, ui.hex(hexWithAlpha(rgb, 0))];
}

/**
 * A bright sheen that loops left-to-right across its parent bar (GPU-driven loop, no JS per frame).
 * The parent must clip (`clip: true`) so the band is only visible inside the bar.
 */
function glowLayer(color, height, opts) {
    const bandPct = 30;
    const dx = Math.round((100 / bandPct) * 1000) / 1000; // band widths needed to cross the track
    const period = (opts && opts.period) || 1.7;
    return ui.box({
        key: (opts && opts.key) || "glow",
        pin: { left: 0, top: 0, bottom: 0 },
        w: bandPct + "%",
        gradient: sheenGradient(color),
        angle: 90,
        loop: "slide:" + period + ":" + dx + ":0:essential",
        raise: true,
    });
}

/** Thin proportion bar (track + fill). value is a 0..1 fraction. opts.live adds a moving glow. */
function bar(value, color, opts) {
    const height = (opts && opts.height) || 4;
    const frac = Math.max(0, Math.min(1, value || 0));
    const width = frac <= 0 ? 0 : Math.max(2, Math.round(frac * 1000) / 10);
    const track = (opts && opts.track) || "surface-3";
    const live = !!(opts && opts.live);
    const fillProps = { key: "fill", h: height, w: width + "%", fill: color, radius: height / 2 };
    const trackProps = {
        key: (opts && opts.key) || "bar",
        w: "full",
        h: height,
        radius: height / 2,
        fill: track,
        clip: true,
        gap: 0,
    };
    if (live) trackProps.help = opts.liveHelp || "Live — this share is updating in real time";
    const children = [];
    if (width > 0) children.push(ui.box(fillProps));
    if (live) children.push(glowLayer(color, height, { key: "glow" }));
    return ui.row(trackProps, children);
}

function kv(label, value, opts) {
    return ui.row({ key: (opts && opts.key) || label, w: "full", align: "center", gap: 10, minW: 0 }, [
        ui.text(label, T.muted, { shrink: true, minW: 0, maxLines: 2, wrap: true }),
        ui.spacer(),
        ui.text(String(value), opts && opts.mono ? T.mono : T.strong, { noWrap: true, shrink: false, selectable: opts && opts.selectable ? true : undefined }),
    ]);
}

function emptyState(opts) {
    return ui.col({ key: "empty", w: "full", pad: 26, gap: 8, align: "center", center: true, fill: "surface-1", border: "border-weak", radius: 12 }, [
        ui.box({ w: 40, h: 40, radius: 12, center: true, fill: "surface-2" }, [icon(opts.icon || "info", 18, "icon-weak")]),
        ui.text(opts.title || "Nothing to show", T.h2, { textAlign: "center" }),
        opts.message ? ui.text(opts.message, T.muted, { textAlign: "center", wrap: true, maxLines: 4, maxW: 520 }) : null,
        opts.action || null,
    ].filter(Boolean));
}

/** Small inline "label: value" pair with a colored dot, used in legends and lists. */
function dotLabel(color, label, extra) {
    return ui.row({ key: "dl", align: "center", gap: 6, minW: 0, shrink: true }, [
        dot(color, 8),
        ui.text(label, T.body, { noWrap: true, truncate: true, shrink: true, minW: 0 }),
        extra || null,
    ].filter(Boolean));
}

function reliabilityBadge(rel) {
    if (rel === "recorded") return badge("measured", "success");
    if (rel === "approx") return badge("approx", "warning");
    if (rel === "mixed") return badge("mixed", "subtle");
    return badge("n/a", "neutral");
}

module.exports = {
    CARD,
    T,
    card,
    icon,
    section,
    figure,
    figures,
    badge,
    dot,
    bar,
    glowLayer,
    kv,
    emptyState,
    dotLabel,
    reliabilityBadge,
    fmt,
};
