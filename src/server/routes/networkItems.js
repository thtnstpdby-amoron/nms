// Poles, closures and other points, cables, and the import of map files.
// Mounted inside the /api/ftth router (routes/ftth.js); GET /map shows them.
//
//   POST   /points      PATCH /points/:id    DELETE /points/:id
//   PATCH  /cables/:id  DELETE /cables/:id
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
const kmz = require('../../services/kmzImportService.js');
const { readMapFile, MapFileError } = require('../../services/kmlReader.js');
const { PreviewStore } = require('../../services/ftthImportService.js');
const { describeFtthError } = require('../ftthConflicts.js');
const { broadcastActivity } = require('../../services/activityLogger.js');
const { cleanFileName } = require('./ftthImport.js');

const MAX_FILE_MB = 20;

function createNetworkItemRouter({ canEditTopology, now = Date.now }) {
    const router = express.Router();
    const previews = new PreviewStore({ now, ttlMs: 30 * 60_000, max: 4 });

    const editor = (req, res, next) => (canEditTopology(req.session) ? next()
        : res.status(403).json({ error: 'You do not have permission to edit the FTTH network.' }));
    const idOf = (req, res, next) => {
        const n = Number(req.params.id);
        if (!Number.isInteger(n) || n < 1 || n > 2147483647) return res.status(404).json({ error: 'Not found.' });
        req.itemId = n;
        next();
    };

    async function answer(res, run, { status = 200, out } = {}) {
        try {
            const { result, logged } = await run();
            broadcastActivity(logged);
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

    router.post('/points', requireApiAuth, editor, (req, res) => {
        const v = V.parsePoint(req.body);
        if (!v.ok) return bad(res, v);
        return answer(res, () => items.createPoint(v.value, req.session), { status: 201, out: point => ({ point }) });
    });
    for (const what of ['point', 'cable']) {
        router.patch(`/${what}s/:id`, requireApiAuth, editor, idOf, (req, res) => {
            const v = what === 'point' ? V.parsePoint(req.body, { partial: true }) : V.parseCable(req.body);
            if (!v.ok) return bad(res, v);
            return answer(res, () => items.update(what, req.itemId, v.value, req.session), { out: x => ({ [what]: x }) });
        });
        router.delete(`/${what}s/:id`, requireApiAuth, editor, idOf, (req, res) => answer(res, () => items.remove(what, req.itemId, req.session), { status: 204 }));
    }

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
            const preview = kmz.summary(await kmz.plan(list, kmz.cleanOptions()), list);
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
            res.json(kmz.summary(await kmz.plan(entry.items, kmz.cleanOptions(req.body.options)), entry.items));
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
            const r = await kmz.commit(entry.items, kmz.cleanOptions(req.body.options), { session: req.session, file: entry.file });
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
