// FTTH Map: pure data logic (no DOM, no network). Combines the stored
// topology (/api/ftth/olts/:id/map) with the live poll snapshot
// (/api/ftth/olts/:id/live). Tested in test/ftth/model.test.mjs.
//
// Rules:
//  - an ONU belongs to an ODP through onus.odp_id or through its client's ODP
//    (the server sends both as links); nothing is inferred from PON or ONU numbers;
//  - ODPs are passive: their colour is never a "status". The badge on the
//    marker is derived from the ONUs linked to it and labelled as such;
//  - when the poll data is not fresh every ONU is "unknown" (grey), and the
//    last reported value is shown only as "last known".

export const HEALTH = {
    online: { label: 'Online', tone: 'success' },
    down: { label: 'Down', tone: 'danger' },
    warning: { label: 'Warning', tone: 'warning' },
    unknown: { label: 'Unknown', tone: 'neutral' }
};

// Edit controls (Move marker / Set location) are shown only when the local
// role AND the server's answer both allow topology edits. The server checks
// again on PATCH /api/topology/odps/:id in any case.
const EDIT_ROLES = new Set(['SA(HAL)', 'lead-technician']);
export function editAllowed(user, serverCanEdit) {
    return EDIT_ROLES.has(user?.role) && serverCanEdit === true;
}
export function customerEditAllowed(user, serverCanEdit) {
    return (EDIT_ROLES.has(user?.role) || user?.role === 'admin') && serverCanEdit === true;
}

export const HEALTH_ORDER = ['down', 'warning', 'unknown', 'online'];

// Same rule as the server (src/server/routes/ftth.js coordState).
export function coordState(lat, lng) {
    if ((lat === null || lat === undefined || lat === '') && (lng === null || lng === undefined || lng === '')) return 'missing';
    if (lat === null || lat === undefined || lat === '' || lng === null || lng === undefined || lng === '') return 'invalid';
    const a = Number(lat);
    const b = Number(lng);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 'invalid';
    if (a < -90 || a > 90 || b < -180 || b > 180) return 'invalid';
    if (a === 0 && b === 0) return 'invalid';
    return 'ok';
}

// Port utilisation of one ODP. null when the splitter size is not recorded:
// a percentage is never computed against a guessed capacity.
export function utilization(used, capacity) {
    if (!Number.isInteger(capacity) || capacity <= 0) return null;
    return Math.round((used / capacity) * 100);
}

export function utilizationTone(pct) {
    if (pct == null) return 'neutral';
    if (pct >= 100) return 'danger';
    if (pct >= 80) return 'warning';
    return 'success';
}

// Derived badge for an ODP marker: the worst health among its ONUs.
// 'empty' when no ONU is linked.
export function derivedOdpTone(counts) {
    if (!counts || counts.total === 0) return 'empty';
    if (counts.down > 0) return 'down';
    if (counts.warning > 0) return 'warning';
    if (counts.unknown > 0) return 'unknown';
    return 'online';
}

const emptyCounts = () => ({ total: 0, online: 0, down: 0, warning: 0, unknown: 0 });

export function buildModel(map, live) {
    const liveOnus = Array.isArray(live?.onus) ? live.onus : [];
    const fresh = !!live?.link?.fresh;
    const byIndex = new Map(liveOnus.map(o => [String(o.index), o]));

    const odps = (map?.odps ?? []).map(o => ({ ...o, onus: [], counts: emptyCounts() }));
    const odpById = new Map(odps.map(o => [o.id, o]));

    const linkedIndexes = new Set();
    for (const link of map?.links ?? []) {
        const odp = odpById.get(link.odpId);
        if (!odp) continue;
        const index = String(link.onuIndex);
        linkedIndexes.add(index);
        const row = byIndex.get(index);
        // Linked in the database but not in the latest poll (removed from the
        // OLT, or the OLT is not polled): shown, but its state is unknown.
        const onu = row
            ? { ...row, odpId: odp.id, inPoll: true }
            : { index, name: null, serial: null, ponLabel: null, status: 'unknown', health: 'unknown', rxPowerDbm: null, odpId: odp.id, inPoll: false };
        odp.onus.push(onu);
        odp.counts.total++;
        odp.counts[onu.health in odp.counts ? onu.health : 'unknown']++;
    }

    for (const odp of odps) {
        odp.onus.sort((a, b) => String(a.index).localeCompare(String(b.index), undefined, { numeric: true }));
        // Ports in use come from the server (the database's own count of
        // customers and ONUs). The map never computes capacity itself.
        odp.used = Number.isInteger(odp.usedPorts) ? odp.usedPorts : (Number(odp.assignedCount) || 0);
        odp.utilization = utilization(odp.used, odp.splitterPorts);
        odp.derived = derivedOdpTone(odp.counts);
        odp.hasCoords = odp.coordState === 'ok';
    }

    const unlinkedOnus = liveOnus
        .filter(o => !linkedIndexes.has(String(o.index)))
        .map(o => ({ ...o, odpId: null, inPoll: true }))
        .sort((a, b) => String(a.index).localeCompare(String(b.index), undefined, { numeric: true }));

    return {
        olt: map?.olt ?? null,
        canEdit: !!map?.canEdit,
        areas: map?.areas ?? [],
        link: live?.link ?? { status: 'unknown', fresh: false, reason: 'No live data yet.', lastSeen: null },
        fresh,
        odps,
        unlinkedOnus,
        summary: summarize(odps, liveOnus, unlinkedOnus)
    };
}

function summarize(odps, liveOnus, unlinkedOnus) {
    const onuCounts = emptyCounts();
    for (const o of liveOnus) {
        onuCounts.total++;
        onuCounts[o.health in onuCounts ? o.health : 'unknown']++;
    }
    const withCapacity = odps.filter(o => o.utilization != null);
    const portsCapacity = withCapacity.reduce((s, o) => s + o.splitterPorts, 0);
    const portsUsed = withCapacity.reduce((s, o) => s + o.used, 0);
    return {
        odpTotal: odps.length,
        odpWithCoords: odps.filter(o => o.coordState === 'ok').length,
        odpMissingCoords: odps.filter(o => o.coordState === 'missing').length,
        odpInvalidCoords: odps.filter(o => o.coordState === 'invalid').length,
        odpEmpty: odps.filter(o => o.used === 0).length,
        odpFull: withCapacity.filter(o => o.used >= o.splitterPorts).length,
        odpNoCapacity: odps.length - withCapacity.length,
        onu: onuCounts,
        onuLinked: liveOnus.length - unlinkedOnus.length,
        onuUnlinked: unlinkedOnus.length,
        linkedNotInPoll: odps.reduce((s, o) => s + o.onus.filter(u => !u.inPoll).length, 0),
        portsUsed,
        portsCapacity,
        portsUtilization: portsCapacity ? Math.round((portsUsed / portsCapacity) * 100) : null
    };
}

// The networks of several OLTs as one model. map: { olts, areas, odps, links }
// with an oltId in every row; live: { olts: [{ oltId, link, onus }] }.
// ONU numbers repeat between OLTs, so an ONU is found by its key.
export const onuKey = (oltId, index) => `${oltId}|${index}`;
export function buildNetworkModel(map, live) {
    const byOlt = (rows) => {
        const out = new Map();
        for (const r of rows ?? []) { if (!out.has(r.oltId)) out.set(r.oltId, []); out.get(r.oltId).push(r); }
        return (id) => out.get(id) ?? [];
    };
    const [areas, odps, links] = [byOlt(map.areas), byOlt(map.odps), byOlt(map.links)];
    const snaps = new Map((live?.olts ?? []).map(l => [l.oltId, l]));
    const parts = (map.olts ?? []).map(olt => {
        const m = buildModel({ olt, canEdit: map.canEdit, areas: areas(olt.id), odps: odps(olt.id), links: links(olt.id) }, snaps.get(olt.id));
        const mark = (o) => Object.assign(o, { oltId: olt.id, key: onuKey(olt.id, o.index), fresh: m.fresh });
        m.unlinkedOnus.forEach(mark);
        for (const odp of m.odps) { odp.fresh = m.fresh; odp.link = m.link; odp.onus.forEach(mark); }
        return m;
    });
    const all = (key) => parts.flatMap(m => m[key]);
    const [allOdps, unlinked] = [all('odps'), all('unlinkedOnus')];
    const stale = parts.filter(m => !m.fresh);
    return {
        olts: map.olts ?? [], canEdit: !!map.canEdit, areas: map.areas ?? [], odps: allOdps, unlinkedOnus: unlinked,
        fresh: !parts.length || stale.length < parts.length,
        stale: stale.map(m => ({ name: m.olt.name, reason: m.link.reason, lastSeen: m.link.lastSeen })),
        summary: summarize(allOdps, [...allOdps.flatMap(o => o.onus.filter(u => u.inPoll)), ...unlinked], unlinked)
    };
}

const norm = (s) => String(s ?? '').toLowerCase();

// Search ODPs (name, area, description) and ONUs (name, description, serial,
// index, PON). Returns at most `limit` hits, ODPs first.
export function search(model, query, limit = 50) {
    const q = norm(query).trim();
    if (!q || !model) return [];
    const hits = [];
    for (const odp of model.odps) {
        if ([odp.name, odp.areaName, odp.description].some(v => norm(v).includes(q))) {
            hits.push({ kind: 'odp', id: odp.id, label: odp.name, sub: odp.areaName, odp });
        }
    }
    const onuHit = (onu, odp) => {
        if ([onu.name, onu.description, onu.serial, onu.index, onu.ponLabel].some(v => norm(v).includes(q))) {
            hits.push({ kind: 'onu', id: onu.key ?? onu.index, label: onu.name || onu.index, sub: odp ? `ODP ${odp.name}` : 'Not linked to an ODP', onu, odp: odp ?? null });
        }
    };
    for (const odp of model.odps) for (const onu of odp.onus) onuHit(onu, odp);
    for (const onu of model.unlinkedOnus) onuHit(onu, null);
    return hits.slice(0, limit);
}

// Which ODPs are drawn, given the layer switches and the network-tab filter.
export const DEFAULT_LAYERS = { odp: true, odpEmpty: true, labels: true, cluster: true };

export function visibleOdps(model, layers = DEFAULT_LAYERS, filter = 'all') {
    if (!model) return [];
    return model.odps.filter(o => {
        if (!o.hasCoords) return false;
        if (!layers.odp) return false;
        if (!layers.odpEmpty && o.used === 0) return false;
        return matchesFilter(o, filter);
    });
}

export function matchesFilter(odp, filter) {
    switch (filter) {
        case 'down': return odp.counts.down > 0;
        case 'full': return odp.utilization != null && odp.utilization >= 100;
        case 'nocoords': return !odp.hasCoords;
        default: return true;
    }
}

// Great-circle distance in metres (shown when confirming a moved marker).
export function distanceMeters(a, b) {
    const R = 6371008.8;
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Short ONU name for lists: "1/2/5:14" when the poll gave PON and ONU id.
export function onuLabel(onu) {
    if (onu?.ponLabel && onu?.onuId != null) return `${onu.ponLabel}:${onu.onuId}`;
    return String(onu?.index ?? '');
}

export function formatDbm(v) {
    return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(2)} dBm` : '—';
}
