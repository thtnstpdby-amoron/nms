// Per-subscriber traffic from MikroTik PPPoE session interfaces.
//
// Source: the router poll (devices/connectionManager.js) already runs
// `/interface/print` with rx-byte/tx-byte every POLL_INTERVAL_MS (3 s). Each
// active PPPoE server session has a dynamic interface named `<pppoe-USER>`
// (type pppoe-in). statsProcessor drops those from the router's own stats;
// this module keeps their counters in memory instead. It sends nothing to the
// router or the OLT and writes nothing to the database.
//
// Direction: the counters are seen from the router. The router transmits to
// the subscriber (tx-byte = subscriber download) and receives from it
// (rx-byte = subscriber upload).
//
// Memory, bounded:
//   - every session: one counter snapshot per minute for the last hour
//     (gives exact per-minute average rates, from byte deltas);
//   - only sessions someone is viewing (watched): every poll sample for the
//     last 15 minutes. Watching ends 15 min after the last request, at most
//     MAX_WATCHED sessions.
// Restarting nms.service clears everything (history starts again).

const FINE_KEEP_MS = 15 * 60 * 1000;
const MINUTE_KEEP = 61;
const WATCH_TTL_MS = 15 * 60 * 1000;
const MAX_WATCHED = 50;
const STALE_MS = 15 * 1000;
const MIN_SAMPLE_SEC = 0.5;

const RANGES = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3 };

const routers = new Map();   // routerId -> { at, sessions: Map<username, S>, active: Map<username, info>, activeAt }
const watched = new Map();   // `${routerId}|${username}` -> last request time

const IF_RE = /^<pppoe-(.+)>$/;
const keyOf = (routerId, user) => `${routerId}|${user}`;
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };

function routerState(routerId) {
    let r = routers.get(routerId);
    if (!r) { r = { at: 0, sessions: new Map(), active: new Map(), activeAt: 0 }; routers.set(routerId, r); }
    return r;
}

function expireWatches(now) {
    for (const [k, t] of watched) if (now - t > WATCH_TTL_MS) watched.delete(k);
}

// Called once per router poll with the raw /interface/print rows.
function ingestInterfaces(routerId, faces, now = Date.now()) {
    if (!routerId || !Array.isArray(faces)) return;
    const r = routerState(routerId);
    r.at = now;
    expireWatches(now);
    const seen = new Set();

    for (const f of faces) {
        if (f?.type !== 'pppoe-in') continue;
        const m = IF_RE.exec(String(f.name || ''));
        if (!m) continue;
        const user = m[1];
        const rx = num(f['rx-byte']);
        const tx = num(f['tx-byte']);
        if (rx == null || tx == null) continue;
        seen.add(user);

        let s = r.sessions.get(user);
        const isWatched = watched.has(keyOf(routerId, user));
        if (!s) {
            s = { ifName: f.name, firstAt: now, rx, tx, at: now, rate: null, resetAt: null, minutes: [{ t: now, rx, tx }], fine: null };
            r.sessions.set(user, s);
            continue;
        }

        const dt = (now - s.at) / 1000;
        if (dt < MIN_SAMPLE_SEC) continue;

        if (rx < s.rx || tx < s.tx) {
            // Counter went back: the session was re-created between polls.
            s.resetAt = now;
            s.firstAt = now;
            s.minutes = [];
            s.rate = null;
            if (s.fine) s.fine.push({ t: now, gap: true });
        } else {
            const down = ((tx - s.tx) * 8) / dt;
            const up = ((rx - s.rx) * 8) / dt;
            s.rate = { down, up, at: now, dt };
            if (isWatched) {
                if (!s.fine) s.fine = [];
                s.fine.push({ t: now, down, up });
            }
        }
        s.rx = rx; s.tx = tx; s.at = now;

        if (!isWatched) s.fine = null;
        else if (s.fine) { const cut = now - FINE_KEEP_MS; while (s.fine.length && s.fine[0].t < cut) s.fine.shift(); }

        const last = s.minutes[s.minutes.length - 1];
        if (!last || Math.floor(now / 60e3) > Math.floor(last.t / 60e3)) {
            s.minutes.push({ t: now, rx, tx });
            if (s.minutes.length > MINUTE_KEEP) s.minutes.shift();
        }
    }

    // Sessions that are gone ended (or the interface was renamed).
    for (const user of r.sessions.keys()) if (!seen.has(user)) r.sessions.delete(user);
}

// Called with /ppp/active/print rows (name, uptime, caller-id, address).
function ingestActive(routerId, rows, now = Date.now()) {
    if (!routerId || !Array.isArray(rows)) return;
    const r = routerState(routerId);
    r.active = new Map(rows.filter(x => x?.name).map(x => [x.name, { uptime: x.uptime ?? null, address: x.address ?? null, callerId: x['caller-id'] ?? null }]));
    r.activeAt = now;
}

// The address of a live PPPoE session, or null when it is offline or not known.
function getActiveAddress(routerId, username, now = Date.now()) {
    const r = routers.get(routerId);
    if (!r?.activeAt || now - r.activeAt > STALE_MS) return null;
    return r.active.get(username)?.address ?? null;
}

function clearRouter(routerId) {
    routers.delete(routerId);
}

function minutePoints(s, from) {
    const out = [];
    for (let i = 1; i < s.minutes.length; i++) {
        const a = s.minutes[i - 1], b = s.minutes[i];
        if (b.t < from) continue;
        const dt = (b.t - a.t) / 1000;
        if (dt <= 0) continue;
        out.push({ t: b.t, down: ((b.tx - a.tx) * 8) / dt, up: ((b.rx - a.rx) * 8) / dt, avgSec: Math.round(dt) });
    }
    return out;
}

// Read for one subscriber. Marks the session as watched (finer samples from
// now on). Returns plain data; the caller adds link and router metadata.
function getTraffic(routerId, username, range = '5m', now = Date.now()) {
    const span = RANGES[range] ?? RANGES['5m'];
    if (watched.size >= MAX_WATCHED && !watched.has(keyOf(routerId, username))) expireWatches(now);
    if (watched.size < MAX_WATCHED || watched.has(keyOf(routerId, username))) watched.set(keyOf(routerId, username), now);

    const r = routers.get(routerId);
    const base = { range, rangeMs: span, pollIntervalMs: 3000, generatedAt: new Date(now).toISOString() };
    if (!r || !r.at) return { ...base, routerPolled: false, session: null };

    const stale = now - r.at > STALE_MS;
    const s = r.sessions.get(username) ?? null;
    const act = r.active.get(username) ?? null;
    const router = { lastPollAt: new Date(r.at).toISOString(), stale };
    if (!s) return { ...base, routerPolled: true, router, session: null, activeWithoutInterface: !!act };

    const from = now - span;
    const fine = (s.fine || []).filter(p => p.t >= from);
    const fineStart = fine.length ? fine[0].t : Infinity;
    const minutes = minutePoints(s, from).filter(p => p.t < fineStart);
    const points = [
        ...minutes.map(p => ({ t: p.t, down: p.down, up: p.up, avgSec: p.avgSec })),
        ...fine.map(p => p.gap ? { t: p.t, gap: true } : { t: p.t, down: p.down, up: p.up, avgSec: 3 })
    ];

    const peak = { down: null, up: null };
    for (const p of points) {
        if (p.gap) continue;
        if (!peak.down || p.down > peak.down.bps) peak.down = { bps: p.down, t: new Date(p.t).toISOString(), avgSec: p.avgSec };
        if (!peak.up || p.up > peak.up.bps) peak.up = { bps: p.up, t: new Date(p.t).toISOString(), avgSec: p.avgSec };
    }

    return {
        ...base,
        routerPolled: true,
        router,
        session: {
            interface: s.ifName,
            uptime: act?.uptime ?? null,
            address: act?.address ?? null,
            callerId: act?.callerId ?? null,
            observedSince: new Date(s.firstAt).toISOString(),
            counterResetAt: s.resetAt ? new Date(s.resetAt).toISOString() : null
        },
        current: s.rate && !stale ? { downBps: s.rate.down, upBps: s.rate.up, at: new Date(s.rate.at).toISOString(), sampleSec: Math.round(s.rate.dt * 10) / 10 } : null,
        totals: { downBytes: s.tx, upBytes: s.rx, at: new Date(s.at).toISOString(), since: 'session start' },
        points: points.map(p => ({ ...p, t: new Date(p.t).toISOString() })),
        fineSince: fine.length ? new Date(fineStart).toISOString() : null,
        peak
    };
}

const isValidRange = (r) => Object.prototype.hasOwnProperty.call(RANGES, r);

module.exports = { ingestInterfaces, ingestActive, getActiveAddress, clearRouter, getTraffic, isValidRange, RANGES, _state: { routers, watched } };
