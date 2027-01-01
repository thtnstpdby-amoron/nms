// FTTH phase 2B-3a: the trace of one customer,
//   Customer -> ONU -> ODP -> ODC -> OTB -> OLT
//
// Only links that are RECORDED in the database are followed:
//   ONU  = ftth_customers.onu_index (FK to the ONU registry of the same OLT)
//   ODP  = ftth_customers.odp_id, or, when the customer has none, the
//          Topology link of its bound ONU (onus.odp_id). The 2B triggers
//          forbid the two from disagreeing.
//   ODC  = odps.odc_id, or that of the ODP it hangs on.         OTB = ftth_odcs.otb_id
//   OLT  = the customer's own OLT (always known).
// A missing link is reported as "not_linked" with the reason. Nothing is
// guessed from distance, PON or ONU numbers.
//
// ONU name, serial, status and PON come from the poll state the server
// already holds in memory (buildLiveSnapshot): no SNMP or SSH request is
// sent. When the ONU is not in that state the PON is "not available".
//
// SELECT only.
'use strict';

const { pool } = require('../db/pool.js');
const { validPair } = require('../utils/geo.js');

const num = (v) => (v === null || v === undefined ? null : Number(v));
const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const loc = (r) => {
    const lat = num(r?.latitude);
    const lng = num(r?.longitude);
    return validPair(lat, lng) ? { latitude: lat, longitude: lng, hasLocation: true } : { latitude: null, longitude: null, hasLocation: false };
};
const normSerial = (s) => (s == null ? '' : String(s).trim().toUpperCase());

// Reads every row the trace needs (all SELECT, all scoped by id).
async function loadTraceRows(customerId, db = pool) {
    const c = (await db.query(`SELECT * FROM ftth_customers WHERE id = $1`, [customerId])).rows[0];
    if (!c) return null;
    const onu = c.onu_index == null ? null
        : (await db.query(`SELECT onu_index, odp_id FROM onus WHERE olt_id = $1 AND onu_index = $2`, [c.olt_id, c.onu_index])).rows[0] ?? null;
    const odpId = c.odp_id ?? onu?.odp_id ?? null;
    const odp = odpId == null ? null : (await db.query(
        `SELECT o.id, o.name, o.latitude, o.longitude, o.splitter_ports, ftth_odp_odc(o.id) AS odc_id, up.name AS through, o.feed_port, a.name AS area_name, a.olt_id,
                ftth_odp_used(o.id) AS used
           FROM odps o JOIN olt_areas a ON a.id = o.area_id LEFT JOIN odps up ON up.id = o.parent_odp_id WHERE o.id = $1`, [odpId])).rows[0] ?? null;
    const odc = odp?.odc_id == null ? null
        : (await db.query(`SELECT id, code, name, latitude, longitude, status, otb_id, capacity_ports FROM ftth_odcs WHERE id = $1`, [odp.odc_id])).rows[0] ?? null;
    const otb = odc?.otb_id == null ? null
        : (await db.query(`SELECT id, code, name, latitude, longitude, status FROM ftth_otbs WHERE id = $1`, [odc.otb_id])).rows[0] ?? null;
    return { customer: c, onu, odp, odc, otb };
}

// Pure: rows + OLT + live snapshot -> trace payload.
//   live: buildLiveSnapshot(...) result ({ link, onus: [...] })
function assembleTrace({ customer: c, onu, odp, odc, otb }, olt, live) {
    const liveRow = c.onu_index == null ? null : (live?.onus ?? []).find(o => String(o.index) === String(c.onu_index)) ?? null;
    const fresh = !!live?.link?.fresh;
    const warnings = [];
    const notes = [];

    /* customer */
    const customerHop = {
        kind: 'customer', state: 'linked', id: c.id, code: c.customer_code, name: c.name, ...loc(c),
        installationStatus: c.installation_status, serviceStatus: c.service_status,
    };

    /* ONU + serial check */
    let onuHop;
    if (c.onu_index == null) {
        onuHop = { kind: 'onu', state: 'not_linked', reason: 'No ONU is bound to this customer.' };
    } else {
        let serialCheck;
        if (!liveRow) serialCheck = 'not_in_poll';
        else if (!c.onu_serial_snapshot) serialCheck = 'no_snapshot';
        else if (!liveRow.serial) serialCheck = 'not_reported';
        else serialCheck = normSerial(liveRow.serial) === normSerial(c.onu_serial_snapshot) ? 'match' : 'changed';
        onuHop = {
            kind: 'onu', state: 'linked', onuIndex: String(c.onu_index), registered: !!onu,
            name: liveRow?.name ?? null,
            serial: liveRow?.serial ?? null,
            serialSnapshot: c.onu_serial_snapshot ?? null,
            boundAt: iso(c.onu_bound_at),
            serialCheck,
            inPoll: !!liveRow,
            status: liveRow?.status ?? null,
            health: liveRow?.health ?? 'unknown',
            rxPowerDbm: liveRow?.rxPowerDbm ?? null,
            statusFresh: !!liveRow && fresh,
            hasLocation: false,      // an ONU has no recorded position of its own
        };
        if (serialCheck === 'changed') {
            warnings.push({
                code: 'ONU_SERIAL_CHANGED',
                message: `The ONU at ${c.onu_index} now reports serial ${liveRow.serial}, but serial ${c.onu_serial_snapshot} was recorded when it was bound to this customer. The ONU may have been replaced. Check on site, then edit the customer to bind it again.`,
            });
        }
    }

    /* ODP */
    let odpHop;
    if (!odp) {
        odpHop = { kind: 'odp', state: 'not_linked', reason: c.onu_index == null ? 'No ODP is chosen for this customer.' : 'No ODP is chosen for this customer, and its ONU is not linked to an ODP in Topology.' };
    } else {
        const source = c.odp_id != null ? 'customer' : 'onu';
        const used = num(odp.used);
        odpHop = {
            kind: 'odp', state: 'linked', id: odp.id, name: odp.name, areaName: odp.area_name, ...loc(odp),
            port: source === 'customer' ? num(c.odp_port) : null,
            splitterPorts: num(odp.splitter_ports), usedPorts: used,
            freePorts: odp.splitter_ports == null ? null : Math.max(Number(odp.splitter_ports) - used, 0),
            source,
        };
        if (source === 'onu') notes.push({ code: 'ODP_FROM_ONU', message: `The customer has no ODP of its own; ODP “${odp.name}” comes from the Topology link of its ONU.` });
        else if (onu && onu.odp_id == null) notes.push({ code: 'ONU_WITHOUT_ODP', message: `The ONU is not linked to an ODP in Topology. You can link it to “${odp.name}” there (Topology → Assign ONU).` });
    }

    if (odp?.through) notes.push({ code: 'THROUGH_ODP', message: `ODP “${odp.name}” gets its light from ODP “${odp.through}”${odp.feed_port ? `, port ${odp.feed_port}` : ''}.` });

    /* ODC */
    let odcHop;
    if (!odp) odcHop = { kind: 'odc', state: 'not_linked', reason: 'Unknown, because no ODP is linked.' };
    else if (!odc) odcHop = { kind: 'odc', state: 'not_linked', reason: `ODP “${odp.name}” is not linked to an ODC.` };
    else odcHop = { kind: 'odc', state: 'linked', id: odc.id, code: odc.code, name: odc.name, status: odc.status, ...loc(odc) };

    /* OTB */
    let otbHop;
    if (!odc) otbHop = { kind: 'otb', state: 'not_linked', reason: 'Unknown, because no ODC is linked.' };
    else if (!otb) otbHop = { kind: 'otb', state: 'not_linked', reason: `ODC ${odc.code} is not linked to an OTB.` };
    else otbHop = { kind: 'otb', state: 'linked', id: otb.id, code: otb.code, name: otb.name, status: otb.status, ...loc(otb) };

    /* OLT + PON (from the poll state only) */
    let pon;
    if (c.onu_index == null) pon = { state: 'no_onu', label: null, onuId: null };
    else if (!liveRow) pon = { state: 'not_in_poll', label: null, onuId: null };
    else if (liveRow.ponLabel == null) pon = { state: 'not_reported', label: null, onuId: liveRow.onuId ?? null };
    else pon = { state: 'polled', label: String(liveRow.ponLabel), onuId: liveRow.onuId ?? null, fresh };
    const oltHop = {
        kind: 'olt', state: 'linked', id: olt.id, name: olt.name ?? olt.id, pon,
        link: { status: live?.link?.status ?? 'disconnected', fresh, lastSeen: live?.link?.lastSeen ?? null },
        hasLocation: false,          // OLT positions are not recorded (E9 deferred)
    };

    const hops = [customerHop, onuHop, odpHop, odcHop, otbHop, oltHop];
    const missing = hops.filter(h => h.state !== 'linked').map(h => h.kind);
    return {
        customerId: c.id,
        oltId: c.olt_id,
        hops,
        complete: missing.length === 0,
        missing,
        warnings,
        notes,
        distanceKind: 'straight-line',
        generatedAt: live?.generatedAt ?? new Date().toISOString(),
    };
}

module.exports = { loadTraceRows, assembleTrace };
