// FTTH phase 2B-2: pure logic for OTB, ODC and customer records on the map
// (no DOM, no network). Tested in test/ftth-db/ui-2b2.test.mjs.
//
// Rules:
//  - capacity figures (used / free ports, full, unknown) always come from the
//    server (database: ftth_odp_used()). Nothing here counts ports;
//  - a distance is the straight-line distance between two map points. It is
//    shown as such and never as a cable length;
//  - nothing here links a customer to an ODP: the operator chooses.
import { coordState } from './ftthModel.js';

export const SEARCH_RADII = [100, 250, 500, 1000];
export const DEFAULT_RADIUS = 250;

export const OTB_TYPES = {
    odpd: 'ODPD',
    rack_mount: 'Rack mount', wall_mount: 'Wall mount', pole_mount: 'Pole mount',
    outdoor_cabinet: 'Outdoor cabinet', joint_closure: 'Joint closure', other: 'Other'
};
/** An ODPD is kept as an OTB with its own type: same place in the network. */
export const otbLabel = (t) => (t?.otbType === 'odpd' ? 'ODPD' : 'OTB');

export const POINT_KINDS = {
    closure: { label: 'Closure', many: 'Closures' },
    pop: { label: 'Server (POP)', many: 'Servers (POP)' },
    pole: { label: 'Pole', many: 'Poles' },
    slack: { label: 'Cable slack', many: 'Cable slack' },
    other: { label: 'Other', many: 'Other' }
};
export const pointLabel = (p) => (p.kind === 'other' && p.typeLabel) || (POINT_KINDS[p.kind]?.label ?? p.kind);
/** Small and many: drawn only when the map is close. */
export const SMALL_POINTS = new Set(['pole', 'slack']);

export const ASSET_STATUS = {
    planned: { label: 'Planned', tone: 'info' },
    active: { label: 'Active', tone: 'success' },
    maintenance: { label: 'Maintenance', tone: 'warning' },
    decommissioned: { label: 'Decommissioned', tone: 'neutral' }
};
// Installation progress and the commercial service state are separate.
export const INSTALLATION_STATUS = {
    survey: { label: 'Survey', tone: 'info' },
    waiting_installation: { label: 'Waiting for installation', tone: 'warning' },
    ready_to_install: { label: 'Ready to install', tone: 'info' },
    installed: { label: 'Installed', tone: 'success' },
    active: { label: 'Active', tone: 'success' },
    inactive: { label: 'Inactive', tone: 'neutral' }
};
export const SERVICE_STATUS = {
    not_started: { label: 'Not started', tone: 'neutral' },
    active: { label: 'Active', tone: 'success' },
    suspended: { label: 'Suspended', tone: 'warning' },
    terminated: { label: 'Terminated', tone: 'danger' }
};

export const DEFAULT_ASSET_LAYERS = { otb: true, odc: true, customer: true, closure: true, pop: true, pole: true, slack: true, other: true, cable: true };

export function formatDistance(m) {
    if (typeof m !== 'number' || !Number.isFinite(m)) return '—';
    if (m < 1000) return `${Math.round(m)} m`;
    return `${(m / 1000).toFixed(2)} km`;
}

export function radiusLabel(r) {
    return r >= 1000 ? `${r / 1000} km` : `${r} m`;
}

// How a nearest-ODP candidate is described. The figures are the server's.
export function capacityText(c) {
    if (!c) return '';
    if (c.capacity === 'unknown') return `Capacity unknown · ${c.usedPorts} in use`;
    if (c.capacity === 'full') return `Full · ${c.usedPorts} of ${c.splitterPorts} in use`;
    return `${c.freePorts} of ${c.splitterPorts} ports free`;
}

export function capacityTone(capacity) {
    return capacity === 'available' ? 'success' : capacity === 'full' ? 'danger' : 'neutral';
}

// Candidates split for the list: selectable ones first (nearest first, as
// the server sorted them), then the full ones, which are shown but never
// offered.
export function splitCandidates(result) {
    const list = result?.candidates ?? [];
    return {
        offered: list.filter(c => c.selectable),
        full: list.filter(c => !c.selectable),
    };
}

// Combines the 2B part of /api/ftth/olts/:id/map with coordinate states.
export function buildAssetModel(mapData) {
    const withCoords = (x) => {
        const state = coordState(x.latitude, x.longitude);
        return { ...x, coordState: state, hasCoords: state === 'ok' };
    };
    const otbs = (mapData?.otbs ?? []).map(withCoords);
    const odcs = (mapData?.odcs ?? []).map(withCoords);
    const customers = (mapData?.customers ?? []).map(withCoords);
    const points = (mapData?.points ?? []).map(withCoords);
    const cables = mapData?.cables ?? [];
    return {
        installed: mapData?.ftth?.installed === true,
        otbs, odcs, customers, points, cables,
        pointById: new Map(points.map(p => [p.id, p])),
        cableById: new Map(cables.map(c => [c.id, c])),
        otbById: new Map(otbs.map(o => [o.id, o])),
        odcById: new Map(odcs.map(o => [o.id, o])),
        customerById: new Map(customers.map(c => [c.id, c])),
        summary: {
            otb: otbs.length,
            odc: odcs.length,
            customers: customers.length,
            customersOnMap: customers.filter(c => c.hasCoords).length,
            customersWithoutOdp: customers.filter(c => c.odpId == null).length,
            customersWithoutOnu: customers.filter(c => !c.onuIndex).length,
        },
    };
}

const norm = (s) => String(s ?? '').toLowerCase();

// Search OTB / ODC (code, name) and customers (code, name, ONU, package).
export function searchAssets(assets, query, limit = 50) {
    const q = norm(query).trim();
    if (!q || !assets) return [];
    const hits = [];
    for (const o of assets.otbs) if ([o.code, o.name].some(v => norm(v).includes(q))) hits.push({ kind: 'otb', id: o.id, item: o });
    for (const o of assets.odcs) if ([o.code, o.name].some(v => norm(v).includes(q))) hits.push({ kind: 'odc', id: o.id, item: o });
    for (const c of assets.customers) {
        if ([c.customerCode, c.name, c.onuIndex, c.odpName].some(v => norm(v).includes(q))) hits.push({ kind: 'customer', id: c.id, item: c });
    }
    for (const p of assets.points ?? []) if ([p.name, p.areaName, pointLabel(p)].some(v => norm(v).includes(q))) hits.push({ kind: 'point', id: p.id, item: p });
    for (const c of assets.cables ?? []) if ([c.name, c.cableType].some(v => norm(v).includes(q))) hits.push({ kind: 'cable', id: c.id, item: c });
    return hits.slice(0, limit);
}

// Which assets are drawn.
export function visibleAssets(assets, layers = DEFAULT_ASSET_LAYERS) {
    if (!assets?.installed) return { otbs: [], odcs: [], customers: [], points: [], cables: [] };
    return {
        otbs: layers.otb ? assets.otbs.filter(o => o.hasCoords) : [],
        odcs: layers.odc ? assets.odcs.filter(o => o.hasCoords) : [],
        customers: layers.customer ? assets.customers.filter(c => c.hasCoords) : [],
        points: (assets.points ?? []).filter(p => layers[p.kind] !== false && p.hasCoords),
        cables: layers.cable !== false ? (assets.cables ?? []).filter(c => c.path?.length > 1) : [],
    };
}

// Form values -> request body. Empty strings become null (cleared); numbers
// are sent as numbers. Only the listed keys are sent.
export function formPayload(values, spec) {
    const out = {};
    for (const [key, type] of Object.entries(spec)) {
        if (!(key in values)) continue;
        const raw = values[key];
        const s = typeof raw === 'string' ? raw.trim() : raw;
        if (s === '' || s === undefined || s === null) { out[key] = null; continue; }
        out[key] = type === 'number' ? Number(s) : s;
    }
    return out;
}

// The colours of the cores, in the order of a cable. Each tube starts again.
export const CORE_COLORS = {
    blue: ['Blue', '#2563EB'], orange: ['Orange', '#F97316'], green: ['Green', '#16A34A'], brown: ['Brown', '#8B5A2B'],
    grey: ['Grey', '#9CA3AF'], white: ['White', '#FFFFFF'], red: ['Red', '#DC2626'], black: ['Black', '#111827'],
    yellow: ['Yellow', '#FACC15'], violet: ['Violet', '#7C3AED'], pink: ['Pink', '#F472B6'], aqua: ['Aqua', '#22D3EE']
};
export const colorName = (c) => CORE_COLORS[c]?.[0] ?? c;
export const coreDot = (color) => `<span class="core-dot" style="background:${CORE_COLORS[color]?.[1] ?? '#999'}"></span>`;
export const tubeOf = (n) => Math.floor((n - 1) / 12) + 1;
/** "Core 14, orange (tube 2)" */
export const coreLabel = (k) => `Core ${k.number}, ${colorName(k.color).toLowerCase()}${k.tube ? ` (tube ${k.tube})` : ''}`;
/** Where a core starts or ends, in words. */
export function coreEnd(e) {
    if (!e) return 'Not written down';
    if (e.core) return `core ${e.core.number} (${colorName(e.core.color).toLowerCase()}) of ${e.core.cable}${e.name ? `, in ${e.name}` : ''}`;
    return `${boxLabel(e.kind, e.name ?? '?')}${e.port ? ` · port ${e.port}` : ''}`;
}
/** "ODP 12", but not "ODP ODP-12". */
export function boxLabel(kind, name) {
    const word = { odp: 'ODP', odc: 'ODC', otb: 'OTB' }[kind];
    return !word || /^(odp|odc|otb|odpd)\b/i.test(name) ? name : `${word} ${name}`;
}
/** Free ports of a box. ports: { size, taken: [{ port, name, odpId }] }; odpId: whose port may stay. */
export function freeFeedPorts(ports, odpId = null) {
    if (!ports) return [];
    const taken = new Set(ports.taken.filter(t => !(odpId && t.odpId === odpId)).map(t => t.port));
    return Array.from({ length: ports.size ?? 64 }, (_, i) => i + 1).filter(p => !taken.has(p));
}

export const POINT_FIELDS = { kind: 'text', name: 'text', typeLabel: 'text', areaId: 'number', latitude: 'number', longitude: 'number', notes: 'text' };
export const CABLE_FIELDS = { name: 'text', cableType: 'text', coreCount: 'number', from: 'text', to: 'text', notes: 'text' };
export const OTB_FIELDS = { oltId: 'text', areaId: 'number', code: 'text', name: 'text', otbType: 'text', address: 'text', latitude: 'number', longitude: 'number', coreCapacity: 'number', coresUsed: 'number', status: 'text', description: 'text', notes: 'text' };
export const ODC_FIELDS = { oltId: 'text', areaId: 'number', code: 'text', name: 'text', otbId: 'number', address: 'text', latitude: 'number', longitude: 'number', capacityPorts: 'number', splitterConfig: 'text', status: 'text', description: 'text', notes: 'text' };
export const ODP_FIELDS = { name: 'text', description: 'text', latitude: 'number', longitude: 'number', splitterPorts: 'number' };
export const CUSTOMER_FIELDS = {
    customerCode: 'text', name: 'text', phone: 'text', address: 'text', latitude: 'number', longitude: 'number',
    odpId: 'number', odpPort: 'number', onuIndex: 'text',
    installationStatus: 'text', serviceStatus: 'text', installedOn: 'text', technicianNotes: 'text'
};

// For PATCH: only the fields that differ from the record being edited.
export function changedOnly(payload, original) {
    if (!original) return payload;
    const out = {};
    for (const [k, v] of Object.entries(payload)) {
        const o = original[k] ?? null;
        if (String(o ?? '') !== String(v ?? '')) out[k] = v;
    }
    // Coordinates travel as a pair.
    if ('latitude' in out || 'longitude' in out) {
        out.latitude = payload.latitude ?? null;
        out.longitude = payload.longitude ?? null;
    }
    return out;
}

// Ports the form may offer on one ODP: free numbers from the server's
// answer (/api/ftth/odps/:id/ports), plus the customer's own current port.
export function portOptions(ports, { currentPort = null, currentOdpId = null } = {}) {
    if (!ports) return { numbers: [], capacity: 'unknown', note: '' };
    const size = ports.odp?.splitterPorts ?? null;
    const own = currentOdpId != null && ports.odp && String(ports.odp.id) === String(currentOdpId) ? currentPort : null;
    const taken = new Set((ports.takenPorts ?? []).filter(p => p !== own));
    const max = size ?? 64;
    const numbers = [];
    for (let p = 1; p <= max; p++) if (!taken.has(p)) numbers.push(p);
    let note = '';
    if (ports.capacity === 'unknown') note = 'Splitter size not recorded: capacity unknown, any free port number up to 64.';
    else if (ports.capacity === 'full' && own == null && String(ports.odp?.id) !== String(currentOdpId)) note = `Full: ${ports.usedPorts} of ${size} ports in use (customers and ONUs).`;
    else note = `${ports.freePorts} of ${size} ports free (customers and ONUs counted).`;
    return { numbers, capacity: ports.capacity, note };
}

// Before saving: does the chosen ONU sit on a different ODP in Topology?
// (The database refuses that; this only explains it early.)
export function onuOdpWarning(onu, odpId) {
    if (!onu || onu.odpId == null || odpId == null) return null;
    if (String(onu.odpId) === String(odpId)) return null;
    return `ONU ${onu.onuIndex} is on ODP “${onu.odpName}” now. Saving moves it to the ODP you chose here.`;
}
