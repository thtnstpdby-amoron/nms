// GET /api/alerts, for SA(HAL) and lead technicians: the alerts of their areas,
// with filters that work together:
//   category   ONU_DELETED, ONU_OFFLINE, ONU_WEAK_SIGNAL, OLT_DISCONNECT, ROUTER_DISCONNECT, PPPOE_DISCONNECT
//   state      open (default) | closed | unread | all
//   area       name of an area
//   device     olt:<id> (with its ONUs) or router:<id> (with its PPPoE users)
//   days       only the last 1-90 days
//   q          words in the message, the device, the area, the client or the client number
//   before     id of the last alert shown: the next page;  limit  1-500 (50)
// -> { alerts, more, counts: { <category>: n }, areas }
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { canSeeAlerts } = require('../../utils/roles.js');
const notificationService = require('../../services/notificationService.js');

const router = express.Router();
const number = (v, max) => (v === undefined || v === '' ? null : /^\d{1,18}$/.test(v) && Number(v) >= 1 && Number(v) <= max ? Number(v) : NaN);

router.get('/', requireApiAuth, async (req, res) => {
    if (!canSeeAlerts(req.session.role)) return res.status(403).json({ error: 'Your role does not work with alerts.' });
    const bad = (error) => res.status(400).json({ error });
    const { category, state = 'open', area, device, q = '' } = req.query;
    if ([category, state, area, device, q].some(v => v !== undefined && (typeof v !== 'string' || v.length > 200))) return bad('Invalid filter.');
    if (category && !notificationService.CATEGORIES.includes(category)) return bad('Unknown category.');
    if (!Object.hasOwn(notificationService.LIST_STATES, state)) return bad('Unknown state.');
    const at = /^(olt|router):(.+)$/.exec(device ?? '');
    if (device && !at) return bad('Unknown device.');
    const days = number(req.query.days, 90), before = number(req.query.before, Number.MAX_SAFE_INTEGER), limit = number(req.query.limit, 500);
    if ([days, before, limit].some(Number.isNaN)) return bad('Invalid number.');
    try {
        res.set('Cache-Control', 'no-store');
        res.json(await notificationService.listAlerts(req.session, {
            category: category || null, state, area: area || null, device: at && { type: at[1], id: at[2] }, days, q, before, limit: limit ?? undefined
        }));
    } catch (err) {
        console.error('[NOTIFICATIONS] Alerts:', err.message);
        res.status(500).json({ error: 'Failed to load the alerts.' });
    }
});

module.exports = router;
