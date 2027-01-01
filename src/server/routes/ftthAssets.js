// FTTH phase 2B-2 API: OTB, ODC and customer records, ODP port picture,
// ONU options and the nearest-ODP search. Mounted inside the /api/ftth
// router (routes/ftth.js), so server.js is unchanged.
//
//   GET    /olts/:oltId/otbs            POST /olts/:oltId/otbs
//   GET    /otbs/:id    PATCH /otbs/:id    DELETE /otbs/:id
//   GET    /olts/:oltId/odcs            POST /olts/:oltId/odcs
//   GET    /odcs/:id    PATCH /odcs/:id    DELETE /odcs/:id
//   GET    /olts/:oltId/customers       POST /olts/:oltId/customers
//   GET    /customers/:id  PATCH /customers/:id  DELETE /customers/:id
//   POST   /otbs, /odcs                 (body.oltId, or none: a box without an OLT yet)
//   GET    /odps/:id/ports              (port picture of one ODP)
//   GET    /olts/:oltId/onu-options     (ONUs a customer can be bound to)
//   GET    /olts/:oltId/nearest-odps?lat=&lng=&radius=100|250|500|1000[&customerId=]
//
// ODPs themselves are created, edited and linked to an ODC through the
// existing /api/topology routes (one ODP table, one permission check, the
// TOPOLOGY activity log).
//
// Permissions (utils/roles.js): reading needs the area of the OLT; changing the
// network SA(HAL) or lead-technician; changing clients also admin. No new role or login. Nothing here sends anything to an
// OLT: ONU names and serials are read from the poll state in memory.
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const ftthSchema = require('../../services/ftthSchema.js');
const svc = require('../../services/ftthAssetService.js');
const V = require('../../services/ftthValidation.js');
const { describeFtthError } = require('../ftthConflicts.js');
const { canEditCustomers, canManageBilling, canSeeCustomers, isSuperAdmin, inScope } = require('../../utils/roles.js');
const { scopeFor } = require('../../services/popScope.js');
const { buildLiveSnapshot } = require('../../services/ftthLiveStatus.js');
// Activity rows are committed together with the change; afterwards they are
// pushed to open browser sessions like logActivity() does.
const { broadcastActivity } = require('../../services/activityLogger.js');

function createFtthAssetRouter({ oltStore, getOltConnection = () => undefined, canAccessOlt, canEditTopology }) {
    const router = express.Router();
    const oltExists = (id) => !!oltStore.findOlt(id);

    const serialFor = (oltId, onuIndex) => {
        const row = (getOltConnection(oltId)?.onus || []).find(o => String(o.index) === String(onuIndex));
        return row ? (row.displaySerial ?? row.serial ?? null) : null;
    };

    async function requireSchema(req, res, next) {
        try {
            if (await ftthSchema.isInstalled()) return next();
            res.status(404).json({ error: 'OTB, ODC and customer records are not enabled on this server yet.', code: 'NOT_ENABLED' });
        } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'Failed to check the FTTH database.' });
        }
    }

    function requireEditor(req, res, next) {
        if (canEditTopology(req.session)) return next();
        res.status(403).json({ error: 'You do not have permission to edit the FTTH network.' });
    }

    // Clients are edited by administrators too; plan and payment only by them and SA(HAL).
    function requireCustomerEditor(req, res, next) {
        const { role } = req.session;
        if (!canEditCustomers(role)) return res.status(403).json({ error: 'You do not have permission to change client data.' });
        const locked = canManageBilling(role) ? null : V.BILLING_FIELDS.find(k => req.body?.[k] !== undefined);
        if (locked) return res.status(403).json({ error: 'Only administrators change the plan and the payment data.', details: { field: locked } });
        const network = isSuperAdmin(role) ? null : V.NETWORK_FIELDS.find(k => req.body?.[k] !== undefined);
        if (network) return res.status(403).json({ error: 'Only SA(HAL) changes the PPPoE login.', details: { field: network } });
        next();
    }

    function loadOlt(oltId, req, res) {
        const olt = oltStore.findOlt(oltId);
        if (!olt) { res.status(404).json({ error: 'OLT not found.' }); return null; }
        if (!canAccessOlt(req.session, olt)) { res.status(403).json({ error: 'You do not have access to this OLT.' }); return null; }
        return olt;
    }

    // Boxes of the network: for the POP area of the area they are in (popScope.js).
    const withScope = async (req, res, next) => { try { req.scope = await scopeFor(req.session, oltStore); next(); } catch (err) { next(err); } };
    const mineOf = (session, oltIds) => oltIds.filter(id => inScope(session, oltStore.findOlt(id)));

    // OLTs of other areas are not named.
    const onlyMine = (session, box) => box && { ...box, oltIds: mineOf(session, box.oltIds) };

    // The OLT a new or changed box is given to; null: none (it follows the clients).
    function chosenOlt(req, res) {
        const id = req.body?.oltId;
        if (id === undefined || id === null || id === '') return { id: null };
        const olt = loadOlt(String(id), req, res);
        return olt && { id: olt.id };
    }

    const parseId = (raw) => {
        const n = Number(raw);
        return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
    };

    function boxById(kind, loader) {
        const label = kind.toUpperCase();
        return async (req, res, next) => {
            const id = parseId(req.params.id);
            if (!id) return res.status(404).json({ error: `${label} not found.` });
            try {
                const row = await loader(id);
                if (!row) return res.status(404).json({ error: `${label} not found.` });
                if (!req.scope.sees(row.area_id, row.olt_id)) return res.status(403).json({ error: `You do not have access to this ${label}.` });
                req.asset = row;
                next();
            } catch (err) { next(err); }
        };
    }

    // Loads a row by id, then applies the OLT access rule to its OLT.
    function byId(loader, label) {
        return async (req, res, next) => {
            const id = parseId(req.params.id);
            if (!id) return res.status(404).json({ error: `${label} not found.` });
            try {
                const row = await loader(id);
                if (!row) return res.status(404).json({ error: `${label} not found.` });
                const olt = loadOlt(row.olt_id, req, res);
                if (!olt) return;
                req.asset = row;
                req.olt = olt;
                next();
            } catch (err) { next(err); }
        };
    }

    // Common write wrapper: runs the change, broadcasts the audit rows,
    // explains refusals (409/400/503) and records refused changes.
    async function write(req, res, { kind, op, action, targetId, ctx = {}, status = 200, run, out }) {
        try {
            const { result, logged } = await run();
            broadcastActivity(logged);
            if (status === 204) return res.status(204).end();
            res.status(status).json(out(result));
        } catch (err) {
            const mapped = await describeFtthError(err, { kind, op, ...ctx, ...(err.ftthCtx || {}), id: targetId ?? ctx.id });
            if (mapped) {
                // Refusals are audited before the answer goes out.
                if (mapped.status === 409 || mapped.status === 503) {
                    const row = await svc.auditRefusal({
                        session: req.session, action, targetType: kind, targetId: targetId ?? null,
                        detail: { oltId: ctx.oltId ?? req.asset?.olt_id ?? req.params.oltId, code: mapped.body.code, reason: mapped.body.error },
                    });
                    if (row) broadcastActivity([row]);
                }
                if (mapped.headers) res.set(mapped.headers);
                if (mapped.body.details === undefined) delete mapped.body.details;
                return res.status(mapped.status).json(mapped.body);
            }
            console.error(err);
            res.status(500).json({ error: `Failed to save the ${kind === 'otb' ? 'OTB' : kind === 'odc' ? 'ODC' : 'customer'}. Nothing was saved.` });
        }
    }

    // Notes about payment only for who manages it; viewers get no contact data.
    function shown(session, c) {
        const out = { ...c };
        if (!canManageBilling(session.role)) delete out.billingNotes;
        if (!isSuperAdmin(session.role)) { delete out.pppoeLogin; delete out.pppoePasswordSet; }
        if (!canSeeCustomers(session.role)) for (const k of ['phone', 'phone2', 'email', 'address', 'servicePlanId', 'dueOn', 'lastPaidOn']) delete out[k];
        return out;
    }

    const bad = (res, r) => res.status(400).json({ error: r.error, code: 'INVALID', details: { field: r.field } });

    router.use(['/olts/:oltId/otbs', '/otbs', '/olts/:oltId/odcs', '/odcs', '/olts/:oltId/customers', '/customers',
        '/odps/:id/ports', '/olts/:oltId/onu-options', '/olts/:oltId/nearest-odps'], requireApiAuth, requireSchema, withScope);

    /* ------------------------------------------------------------ OTB */
    router.get('/olts/:oltId/otbs', async (req, res, next) => {
        if (!loadOlt(req.params.oltId, req, res)) return;
        try { res.json({ otbs: (await svc.listOtbs(req.params.oltId)).filter(b => req.scope.sees(b.areaId, b.oltId)) }); } catch (err) { next(err); }
    });

    router.post(['/olts/:oltId/otbs', '/otbs'], requireEditor, async (req, res) => {
        const olt = req.params.oltId ? loadOlt(req.params.oltId, req, res) : chosenOlt(req, res);
        if (!olt) return;
        const v = V.parseOtb(req.body);
        if (!v.ok) return bad(res, v);
        await write(req, res, {
            kind: 'otb', op: 'create', action: 'CREATE_OTB', status: 201, ctx: { oltId: olt.id, code: v.value.code },
            run: () => svc.createOtb(olt.id, v.value, { oltExists, session: req.session, scope: req.scope }),
            out: (otb) => ({ otb: onlyMine(req.session, otb) }),
        });
    });

    router.get('/otbs/:id', boxById('otb', svc.getOtbRow), async (req, res, next) => {
        try { res.json({ otb: onlyMine(req.session, await svc.getOtb(req.asset.id)) }); } catch (err) { next(err); }
    });

    router.patch('/otbs/:id', requireEditor, boxById('otb', svc.getOtbRow), async (req, res) => {
        const v = V.parseOtb(req.body, { partial: true });
        if (!v.ok) return bad(res, v);
        if (req.body?.oltId !== undefined && (req.body.oltId || null) !== req.asset.olt_id) {
            const olt = chosenOlt(req, res);
            if (!olt) return;
            v.value.olt_id = olt.id;
        }
        await write(req, res, {
            kind: 'otb', op: 'update', action: 'EDIT_OTB', targetId: req.asset.id, ctx: { oltId: req.asset.olt_id, code: v.value.code ?? req.asset.code },
            run: () => svc.updateOtb(req.asset.id, v.value, { oltExists, session: req.session, scope: req.scope }),
            out: (otb) => ({ otb: onlyMine(req.session, otb) }),
        });
    });

    router.delete('/otbs/:id', requireEditor, boxById('otb', svc.getOtbRow), async (req, res) => {
        await write(req, res, {
            kind: 'otb', op: 'delete', action: 'DELETE_OTB', targetId: req.asset.id, status: 204, ctx: { oltId: req.asset.olt_id },
            run: () => svc.deleteOtb(req.asset.id, { oltExists, session: req.session }),
        });
    });

    /* ------------------------------------------------------------ ODC */
    router.get('/olts/:oltId/odcs', async (req, res, next) => {
        if (!loadOlt(req.params.oltId, req, res)) return;
        try { res.json({ odcs: (await svc.listOdcs(req.params.oltId)).filter(b => req.scope.sees(b.areaId, b.oltId)) }); } catch (err) { next(err); }
    });

    router.post(['/olts/:oltId/odcs', '/odcs'], requireEditor, async (req, res) => {
        const olt = req.params.oltId ? loadOlt(req.params.oltId, req, res) : chosenOlt(req, res);
        if (!olt) return;
        const v = V.parseOdc(req.body);
        if (!v.ok) return bad(res, v);
        await write(req, res, {
            kind: 'odc', op: 'create', action: 'CREATE_ODC', status: 201, ctx: { oltId: olt.id, code: v.value.code },
            run: () => svc.createOdc(olt.id, v.value, { oltExists, session: req.session, scope: req.scope }),
            out: (odc) => ({ odc: onlyMine(req.session, odc) }),
        });
    });

    router.get('/odcs/:id', boxById('odc', svc.getOdcRow), async (req, res, next) => {
        try { res.json({ odc: onlyMine(req.session, await svc.getOdc(req.asset.id)) }); } catch (err) { next(err); }
    });

    router.patch('/odcs/:id', requireEditor, boxById('odc', svc.getOdcRow), async (req, res) => {
        const v = V.parseOdc(req.body, { partial: true });
        if (!v.ok) return bad(res, v);
        if (req.body?.oltId !== undefined && (req.body.oltId || null) !== req.asset.olt_id) {
            const olt = chosenOlt(req, res);
            if (!olt) return;
            v.value.olt_id = olt.id;
        }
        await write(req, res, {
            kind: 'odc', op: 'update', action: 'EDIT_ODC', targetId: req.asset.id, ctx: { oltId: req.asset.olt_id, code: v.value.code ?? req.asset.code },
            run: () => svc.updateOdc(req.asset.id, v.value, { oltExists, session: req.session, scope: req.scope }),
            out: (odc) => ({ odc: onlyMine(req.session, odc) }),
        });
    });

    router.delete('/odcs/:id', requireEditor, boxById('odc', svc.getOdcRow), async (req, res) => {
        await write(req, res, {
            kind: 'odc', op: 'delete', action: 'DELETE_ODC', targetId: req.asset.id, status: 204, ctx: { oltId: req.asset.olt_id },
            run: () => svc.deleteOdc(req.asset.id, { oltExists, session: req.session }),
        });
    });

    /* ------------------------------------------------------------ customers */
    router.get('/olts/:oltId/customers', async (req, res, next) => {
        if (!loadOlt(req.params.oltId, req, res)) return;
        try { res.json({ customers: await svc.listCustomers([req.params.oltId]) }); } catch (err) { next(err); }
    });

    router.post('/olts/:oltId/customers', requireCustomerEditor, async (req, res) => {
        const olt = loadOlt(req.params.oltId, req, res);
        if (!olt) return;
        const v = V.parseCustomer(req.body);
        if (!v.ok) return bad(res, v);
        await write(req, res, {
            kind: 'customer', op: 'create', action: 'CREATE_CUSTOMER', status: 201,
            ctx: { oltId: olt.id, customerCode: v.value.customer_code, odpId: v.value.odp_id, port: v.value.odp_port, onuIndex: v.value.onu_index },
            run: () => svc.createCustomer(olt.id, v.value, { oltExists, session: req.session, scope: req.scope, serialFor }),
            out: (customer) => ({ customer: shown(req.session, customer) }),
        });
    });

    router.get('/customers/:id', byId(svc.getCustomerRow, 'Customer'), async (req, res, next) => {
        try { res.json({ customer: shown(req.session, await svc.getCustomer(req.asset.id)) }); } catch (err) { next(err); }
    });

    router.patch('/customers/:id', requireCustomerEditor, byId(svc.getCustomerRow, 'Customer'), async (req, res) => {
        const v = V.parseCustomer(req.body, { partial: true });
        if (!v.ok) return bad(res, v);
        await write(req, res, {
            kind: 'customer', op: 'update', action: 'EDIT_CUSTOMER', targetId: req.asset.id,
            ctx: { oltId: req.asset.olt_id, customerCode: v.value.customer_code ?? req.asset.customer_code },
            run: () => svc.updateCustomer(req.asset.id, v.value, { oltExists, session: req.session, scope: req.scope, serialFor }),
            out: (customer) => ({ customer: shown(req.session, customer) }),
        });
    });

    router.delete('/customers/:id', requireCustomerEditor, byId(svc.getCustomerRow, 'Customer'), async (req, res) => {
        await write(req, res, {
            kind: 'customer', op: 'delete', action: 'DELETE_CUSTOMER', targetId: req.asset.id, status: 204, ctx: { oltId: req.asset.olt_id },
            run: () => svc.deleteCustomer(req.asset.id, { oltExists, session: req.session }),
        });
    });

    /* ------------------------------------------------------------ ODP ports, ONU options, nearest */
    router.get('/odps/:id/ports', async (req, res, next) => {
        const id = parseId(req.params.id);
        if (!id) return res.status(404).json({ error: 'ODP not found.' });
        try {
            const ports = await svc.getOdpPorts(id);
            if (!ports) return res.status(404).json({ error: 'ODP not found.' });
            if (!req.scope.sees(ports.odp.areaId)) return res.status(403).json({ error: 'You do not have access to this ODP.' });
            ports.odp.oltIds = mineOf(req.session, ports.odp.oltIds);
            res.json(ports);
        } catch (err) { next(err); }
    });

    router.get('/olts/:oltId/onu-options', async (req, res, next) => {
        const olt = loadOlt(req.params.oltId, req, res);
        if (!olt) return;
        try {
            const rows = await svc.listOnuOptions(olt.id);
            // Names and serials from the poll state in memory (no OLT request).
            const live = new Map(buildLiveSnapshot(getOltConnection(olt.id)).onus.map(o => [o.index, o]));
            res.json({
                onus: rows.map(r => {
                    const l = live.get(String(r.onuIndex));
                    return { ...r, name: l?.name ?? null, serial: l?.serial ?? null, ponLabel: l?.ponLabel ?? null, onuId: l?.onuId ?? null, inPoll: !!l };
                }),
            });
        } catch (err) { next(err); }
    });

    router.get('/olts/:oltId/nearest-odps', async (req, res, next) => {
        const olt = loadOlt(req.params.oltId, req, res);
        if (!olt) return;
        const v = V.parseNearest(req.query);
        if (!v.ok) return bad(res, v);
        const customerId = req.query.customerId ? parseId(req.query.customerId) : null;
        try {
            res.json(await svc.nearestOdps(olt.id, { ...v.value, customerId, scope: req.scope }));
        } catch (err) { next(err); }
    });

    // Unexpected errors on reads: generic message, details only in the log.
    // eslint-disable-next-line no-unused-vars
    router.use((err, req, res, _next) => {
        console.error(err);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to load FTTH data.' });
    });

    return router;
}

module.exports = { createFtthAssetRouter, broadcastActivity };
