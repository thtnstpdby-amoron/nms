// Input checks for FTTH assets (OTB, ODC, customer). Pure functions: no
// database, no network. The database enforces the same limits again (CHECK
// constraints and triggers of the 2B rev1 migration); these checks exist so
// the operator gets a precise 400 message instead of a generic refusal.
//
// parseX(body, { partial }) -> { ok: true, value } | { ok: false, error, field }
//   value holds column names. With partial: true (PATCH) only the fields
//   present in the body are returned.
'use strict';

const { validPair } = require('../utils/geo.js');
const { encrypt } = require('../utils/crypto.js');
const { check } = require('../olt/ssh/zteConfig.js');

const OTB_TYPES = ['odpd', 'rack_mount', 'wall_mount', 'pole_mount', 'outdoor_cabinet', 'joint_closure', 'other'];
const POINT_KINDS = ['closure', 'pole', 'pop', 'slack', 'other'];
const CABLE_ENDS = ['otb', 'odc', 'odp', 'point'];
const COLORS = ['blue', 'orange', 'green', 'brown', 'grey', 'white', 'red', 'black', 'yellow', 'violet', 'pink', 'aqua'];
const ASSET_STATUSES = ['planned', 'active', 'maintenance', 'decommissioned'];
const INSTALLATION_STATUSES = ['survey', 'waiting_installation', 'ready_to_install', 'installed', 'active', 'inactive'];
const SERVICE_STATUSES = ['not_started', 'active', 'suspended', 'terminated'];
const SEARCH_RADII = [100, 250, 500, 1000];
const SPLITTER_PORTS = [2, 4, 8, 16, 32, 64];          // same as routes/topology.js and the database CHECK
const PHONE_RE = /^\+?[0-9][0-9 ()-]{4,30}$/;          // same as the database CHECK
const ONU_INDEX_RE = /^[0-9A-Za-z][0-9A-Za-z._:/-]{0,63}$/;

class Invalid extends Error {
    constructor(field, message) { super(message); this.field = field; }
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function text(body, key, label, { required = false, max }) {
    const v = body[key];
    if (blank(v)) {
        if (required) throw new Invalid(key, `${label} is required.`);
        return null;
    }
    if (typeof v !== 'string' && typeof v !== 'number') throw new Invalid(key, `${label} must be text.`);
    const s = String(v).trim();
    if (s.length > max) throw new Invalid(key, `${label} must be at most ${max} characters.`);
    return s;
}

function int(body, key, label, { min, max, required = false }) {
    const v = body[key];
    if (blank(v)) {
        if (required) throw new Invalid(key, `${label} is required.`);
        return null;
    }
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Invalid(key, `${label} must be a whole number from ${min} to ${max}.`);
    return n;
}

function oneOf(body, key, label, list, { fallback } = {}) {
    const v = body[key];
    if (blank(v)) {
        if (fallback !== undefined) return fallback;
        return null;
    }
    if (!list.includes(String(v))) throw new Invalid(key, `${label} must be one of: ${list.join(', ')}.`);
    return String(v);
}

// Both empty = location not known. Otherwise a valid pair (not 0,0).
function coords(body) {
    const latBlank = blank(body.latitude);
    const lngBlank = blank(body.longitude);
    if (latBlank && lngBlank) return { latitude: null, longitude: null };
    if (latBlank || lngBlank) throw new Invalid(latBlank ? 'latitude' : 'longitude', 'Enter both latitude and longitude, or leave both empty.');
    const lat = Number(body.latitude);
    const lng = Number(body.longitude);
    if (!validPair(lat, lng)) throw new Invalid('latitude', 'Latitude must be between -90 and 90 and longitude between -180 and 180 (0, 0 is not a location).');
    return { latitude: lat, longitude: lng };
}

function date(body, key, label) {
    const v = body[key];
    if (blank(v)) return null;
    const s = String(v).trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    const d = m && new Date(`${s}T00:00:00Z`);
    if (!m || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new Invalid(key, `${label} must be a date (YYYY-MM-DD).`);
    if (Number(m[1]) < 2000 || Number(m[1]) > 2100) throw new Invalid(key, `${label} must be between 2000 and 2100.`);
    return s;
}

function run(body, partial, fields) {
    const src = body && typeof body === 'object' ? body : {};
    const value = {};
    try {
        for (const f of fields) {
            const present = f.keys.some(k => has(src, k));
            if (partial && !present) continue;
            Object.assign(value, f.read(src));
        }
        return { ok: true, value };
    } catch (err) {
        if (err instanceof Invalid) return { ok: false, field: err.field, error: err.message };
        throw err;
    }
}

const f = (keys, read) => ({ keys: Array.isArray(keys) ? keys : [keys], read });
const COORDS = f(['latitude', 'longitude'], coords);
const id = (key, label) => f(key, (b) => ({ [key]: int(b, key, label, { min: 1, max: 2147483647 }) }));

const AREA = f('areaId', (b) => ({ area_id: int(b, 'areaId', 'Area', { min: 1, max: 2147483647 }) }));

// Pole, closure, server, cable slack or another thing with a position.
function parsePoint(body, { partial = false } = {}) {
    const r = run(body, partial, [
        f('kind', (b) => ({ kind: oneOf(b, 'kind', 'Type', POINT_KINDS) })),
        f('name', (b) => ({ name: text(b, 'name', 'Name', { required: true, max: 128 }) })),
        f('typeLabel', (b) => ({ type_label: text(b, 'typeLabel', 'Type name', { max: 64 }) })),
        AREA, COORDS,
        f('notes', (b) => ({ notes: text(b, 'notes', 'Notes', { max: 4000 }) })),
    ]);
    if (r.ok && r.value.kind === null) return { ok: false, field: 'kind', error: 'Type is required.' };
    if (r.ok && r.value.latitude === null) return { ok: false, field: 'latitude', error: 'A location is required.' };
    return r;
}

// The end of a cable: "odc:12", or empty.
function cableEnd(b, key, label) {
    if (blank(b[key])) return { [`${key}_kind`]: null, [`${key}_id`]: null };
    const m = /^(otb|odc|odp|point):([1-9][0-9]{0,9})$/.exec(String(b[key]));
    if (!m || Number(m[2]) > 2147483647) throw new Invalid(key, `${label} must be a box of the network.`);
    return { [`${key}_kind`]: m[1], [`${key}_id`]: Number(m[2]) };
}

// The path is checked by cableService.js.
function parseCable(body, { partial = true } = {}) {
    return run(body, partial, [
        f('name', (b) => ({ name: text(b, 'name', 'Name', { required: partial, max: 128 }) })),
        f('cableType', (b) => ({ cable_type: text(b, 'cableType', 'Cable type', { max: 64 }) })),
        f('coreCount', (b) => ({ core_count: int(b, 'coreCount', 'Cores', { min: 1, max: 1000, required: !partial }) })),
        f('from', (b) => cableEnd(b, 'from', 'From')),
        f('to', (b) => cableEnd(b, 'to', 'To')),
        f('notes', (b) => ({ notes: text(b, 'notes', 'Notes', { max: 4000 }) })),
    ]);
}

// One core of a cable. The ends are checked by cableService.js.
function parseCore(body) {
    const r = run(body, true, [
        f('number', (b) => ({ number: int(b, 'number', 'Core number', { min: 1, max: 9999, required: true }) })),
        f('tube', (b) => ({ tube: int(b, 'tube', 'Tube', { min: 1, max: 100 }) })),
        f('color', (b) => ({ color: oneOf(b, 'color', 'Colour', COLORS) })),
        f('port', (b) => ({ port: int(b, 'port', 'Port', { min: 1, max: 1024 }) })),
        f('notes', (b) => ({ notes: text(b, 'notes', 'Notes', { max: 500 }) })),
    ]);
    return r.ok && r.value.color === null ? { ok: false, field: 'color', error: 'Choose a colour.' } : r;
}

function parseOtb(body, { partial = false } = {}) {
    const r = run(body, partial, [
        f('code', (b) => ({ code: text(b, 'code', 'Code', { required: true, max: 64 }) })),
        f('name', (b) => ({ name: text(b, 'name', 'Name', { required: true, max: 128 }) })),
        f('otbType', (b) => ({ otb_type: oneOf(b, 'otbType', 'Type', OTB_TYPES) })),
        f('address', (b) => ({ address: text(b, 'address', 'Address', { max: 500 }) })),
        AREA,
        COORDS,
        f('coreCapacity', (b) => ({ core_capacity: int(b, 'coreCapacity', 'Core capacity', { min: 1, max: 1000 }) })),
        f('coresUsed', (b) => ({ cores_used: int(b, 'coresUsed', 'Cores used', { min: 0, max: 1000 }) })),
        f('status', (b) => ({ status: oneOf(b, 'status', 'Status', ASSET_STATUSES, { fallback: partial ? undefined : 'active' }) })),
        f('description', (b) => ({ description: text(b, 'description', 'Description', { max: 1000 }) })),
        f('notes', (b) => ({ notes: text(b, 'notes', 'Notes', { max: 4000 }) })),
    ]);
    if (r.ok && partial && has(r.value, 'status') && r.value.status === null) return { ok: false, field: 'status', error: 'Status is required.' };
    if (r.ok && r.value.cores_used != null && r.value.core_capacity != null && r.value.cores_used > r.value.core_capacity) {
        return { ok: false, field: 'coresUsed', error: 'Cores used cannot be more than the core capacity.' };
    }
    return r;
}

function parseOdc(body, { partial = false } = {}) {
    const r = run(body, partial, [
        f('code', (b) => ({ code: text(b, 'code', 'Code', { required: true, max: 64 }) })),
        f('name', (b) => ({ name: text(b, 'name', 'Name', { required: true, max: 128 }) })),
        id('otbId', 'OTB'),
        f('address', (b) => ({ address: text(b, 'address', 'Address', { max: 500 }) })),
        AREA,
        COORDS,
        f('capacityPorts', (b) => ({ capacity_ports: int(b, 'capacityPorts', 'Output ports', { min: 1, max: 1024 }) })),
        f('splitterConfig', (b) => ({ splitter_config: text(b, 'splitterConfig', 'Splitter configuration', { max: 64 }) })),
        f('status', (b) => ({ status: oneOf(b, 'status', 'Status', ASSET_STATUSES, { fallback: partial ? undefined : 'active' }) })),
        f('description', (b) => ({ description: text(b, 'description', 'Description', { max: 1000 }) })),
        f('notes', (b) => ({ notes: text(b, 'notes', 'Notes', { max: 4000 }) })),
    ]);
    if (r.ok && has(r.value, 'otbId')) { r.value.otb_id = r.value.otbId; delete r.value.otbId; }
    if (r.ok && partial && has(r.value, 'status') && r.value.status === null) return { ok: false, field: 'status', error: 'Status is required.' };
    return r;
}

// ODP row of a CSV import (2B-3c). ODPs are otherwise written through
// /api/topology; same splitter sizes there, same lengths as the ODP form.
function parseOdp(body, { partial = false } = {}) {
    return run(body, partial, [
        f('name', (b) => ({ name: text(b, 'name', 'Name', { required: true, max: 128 }) })),
        f('description', (b) => ({ description: text(b, 'description', 'Description', { max: 1000 }) })),
        COORDS,
        f('splitterPorts', (b) => {
            const n = int(b, 'splitterPorts', 'Splitter ports', { min: 1, max: 1024 });
            if (n != null && !SPLITTER_PORTS.includes(n)) throw new Invalid('splitterPorts', `Splitter ports must be one of: ${SPLITTER_PORTS.join(', ')}.`);
            return { splitter_ports: n };
        }),
    ]);
}

function phone(b, key, label) {
    const p = text(b, key, label, { max: 32 });
    if (p != null && !PHONE_RE.test(p)) throw new Invalid(key, 'Phone may contain digits, spaces, ( ) and -, optionally starting with +.');
    return p;
}

// Who changes these has to manage billing (routes/ftthAssets.js).
const NETWORK_FIELDS = ['pppoeLogin', 'pppoePassword'];      // SA(HAL) only
const BILLING_FIELDS = ['servicePlanId', 'dueOn', 'lastPaidOn', 'billingNotes'];

// The same rules as the registration form of the OLT.
function rule(name, value, field) {
    try { return check(name, value, field); } catch (err) { throw new Invalid(field, `${err.message}.`); }
}

function parseCustomer(body, { partial = false, codeRequired = false } = {}) {
    const r = run(body, partial, [
        // Left out for a new client: the next free code is used.
        f('customerCode', (b) => ({ customer_code: text(b, 'customerCode', 'Customer code', { required: codeRequired || partial, max: 64 }) })),
        f('name', (b) => ({ name: text(b, 'name', 'Name', { required: true, max: 128 }) })),
        f('phone', (b) => ({ phone: phone(b, 'phone', 'Phone') })),
        f('phone2', (b) => ({ phone2: phone(b, 'phone2', 'Second phone') })),
        f('email', (b) => {
            const v = text(b, 'email', 'Email', { max: 254 });
            if (v != null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Invalid('email', 'Enter a complete email address.');
            return { email: v };
        }),
        f('address', (b) => ({ address: text(b, 'address', 'Address', { max: 500 }) })),
        COORDS,
        f('servicePackage', (b) => ({ service_package: text(b, 'servicePackage', 'Service package', { max: 64 }) })),
        id('odpId', 'ODP'),
        f('odpPort', (b) => ({ odp_port: int(b, 'odpPort', 'ODP port', { min: 1, max: 64 }) })),
        f('onuIndex', (b) => {
            const v = text(b, 'onuIndex', 'ONU', { max: 64 });
            if (v != null && !ONU_INDEX_RE.test(v)) throw new Invalid('onuIndex', 'ONU index is not valid.');
            return { onu_index: v };
        }),
        f('installationStatus', (b) => ({ installation_status: oneOf(b, 'installationStatus', 'Installation status', INSTALLATION_STATUSES, { fallback: partial ? undefined : 'survey' }) })),
        f('serviceStatus', (b) => ({ service_status: oneOf(b, 'serviceStatus', 'Service status', SERVICE_STATUSES, { fallback: partial ? undefined : 'not_started' }) })),
        f('installedOn', (b) => ({ installed_on: date(b, 'installedOn', 'Installation date') })),
        f('servicePlanId', (b) => ({ service_plan_id: int(b, 'servicePlanId', 'Service plan', { min: 1, max: 2147483647 }) })),
        f('dueOn', (b) => ({ due_on: date(b, 'dueOn', 'Next payment') })),
        f('lastPaidOn', (b) => ({ last_paid_on: date(b, 'lastPaidOn', 'Last payment') })),
        f('billingNotes', (b) => ({ billing_notes: text(b, 'billingNotes', 'Billing notes', { max: 2000 }) })),
        f('technicianNotes', (b) => ({ technician_notes: text(b, 'technicianNotes', 'Technician notes', { max: 4000 }) })),
        f('pppoePassword', (b) => ({ pppoe_secret: blank(b.pppoePassword) ? null : encrypt(rule('pppoePass', b.pppoePassword, 'pppoePassword')) })),
        f('pppoeLogin', (b) => {
            const v = text(b, 'pppoeLogin', 'PPPoE username', { max: 64 });
            // Without a username the password means nothing.
            return v == null ? { pppoe_login: null, pppoe_secret: null } : { pppoe_login: rule('pppoeUser', v, 'pppoeLogin') };
        }),
    ]);
    if (!r.ok) return r;
    if (has(r.value, 'odpId')) { r.value.odp_id = r.value.odpId; delete r.value.odpId; }
    for (const k of ['installation_status', 'service_status']) {
        if (partial && has(r.value, k) && r.value[k] === null) return { ok: false, field: k, error: 'Status is required.' };
    }
    if (!partial && r.value.odp_port != null && r.value.odp_id == null) {
        return { ok: false, field: 'odpPort', error: 'Choose an ODP before choosing a port.' };
    }
    return r;
}

// Nearest-ODP query: ?lat=&lng=&radius= (radius one of SEARCH_RADII metres).
function parseNearest(query) {
    const lat = Number(query?.lat);
    const lng = Number(query?.lng);
    if (blank(query?.lat) || blank(query?.lng) || !validPair(lat, lng)) {
        return { ok: false, field: 'lat', error: 'A valid customer location (lat, lng) is required to search for ODPs.' };
    }
    const radius = blank(query?.radius) ? 250 : Number(query.radius);
    if (!SEARCH_RADII.includes(radius)) return { ok: false, field: 'radius', error: `Radius must be one of: ${SEARCH_RADII.join(', ')} metres.` };
    return { ok: true, value: { lat, lng, radius } };
}

module.exports = {
    POINT_KINDS, CABLE_ENDS, parsePoint, parseCable, parseCore,
    OTB_TYPES, ASSET_STATUSES, INSTALLATION_STATUSES, SERVICE_STATUSES, SEARCH_RADII, SPLITTER_PORTS, PHONE_RE, BILLING_FIELDS, NETWORK_FIELDS,
    parseOtb, parseOdc, parseOdp, parseCustomer, parseNearest,
};
