// Poles, closures and other points, cables, and the import of map files.
// Mounted inside the /api/ftth router (routes/ftth.js); GET /map shows them.
//
//   POST   /points      PATCH /points/:id    DELETE /points/:id
//   POST   /cables      PATCH /cables/:id    DELETE /cables/:id
//   GET    /cables/:id  the cable with its cores; for editors also the choices
//   PUT    /cables/:id/path      { path }
//   PATCH  /cores/:id            { number, color, tube, notes, from, fromCoreId, port, to }
//   POST   /routes               { from, to } -> possible ways; saves nothing
//   GET    /feed-options?source=odc:5|odp:3[&odp=7][&lat=&lng=]   ports and cables for an ODP
//   GET    /odps/:id/feed        PUT /odps/:id/feed  { source, port, coreId }
//   POST   /import-map/preview   body: the .kmz or .kml file; saves nothing
//   POST   /import-map/plan      { token, options } -> the same preview with other choices
//   POST   /import-map/commit    { token, options } -> all or nothing
//   POST   /import-map/discard   { token }
//
// Only SA(HAL) and lead-technician. A box from a file has no OLT.
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const V = require('../../services/ftthValidation.js');
const items = require('../../services/networkItemService.js');
const cables = require('../../services/cableService.js');
const { scopeFor } = require('../../services/popScope.js');
const kmz = require('../../services/kmzImportService.js');
const { readMapFile, MapFileError } = require('../../services/kmlReader.js');
const { PreviewStore } = require('../../services/ftthImportService.js');
const { describeFtthError } = require('../ftthConflicts.js');
const { broadcastActivity } = require('../../services/activityLogger.js');
const { cleanFileName } = require('./ftthImport.js');

const MAX_FILE_MB = 20;

function createNetworkItemRouter({ oltStore, canEditTopology, now = Date.now }) {
    const router = express.Router();
    const previews = new PreviewStore({ now, ttlMs: 30 * 60_000, max: 4 });

    const withScope = async (req, res, next) => {
        try { req.scope = await scopeFor(req.session, oltStore); next(); } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'Failed to load the network.' });
        }
    };
    const editor = (req, res, next) => (canEditTopology(req.session) ? withScope(req, res, next)
        : res.status(403).json({ error: 'You do not have permission to edit the FTTH network.' }));
    const who = (req) => ({ session: req.session, scope: req.scope });
    const idOf = (req, res, next) => {
        const n = Number(req.params.id);
        if (!Number.isInteger(n) || n < 1 || n > 2147483647) return res.status(404).json({ error: 'Not found.' });
        req.itemId = n;
        next();
    };

    async function answer(res, run, { status = 200, out } = {}) {
        try {
            const { result, logged } = await run();
            broadcastActivity(logged ?? []);
            if (status === 204) return res.status(204).end();
            res.status(status).json(out(result));
        } catch (err) {
            const mapped = await describeFtthError(err);
            if (mapped) return res.status(mapped.status).json(mapped.body);
            console.error(err);
            res.status(500).json({ error: 'The change could not be saved. Nothing was saved.' });
        }
    }
    const bad = (res, v) => res.status(400).json({ error: v.error, code: 'INVALID', details: { field: v.field } });

    /* ------------------------------------------------------------ points */
    router.post('/points', requireApiAuth, editor, (req, res) => {
        const v = V.parsePoint(req.body);
        if (!v.ok) return bad(res, v);
        return answer(res, () => items.create(v.value, who(req)), { status: 201, out: point => ({ point }) });
    });
    router.patch('/points/:id', requireApiAuth, editor, idOf, (req, res) => {
        const v = V.parsePoint(req.body, { partial: true });
        if (!v.ok) return bad(res, v);
        return answer(res, () => items.update(req.itemId, v.value, who(req)), { out: point => ({ point }) });
    });
    router.delete('/points/:id', requireApiAuth, editor, idOf, (req, res) => answer(res, () => items.remove(req.itemId, who(req)), { status: 204 }));

    /* ------------------------------------------------------------ cables */
    const invalid = (res, field, error) => bad(res, { field, error });
    /** "odc:5" -> { kind, id }; null when empty, undefined (and answered) when wrong. */
    function ref(res, raw, field, kinds) {
        if (raw == null || raw === '') return null;
        const r = cables.parseRef(raw, kinds);
        if (!r) invalid(res, field, 'Choose a box of the network.');
        return r ?? undefined;
    }

    router.post('/routes', requireApiAuth, editor, (req, res) => {
        const from = ref(res, req.body?.from ?? '-', 'from');
        const to = from && ref(res, req.body?.to ?? '-', 'to');
        if (from && to) return answer(res, async () => ({ result: await cables.routes({ from, to, scope: req.scope }) }), { out: x => x });
    });

    router.post('/cables', requireApiAuth, editor, (req, res) => {
        const v = V.parseCable(req.body, { partial: false });
        if (!v.ok) return bad(res, v);
        const from = ref(res, req.body.from, 'from', ['otb', 'odc', 'odp', 'point']);
        const to = from === undefined ? undefined : ref(res, req.body.to, 'to', ['otb', 'odc', 'odp', 'point']);
        if (from === undefined || to === undefined) return;
        const { name, cable_type: cableType, core_count: coreCount, notes } = v.value;
        const coreNumber = req.body.coreNumber == null ? null : Number(req.body.coreNumber);
        return answer(res, () => cables.create({ from, to, name, cableType, coreCount, notes, path: req.body.path, coreNumber }, who(req)), { status: 201, out: cable => ({ cable }) });
    });
    router.get('/cables/:id', requireApiAuth, withScope, idOf, (req, res) => answer(res, async () => ({ result: await cables.detail(req.itemId, { scope: req.scope, canEdit: canEditTopology(req.session) }) }), { out: x => x }));
    router.patch('/cables/:id', requireApiAuth, editor, idOf, (req, res) => {
        const v = V.parseCable(req.body);
        if (!v.ok) return bad(res, v);
        return answer(res, () => cables.update(req.itemId, v.value, who(req)), { out: cable => ({ cable }) });
    });
    router.put('/cables/:id/path', requireApiAuth, editor, idOf, (req, res) => answer(res, () => cables.setPath(req.itemId, req.body?.path, who(req)), { out: cable => ({ cable }) }));
    router.delete('/cables/:id', requireApiAuth, editor, idOf, (req, res) => answer(res, () => cables.remove(req.itemId, who(req)), { status: 204 }));

    router.patch('/cores/:id', requireApiAuth, editor, idOf, (req, res) => {
        const v = V.parseCore(req.body);
        if (!v.ok) return bad(res, v);
        const b = req.body, values = v.value;
        if (b.fromCoreId) {
            if (!Number.isInteger(b.fromCoreId)) return invalid(res, 'from', 'Choose a core.');
            values.from = { core: b.fromCoreId };
        } else if (b.from !== undefined) {
            values.from = ref(res, b.from, 'from', ['otb', 'odc', 'odp', 'point']);
            if (values.from === undefined) return;
        }
        if (b.to !== undefined) {
            values.to = ref(res, b.to, 'to', ['otb', 'odc', 'odp', 'point']);
            if (values.to === undefined) return;
        }
        return answer(res, () => cables.updateCore(req.itemId, values, who(req)), { out: x => x });
    });

    /* ------------------------------------------------------------ where an ODP gets its light from */
    router.get('/feed-options', requireApiAuth, editor, (req, res) => {
        const source = ref(res, req.query.source || '-', 'source', ['odc', 'odp']);
        if (!source) return;
        const at = [Number(req.query.lat), Number(req.query.lng)];
        const odpId = Number(req.query.odp) || null;
        return answer(res, async () => ({ result: await cables.feedOptions({ source, odpId, at: req.query.lat && at.every(Number.isFinite) ? at : null }, { scope: req.scope }) }), { out: x => x });
    });
    router.get('/odps/:id/feed', requireApiAuth, withScope, idOf, (req, res) => answer(res, async () => ({ result: await cables.feedOf(req.itemId, req.scope) }), { out: feed => ({ feed }) }));
    router.put('/odps/:id/feed', requireApiAuth, editor, idOf, (req, res) => {
        const b = req.body ?? {};
        const source = ref(res, b.source, 'source', ['odc', 'odp']);
        if (source === undefined) return;
        const port = b.port == null || b.port === '' ? null : Number(b.port);
        if (port !== null && !(Number.isInteger(port) && port >= 1 && port <= 1024)) return invalid(res, 'port', 'Port must be a whole number from 1 to 1024.');
        if (b.coreId != null && !Number.isInteger(b.coreId)) return invalid(res, 'core', 'Choose a core.');
        return answer(res, () => cables.setFeed(req.itemId, { source, port, coreId: b.coreId }, who(req)), { out: x => ({ ok: true, ...x }) });
    });

    /* ------------------------------------------------------------ map file */
    const raw = express.raw({ type: () => true, limit: MAX_FILE_MB * 1024 * 1024, inflate: false });
    const readBody = (req, res, next) => raw(req, res, (err) => {
        if (err?.type === 'entity.too.large') return res.status(413).json({ error: `The file is larger than ${MAX_FILE_MB} MB.`, code: 'FILE_TOO_LARGE' });
        if (err) return res.status(400).json({ error: 'The file could not be received. Try again.', code: 'INVALID_FILE' });
        next();
    });
    const expired = (res) => res.status(410).json({ error: 'This preview has expired or was already used. Choose the file again. Nothing was saved.', code: 'PREVIEW_EXPIRED' });

    // express.json() has read a JSON body before; a map file is not JSON.
    router.post('/import-map/preview', requireApiAuth, editor, readBody, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const file = cleanFileName(req.query.file);
            const parsed = readMapFile(Buffer.isBuffer(req.body) ? req.body : null);
            const list = kmz.analyse(parsed);
            if (!list.length) return res.status(400).json({ error: 'There are no places or lines in this file.', code: 'INVALID_FILE' });
            const preview = kmz.summary(await kmz.plan(list, kmz.cleanOptions(), req.scope), list);
            const { token } = previews.put({ userId: req.session.id, oltId: null, file, items: list });
            res.json({ token, file, skipped: parsed.skipped, defaults: kmz.DEFAULTS, ...preview });
        } catch (err) {
            if (err instanceof MapFileError) return res.status(400).json({ error: err.message, code: 'INVALID_FILE' });
            console.error(err);
            res.status(500).json({ error: 'The file could not be read. Nothing was saved.' });
        }
    });

    const take = (req) => previews.take(req.body?.token, { userId: req.session.id, oltId: null });
    const busy = (res) => res.status(409).json({ error: 'This import is already running.', code: 'IMPORT_RUNNING' });

    router.post('/import-map/plan', requireApiAuth, editor, async (req, res) => {
        const entry = take(req);
        if (entry === 'busy') return busy(res);
        if (!entry) return expired(res);
        try {
            res.json(kmz.summary(await kmz.plan(entry.items, kmz.cleanOptions(req.body.options), req.scope), entry.items));
        } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'The file could not be checked. Nothing was saved.' });
        } finally { previews.release(req.body.token); }
    });

    router.post('/import-map/commit', requireApiAuth, editor, async (req, res) => {
        const entry = take(req);
        if (entry === 'busy') return busy(res);
        if (!entry) return expired(res);
        let done = false;
        await answer(res, async () => {
            const r = await kmz.commit(entry.items, kmz.cleanOptions(req.body.options), { session: req.session, scope: req.scope, file: entry.file });
            done = true;
            return r;
        }, { status: 201, out: r => ({ ok: true, ...r }) });
        if (done) previews.drop(req.body.token); else previews.release(req.body.token);
    });

    router.post('/import-map/discard', requireApiAuth, editor, (req, res) => {
        previews.discard(req.body?.token, { userId: req.session.id });
        res.json({ ok: true });
    });

    return router;
}

module.exports = { createNetworkItemRouter };
