// FTTH phase 2B-2: OTB, ODC and customer records, the ODP -> ODC link, and
// the nearest-ODP search. Needs the 2B rev1 schema (dev database only for
// now); routes check ftthSchema.isInstalled() first.
//
// Consistency rules (FTTH_PHASE_2B_SCHEMA_REVISION.md, 2B-2A report §3.2):
//  * every write runs in ONE transaction (READ COMMITTED) that first takes
//    pg_advisory_xact_lock_shared on the OLT key used by delete-olt, then
//    checks that the OLT is still registered. An asset can therefore never
//    be created for an OLT that is being deleted;
//  * capacity, port uniqueness and the customer/ONU ODP rule are enforced
//    by the database triggers. This module never counts ODP usage itself:
//    every figure comes from ftth_odp_used();
//  * nothing is deleted or unlinked as a side effect. Deleting an OTB, ODC
//    or ODP that still has children is refused (ON DELETE RESTRICT);
//  * the activity-log row is written inside the same transaction, so a
//    change and its audit record are committed together or not at all.
'use strict';

const { pool } = require('../db/pool.js');
const topologyService = require('./topologyService.js');
const { settleClientAlerts } = require('./notificationService.js');
const { haversineMeters, validPair, boundingBox } = require('../utils/geo.js');
const { SEES_ALL } = require('./popScope.js');

const { OLT_LOCK_SHARED_SQL } = topologyService;
const LOCK_TIMEOUT = '10s';     // waiting longer than this answers "try again" (55P03)

// A refusal decided by this module (not by a database error).
class FtthRefusal extends Error {
    constructor(status, code, message, details) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const num = (v) => (v === null || v === undefined ? null : Number(v));
const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);
const isoDate = (v) => {
    if (v == null) return null;
    if (v instanceof Date) {
        const p = (n) => String(n).padStart(2, '0');
        return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
    }
    return String(v).slice(0, 10);
};
const pct = (used, cap) => (cap ? Math.round((used / cap) * 100) : null);
const coordsOut = (r) => (validPair(num(r.latitude), num(r.longitude)) ? { latitude: num(r.latitude), longitude: num(r.longitude) } : { latitude: null, longitude: null });

/* ------------------------------------------------------------------ transaction */

// Runs fn(client, tx) in one transaction holding the shared OLT lock. Without
// an OLT (a box that belongs to none yet) there is nothing to lock.
// tx.audit(entry) writes an activity-log row in the same transaction.
// Returns { result, logged } (logged: the activity rows, for broadcasting).
async function withOltWrite(oltId, { oltExists }, fn) {
    const { client, release } = await topologyService.checkoutClient();   // r2 (DB-1)
    const logged = [];
    try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
        if (oltId != null) await client.query(OLT_LOCK_SHARED_SQL, [oltId]);
        if (oltId != null && !oltExists(oltId)) {
            throw new FtthRefusal(409, 'OLT_GONE', 'This OLT is no longer registered (it was deleted). Nothing was saved.');
        }
        const tx = { audit: async (entry) => { logged.push(await audit(client, entry)); } };
        const result = await fn(client, tx);
        await client.query('COMMIT');
        return { result, logged };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        release();
    }
}

// entry: { session, category, action, status, targetType, targetId, detail }
async function audit(db, { session, category = 'FTTH', action, status = 'SUCCESS', targetType, targetId, detail }) {
    const r = await db.query(
        `INSERT INTO activity_log (category, action, status, actor_id, actor_username, actor_role, target_type, target_id, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [category, action, status, session?.id ?? null, session?.username ?? null, session?.role ?? null,
            targetType ?? null, targetId == null ? null : String(targetId), detail ?? null]
    );
    return r.rows[0];
}

// A refused change is recorded too (status FAILED), outside the rolled-back
// transaction. Never throws.
async function auditRefusal(entry) {
    try { return await audit(pool, { ...entry, status: 'FAILED' }); }
    catch { return null; }
}

/* ------------------------------------------------------------------ helpers */

function updateSql(table, id, values, extra = '') {
    const cols = Object.keys(values);
    const sets = cols.map((c, i) => `${c} = $${i + 2}`);
    return {
        text: `UPDATE ${table} SET ${[...sets, 'updated_at = now()', ...(extra ? [extra] : [])].join(', ')} WHERE id = $1 RETURNING *`,
        values: [id, ...cols.map(c => values[c])],
    };
}

function insertSql(table, values) {
    const cols = Object.keys(values);
    return {
        text: `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        values: cols.map(c => values[c]),
    };
}

// What changed, for the activity log (old -> new, only changed columns).
function diff(before, after, cols) {
    const out = {};
    for (const c of cols) {
        const a = before?.[c] instanceof Date ? iso(before[c]) : before?.[c] ?? null;
        const b = after?.[c] instanceof Date ? iso(after[c]) : after?.[c] ?? null;
        if (String(a) !== String(b)) out[c] = { from: a, to: b };
    }
    return out;
}

// Which rows a list has: those of one OLT (withFree: also those without an OLT
// yet), or all of them (oltId null). `olts` is an expression, $1 the OLT.
const ofOlt = (olts, withFree) => `($1::text IS NULL OR $1 = ANY(${olts})${withFree ? ` OR ${olts} = '{}'` : ''})`;

const BOX_SQL = {
    odp: 'SELECT area_id, NULL AS olt_id FROM odps WHERE id = $1',
    odc: 'SELECT area_id, olt_id FROM ftth_odcs WHERE id = $1',
    otb: 'SELECT area_id, olt_id FROM ftth_otbs WHERE id = $1',
};
/** { seen, pop } of a box for this user (popScope.js); null: there is no such box. */
async function accessTo(db, kind, id, scope) {
    const r = (await db.query(BOX_SQL[kind], [id])).rows[0];
    return r ? { seen: scope.sees(r.area_id, r.olt_id), pop: scope.popOf(r.area_id, r.olt_id) } : null;
}

// Links go only to boxes the user may see, and not from one POP area (`pop`,
// that of the other end) to another.
async function checkVisible(db, kind, id, scope, field, pop = null) {
    const box = await accessTo(db, kind, id, scope);
    if (!box) throw new FtthRefusal(400, `${kind.toUpperCase()}_NOT_FOUND`, `The selected ${kind.toUpperCase()} does not exist.`, { field });
    if (!box.seen) throw new FtthRefusal(403, 'NO_ACCESS', `The selected ${kind.toUpperCase()} is outside your POP areas.`, { field });
    if (pop && box.pop && pop !== box.pop) {
        throw new FtthRefusal(409, 'OTHER_POP', `The selected ${kind.toUpperCase()} belongs to POP area “${box.pop}”, not to “${pop}”. Nothing was saved.`, { field });
    }
}

// After a box is saved: whoever saved it still sees it. Returns its POP area.
async function checkPlace(db, kind, id, scope) {
    const box = await accessTo(db, kind, id, scope);
    if (!box.seen) throw new FtthRefusal(400, 'AREA_NEEDED', 'Choose an area that belongs to your POP area. Nothing was saved.', { field: 'areaId' });
    return box.pop;
}

/* ------------------------------------------------------------------ OTB */

const OTB_SELECT = `SELECT t.*, a.name AS area_name, ftth_otb_olts(t.id) AS olts, (SELECT count(*) FROM ftth_odcs d WHERE d.otb_id = t.id) AS odc_count
           FROM ftth_otbs t LEFT JOIN olt_areas a ON a.id = t.area_id`;
const OTB_COLS = ['olt_id', 'area_id', 'code', 'name', 'otb_type', 'address', 'latitude', 'longitude', 'core_capacity', 'cores_used', 'status', 'description', 'notes'];

function otbOut(r) {
    return {
        id: r.id, oltId: r.olt_id, oltIds: r.olts ?? [], areaId: r.area_id, areaName: r.area_name ?? null,
        code: r.code, name: r.name, otbType: r.otb_type,
        address: r.address, ...coordsOut(r),
        coreCapacity: r.core_capacity, coresUsed: r.cores_used,
        coreUtilization: r.core_capacity && r.cores_used != null ? pct(r.cores_used, r.core_capacity) : null,
        status: r.status, description: r.description, notes: r.notes,
        odcCount: r.odc_count == null ? undefined : Number(r.odc_count),
        createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    };
}

async function listOtbs(oltId, { withFree = false, db = pool } = {}) {
    const r = await db.query(`${OTB_SELECT} WHERE ${ofOlt('ftth_otb_olts(t.id)', withFree)} ORDER BY t.code`, [oltId]);
    return r.rows.map(otbOut);
}

async function getOtb(id, db = pool) {
    const r = await db.query(`${OTB_SELECT} WHERE t.id = $1`, [id]);
    if (!r.rows[0]) return null;
    const odcs = await db.query(`SELECT id, code, name, status FROM ftth_odcs WHERE otb_id = $1 ORDER BY code`, [id]);
    return { ...otbOut(r.rows[0]), odcs: odcs.rows };
}

async function getOtbRow(id) {
    return (await pool.query(`SELECT * FROM ftth_otbs WHERE id = $1`, [id])).rows[0] ?? null;
}

async function createOtb(oltId, values, { oltExists, session, scope = SEES_ALL }) {
    return withOltWrite(oltId, { oltExists }, async (db, tx) => {
        const q = insertSql('ftth_otbs', { olt_id: oltId, ...values });
        const row = (await db.query(q.text, q.values)).rows[0];
        await checkPlace(db, 'otb', row.id, scope);
        await tx.audit({ session, action: 'CREATE_OTB', targetType: 'otb', targetId: row.id, detail: { oltId, code: row.code, name: row.name } });
        return getOtb(row.id, db);
    });
}

async function updateOtb(id, values, { oltExists, session, scope = SEES_ALL }) {
    const existing = await getOtbRow(id);
    if (!existing) throw new FtthRefusal(404, 'NOT_FOUND', 'OTB not found.');
    return withOltWrite(existing.olt_id, { oltExists }, async (db, tx) => {
        const before = (await db.query(`SELECT * FROM ftth_otbs WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!before) throw new FtthRefusal(404, 'NOT_FOUND', 'OTB not found.');
        if (!Object.keys(values).length) return getOtb(id, db);
        const q = updateSql('ftth_otbs', id, values);
        const after = (await db.query(q.text, q.values)).rows[0];
        await checkPlace(db, 'otb', id, scope);
        await tx.audit({ session, action: 'EDIT_OTB', targetType: 'otb', targetId: id, detail: { oltId: before.olt_id, code: after.code, changes: diff(before, after, OTB_COLS) } });
        return getOtb(id, db);
    });
}

async function deleteOtb(id, { oltExists, session }) {
    const existing = await getOtbRow(id);
    if (!existing) throw new FtthRefusal(404, 'NOT_FOUND', 'OTB not found.');
    return withOltWrite(existing.olt_id, { oltExists }, async (db, tx) => {
        const r = await db.query(`DELETE FROM ftth_otbs WHERE id = $1 RETURNING *`, [id]);
        if (!r.rows[0]) throw new FtthRefusal(404, 'NOT_FOUND', 'OTB not found.');
        await tx.audit({ session, action: 'DELETE_OTB', targetType: 'otb', targetId: id, detail: { oltId: existing.olt_id, code: existing.code, name: existing.name } });
        return existing;
    });
}

/* ------------------------------------------------------------------ ODC */

const ODC_COLS = ['olt_id', 'area_id', 'code', 'name', 'otb_id', 'address', 'latitude', 'longitude', 'capacity_ports', 'splitter_config', 'status', 'description', 'notes'];

// ODC figures: output ports (capacity_ports, E6) against the number of ODPs
// linked to it, and the port use of those ODPs (ftth_odp_used()).
const ODC_STATS_SQL = `
    (SELECT count(*) FROM odps o WHERE o.odc_id = d.id) AS odp_count,
    (SELECT count(*) FROM odps o WHERE o.odc_id = d.id AND o.splitter_ports IS NULL) AS odp_unknown,
    (SELECT COALESCE(sum(o.splitter_ports), 0) FROM odps o WHERE o.odc_id = d.id) AS odp_ports_total,
    (SELECT COALESCE(sum(ftth_odp_used(o.id)) FILTER (WHERE o.splitter_ports IS NOT NULL), 0) FROM odps o WHERE o.odc_id = d.id) AS odp_ports_used,
    (SELECT COALESCE(sum(ftth_odp_used(o.id)), 0) FROM odps o WHERE o.odc_id = d.id) AS odp_ports_used_all`;

function odcOut(r) {
    const odpCount = Number(r.odp_count ?? 0);
    const cap = r.capacity_ports;
    const portsTotal = Number(r.odp_ports_total ?? 0);
    const portsUsed = Number(r.odp_ports_used ?? 0);
    return {
        id: r.id, oltId: r.olt_id, oltIds: r.olts ?? [], areaId: r.area_id, areaName: r.area_name ?? null, otbId: r.otb_id, otbCode: r.otb_code ?? null, otbName: r.otb_name ?? null,
        code: r.code, name: r.name, address: r.address, ...coordsOut(r),
        capacityPorts: cap, splitterConfig: r.splitter_config,
        status: r.status, description: r.description, notes: r.notes,
        stats: {
            odpCount,
            outputsFree: cap == null ? null : Math.max(cap - odpCount, 0),
            outputUtilization: cap == null ? null : pct(odpCount, cap),
            odpPortsTotal: portsTotal,
            odpPortsUsed: portsUsed,
            odpPortsUsedAll: Number(r.odp_ports_used_all ?? 0),
            odpPortUtilization: portsTotal ? pct(portsUsed, portsTotal) : null,
            odpUnknownCapacity: Number(r.odp_unknown ?? 0),
        },
        createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    };
}

const ODC_SELECT = `SELECT d.*, t.code AS otb_code, t.name AS otb_name, a.name AS area_name, ftth_odc_olts(d.id) AS olts, ${ODC_STATS_SQL}
           FROM ftth_odcs d LEFT JOIN ftth_otbs t ON t.id = d.otb_id LEFT JOIN olt_areas a ON a.id = d.area_id`;

async function listOdcs(oltId, { withFree = false, db = pool } = {}) {
    const r = await db.query(`${ODC_SELECT} WHERE ${ofOlt('ftth_odc_olts(d.id)', withFree)} ORDER BY d.code`, [oltId]);
    return r.rows.map(odcOut);
}

async function getOdc(id, db = pool) {
    const r = await db.query(`${ODC_SELECT} WHERE d.id = $1`, [id]);
    if (!r.rows[0]) return null;
    const odps = await db.query(
        `SELECT o.id, o.name, o.splitter_ports, o.latitude, o.longitude, a.id AS area_id, a.name AS area_name, ftth_odp_used(o.id) AS used
           FROM odps o JOIN olt_areas a ON a.id = o.area_id WHERE o.odc_id = $1 ORDER BY a.name, o.name`, [id]);
    return {
        ...odcOut(r.rows[0]),
        odps: odps.rows.map(o => ({
            id: o.id, name: o.name, areaId: o.area_id, areaName: o.area_name, ...coordsOut(o),
            splitterPorts: o.splitter_ports, usedPorts: Number(o.used),
            freePorts: o.splitter_ports == null ? null : Math.max(o.splitter_ports - Number(o.used), 0),
        })),
    };
}

async function getOdcRow(id) {
    return (await pool.query(`SELECT * FROM ftth_odcs WHERE id = $1`, [id])).rows[0] ?? null;
}

async function createOdc(oltId, values, { oltExists, session, scope = SEES_ALL }) {
    return withOltWrite(oltId, { oltExists }, async (db, tx) => {
        if (values.otb_id != null) await checkVisible(db, 'otb', values.otb_id, scope, 'otbId');
        const q = insertSql('ftth_odcs', { olt_id: oltId, ...values });
        const row = (await db.query(q.text, q.values)).rows[0];
        const pop = await checkPlace(db, 'odc', row.id, scope);
        if (row.otb_id != null) await checkVisible(db, 'otb', row.otb_id, scope, 'otbId', pop);
        await tx.audit({ session, action: 'CREATE_ODC', targetType: 'odc', targetId: row.id, detail: { oltId, code: row.code, name: row.name, otbId: row.otb_id } });
        return getOdc(row.id, db);
    });
}

async function updateOdc(id, values, { oltExists, session, scope = SEES_ALL }) {
    const existing = await getOdcRow(id);
    if (!existing) throw new FtthRefusal(404, 'NOT_FOUND', 'ODC not found.');
    return withOltWrite(existing.olt_id, { oltExists }, async (db, tx) => {
        // Row lock: serialises with ODPs being linked to this ODC.
        const before = (await db.query(`SELECT * FROM ftth_odcs WHERE id = $1 FOR NO KEY UPDATE`, [id])).rows[0];
        if (!before) throw new FtthRefusal(404, 'NOT_FOUND', 'ODC not found.');
        if (values.otb_id != null && values.otb_id !== before.otb_id) await checkVisible(db, 'otb', values.otb_id, scope, 'otbId');
        if (has(values, 'capacity_ports') && values.capacity_ports != null) {
            const linked = Number((await db.query(`SELECT count(*) AS n FROM odps WHERE odc_id = $1`, [id])).rows[0].n);
            if (linked > values.capacity_ports) {
                throw new FtthRefusal(409, 'ODC_CAPACITY_BELOW_USED',
                    `Can't set ${before.code} to ${values.capacity_ports} output ports: ${linked} ODPs are linked to it. Unlink some ODPs first. Nothing was changed.`,
                    { odcId: id, linkedOdps: linked, requested: values.capacity_ports });
            }
        }
        if (!Object.keys(values).length) return getOdc(id, db);
        const q = updateSql('ftth_odcs', id, values);
        const after = (await db.query(q.text, q.values)).rows[0];
        const pop = await checkPlace(db, 'odc', id, scope);
        if (after.otb_id != null && (after.otb_id !== before.otb_id || pop !== scope.popOf(before.area_id, before.olt_id))) await checkVisible(db, 'otb', after.otb_id, scope, 'otbId', pop);
        await tx.audit({ session, action: 'EDIT_ODC', targetType: 'odc', targetId: id, detail: { oltId: before.olt_id, code: after.code, changes: diff(before, after, ODC_COLS) } });
        return getOdc(id, db);
    });
}

async function deleteOdc(id, { oltExists, session }) {
    const existing = await getOdcRow(id);
    if (!existing) throw new FtthRefusal(404, 'NOT_FOUND', 'ODC not found.');
    return withOltWrite(existing.olt_id, { oltExists }, async (db, tx) => {
        const r = await db.query(`DELETE FROM ftth_odcs WHERE id = $1 RETURNING *`, [id]);
        if (!r.rows[0]) throw new FtthRefusal(404, 'NOT_FOUND', 'ODC not found.');
        await tx.audit({ session, action: 'DELETE_ODC', targetType: 'odc', targetId: id, detail: { oltId: existing.olt_id, code: existing.code, name: existing.name } });
        return existing;
    });
}

// Link (or unlink with odcId null) an ODP to an ODC, inside the caller's
// transaction. The ODC row is locked so two ODPs cannot take its last
// output port at the same time.
async function checkOdcForOdp(db, { odcId, odpId = null, scope = SEES_ALL, pop = null }) {
    if (odcId == null) return null;
    const odc = (await db.query(`SELECT id, olt_id, code, name, capacity_ports FROM ftth_odcs WHERE id = $1 FOR NO KEY UPDATE`, [odcId])).rows[0];
    if (!odc) throw new FtthRefusal(400, 'ODC_NOT_FOUND', 'The selected ODC does not exist.', { field: 'odcId' });
    await checkVisible(db, 'odc', odcId, scope, 'odcId', pop);
    if (odc.capacity_ports != null) {
        const others = Number((await db.query(`SELECT count(*) AS n FROM odps WHERE odc_id = $1 AND id IS DISTINCT FROM $2`, [odcId, odpId])).rows[0].n);
        if (others >= odc.capacity_ports) {
            throw new FtthRefusal(409, 'ODC_FULL',
                `ODC ${odc.code} has no free output port (${others} of ${odc.capacity_ports} used by ODPs). Unlink an ODP from it, or choose another ODC. Nothing was changed.`,
                { odcId: odc.id, odcCode: odc.code, linkedOdps: others, capacityPorts: odc.capacity_ports });
        }
    }
    return odc;
}

// Topology ODP create/update with an ODC link (POST/PATCH /api/topology).
async function createOdpWithOdc(oltId, odpValues, { oltExists, scope = SEES_ALL }) {
    return withOltWrite(oltId, { oltExists }, async (db) => {
        await checkOdcForOdp(db, { odcId: odpValues.odcId, scope, pop: scope.popOf(Number(odpValues.areaId)) });
        return topologyService.createOdp(odpValues, db);
    });
}

async function updateOdpWithOdc(oltId, odpId, updates, { oltExists, scope = SEES_ALL }) {
    return withOltWrite(oltId, { oltExists }, async (db) => {
        await db.query(`SELECT id FROM odps WHERE id = $1 FOR NO KEY UPDATE`, [odpId]);
        const before = (await db.query(`SELECT odc_id, area_id FROM odps WHERE id = $1`, [odpId])).rows[0];
        if (updates.odcId !== before?.odc_id) await checkOdcForOdp(db, { odcId: updates.odcId, odpId, scope, pop: scope.popOf(before?.area_id) });
        return topologyService.updateOdp(odpId, updates, db);
    });
}

/* ------------------------------------------------------------------ customers */

const CUSTOMER_COLS = ['customer_code', 'name', 'phone', 'address', 'latitude', 'longitude', 'service_package', 'odp_id', 'odp_port',
    'onu_index', 'installation_status', 'service_status', 'installed_on', 'technician_notes', 'phone2', 'email', 'service_plan_id', 'due_on', 'last_paid_on', 'billing_notes', 'pppoe_login'];

const DATE_COLS = ['installed_on', 'due_on', 'last_paid_on'];

const CUSTOMER_SELECT = `
    SELECT c.*, d.name AS odp_name, d.splitter_ports AS odp_splitter_ports,
           u.odp_id AS onu_odp_id, ud.name AS onu_odp_name, (u.id IS NOT NULL) AS onu_registered,
           COALESCE(a.name, ua.name) AS area_name, u.pppoe_username, u.pppoe_router_id,
           p.name AS plan_name, p.price AS plan_price, p.download_mbps, p.upload_mbps
      FROM ftth_customers c
      LEFT JOIN odps d  ON d.id = c.odp_id
      LEFT JOIN onus u  ON u.olt_id = c.olt_id AND u.onu_index = c.onu_index
      LEFT JOIN odps ud ON ud.id = u.odp_id
      LEFT JOIN olt_areas a  ON a.id = d.area_id
      LEFT JOIN olt_areas ua ON ua.id = ud.area_id
      LEFT JOIN service_plans p ON p.id = c.service_plan_id`;

function customerOut(r) {
    return {
        id: r.id, oltId: r.olt_id, customerCode: r.customer_code, name: r.name, phone: r.phone, address: r.address,
        ...coordsOut(r), servicePackage: r.service_package,
        odpId: r.odp_id, odpName: r.odp_name ?? null, odpSplitterPorts: r.odp_splitter_ports ?? null, odpPort: r.odp_port,
        onuIndex: r.onu_index, onuOdpId: r.onu_odp_id ?? null, onuOdpName: r.onu_odp_name ?? null,
        onuSerialSnapshot: r.onu_serial_snapshot, onuBoundAt: iso(r.onu_bound_at),
        installationStatus: r.installation_status, serviceStatus: r.service_status,
        installedOn: isoDate(r.installed_on), technicianNotes: r.technician_notes,
        phone2: r.phone2, email: r.email, areaName: r.area_name ?? null,
        servicePlanId: r.service_plan_id, dueOn: isoDate(r.due_on), lastPaidOn: isoDate(r.last_paid_on), billingNotes: r.billing_notes,
        pppoeLogin: r.pppoe_login, pppoePasswordSet: !!r.pppoe_secret,
        createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    };
}

// Light list for the map and the sidebar (no phone, address or notes).
async function listCustomers(oltIds, db = pool) {
    const r = await db.query(`${CUSTOMER_SELECT} WHERE c.olt_id = ANY($1::text[]) ORDER BY c.customer_code`, [oltIds]);
    return r.rows.map(row => {
        const c = customerOut(row);
        return {
            id: c.id, oltId: c.oltId, customerCode: c.customerCode, name: c.name, latitude: c.latitude, longitude: c.longitude,
            servicePackage: c.servicePackage, odpId: c.odpId, odpName: c.odpName, odpPort: c.odpPort,
            onuIndex: c.onuIndex, installationStatus: c.installationStatus, serviceStatus: c.serviceStatus,
        };
    });
}

async function getCustomer(id, db = pool) {
    const r = await db.query(`${CUSTOMER_SELECT} WHERE c.id = $1`, [id]);
    return r.rows[0] ? customerOut(r.rows[0]) : null;
}

async function getCustomerRow(id) {
    return (await pool.query(`SELECT * FROM ftth_customers WHERE id = $1`, [id])).rows[0] ?? null;
}

async function checkCustomerRefs(db, oltId, next, scope = SEES_ALL) {
    if (next.service_plan_id != null) {
        const plan = (await db.query('SELECT active FROM service_plans WHERE id = $1', [next.service_plan_id])).rows[0];
        if (!plan) throw new FtthRefusal(400, 'PLAN_NOT_FOUND', 'This service plan no longer exists.', { field: 'servicePlanId' });
        if (!plan.active) throw new FtthRefusal(400, 'PLAN_NOT_OFFERED', 'This service plan is not offered any more.', { field: 'servicePlanId' });
    }
    // Any ODP will do: the client makes it an ODP of this OLT.
    if (next.odp_id != null) await checkVisible(db, 'odp', next.odp_id, scope, 'odpId', scope.oltPop(oltId));
    if (next.onu_index != null) {
        const u = (await db.query(`SELECT 1 FROM onus WHERE olt_id = $1 AND onu_index = $2`, [oltId, next.onu_index])).rows[0];
        if (!u) throw new FtthRefusal(400, 'ONU_NOT_FOUND', `ONU ${next.onu_index} is not in the ONU list of this OLT. Choose an ONU from the list.`, { field: 'onuIndex' });
    }
}

// The context a database refusal is explained with (see ftthConflicts.js).
async function refusalContext(oltId, before, next) {
    const ctx = { oltId, odpId: next.odp_id ?? null, onuIndex: next.onu_index ?? null, port: next.odp_port ?? null, customerCode: next.customer_code };
    const onuOdp = async (idx) => (idx == null ? null
        : (await pool.query(`SELECT odp_id FROM onus WHERE olt_id = $1 AND onu_index = $2`, [oltId, idx]).catch(() => ({ rows: [] }))).rows[0]?.odp_id ?? null);
    if (before?.onu_index != null && next.onu_index == null) {
        ctx.op = 'unbind';
        ctx.odpId = (await onuOdp(before.onu_index)) ?? before.odp_id;
    } else {
        ctx.op = 'customer';
        ctx.onuOdpId = await onuOdp(next.onu_index);
        if (ctx.odpId == null) ctx.odpId = ctx.onuOdpId;
    }
    return ctx;
}

// C00001, C00002, … after the highest one in use. The lock keeps two new
// clients from getting the same code.
async function nextCustomerCode(db) {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('nms-customer-code'))`);
    const { rows } = await db.query(`SELECT COALESCE(max(substr(customer_code, 2)::int), 0) + 1 AS n FROM ftth_customers WHERE customer_code ~ '^C[0-9]{5,8}$'`);
    return `C${String(rows[0].n).padStart(5, '0')}`;
}

async function createCustomer(oltId, values, { oltExists, session, scope, serialFor = () => null }) {
    try {
        return await withOltWrite(oltId, { oltExists }, async (db, tx) => {
            await checkCustomerRefs(db, oltId, values, scope);
            const row = { olt_id: oltId, ...values };
            if (row.customer_code == null) row.customer_code = await nextCustomerCode(db);
            if (values.onu_index != null) {
                row.onu_serial_snapshot = serialFor(oltId, values.onu_index) ?? null;
                row.onu_bound_at = new Date();
            }
            const q = insertSql('ftth_customers', row);
            const created = (await db.query(q.text, q.values)).rows[0];
            await tx.audit({
                session, action: 'CREATE_CUSTOMER', targetType: 'customer', targetId: created.id,
                detail: { oltId, code: created.customer_code, name: created.name, odpId: created.odp_id, odpPort: created.odp_port, onuIndex: created.onu_index },
            });
            return getCustomer(created.id, db);
        });
    } catch (err) {
        if (!(err instanceof FtthRefusal) && !err.ftthCtx) err.ftthCtx = await refusalContext(oltId, null, values);
        throw err;
    }
}

async function updateCustomer(id, values, { oltExists, session, scope, serialFor = () => null }) {
    const existing = await getCustomerRow(id);
    if (!existing) throw new FtthRefusal(404, 'NOT_FOUND', 'Customer not found.');
    let next = { ...existing, ...values };
    try {
        const done = await withOltWrite(existing.olt_id, { oltExists }, async (db, tx) => {
            const before = (await db.query(`SELECT * FROM ftth_customers WHERE id = $1 FOR UPDATE`, [id])).rows[0];
            if (!before) throw new FtthRefusal(404, 'NOT_FOUND', 'Customer not found.');
            for (const k of DATE_COLS) before[k] = isoDate(before[k]);      // compare dates as YYYY-MM-DD
            const change = { ...values };
            // A port number belongs to one ODP: a new ODP without a new port
            // (or no ODP at all) clears the port.
            const odpChanged = has(change, 'odp_id') && String(change.odp_id) !== String(before.odp_id);
            if (odpChanged && !has(change, 'odp_port')) change.odp_port = null;
            next = { ...before, ...change };
            if (next.odp_id == null && next.odp_port != null) {
                if (has(values, 'odp_port')) throw new FtthRefusal(400, 'INVALID', 'Choose an ODP before choosing a port.', { field: 'odpId' });
                change.odp_port = null;
                next.odp_port = null;
            }
            await checkCustomerRefs(db, before.olt_id, {
                odp_id: odpChanged ? change.odp_id : null,
                onu_index: has(change, 'onu_index') && change.onu_index !== before.onu_index ? change.onu_index : null,
                service_plan_id: has(change, 'service_plan_id') && change.service_plan_id !== before.service_plan_id ? change.service_plan_id : null,
            }, scope);
            // Binding a (different) ONU records its serial and time. Clearing
            // the binding keeps the last snapshot (history of the site).
            if (has(change, 'onu_index') && change.onu_index != null && change.onu_index !== before.onu_index) {
                change.onu_serial_snapshot = serialFor(before.olt_id, change.onu_index) ?? null;
                change.onu_bound_at = new Date();
            }
            for (const k of Object.keys(change)) {
                if (String(change[k] ?? '') === String(before[k] ?? '') && !(change[k] instanceof Date)) delete change[k];
            }
            if (!Object.keys(change).length) return getCustomer(id, db);
            const q = updateSql('ftth_customers', id, change);
            const after = (await db.query(q.text, q.values)).rows[0];
            for (const k of DATE_COLS) after[k] = isoDate(after[k]);        // same form as `before`
            const action = has(change, 'onu_index')
                ? (after.onu_index == null ? 'UNBIND_CUSTOMER_ONU' : 'BIND_CUSTOMER_ONU')
                : 'EDIT_CUSTOMER';
            await tx.audit({
                session, action, targetType: 'customer', targetId: id,
                detail: { oltId: before.olt_id, code: after.customer_code, changes: { ...diff(before, after, CUSTOMER_COLS), ...(has(change, 'pppoe_secret') ? { pppoePassword: 'changed' } : {}) }, onuSerialSnapshot: after.onu_serial_snapshot },
            });
            return getCustomer(id, db);
        });
        if (has(values, 'onu_index') || has(values, 'service_status')) await settleClientAlerts();
        return done;
    } catch (err) {
        if (!(err instanceof FtthRefusal) && !err.ftthCtx) err.ftthCtx = await refusalContext(existing.olt_id, existing, next);
        throw err;
    }
}

async function deleteCustomer(id, { oltExists, session }) {
    const existing = await getCustomerRow(id);
    if (!existing) throw new FtthRefusal(404, 'NOT_FOUND', 'Customer not found.');
    const done = await withOltWrite(existing.olt_id, { oltExists }, async (db, tx) => {
        const r = await db.query(`DELETE FROM ftth_customers WHERE id = $1 RETURNING *`, [id]);
        if (!r.rows[0]) throw new FtthRefusal(404, 'NOT_FOUND', 'Customer not found.');
        const c = r.rows[0];
        await tx.audit({
            session, action: 'DELETE_CUSTOMER', targetType: 'customer', targetId: id,
            detail: { oltId: c.olt_id, code: c.customer_code, name: c.name, odpId: c.odp_id, odpPort: c.odp_port, onuIndex: c.onu_index, onuSerialSnapshot: c.onu_serial_snapshot },
        });
        return c;
    });
    await settleClientAlerts();
    return done;
}

/* ------------------------------------------------------------------ ODP ports, ONU options */

// One ODP's port picture for the customer form. used/free come from
// ftth_odp_used(); port numbers held by customers are listed so the form can
// offer free numbers. ONUs without a customer take a slot but no number.
async function getOdpPorts(odpId, db = pool) {
    const r = await db.query(
        `SELECT o.id, o.name, o.splitter_ports, ftth_odp_olts(o.id) AS olts, o.area_id, a.name AS area_name, o.odc_id, o.parent_odp_id, o.feed_port, ftth_odp_used(o.id) AS used, ftth_odp_taken(o.id) AS taken,
                (SELECT count(*) FROM onus u WHERE u.odp_id = o.id
                    AND NOT EXISTS (SELECT 1 FROM ftth_customers c WHERE c.olt_id = u.olt_id AND c.onu_index = u.onu_index AND c.odp_id = o.id)) AS onus_without_customer
           FROM odps o JOIN olt_areas a ON a.id = o.area_id WHERE o.id = $1`, [odpId]);
    const o = r.rows[0];
    if (!o) return null;
    const c = await db.query(
        `SELECT id, customer_code, name, odp_port, onu_index FROM ftth_customers WHERE odp_id = $1 ORDER BY odp_port NULLS LAST, customer_code`, [odpId]);
    const behind = await db.query('SELECT id, name, feed_port FROM odps WHERE parent_odp_id = $1 ORDER BY feed_port NULLS LAST, name', [odpId]);
    const used = Number(o.used);
    return {
        odp: { id: o.id, name: o.name, areaName: o.area_name, areaId: o.area_id, oltIds: o.olts, odcId: o.odc_id, splitterPorts: o.splitter_ports },
        usedPorts: used,
        freePorts: o.splitter_ports == null ? null : Math.max(o.splitter_ports - used, 0),
        capacity: o.splitter_ports == null ? 'unknown' : used >= o.splitter_ports ? 'full' : 'available',
        onusWithoutCustomer: Number(o.onus_without_customer),
        customers: c.rows.map(x => ({ id: x.id, code: x.customer_code, name: x.name, port: x.odp_port, onuIndex: x.onu_index })),
        odps: behind.rows.map(x => ({ id: x.id, name: x.name, port: x.feed_port })),      // behind it, on its splitter
        takenPorts: o.taken,
    };
}

// ONU registry rows of one OLT with their Topology ODP and bound customer.
async function listOnuOptions(oltId, db = pool) {
    const r = await db.query(
        `SELECT u.onu_index, u.odp_id, d.name AS odp_name, c.id AS customer_id, c.customer_code
           FROM onus u
           LEFT JOIN odps d ON d.id = u.odp_id
           LEFT JOIN ftth_customers c ON c.olt_id = u.olt_id AND c.onu_index = u.onu_index
          WHERE u.olt_id = $1 ORDER BY u.onu_index`, [oltId]);
    return r.rows.map(x => ({ onuIndex: x.onu_index, odpId: x.odp_id, odpName: x.odp_name, customerId: x.customer_id, customerCode: x.customer_code }));
}

/* ------------------------------------------------------------------ nearest ODP */

// ODPs of one OLT, and those without an OLT yet, within `radius` metres of a point, nearest first.
// Distance is the straight-line (Haversine) distance between two points on
// the map: it says nothing about cable routes. Nothing is linked here; the
// operator chooses. A full ODP is listed but never offered as available.
async function nearestOdps(oltId, { lat, lng, radius, customerId = null, scope = SEES_ALL }, db = pool) {
    const box = boundingBox({ lat, lng }, radius);
    const r = await db.query(
        `SELECT o.id, o.name, o.latitude, o.longitude, o.splitter_ports, a.id AS area_id, a.name AS area_name,
                o.odc_id, dc.code AS odc_code, dc.name AS odc_name, ftth_odp_used(o.id) AS used,
                ftth_odp_taken(o.id) AS taken
           FROM odps o
           JOIN olt_areas a ON a.id = o.area_id
           LEFT JOIN ftth_odcs dc ON dc.id = o.odc_id
          WHERE ${ofOlt('ftth_odp_olts(o.id)', true)}
            AND o.latitude BETWEEN $2 AND $3 AND o.longitude BETWEEN $4 AND $5`,
        [oltId, box.minLat, box.maxLat, box.minLng, box.maxLng]);
    const current = customerId == null ? null
        : (await db.query(`SELECT odp_id, odp_port FROM ftth_customers WHERE id = $1 AND olt_id = $2`, [customerId, oltId])).rows[0] ?? null;
    const pop = scope.oltPop(oltId);
    return rankCandidates(r.rows.filter(o => scope.sees(o.area_id) && !(pop && scope.popOf(o.area_id) && scope.popOf(o.area_id) !== pop)), { lat, lng, radius, current });
}

// Pure part of the search (tested on its own).
function rankCandidates(rows, { lat, lng, radius, current = null }) {
    const candidates = [];
    for (const o of rows) {
        const pos = { lat: num(o.latitude), lng: num(o.longitude) };
        if (!validPair(pos.lat, pos.lng)) continue;
        const distance = haversineMeters({ lat, lng }, pos);
        if (distance > radius) continue;
        const used = Number(o.used);
        const size = o.splitter_ports == null ? null : Number(o.splitter_ports);
        const isCurrent = current != null && current.odp_id === o.id;
        const capacity = size == null ? 'unknown' : used >= size ? 'full' : 'available';
        const taken = (o.taken || []).map(Number);
        candidates.push({
            id: o.id, name: o.name, areaId: o.area_id, areaName: o.area_name,
            latitude: pos.lat, longitude: pos.lng,
            distanceMeters: Math.round(distance * 10) / 10,
            splitterPorts: size, usedPorts: used, freePorts: size == null ? null : Math.max(size - used, 0),
            capacity,
            // The customer's own ODP stays selectable even when full: keeping
            // it adds no usage.
            selectable: capacity !== 'full' || isCurrent,
            current: isCurrent,
            takenPorts: taken,
            freePortNumbers: size == null || (capacity === 'full' && !isCurrent) ? []
                : Array.from({ length: size }, (_, i) => i + 1).filter(p => !taken.includes(p) || (isCurrent && current.odp_port === p)),
            odc: o.odc_id ? { id: o.odc_id, code: o.odc_code, name: o.odc_name } : null,
        });
    }
    candidates.sort((a, b) => a.distanceMeters - b.distanceMeters || a.name.localeCompare(b.name));
    return {
        center: { lat, lng },
        radius,
        distanceKind: 'straight-line',
        candidates,
        counts: {
            total: candidates.length,
            available: candidates.filter(c => c.capacity === 'available').length,
            full: candidates.filter(c => c.capacity === 'full').length,
            unknown: candidates.filter(c => c.capacity === 'unknown').length,
        },
    };
}

/* ------------------------------------------------------------------ map */

// OTBs and ODCs for the map, of one OLT or of all (read-only).
async function listForMap(oltId) {
    const [otbs, odcs] = await Promise.all([listOtbs(oltId, { withFree: true }), listOdcs(oltId, { withFree: true })]);
    return { otbs, odcs };
}

// Lists used in a 409 answer when a delete is refused.
async function listOdcsOfOtb(otbId, limit = 20) {
    const r = await pool.query(`SELECT id, code, name, count(*) OVER () AS total FROM ftth_odcs WHERE otb_id = $1 ORDER BY code LIMIT $2`, [otbId, limit]);
    return { total: Number(r.rows[0]?.total ?? 0), odcs: r.rows.map(x => ({ id: x.id, code: x.code, name: x.name })) };
}

async function listOdpsOfOdc(odcId, limit = 20) {
    const r = await pool.query(
        `SELECT o.id, o.name, a.name AS area_name, count(*) OVER () AS total
           FROM odps o JOIN olt_areas a ON a.id = o.area_id WHERE o.odc_id = $1 ORDER BY a.name, o.name LIMIT $2`, [odcId, limit]);
    return { total: Number(r.rows[0]?.total ?? 0), odps: r.rows.map(x => ({ id: x.id, name: x.name, areaName: x.area_name })) };
}

module.exports = {
    checkVisible, accessTo,
    FtthRefusal, withOltWrite, audit, auditRefusal, insertSql, updateSql, diff, ofOlt,
    listOtbs, getOtb, getOtbRow, createOtb, updateOtb, deleteOtb,
    listOdcs, getOdc, getOdcRow, createOdc, updateOdc, deleteOdc,
    checkOdcForOdp, createOdpWithOdc, updateOdpWithOdc,
    CUSTOMER_SELECT, customerOut, nextCustomerCode, listCustomers, getCustomer, getCustomerRow, createCustomer, updateCustomer, deleteCustomer,
    getOdpPorts, listOnuOptions, nearestOdps, rankCandidates, listForMap,
    listOdcsOfOtb, listOdpsOfOdc,
};
