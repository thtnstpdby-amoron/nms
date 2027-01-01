// Clients.
//
//   GET  /api/customers                list, with the state of the device
//   GET  /api/customers/options        ODPs, devices without a client, … for the form
//   GET  /api/customers/:id            one client: data, plan, device metrics
//   GET  /api/customers/:id/history    signal history of the device (?range=)
//   GET  /api/customers/:id/odps       ODPs for this client, with their free ports
//   PUT  /api/customers/:id/odp        { odpId, odpPort }
//   GET  /api/customers/:id/drop       possible ways of the drop core; saves nothing
//   PUT  /api/customers/:id/drop       { path }        DELETE: takes it away
//   POST /api/customers/:id/photos     a picture of the house as the request body
//   GET, DELETE /api/customers/:id/photos/:photoId
//   GET  /api/customers/:id/work       finished jobs at this client: reports and photos
//   GET  /api/customers/:id/work/:jobId/files/:fileId
//   POST /api/customers/from-devices   a client for every device that has none
//   POST /api/customers/bulk           { ids, action: plan|due|status|paid, value }
//   POST /api/customers/odp            { ids, odpId, odpPort? }: on an ODP; odpId null: off it
//
// The places with odps, odp, drop and photos are also for the team of an open job
// at this client (customerService.rights).
//
// One client is created, changed and deleted under /api/ftth (ftthAssets.js).
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { canSeeCustomers, canEditCustomers, canManageBilling } = require('../../utils/roles.js');
const plans = require('../../services/servicePlanService.js');
const jobs = require('../../services/jobService.js');
const onuHistory = require('../../services/onuHistoryService.js');
const { SERVICE_STATUSES } = require('../../services/ftthValidation.js');
const assets = require('../../services/ftthAssetService.js');
const cables = require('../../services/cableService.js');
const { describeFtthError } = require('../ftthConflicts.js');
const { imageType } = require('../../utils/imageType.js');
const { logActivity, broadcastActivity } = require('../../services/activityLogger.js');
const { sendDbError } = require('../dbConflicts.js');

const MAX_BULK = 5000;
const isId = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;
const isDay = (v) => /^20\d{2}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

function createCustomersRouter({ customers, oltExists }) {
    const router = express.Router();
    const allow = (rule, error) => (req, res, next) => rule(req.session.role) ? next() : res.status(403).json({ error });
    const editor = allow(canEditCustomers, 'You do not have permission to change client data.');
    const failed = (res, err, message) => {
        if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error(err);
        res.status(500).json({ error: message });
    };
    router.use(requireApiAuth, allow(canSeeCustomers, 'You do not have permission to see clients.'));

    router.get('/', async (req, res) => {
        try {
            const { role } = req.session;
            const canEdit = canEditCustomers(role);
            const list = await customers.list(req.session);
            res.set('Cache-Control', 'no-store');
            res.json({
                currency: plans.currency(), canEdit, canBill: canManageBilling(role), customers: list,
                devicesWithoutClient: canEdit ? (await customers.devicesWithoutClient(req.session)).length : 0
            });
        } catch (err) { failed(res, err, 'Failed to load the clients.'); }
    });

    router.get('/options', editor, async (req, res) => {
        try { res.json(await customers.options(req.session)); } catch (err) { failed(res, err, 'Failed to load the choices.'); }
    });

    router.post('/from-devices', editor, async (req, res) => {
        try { res.json({ ok: true, created: await customers.createFromDevices(req.session) }); } catch (err) { failed(res, err, 'Failed to create the clients.'); }
    });

    router.post('/bulk', allow(canManageBilling, 'Only administrators change plans and payments.'), async (req, res) => {
        const { action } = req.body ?? {};
        let value = req.body?.value ?? null;
        const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids)] : [];
        if (!ids.length || !ids.every(isId)) return res.status(400).json({ error: 'Choose at least one client.' });
        if (ids.length > MAX_BULK) return res.status(400).json({ error: `At most ${MAX_BULK} clients at a time.` });
        if (!['plan', 'due', 'status', 'paid'].includes(action)) return res.status(400).json({ error: 'Unknown change.' });
        if (action === 'due' && value !== null && !isDay(value)) return res.status(400).json({ error: 'The next payment is not a date.' });
        if (action === 'status' && !SERVICE_STATUSES.includes(value)) return res.status(400).json({ error: 'Unknown service status.' });
        if (action === 'paid') value = null;
        try {
            let plan = null;
            if (action === 'plan' && value !== null) {
                plan = isId(value) ? await plans.getPlan(value) : null;
                if (!plan) return res.status(404).json({ error: 'This plan no longer exists.' });
                if (!plan.active) return res.status(409).json({ error: 'This plan is not offered any more.' });
            }
            const updated = await customers.bulk(req.session, ids, { action, value });
            if (updated === null) return res.status(409).json({ error: 'Some of these clients no longer exist. Reload the list and try again. Nothing was changed.' });
            await logActivity({
                category: 'BILLING', action: { plan: 'SET_PLAN', due: 'SET_DUE_DATE', status: 'SET_SERVICE_STATUS', paid: 'MARK_PAID' }[action], status: 'SUCCESS',
                actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
                targetType: 'customer', targetId: ids.length === 1 ? String(ids[0]) : `${ids.length} clients`,
                detail: { value, plan: plan?.name, price: plan?.price, ids: ids.slice(0, 200) }, ipAddress: req.ip
            });
            res.json({ ok: true, updated });
        } catch (err) { failed(res, err, 'Failed to save the change.'); }
    });

    router.post('/odp', editor, async (req, res) => {
        const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids)] : [];
        const { odpId, odpPort = null } = req.body ?? {};
        if (!ids.length || !ids.every(isId)) return res.status(400).json({ error: 'Choose at least one client.' });
        if (ids.length > MAX_BULK) return res.status(400).json({ error: `At most ${MAX_BULK} clients at a time.` });
        if (odpId !== null && !isId(odpId)) return res.status(400).json({ error: 'Choose an ODP.' });
        if (odpPort !== null && (!isId(odpPort) || odpPort > 1024 || odpId === null || ids.length > 1)) return res.status(400).json({ error: 'A port number is for one client on an ODP.' });
        try {
            const { updated } = await customers.assignOdp(req.session, ids, odpId, odpPort);
            res.json({ ok: true, updated });
        } catch (err) {
            if (!err.code || !err.status) { if (await sendDbError(res, err, { op: 'clients', odpId })) return; }
            failed(res, err, 'Failed to save the change.');
        }
    });

    router.param('id', (req, res, next, raw) => isId(Number(raw)) ? next() : res.status(404).json({ error: 'Client not found.' }));

    router.get('/:id', async (req, res) => {
        try {
            const customer = await customers.detail(Number(req.params.id), req.session);
            if (!customer) return res.status(404).json({ error: 'Client not found.' });
            res.set('Cache-Control', 'no-store');
            res.json({ customer, currency: plans.currency(), canEdit: canEditCustomers(req.session.role), canBill: canManageBilling(req.session.role) });
        } catch (err) { failed(res, err, 'Failed to load the client.'); }
    });

    /* ------------------------------------------------------------ ODP, drop core and pictures */
    // `right`: place, route or photos; null: only to look.
    const open = (right) => async (req, res, next) => {
        try {
            const c = await customers.open(Number(req.params.id), req.session);
            if (!c) return res.status(404).json({ error: 'Client not found.' });
            if (right && !c.can[right]) return res.status(403).json({ error: 'You can change this only in an open job of yours at this client.' });
            req.client = c;
            next();
        } catch (err) { failed(res, err, 'Failed to load the client.'); }
    };
    async function saved(req, res, run, out) {
        try {
            const { result, logged } = await run();
            broadcastActivity(logged ?? []);
            res.json(out(result));
        } catch (err) {
            const mapped = await describeFtthError(err, { kind: 'customer', op: 'update', ...(err.ftthCtx || {}) });
            if (mapped) return res.status(mapped.status).json(mapped.body);
            failed(res, err, 'The change could not be saved. Nothing was saved.');
        }
    }
    const ctx = (req) => ({ session: req.session, scope: req.client.scope, oltExists });
    const here = (req) => ({ kind: 'customer', id: req.client.row.id });

    router.get('/:id/odps', open('place'), (req, res) => saved(req, res, async () => ({ result: await customers.odpsFor(req.client.scope, req.client.row.olt_id) }), odps => ({ odps })));

    router.put('/:id/odp', open('place'), (req, res) => {
        const { odpId, odpPort = null } = req.body ?? {};
        if (!isId(odpId)) return res.status(400).json({ error: 'Choose an ODP.' });
        if (odpPort !== null && (!isId(odpPort) || odpPort > 1024)) return res.status(400).json({ error: 'Choose a port.' });
        return saved(req, res, () => assets.updateCustomer(req.client.row.id, { odp_id: odpId, odp_port: odpPort }, ctx(req)), () => ({ ok: true }));
    });

    router.get('/:id/drop', open('route'), (req, res) => saved(req, res, async () => {
        const { odp_id: odpId } = req.client.row;
        if (!odpId) throw new assets.FtthRefusal(409, 'NO_ODP', 'Put the client on an ODP first.');
        return { result: await cables.routes({ from: { kind: 'odp', id: odpId }, to: here(req), scope: req.client.scope }) };
    }, x => x));
    router.put('/:id/drop', open('route'), (req, res) => saved(req, res, () => cables.create({ to: here(req), path: req.body?.path }, ctx(req)), cable => ({ cable })));
    router.delete('/:id/drop', open('route'), async (req, res) => {
        const { dropCore } = await customers.detail(req.client.row.id, req.session, { anyArea: true }) ?? {};
        if (!dropCore) return res.status(404).json({ error: 'This client has no drop core yet.' });
        return saved(req, res, () => cables.remove(dropCore.cableId, ctx(req)), () => ({ ok: true }));
    });

    router.post('/:id/photos', open('photos'), express.raw({ type: () => true, limit: '4mb' }), async (req, res) => {
        const mime = Buffer.isBuffer(req.body) ? imageType(req.body) : null;
        if (!mime) return res.status(400).json({ error: 'Send a photo (JPEG, PNG or WebP).' });
        try {
            const { id, name } = req.client.row;
            if (!await customers.addPhoto(id, req.session, { mime, data: req.body })) return res.status(409).json({ error: `A client can have at most ${customers.MAX_PHOTOS} pictures. Delete one first.` });
            await photoLog(req, 'ADD_HOUSE_PHOTO', name);
            res.status(201).json({ photos: await customers.photos(id) });
        } catch (err) { failed(res, err, 'Failed to save the photo.'); }
    });
    const photoLog = (req, action, name) => logActivity({
        category: 'FTTH', action, status: 'SUCCESS', actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
        targetType: 'customer', targetId: String(req.client.row.id), detail: { name }, ipAddress: req.ip
    });
    const photoId = (req) => { const n = Number(req.params.photoId); return isId(n) ? n : 0; };
    router.get('/:id/photos/:photoId', open(null), async (req, res) => {
        try {
            const file = await customers.photo(req.client.row.id, photoId(req));
            if (!file) return res.status(404).json({ error: 'Photo not found.' });
            res.set({ 'Content-Type': file.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
            res.end(file.data);
        } catch (err) { failed(res, err, 'Failed to load the photo.'); }
    });
    router.delete('/:id/photos/:photoId', open('photos'), async (req, res) => {
        try {
            const { id, name } = req.client.row;
            // A technician takes back only an own picture.
            const own = (await customers.photos(id)).find(p => p.id === photoId(req))?.uploadedBy === req.session.id;
            if (!own && !canEditCustomers(req.session.role)) return res.status(403).json({ error: 'You can only delete your own pictures.' });
            if (!await customers.deletePhoto(id, photoId(req))) return res.status(404).json({ error: 'Photo not found.' });
            await photoLog(req, 'DELETE_HOUSE_PHOTO', name);
            res.json({ photos: await customers.photos(id) });
        } catch (err) { failed(res, err, 'Failed to delete the photo.'); }
    });

    router.get('/:id/work', async (req, res) => {
        try {
            const row = await customers.find(Number(req.params.id), req.session);
            if (!row) return res.status(404).json({ error: 'Client not found.' });
            res.json({ work: await jobs.workOf(row.id) });
        } catch (err) { failed(res, err, 'Failed to load the history of this client.'); }
    });

    router.get('/:id/work/:jobId/files/:fileId', async (req, res) => {
        try {
            const jobId = Number(req.params.jobId), fileId = Number(req.params.fileId);
            const row = isId(jobId) && isId(fileId) ? await customers.find(Number(req.params.id), req.session) : null;
            const file = row && await jobs.workFile(row.id, jobId, fileId);
            if (!file) return res.status(404).json({ error: 'Photo not found.' });
            res.set({ 'Content-Type': file.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
            res.end(file.data);
        } catch (err) { failed(res, err, 'Failed to load the photo.'); }
    });

    router.get('/:id/history', async (req, res) => {
        const range = String(req.query.range || '24h');
        if (!onuHistory.isValidRange(range)) return res.status(400).json({ error: `range must be one of: ${Object.keys(onuHistory.RANGES).join(', ')}` });
        try {
            const row = await customers.find(Number(req.params.id), req.session);
            if (!row) return res.status(404).json({ error: 'Client not found.' });
            if (row.onu_index == null) return res.status(409).json({ error: 'This client has no device yet.' });
            res.json(await onuHistory.getOnuHistory(row.olt_id, row.onu_index, range));
        } catch (err) { failed(res, err, 'Failed to load the signal history.'); }
    });

    // Too large a photo, or a broken upload.
    router.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The photo is too large (at most 4 MB).' });
        res.status(400).json({ error: 'The photo could not be received.' });
    });

    return router;
}

module.exports = { createCustomersRouter };
