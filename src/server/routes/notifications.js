

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const notificationService = require('../../services/notificationService.js');
const deviceStore = require('../../devices/deviceStore.js');
const oltStore = require('../../olt/oltStore.js');
const { canSeeDevice } = require('../../utils/areaAccess.js');

const router = express.Router();

router.get('/', requireApiAuth, async (req, res) => {
    try {
        const { deviceType, deviceId } = req.query;

        if (!deviceType || !deviceId) {
            return res.status(400).json({ error: 'deviceType and deviceId are required.' });
        }

        if (deviceType !== 'router' && deviceType !== 'olt') {
            return res.status(400).json({ error: 'Invalid deviceType.' });
        }

        const device = deviceType === 'router'
            ? deviceStore.findRouter(deviceId)
            : oltStore.findOlt(deviceId);

        if (!device && req.session.role !== 'SA(HAL)') {
            return res.status(404).json({ error: 'Device not found.' });
        }

        if (device && !canSeeDevice(req.session, deviceType, device.area ?? null)) {
            return res.status(403).json({ error: 'You do not have access to this device.' });
        }

        const notifications = await notificationService.getNotificationsForDevice(deviceType, deviceId, req.session);
        res.json({ notifications });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load device notifications.' });
    }
});

// POST /api/device-notifications/mark-all-read
// Marks every unread notification the logged-in user can see as read and
// answers with the result, so the UI only shows success once the database is
// updated. Idempotent: a repeat call returns updated: 0. Connected clients get
// a fresh 'notification-list' over the existing WebSocket when anything changed.
// Response: { updated, unreadActive } (unreadActive = the bell's count after).
router.post('/mark-all-read', requireApiAuth, async (req, res) => {
    try {
        const { updated } = await notificationService.markAllNotificationsRead(req.session);
        const unreadActive = await notificationService.getUnreadActiveCount(req.session);
        res.json({ updated, unreadActive });
        if (updated > 0) {
            notificationService.pushNotificationListsToClients()
                .catch(err => console.error('[NOTIFICATIONS] List refresh failed:', err.message));
        }
    } catch (err) {
        console.error('[NOTIFICATIONS] Failed to mark all notifications read:', err);
        res.status(500).json({ error: 'Failed to mark notifications as read.' });
    }
});

module.exports = router;
