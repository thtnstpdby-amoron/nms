// Clients: the people behind the devices. One record (ftth_customers) holds the
// contact data, the plan, the due date and the place in the network; the state
// of the device comes from the last poll in memory. No device is asked here.
'use strict';

const { pool } = require('../db/pool.js');
const assets = require('./ftthAssetService.js');
const { settleClientAlerts } = require('./notificationService.js');
const removedOnus = require('../olt/removedOnus.js');
const { buildLiveSnapshot, deviceState } = require('./ftthLiveStatus.js');
const { currency } = require('./servicePlanService.js');
const { scopeFor } = require('./popScope.js');
const { hasOltAccess, hasRouterAccess, canManageBilling, canEditCustomers, canEditNetwork, isSuperAdmin, inScope } = require('../utils/roles.js');

const num = (v) => (v == null ? null : Number(v));

function createCustomerService({ oltStore, deviceStore, getOltConnection }) {
    const oltsOf = (session) => oltStore.getOlts().filter(o => inScope(session, o));
    const oltExists = (id) => !!oltStore.findOlt(id);

    /** onuIndex -> state of the device, for one OLT. */
    function devicesOf(oltId) {
        const snap = buildLiveSnapshot(getOltConnection(oltId));
        return new Map(snap.onus.map(o => [o.index, {
            state: deviceState(o, snap.link.fresh), rxPowerDbm: snap.link.fresh ? o.rxPowerDbm : null,
            since: o.lastOffline, name: o.name, serial: o.serial, pon: o.ponLabel
        }]));
    }

    // What this user may know about a client. Technicians and administrators do
    // not work with OLTs and routers, so they do not get those names either.
    function toClient(row, session, device) {
        const c = assets.customerOut(row);
        const out = {
            id: c.id, code: c.customerCode, name: c.name, phone: c.phone, phone2: c.phone2, email: c.email, address: c.address,
            latitude: c.latitude, longitude: c.longitude,
            area: c.areaName, odpId: c.odpId ?? c.onuOdpId, odp: c.odpName ?? c.onuOdpName, odpPort: c.odpPort,
            installationStatus: c.installationStatus, serviceStatus: c.serviceStatus, installedOn: c.installedOn,
            plan: row.service_plan_id == null ? null : {
                id: row.service_plan_id, name: row.plan_name, price: Number(row.plan_price), currency: currency(),
                downloadMbps: num(row.download_mbps), uploadMbps: num(row.upload_mbps)
            },
            dueOn: c.dueOn, lastPaidOn: c.lastPaidOn, pppoeUsername: row.pppoe_username ?? null, notes: c.technicianNotes,
            device: c.onuIndex == null ? { state: 'none' } : {
                state: device?.state ?? 'unknown', rxPowerDbm: device?.rxPowerDbm ?? null,
                since: ['los', 'offline', 'power'].includes(device?.state) ? device.since : null
            }
        };
        if (canManageBilling(session.role)) out.billingNotes = c.billingNotes;
        if (isSuperAdmin(session.role)) Object.assign(out, { pppoeLogin: c.pppoeLogin, pppoePasswordSet: c.pppoePasswordSet });
        if (hasOltAccess(session.role)) {
            out.network = { oltId: c.oltId, oltName: oltStore.findOlt(c.oltId)?.name ?? null, onuIndex: c.onuIndex, pon: device?.pon ?? null };
        }
        if (hasRouterAccess(session.role) && row.pppoe_router_id) out.router = deviceStore.findRouter(row.pppoe_router_id)?.name ?? null;
        return out;
    }

    async function list(session) {
        const ids = oltsOf(session).map(o => o.id);
        const { rows } = await pool.query(`${assets.CUSTOMER_SELECT} WHERE c.olt_id = ANY($1::text[]) ORDER BY lower(c.name), c.id`, [ids]);
        const devices = new Map(ids.map(id => [id, devicesOf(id)]));
        return rows.map(r => toClient(r, session, devices.get(r.olt_id)?.get(String(r.onu_index))));
    }

    /** `anyArea`: for somebody who works on a job of this client. */
    async function find(id, session, { anyArea = false } = {}) {
        const { rows } = await pool.query(`${assets.CUSTOMER_SELECT} WHERE c.id = $1`, [id]);
        const row = rows[0];
        const olt = row && oltStore.findOlt(row.olt_id);
        return olt && (anyArea || inScope(session, olt)) ? row : null;
    }

    async function detail(id, session, options) {
        const row = await find(id, session, options);
        if (!row) return null;
        const client = toClient(row, session, devicesOf(row.olt_id).get(String(row.onu_index)));
        const live = row.onu_index == null ? null : (getOltConnection(row.olt_id)?.onus ?? []).find(o => String(o.index) === String(row.onu_index));
        if (live && client.device.state !== 'unknown') {
            Object.assign(client.device, {
                txPowerDbm: num(live.txPowerDbm), temperatureC: num(live.temperatureC), voltageV: num(live.voltageV), biasCurrentMa: num(live.biasCurrentMa),
                distanceMeters: num(live.distanceMeters)
            });
        }
        if (live) {
            Object.assign(client.device, {
                name: live.name ?? null, serial: live.displaySerial ?? live.serial ?? null, model: live.model ?? null,
                lastOnline: live.lastOnline ?? null, lastOffline: live.lastOffline ?? null, lastOfflineReason: live.lastOfflineReason ?? null
            });
        }
        // The way to the client, for whoever has to find it.
        const { rows: way } = await pool.query(
            `SELECT d.id AS odp_id, d.name AS odp, d.latitude, d.longitude, up.name AS through, dc.code AS odc_code, dc.name AS odc, t.code AS otb_code, t.name AS otb
               FROM odps d LEFT JOIN odps up ON up.id = d.parent_odp_id LEFT JOIN ftth_odcs dc ON dc.id = ftth_odp_odc(d.id) LEFT JOIN ftth_otbs t ON t.id = dc.otb_id WHERE d.id = $1`, [client.odpId]);
        const w = way[0];
        client.way = w ? {
            odp: w.odp, throughOdp: w.through, odpLatitude: num(w.latitude), odpLongitude: num(w.longitude),
            odc: w.odc ? `${w.odc_code} ${w.odc}` : null, otb: w.otb ? `${w.otb_code} ${w.otb}` : null
        } : null;
        const cable = (await pool.query(`SELECT id, length_m FROM ftth_cables WHERE to_kind = 'customer' AND to_id = $1`, [id])).rows[0];
        client.dropCore = cable ? { cableId: cable.id, lengthM: cable.length_m } : null;
        client.photos = await photos(id);
        client.can = await rights(row, session);
        return client;
    }

    /**
     * What this user may do at this client: choose the ODP and port, draw the
     * drop core, add pictures of the house. A technician only in an own open job.
     */
    async function rights(row, session) {
        const mine = inScope(session, oltStore.findOlt(row.olt_id));
        const working = (await pool.query(
            `SELECT 1 FROM jobs j JOIN job_members m ON m.job_id = j.id WHERE j.customer_id = $1 AND m.user_id = $2 AND j.status IN ('assigned', 'in_progress') LIMIT 1`, [row.id, session.id])).rows.length > 0;
        const edits = mine && canEditCustomers(session.role);
        return { place: edits || working, route: working || (mine && canEditNetwork(session.role)), photos: edits || working };
    }
    /** The client with the rights of this user, or null. */
    async function open(id, session) {
        const row = await find(id, session, { anyArea: true });
        if (!row) return null;
        const can = await rights(row, session);
        return can.place || can.route || inScope(session, oltStore.findOlt(row.olt_id)) ? { row, can, scope: await scopeFor(session, oltStore, { extraPops: can.place ? [oltStore.findOlt(row.olt_id).area] : [] }) } : null;
    }

    const MAX_PHOTOS = 3;
    async function photos(id) {
        const { rows } = await pool.query('SELECT id, size, uploaded_by, uploaded_name, created_at FROM customer_files WHERE customer_id = $1 ORDER BY id', [id]);
        return rows.map(r => ({ id: r.id, size: r.size, uploadedBy: r.uploaded_by, uploader: r.uploaded_name, createdAt: r.created_at }));
    }
    /** false when the client has the most pictures already. */
    async function addPhoto(id, user, { mime, data }) {
        const { result } = await assets.withOltWrite(null, { oltExists }, async (db) => {
            await db.query('SELECT 1 FROM ftth_customers WHERE id = $1 FOR UPDATE', [id]);
            return (await db.query(
                `INSERT INTO customer_files (customer_id, mime, size, data, uploaded_by, uploaded_name)
                 SELECT $1, $2, $3, $4, $5, $6 WHERE (SELECT count(*) FROM customer_files WHERE customer_id = $1) < $7`, [id, mime, data.length, data, user.id, user.username, MAX_PHOTOS])).rowCount > 0;
        });
        return result;
    }
    const photo = async (id, fileId) => (await pool.query('SELECT mime, data FROM customer_files WHERE id = $2 AND customer_id = $1', [id, fileId])).rows[0] ?? null;
    const deletePhoto = async (id, fileId) => (await pool.query('DELETE FROM customer_files WHERE id = $2 AND customer_id = $1', [id, fileId])).rowCount > 0;

    /** Devices that no client record points at. */
    async function devicesWithoutClient(session) {
        const olts = oltsOf(session);
        const { rows } = await pool.query('SELECT olt_id, onu_index FROM ftth_customers WHERE onu_index IS NOT NULL AND olt_id = ANY($1::text[])', [olts.map(o => o.id)]);
        const taken = new Set(rows.map(r => `${r.olt_id}|${r.onu_index}`));
        return olts.flatMap(olt => (removedOnus.filter(olt.id, getOltConnection(olt.id)?.onus) ?? [])
            .filter(o => !taken.has(`${olt.id}|${o.index}`))
            .map(o => ({ oltId: olt.id, index: String(o.index), name: o.name || null, serial: o.displaySerial ?? o.serial ?? null })));
    }

    /** One client for every device that has none yet. Returns how many. */
    async function createFromDevices(session) {
        const byOlt = Map.groupBy(await devicesWithoutClient(session), d => d.oltId);
        let created = 0;
        for (const [oltId, devices] of byOlt) {
            const { result } = await assets.withOltWrite(oltId, { oltExists }, async (db, tx) => {
                const columns = [devices.map(d => d.index), devices.map(d => (d.name || d.serial || d.index).trim().slice(0, 128) || d.index), devices.map(d => d.serial?.slice(0, 64) ?? null)];
                await db.query('INSERT INTO onus (olt_id, onu_index) SELECT $1, unnest($2::text[]) ON CONFLICT (olt_id, onu_index) DO NOTHING', [oltId, columns[0]]);
                const first = Number((await assets.nextCustomerCode(db)).slice(1));
                const { rows } = await db.query(
                    `INSERT INTO ftth_customers (olt_id, customer_code, name, onu_index, onu_serial_snapshot, onu_bound_at, odp_id, service_plan_id, installation_status, service_status)
                     SELECT $1, 'C' || lpad(($5::int + x.n - 1)::text, 5, '0'), x.name, x.onu_index, x.serial, now(), o.odp_id, o.service_plan_id, 'active', 'active'
                       FROM unnest($2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS x (onu_index, name, serial, n)
                       JOIN onus o ON o.olt_id = $1 AND o.onu_index = x.onu_index
                      WHERE NOT EXISTS (SELECT 1 FROM ftth_customers c WHERE c.olt_id = $1 AND c.onu_index = x.onu_index)
                     RETURNING id`, [oltId, ...columns, first]);
                await db.query('UPDATE onus SET service_plan_id = NULL, service_plan_at = NULL WHERE olt_id = $1 AND service_plan_id IS NOT NULL AND onu_index = ANY($2::text[])', [oltId, columns[0]]);
                await tx.audit({ session, action: 'CREATE_CUSTOMERS_FROM_DEVICES', targetType: 'olt', targetId: oltId, detail: { count: rows.length } });
                return rows.length;
            });
            created += result;
        }
        return created;
    }

    /** What the client form offers. */
    async function options(session) {
        const olts = oltsOf(session);
        return { networks: olts.map(o => ({ id: o.id, name: o.name })), odps: await odpsFor(await scopeFor(session, oltStore)), devices: await devicesWithoutClient(session) };
    }

    // The ODPs a client can be put on. oltId: only those of the POP area of this OLT.
    async function odpsFor(scope, oltId = null) {
        const { rows } = await pool.query(
            `SELECT o.id, o.name, o.area_id, a.name AS area, o.latitude, o.longitude, ftth_odp_olts(o.id) AS olts, o.splitter_ports, ftth_odp_used(o.id) AS used, ftth_odp_taken(o.id) AS taken
               FROM odps o JOIN olt_areas a ON a.id = o.area_id
              ORDER BY a.name, o.name`);
        const mine = new Set(oltStore.getOlts().filter(o => scope.all || scope.mine.has(o.area)).map(o => o.id));
        const pop = oltId && scope.oltPop(oltId);
        // oltIds empty: no client yet, so the ODP can be used by any OLT
        return rows.filter(o => scope.sees(o.area_id) && !(pop && scope.popOf(o.area_id) && scope.popOf(o.area_id) !== pop)).map(o => ({ id: o.id, oltIds: o.olts.filter(id => mine.has(id)), oltId: o.olts.find(id => mine.has(id)) ?? null, name: o.name, area: o.area, latitude: num(o.latitude), longitude: num(o.longitude), splitterPorts: o.splitter_ports, usedPorts: Number(o.used), takenPorts: o.taken, pop: scope.popOf(o.area_id)
        }));
    }

    // Changes many clients at once, all or none. Returns how many, or null when
    // one of them is gone or not in the areas of this user.
    async function bulk(session, ids, change) {
        const sets = {
            plan: 'service_plan_id = $3::int',
            due: 'due_on = $3::date',
            status: 'service_status = $3::text',
            // The day of the month stays, also when somebody pays late.
            paid: `due_on = (COALESCE(due_on, CURRENT_DATE) + interval '1 month')::date, last_paid_on = CURRENT_DATE`
        };
        const values = [ids, oltsOf(session).map(o => o.id), ...(change.action === 'paid' ? [] : [change.value])];
        const { rows } = await pool.query(
            `WITH wanted AS (SELECT id FROM ftth_customers WHERE id = ANY($1::int[]) AND olt_id = ANY($2::text[]) FOR UPDATE)
             UPDATE ftth_customers SET ${sets[change.action]}, updated_at = now()
              WHERE id IN (SELECT id FROM wanted) AND (SELECT count(*) FROM wanted) = cardinality($1::int[])
             RETURNING id`, values);
        if (change.action === 'status') await settleClientAlerts();
        return rows.length === ids.length ? rows.length : null;
    }

    /**
     * Puts clients on an ODP (`odpId` null: takes them off), all or none. Their
     * devices follow (a trigger of the database, which also counts the ports).
     */
    async function assignOdp(session, ids, odpId, odpPort = null) {
        const scope = await scopeFor(session, oltStore);
        const { result, logged } = await assets.withOltWrite(null, { oltExists }, async (db, tx) => {
            const { rows: before } = await db.query(
                'SELECT id, name, olt_id, odp_id FROM ftth_customers WHERE id = ANY($1::int[]) AND olt_id = ANY($2::text[]) ORDER BY id FOR UPDATE', [ids, oltsOf(session).map(o => o.id)]);
            if (before.length !== ids.length) throw new assets.FtthRefusal(409, 'CLIENTS_GONE', 'Some of these clients no longer exist. Reload the list and try again. Nothing was changed.');
            if (odpId !== null) for (const olt of new Set(before.map(c => c.olt_id))) await assets.checkVisible(db, 'odp', odpId, scope, 'odpId', scope.oltPop(olt));
            // A port number belongs to one ODP. Who stays on the ODP keeps it.
            await db.query(
                `UPDATE ftth_customers SET odp_id = $2::int, odp_port = COALESCE($3::int, CASE WHEN odp_id = $2::int THEN odp_port END), updated_at = now() WHERE id = ANY($1::int[])`, [ids, odpId, odpPort]);
            await tx.audit({
                session, action: odpId === null ? 'REMOVE_CLIENTS_ODP' : 'ASSIGN_CLIENTS_ODP', targetType: ids.length === 1 ? 'customer' : 'odp', targetId: ids.length === 1 ? ids[0] : odpId ?? `${ids.length} clients`,
                detail: { odpId, odpPort, count: ids.length, clients: before.slice(0, 200).map(c => ({ id: c.id, name: c.name, previousOdpId: c.odp_id })) }
            });
            return before.length;
        });
        return { updated: result, logged };
    }

    return { list, find, open, detail, odpsFor, photos, addPhoto, photo, deletePhoto, MAX_PHOTOS, devicesWithoutClient, createFromDevices, options, bulk, assignOdp };
}

module.exports = { createCustomerService };
