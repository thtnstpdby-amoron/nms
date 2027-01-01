const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const authService = require('../../services/authService.js');
const backupService = require('../../services/backupService.js');
const cables = require('../../services/cableService.js');
const { logActivity } = require('../../services/activityLogger.js');
const logger = require('../../utils/logger.js');

const router = express.Router();

// Backup & Restore (spec section 21). SA(HAL) only: a restore replaces the
// whole database.
function requireAdmin(req, res, next) {
    if (authService.isSuperAdmin(req.session?.role)) return next();
    res.status(403).json({ error: 'You do not have permission to manage backups.' });
}

router.use(requireApiAuth, requireAdmin);

function logBackupActivity(req, action, status, targetId, detail = null) {
    return logActivity({
        category: 'BACKUP', action, status,
        actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
        targetType: 'backup', targetId, detail
    }).catch(err => logger.warn('BACKUP', `Could not write activity log: ${err.message}`));
}

router.get('/', async (req, res) => {
    try {
        res.json({ backups: await backupService.listBackups() });
    } catch (err) {
        logger.error('BACKUP', `List failed: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

router.post('/', async (req, res) => {
    try {
        const result = await backupService.createBackup({ actor: req.session.username, kind: 'manual' });
        await logBackupActivity(req, 'CREATE_BACKUP', 'SUCCESS', result.filename);
        res.json({ backup: result });
    } catch (err) {
        logger.error('BACKUP', `Create failed: ${err.message}`);
        await logBackupActivity(req, 'CREATE_BACKUP', 'FAILED', null, { error: err.message });
        res.status(500).json({ error: err.message });
    }
});

router.get('/:filename/download', (req, res) => {
    try {
        const full = backupService.downloadPath(req.params.filename);
        res.download(full, req.params.filename);
    } catch (err) {
        res.status(404).json({ error: err.message });
    }
});

router.post('/:filename/restore', async (req, res) => {
    try {
        const result = await backupService.restoreBackup(req.params.filename, { actor: req.session.username });
        await logBackupActivity(req, 'RESTORE_BACKUP', 'SUCCESS', req.params.filename, { safetyBackup: result.safetyBackup });
        // An older backup has cables that are not on the poles yet.
        await cables.adopt().catch(err => logger.error('FTTH', `The cables could not be put on the poles: ${err.message}`));
        res.json(result);
    } catch (err) {
        logger.error('BACKUP', `Restore failed: ${err.message}`);
        await logBackupActivity(req, 'RESTORE_BACKUP', 'FAILED', req.params.filename, { error: err.message });
        res.status(500).json({ error: err.message });
    }
});

router.delete('/:filename', async (req, res) => {
    try {
        const result = backupService.deleteBackup(req.params.filename);
        await logBackupActivity(req, 'DELETE_BACKUP', 'SUCCESS', req.params.filename);
        res.json(result);
    } catch (err) {
        res.status(404).json({ error: err.message });
    }
});

// Upload a backup archive to restore from (e.g. one downloaded from a
// different install, or moved off-box). The file is the whole request body
// (Content-Type: application/octet-stream), so no multipart parser is needed;
// it is streamed to disk and checked before it shows up in the list.
router.post('/upload', async (req, res) => {
    try {
        const { filename } = await backupService.receiveUpload(req);
        await logBackupActivity(req, 'UPLOAD_BACKUP', 'SUCCESS', filename);
        res.json({ filename });
    } catch (err) {
        logger.error('BACKUP', `Upload failed: ${err.message}`);
        await logBackupActivity(req, 'UPLOAD_BACKUP', 'FAILED', null, { error: err.message });
        if (res.destroyed) return;
        res.status(err.status || 500).json({ error: err.status ? err.message : 'The upload could not be saved.' });
    }
});

module.exports = router;
