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

// keyOf: what makes an ONU unique (its index, or index and OLT for several OLTs).
export function buildModel(map, live, keyOf = (o) => String(o.index)) {
    const liveOnus = Array.isArray(live?.onus) ? live.onus : [];
    const fresh = !!live?.link?.fresh;
    const byIndex = new Map(liveOnus.map(o => [keyOf(o), o]));

    const odps = (map?.odps ?? []).map(o => ({ ...o, onus: [], counts: emptyCounts() }));
    const odpById = new Map(odps.map(o => [o.id, o]));

    const linkedIndexes = new Set();
    for (const link of map?.links ?? []) {
        const odp = odpById.get(link.odpId);
        if (!odp) continue;
        const index = String(link.onuIndex);
        const key = keyOf({ oltId: link.oltId, index });
        linkedIndexes.add(key);
        const row = byIndex.get(key);
        // Linked in the database but not in the latest poll (removed from the
        // OLT, or the OLT is not polled): shown, but its state is unknown.
        const onu = row
            ? { ...row, odpId: odp.id, inPoll: true }
            : { oltId: link.oltId, index, name: null, serial: null, ponLabel: null, status: 'unknown', health: 'unknown', rxPowerDbm: null, odpId: odp.id, inPoll: false };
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
        .filter(o => !linkedIndexes.has(keyOf(o)))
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
// with an oltId in every link; live: { olts: [{ oltId, link, onus }] }.
// ONU numbers repeat between OLTs, so an ONU is found by its key.
// An ODP can serve no OLT yet, one, or several (oltIds): its clients decide.
export const onuKey = (oltId, index) => `${oltId}|${index}`;
export function buildNetworkModel(map, live) {
    const olts = map.olts ?? [];
    const snaps = new Map((live?.olts ?? []).map(l => [l.oltId, l]));
    const NO_LINK = { status: 'unknown', fresh: false, reason: 'No live data yet.', lastSeen: null };
    const linkOf = (id) => snaps.get(id)?.link ?? NO_LINK;
    const onus = olts.flatMap(o => (snaps.get(o.id)?.onus ?? []).map(u => ({ ...u, oltId: o.id })));
    const odpRows = (map.odps ?? []).map(o => ({ ...o, oltIds: o.oltIds ?? (o.oltId == null ? [] : [o.oltId]) }));
    const m = buildModel({ canEdit: map.canEdit, areas: map.areas, odps: odpRows, links: map.links }, { onus }, o => onuKey(o.oltId, o.index));
    const mark = (u) => Object.assign(u, { key: onuKey(u.oltId, u.index), fresh: linkOf(u.oltId).fresh });
    m.unlinkedOnus.forEach(mark);
    for (const odp of m.odps) {
        odp.onus.forEach(mark);
        // Without an OLT there is no state that could be out of date.
        odp.link = odp.oltIds.map(linkOf).find(l => !l.fresh) ?? { fresh: true };
        odp.fresh = odp.link.fresh;
    }
    const stale = olts.filter(o => !linkOf(o.id).fresh);
    return {
        olts, canEdit: !!map.canEdit, areas: map.areas ?? [], odps: m.odps, unlinkedOnus: m.unlinkedOnus,
        fresh: !olts.length || stale.length < olts.length,
        stale: stale.map(o => ({ name: o.name, reason: linkOf(o.id).reason, lastSeen: linkOf(o.id).lastSeen })),
        summary: m.summary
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
        case 'noolt': return !odp.oltIds?.length;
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
