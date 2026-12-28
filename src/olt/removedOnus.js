'use strict';

// ONUs that this NMS has just removed from an OLT (CLI job confirmed
// success / applied_unsaved), so they leave every ONU list at once instead
// of only after the next SNMP poll stops reporting them.
//
// Rules:
// - Only a confirmed removal marks an index; nothing is guessed.
// - The mark is dropped as soon as a poll no longer reports the index (the
//   OLT agrees), when this NMS configures the index again (register, edit,
//   reprovision), or after HIDE_MS. After HIDE_MS a row the OLT still reports
//   is shown again: what the OLT says wins.
// - Pure in-memory; a restart forgets every mark (the poll is the truth).
// - SNMP polling itself is not changed: callers filter its result.

const HIDE_MS = Number(process.env.ONU_REMOVED_HIDE_MS) || 3 * 60 * 1000;

const marks = new Map();   // oltId -> Map(onuIndex -> expiresAt)

function key(oltId) { return String(oltId); }

function mark(oltId, onuIndex, now = Date.now()) {
    if (oltId == null || onuIndex == null || onuIndex === '') return;
    let m = marks.get(key(oltId));
    if (!m) { m = new Map(); marks.set(key(oltId), m); }
    m.set(String(onuIndex), now + HIDE_MS);
}

function clear(oltId, onuIndex) {
    const m = marks.get(key(oltId));
    if (!m) return;
    m.delete(String(onuIndex));
    if (m.size === 0) marks.delete(key(oltId));
}

function clearOlt(oltId) {
    marks.delete(key(oltId));
}

function active(oltId, now = Date.now()) {
    const m = marks.get(key(oltId));
    if (!m) return null;
    for (const [idx, until] of m) if (until <= now) m.delete(idx);
    if (m.size === 0) { marks.delete(key(oltId)); return null; }
    return m;
}

function isHidden(oltId, onuIndex, now = Date.now()) {
    const m = active(oltId, now);
    return !!m && m.has(String(onuIndex));
}

// After a poll: forget marks whose index the OLT no longer reports.
function reconcile(oltId, polledOnus, now = Date.now()) {
    const m = active(oltId, now);
    if (!m || !Array.isArray(polledOnus)) return;
    const present = new Set(polledOnus.map(o => String(o?.index)));
    for (const idx of [...m.keys()]) if (!present.has(idx)) m.delete(idx);
    if (m.size === 0) marks.delete(key(oltId));
}

// The list without marked ONUs. Returns the same array when nothing is marked.
function filter(oltId, onus, now = Date.now()) {
    if (!Array.isArray(onus)) return onus;
    const m = active(oltId, now);
    if (!m) return onus;
    return onus.filter(o => !m.has(String(o?.index)));
}

function _reset() { marks.clear(); }

module.exports = { HIDE_MS, mark, clear, clearOlt, isHidden, reconcile, filter, _reset };
