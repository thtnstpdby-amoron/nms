// GET /api/problems: every ONU that is down or has a weak signal, over all OLTs
// of the user. Reads the last poll from memory; asks no device.
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { canAccessOlt } = require('../../utils/roles.js');
const { buildLiveSnapshot } = require('../../services/ftthLiveStatus.js');
const removedOnus = require('../../olt/removedOnus.js');
const { pool } = require('../../db/pool.js');

const SHOWN_PER_KIND = 200;
// The worst first: a broken fibre before a customer who switched the power off.
const KINDS = ['los', 'weak', 'offline', 'power'];

function kindOf(o) {
    const s = String(o.status).toLowerCase();
    if (s === 'los') return 'los';
    if (s === 'dying_gasp') return 'power';
    if (o.health === 'down') return 'offline';
    return s === 'online' && o.health === 'warning' ? 'weak' : null;
}

function createProblemsRouter({ oltStore, getOltConnection, now = Date.now }) {
    const router = express.Router();
    router.get('/', requireApiAuth, async (req, res) => {
        const olts = [];
        const found = { los: [], weak: [], offline: [], power: [] };
        for (const olt of oltStore.getOlts().filter(o => canAccessOlt(req.session, o))) {
            const snap = buildLiveSnapshot(getOltConnection(olt.id), now());
            if (!snap.link.fresh) { olts.push({ id: olt.id, name: olt.name, reason: snap.link.reason }); continue; }
            for (const o of snap.onus) {
                const kind = kindOf(o);
                if (!kind || removedOnus.isHidden(olt.id, o.index)) continue;
                found[kind].push({ kind, oltId: olt.id, oltName: olt.name, index: o.index, name: o.name || o.serial || o.index, pon: o.ponLabel, rxPowerDbm: o.rxPowerDbm, since: kind === 'weak' ? null : o.lastOffline });
            }
        }
        const counts = Object.fromEntries(KINDS.map(k => [k, found[k].length]));
        found.weak.sort((a, b) => a.rxPowerDbm - b.rxPowerDbm);
        const time = (o) => Date.parse(o.since) || 0;
        for (const k of ['los', 'offline', 'power']) found[k].sort((a, b) => time(b) - time(a));
        const onus = KINDS.flatMap(k => found[k].slice(0, SHOWN_PER_KIND));

        // The place helps on the way there; without it the list is still useful.
        try {
            const { rows } = await pool.query(
                `SELECT o.olt_id, o.onu_index, d.name FROM onus o JOIN odps d ON d.id = o.odp_id
                   JOIN unnest($1::text[], $2::text[]) AS x (olt_id, onu_index) ON x.olt_id = o.olt_id AND x.onu_index = o.onu_index`,
                [onus.map(o => o.oltId), onus.map(o => o.index)]);
            const odp = new Map(rows.map(r => [`${r.olt_id}|${r.onu_index}`, r.name]));
            for (const o of onus) o.odp = odp.get(`${o.oltId}|${o.index}`) ?? null;
        } catch (err) { console.error('[PROBLEMS] ODP names:', err.message); }
        res.set('Cache-Control', 'no-store');
        res.json({ olts, counts, onus });
    });
    return router;
}

module.exports = { createProblemsRouter };
