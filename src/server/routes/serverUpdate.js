// Version and update of this server. SA(HAL) only.
//
//   GET  /api/server            version, whether updates from here are on, the last run
//   GET  /api/server/releases   newer versions (?fresh=1 asks GitHub again)
//   POST /api/server/update     { tag }
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { isSuperAdmin } = require('../../utils/roles.js');
const updates = require('../../services/updateService.js');
const { logActivity } = require('../../services/activityLogger.js');
const logger = require('../../utils/logger.js');

const router = express.Router();
router.use(requireApiAuth, (req, res, next) => isSuperAdmin(req.session.role) ? next() : res.status(403).json({ error: 'SA(HAL) permission is required.' }));

const failed = (res, err) => {
    if (err instanceof updates.UpdateRefusal) return res.status(err.status).json({ error: err.message, code: err.code });
    logger.error('UPDATE', err.message);
    res.status(500).json({ error: 'The update could not be started.' });
};

router.get('/', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(updates.status());
});

router.get('/releases', async (req, res) => {
    try { res.json({ releases: await updates.newer({ fresh: req.query.fresh === '1' }) }); } catch (err) { failed(res, err); }
});

router.post('/update', async (req, res) => {
    const from = updates.status().version;
    try {
        await updates.start(req.body?.tag);
        await logActivity({
            category: 'SYSTEM', action: 'UPDATE_SERVER', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'server', targetId: req.body.tag, detail: { from, to: req.body.tag }, ipAddress: req.ip
        }).catch(err => logger.warn('UPDATE', `Could not write activity log: ${err.message}`));
        res.status(202).json({ ok: true });
    } catch (err) { failed(res, err); }
});

module.exports = router;
