// FTTH Map: ONU status from the poll state that is already in memory.
//
// Pure functions only. This module reads a snapshot of one OLT connection
// object (activeOltConnections[oltId], built by oltConnectionManager) that
// the caller hands in. It never polls, never opens a socket and never
// requires an SNMP or SSH module (enforced by test/ftth/safety.test.js).
'use strict';

const { OLT_FAST_POLL_INTERVAL_MS } = require('../olt/oltConstants.js');

// conn.lastSeen is refreshed on every successful fast poll (15 s). Three
// missed polls in a row means the statuses in memory are no longer current.
const STALE_AFTER_MS = OLT_FAST_POLL_INTERVAL_MS * 3;

// Same weak-signal rule as the backend summary (oltStatsProcessor: < -27 dBm)
// and RX_WEAK_DBM in client/js/utils/ui.js. No new threshold is invented.
const RX_WEAK_DBM = -27;

const DOWN = new Set(['los', 'dying_gasp', 'offline']);
const TRANSITIONAL = new Set(['logging', 'syncing', 'auth_failed']);

// State of the OLT link that produced the statuses.
//   fresh: true only when the OLT is polled successfully and recently.
function linkState(conn, now = Date.now()) {
    if (!conn) {
        return { status: 'disconnected', lastSeen: null, fresh: false, reason: 'OLT is not connected to the NMS.' };
    }
    const status = conn.status || 'unknown';
    const lastSeen = Number.isFinite(conn.lastSeen) ? conn.lastSeen : null;
    if (status !== 'connected' && status !== 'degraded') {
        return { status, lastSeen, fresh: false, reason: `OLT connection is ${status}.` };
    }
    if (lastSeen == null || now - lastSeen > STALE_AFTER_MS) {
        return { status, lastSeen, fresh: false, reason: 'Polling data is out of date.' };
    }
    return { status, lastSeen, fresh: true, reason: null };
}

// Map colour bucket for one ONU.
//   online | down | warning | unknown
function onuHealth(rawStatus, rxPowerDbm, fresh) {
    if (!fresh) return 'unknown';
    const s = String(rawStatus ?? '').toLowerCase();
    if (s === 'online') {
        return (typeof rxPowerDbm === 'number' && rxPowerDbm < RX_WEAK_DBM) ? 'warning' : 'online';
    }
    if (DOWN.has(s)) return 'down';
    if (TRANSITIONAL.has(s)) return 'warning';
    return 'unknown';
}

// One word for the device of a client, the problems by their cause.
//   online | weak | los | offline | power | unknown
function deviceState(o, fresh) {
    if (!fresh) return 'unknown';
    const s = String(o.status).toLowerCase();
    if (s === 'los') return 'los';
    if (s === 'dying_gasp') return 'power';
    if (o.health === 'down') return 'offline';
    if (s === 'online') return o.health === 'warning' ? 'weak' : 'online';
    return 'unknown';
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The live payload for one OLT. Only the fields the map needs: never the
// whole poll row, never credentials.
function buildLiveSnapshot(conn, now = Date.now()) {
    const link = linkState(conn, now);
    const rows = Array.isArray(conn?.onus) ? conn.onus : [];
    const onus = rows.map((o) => {
        const rx = num(o.rxPowerDbm);
        return {
            index: String(o.index),
            name: o.name ?? null,
            description: o.description ?? null,
            serial: o.displaySerial ?? o.serial ?? null,
            ponLabel: o.ponLabel ?? null,
            ponId: o.ponId ?? null,
            onuId: o.onuId ?? null,
            // The status last reported by the OLT. When the link is not fresh
            // the UI shows it only as "last known", never as current.
            status: o.status ?? 'unknown',
            health: onuHealth(o.status, rx, link.fresh),
            rxPowerDbm: rx,
            distanceMeters: num(o.distanceMeters),
            lastOffline: o.lastOffline ?? null,
            lastOfflineReason: o.lastOfflineReason ?? null
        };
    });
    const counts = { total: onus.length, online: 0, down: 0, warning: 0, unknown: 0 };
    for (const o of onus) counts[o.health]++;
    return {
        link: { status: link.status, fresh: link.fresh, reason: link.reason, lastSeen: link.lastSeen ? new Date(link.lastSeen).toISOString() : null },
        generatedAt: new Date(now).toISOString(),
        staleAfterMs: STALE_AFTER_MS,
        counts,
        onus
    };
}

module.exports = { STALE_AFTER_MS, RX_WEAK_DBM, linkState, onuHealth, deviceState, buildLiveSnapshot };
