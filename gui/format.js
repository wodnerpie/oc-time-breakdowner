// Human-friendly formatting for durations, counts, tokens, percentages and timestamps.
// Everything here is pure and dependency-free so it can be unit-tested in Node/Bun.

function pad2(n) {
    return n < 10 ? "0" + n : String(n);
}

const MS = 1000;
const MIN = 60 * MS;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Compact duration: "420 ms", "2.53 s", "12.4 s", "4m 12s", "3h 07m", "2d 4h". */
function dur(ms) {
    if (ms == null || !Number.isFinite(ms)) return "—";
    const v = Math.max(0, ms);
    if (v < 1) return "<1 ms";
    if (v < MS) return Math.round(v) + " ms";
    const s = v / MS;
    if (s < 9.995) return s.toFixed(2) + "s";
    if (s < 59.95) return s.toFixed(1) + "s";
    if (v < HOUR) {
        const m = Math.floor(v / MIN);
        const rs = Math.round((v - m * MIN) / MS);
        if (rs === 60) return m + 1 + "m 00s";
        return m + "m " + pad2(rs) + "s";
    }
    if (v < DAY) {
        const h = Math.floor(v / HOUR);
        const m = Math.floor((v - h * HOUR) / MIN);
        return h + "h " + pad2(m) + "m";
    }
    const d = Math.floor(v / DAY);
    const h = Math.floor((v - d * DAY) / HOUR);
    return d + "d " + h + "h";
}

/** Hero duration: keeps days for long spans ("40d 9h") and minutes for hours ("7h 42m"). */
function durBig(ms) {
    if (ms == null || !Number.isFinite(ms)) return "—";
    const v = Math.max(0, ms);
    if (v >= DAY) {
        const d = Math.floor(v / DAY);
        const h = Math.floor((v - d * DAY) / HOUR);
        return d + "d " + h + "h";
    }
    if (v >= HOUR) {
        const h = Math.floor(v / HOUR);
        const m = Math.floor((v - h * HOUR) / MIN);
        return h + "h " + pad2(m) + "m";
    }
    return dur(v);
}

/** Duration in hours with adaptive precision, for axis and captions. */
function hours(ms, digits) {
    if (ms == null || !Number.isFinite(ms)) return "—";
    const h = ms / HOUR;
    if (h >= 100) return Math.round(h) + "h";
    if (h >= 10) return h.toFixed(digits == null ? 1 : 0) + "h";
    return h.toFixed(digits == null ? 2 : digits) + "h";
}

/** Percentage from a 0..1 fraction. */
function pct(frac, digits) {
    if (frac == null || !Number.isFinite(frac)) return "—";
    const p = frac * 100;
    if (p > 0 && p < 0.05) return "<0.1%";
    const d = digits == null ? 1 : digits;
    if (p >= 99.95 && d <= 1) return "100%";
    return p.toFixed(d) + "%";
}

function int(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    return Math.round(n).toLocaleString("en-US");
}

function trimFixed(value, digits) {
    return value.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
}

function compact(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    const a = Math.abs(n);
    if (a < 1000) return String(Math.round(n));
    if (a < 100000) return trimFixed(n / 1000, a < 10000 ? 2 : 1) + "K";
    if (a < 1e6) return Math.round(n / 1000) + "K";
    if (a < 1e8) return trimFixed(n / 1e6, a < 1e7 ? 2 : 1) + "M";
    if (a < 1e9) return Math.round(n / 1e6) + "M";
    return trimFixed(n / 1e9, 2) + "B";
}

function tokens(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    return compact(n);
}

function speed(v) {
    if (v == null || !Number.isFinite(v) || v <= 0) return "—";
    if (v >= 100) return Math.round(v) + " tok/s";
    if (v >= 10) return v.toFixed(1) + " tok/s";
    return v.toFixed(2) + " tok/s";
}

function speedShort(v) {
    if (v == null || !Number.isFinite(v) || v <= 0) return "—";
    if (v >= 100) return String(Math.round(v));
    return v.toFixed(1);
}

function bytes(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    if (n < 1024) return n + " B";
    const kb = n / 1024;
    if (kb < 1024) return kb.toFixed(0) + " KB";
    const mb = kb / 1024;
    if (mb < 1024) return mb.toFixed(1) + " MB";
    return (mb / 1024).toFixed(2) + " GB";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// The Desktop plugin runtime's Date runs in UTC, while the server plugin computes ranges in the
// machine's local timezone and reports its offset (`tzOffsetMinutes`, as Date#getTimezoneOffset).
// Every wall-clock formatting helper therefore shifts by that offset and reads UTC fields.
let tzOffsetMinutes = 0;

function setTz(minutes) {
    tzOffsetMinutes = typeof minutes === "number" && Number.isFinite(minutes) ? minutes : 0;
}

function getTz() {
    return tzOffsetMinutes;
}

/** A Date whose UTC fields read as local wall-clock time for the server's timezone. */
function localDate(ts) {
    return new Date(ts - tzOffsetMinutes * 60000);
}

function date(ts, opts) {
    if (ts == null || !Number.isFinite(ts)) return "—";
    const d = localDate(ts);
    const withYear = !opts || opts.year !== false;
    const s = MONTHS[d.getUTCMonth()] + " " + d.getUTCDate();
    return withYear ? s + ", " + d.getUTCFullYear() : s;
}

function time(ts) {
    if (ts == null || !Number.isFinite(ts)) return "—";
    const d = localDate(ts);
    return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
}

function dateTime(ts, opts) {
    if (ts == null || !Number.isFinite(ts)) return "—";
    const d = localDate(ts);
    const withSeconds = opts && opts.seconds;
    const base = MONTHS[d.getUTCMonth()] + " " + d.getUTCDate() + (opts && opts.year === false ? "" : ", " + d.getUTCFullYear());
    const t = pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + (withSeconds ? ":" + pad2(d.getUTCSeconds()) : "");
    return base + " " + t;
}

function clock(ts) {
    if (ts == null || !Number.isFinite(ts)) return "—";
    const d = localDate(ts);
    return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds());
}

function ago(ts, now) {
    if (ts == null || !Number.isFinite(ts)) return "—";
    const diff = Math.max(0, (now || Date.now()) - ts);
    if (diff < 45 * MS) return "just now";
    if (diff < HOUR) return Math.round(diff / MIN) + "m ago";
    if (diff < DAY) return Math.round(diff / HOUR) + "h ago";
    if (diff < 30 * DAY) return Math.round(diff / DAY) + "d ago";
    return date(ts);
}

/** Parse a YYYY-MM-DD local date into an epoch-ms boundary; `endOfDay` returns 23:59:59.999 local. */
function parseDay(text, endOfDay) {
    if (typeof text !== "string") return null;
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text.trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const wall = Date.UTC(y, mo - 1, d, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
    const dt = new Date(wall);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return wall + tzOffsetMinutes * 60000;
}

/** Format an epoch-ms timestamp as a YYYY-MM-DD local date string. */
function dayInput(ts) {
    const d = localDate(ts);
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}

function title(text, max) {
    const clean = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    if (!clean) return "(untitled session)";
    const limit = max || 80;
    return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
}

module.exports = {
    setTz,
    getTz,
    localDate,
    MS,
    MIN,
    HOUR,
    DAY,
    dur,
    durBig,
    hours,
    pct,
    int,
    compact,
    tokens,
    speed,
    speedShort,
    bytes,
    date,
    time,
    dateTime,
    clock,
    ago,
    parseDay,
    dayInput,
    title,
    pad2,
};
