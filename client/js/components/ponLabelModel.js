// PON labels (2026-12-23): pure helpers of the PON Monitoring page, with no
// DOM and no network, so they can be tested on their own. Search and filter
// only choose which cards are drawn. They never change the ONU counts, which
// come from summarize() in pon-grid.js as before.

export const FRAME = 1;                 // ZTE C300 ports are gpon-olt_1/<slot>/<pon>
export const LIMITS = { lineName: 64, location: 128, note: 256 };   // same as the server
export const EMPTY_LABEL_TEXT = 'Belum diberi label';

export const FILTERS = [
    { key: 'all', label: 'Semua PON' },
    { key: 'labeled', label: 'Sudah diberi label' },
    { key: 'unlabeled', label: 'Belum diberi label' },
    { key: 'down', label: 'PON dengan LOS/offline' },
    { key: 'weak', label: 'PON dengan weak signal' }
];

export const labelKey = (slot, pon, frame = FRAME) => `${frame}/${slot}/${pon}`;

export function labelMap(list) {
    const m = new Map();
    (list || []).forEach(l => m.set(labelKey(l.slot, l.pon, l.frame ?? FRAME), l));
    return m;
}

export function hasLabel(label) {
    return !!label && !!(label.lineName || label.location || label.note);
}

// The short text of the card: line name, then location (or whatever is set).
export function labelSummary(label) {
    if (!hasLabel(label)) return null;
    const main = label.lineName || label.location || label.note;
    const sub = label.lineName ? (label.location || null) : null;
    return { main, sub };
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

// Search by PON number, line name, location or note.
//   "5" / "pon 5" / "pon5"  -> PON 5 exactly (not 15), plus labels that contain "5"
//   "2/5" / "1/2/5" / "gpon-olt_1/2/5" -> that slot/port exactly
//   other text              -> part of the line name, location or note
export function matchesSearch(port, label, query) {
    const q = norm(query);
    if (!q) return true;
    const text = hasLabel(label) ? norm([label.lineName, label.location, label.note].filter(Boolean).join(' | ')) : '';
    let m = q.match(/^(?:gpon-olt_)?(?:(\d+)\/)?(\d+)\/(\d+)$/);
    if (m) {
        const frameOk = m[1] == null || Number(m[1]) === FRAME;
        return frameOk && Number(m[2]) === Number(port.slot) && Number(m[3]) === Number(port.pon);
    }
    m = q.match(/^(?:pon\s*)?(\d+)$/);
    if (m) {
        if (Number(m[1]) === Number(port.pon)) return true;
        return /^pon/.test(q) ? false : text.includes(q);
    }
    return text.includes(q);
}

// sum = summarize(onus) from pon-grid.js; loaded = ONU data has arrived.
export function matchesFilter(sum, label, filter, loaded) {
    switch (filter) {
        case 'labeled': return hasLabel(label);
        case 'unlabeled': return !hasLabel(label);
        case 'down': return !!loaded && sum.total > 0 && (sum.los > 0 || sum.online < sum.total);
        case 'weak': return !!loaded && sum.weak > 0;
        default: return true;
    }
}

// What the edit form sends: trimmed text, single spaces, null when empty.
export function formValues({ lineName, location, note } = {}) {
    const t = (v) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s || null; };
    return { lineName: t(lineName), location: t(location), note: t(note) };
}

export function isEmptyForm(v) {
    return !v.lineName && !v.location && !v.note;
}

// Characters as PostgreSQL counts them (code points).
export const charCount = (s) => [...String(s ?? '')].length;

export function formError(v) {
    for (const [field, max] of Object.entries(LIMITS)) {
        if (v[field] && charCount(v[field]) > max) return { field, message: `Maksimal ${max} karakter.` };
    }
    return null;
}
