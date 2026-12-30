// Real-time extrapolation of an overview snapshot between server refreshes.
//
// Every overview carries `live.tail`: the open-ended intervals counted at snapshot time.
// Because all of those intervals started at or before the snapshot's `now`, at any later
// instant T each category simply covers `(now, min(T, caps[category])]` and the open active
// windows cover `(now, min(T, windowCap)]`. Wall-clock attribution over those suffixes is
// computed here in O(categories), so the dashboard can tick smoothly without re-aggregating
// (or re-reading SQLite) on every frame. A fresh overview (triggered by live events) re-anchors
// the snapshot, and the server keeps the same priority rules.

const PRIORITY = ["ttft", "shell", "tools", "model", "compaction"];

function finiteNumber(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function attributionOrder(tail) {
    const caps = tail.caps && typeof tail.caps === "object" ? tail.caps : {};
    const streamCaps = tail.streamCaps && typeof tail.streamCaps === "object" ? tail.streamCaps : null;
    const order = [
        ["ttft", caps.ttft],
        ["shell", caps.shell],
        ["tools", caps.tools],
        ["model", caps.model],
    ];
    if (streamCaps) {
        order.push(["shell", streamCaps.shell], ["tools", streamCaps.tools]);
    }
    order.push(["compaction", caps.compaction]);
    return order;
}

/**
 * State of the live tail at local time `localNow`.
 * Returns { supported, growing, active, delta, deltaActive, serverNow, tail }.
 */
function liveState(ov, receivedAt, localNow) {
    const nowLocal = finiteNumber(localNow, Date.now());
    const live = ov && typeof ov === "object" ? ov.live : null;
    if (!live || typeof live !== "object") {
        return { supported: false, growing: false, active: [], delta: {}, deltaActive: 0, serverNow: nowLocal, tail: null };
    }
    const tail = live.tail;
    if (!tail || typeof tail !== "object" || typeof tail.at !== "number" || !Number.isFinite(tail.at)) {
        return {
            supported: false,
            growing: false,
            active: Array.isArray(live.active) ? live.active.slice() : [],
            delta: {},
            deltaActive: 0,
            serverNow: nowLocal,
            tail: null,
        };
    }

    const received = finiteNumber(receivedAt, 0);
    const elapsed = received > 0 ? Math.max(0, nowLocal - received) : 0;
    const at = tail.at;
    const serverNow = at + elapsed;
    const rolling = !!tail.rolling;
    const rangeFrom = rolling ? -Infinity : tail.rangeFrom == null ? -Infinity : tail.rangeFrom;
    const rangeTo = rolling ? Infinity : tail.rangeTo == null ? Infinity : tail.rangeTo;
    const inRange = serverNow >= rangeFrom && serverNow < rangeTo;
    const windowCap = Math.max(at, finiteNumber(tail.windowCap, at));
    const glowCaps = tail.glowCaps && typeof tail.glowCaps === "object" ? tail.glowCaps : tail.caps || {};
    const order = attributionOrder(tail);

    // New active-window coverage lies in (at, limit]. A fixed range in the past (rangeTo < at)
    // clamps limit to at, so nothing grows.
    const limit = Math.max(at, Math.min(serverNow, rangeTo, windowCap));
    const delta = {};
    let cursor = at;
    if (limit > at) {
        for (const [key, rawCap] of order) {
            const cap = Math.max(at, finiteNumber(rawCap, at));
            const end = Math.min(limit, cap);
            if (end > cursor) {
                delta[key] = (delta[key] || 0) + (end - cursor);
                cursor = end;
            }
        }
        if (limit > cursor) delta.overhead = limit - cursor;
    }
    const deltaActive = Math.max(0, limit - at);

    const active = [];
    if (inRange && serverNow < windowCap) {
        const activeSet = {};
        for (const key of PRIORITY) {
            if (finiteNumber(glowCaps[key], at) > serverNow) activeSet[key] = true;
        }
        for (const [key, rawCap] of order) {
            if (finiteNumber(rawCap, at) > serverNow) {
                activeSet[key] = true;
                break;
            }
        }
        for (const key of PRIORITY) if (activeSet[key]) active.push(key);
        if (active.length === 0) active.push("overhead");
    }

    const growing = inRange && serverNow < windowCap && serverNow < rangeTo;
    return { supported: true, growing, active, delta, deltaActive, serverNow, tail };
}

/** Returns an overview copy with live increments applied, plus the active (glowing) categories. */
function applyLive(ov, receivedAt, localNow) {
    if (!ov || typeof ov !== "object") {
        return { overview: null, active: [], growing: false, live: false, serverNow: finiteNumber(localNow, Date.now()), deltaActive: 0 };
    }
    const state = liveState(ov, receivedAt, localNow);
    if (!state.supported) {
        const active = state.active || [];
        return { overview: ov, active, growing: false, live: active.length > 0, serverNow: state.serverNow, deltaActive: 0 };
    }

    const baseActiveMs = ov.active && typeof ov.active.ms === "number" ? ov.active.ms : 0;
    const activeMs = Math.max(0, baseActiveMs + state.deltaActive);
    const baseCategories = Array.isArray(ov.categories) ? ov.categories : [];
    const categories = baseCategories.map((c) => {
        const add = state.delta[c.key] || 0;
        const wallMs = Math.max(0, (typeof c.wallMs === "number" ? c.wallMs : 0) + add);
        return { ...c, wallMs, share: activeMs > 0 ? wallMs / activeMs : 0 };
    });
    const byKey = {};
    for (const c of categories) byKey[c.key] = c;
    const wallOf = (key) => (byKey[key] && typeof byKey[key].wallMs === "number" ? byKey[key].wallMs : 0);
    const shareOf = (key) => (byKey[key] && typeof byKey[key].share === "number" ? byKey[key].share : 0);

    const live = {
        ...(ov.live || {}),
        inFlightSteps: (ov.live && ov.live.inFlightSteps) || 0,
        inFlightTools: (ov.live && ov.live.inFlightTools) || 0,
        active: state.active,
    };
    const overview = {
        ...ov,
        now: state.serverNow,
        active: { ...(ov.active || {}), ms: activeMs },
        categories,
        shell: { ...(ov.shell || {}), wallMs: wallOf("shell"), share: shareOf("shell") },
        tools: { ...(ov.tools || {}), wallMs: wallOf("tools"), share: shareOf("tools") },
        compaction: { ...(ov.compaction || {}), wallMs: wallOf("compaction"), share: shareOf("compaction") },
        overhead: { ...(ov.overhead || {}), wallMs: wallOf("overhead"), share: shareOf("overhead") },
        live,
    };
    const liveNow = state.deltaActive > 0 || state.active.length > 0;
    return { overview, active: state.active, growing: state.growing, live: liveNow, serverNow: state.serverNow, deltaActive: state.deltaActive };
}

module.exports = { PRIORITY, liveState, applyLive };
