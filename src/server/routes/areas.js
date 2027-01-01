

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const authService = require('../../services/authService.js');
const areaService = require('../../services/areaService.js');
const oltStore = require('../../olt/oltStore.js');
const deviceStore = require('../../devices/deviceStore.js');
const { scopeFor } = require('../../services/popScope.js');
const { logActivity } = require('../../services/activityLogger.js');

const router = express.Router();

function requireAreaManager(req, res, next) {
    if (authService.isSuperAdmin(req.session?.role)) return next();
    res.status(403).json({ error: 'You do not have permission to manage areas.' });
}

router.get('/', requireApiAuth, async (req, res) => {
    try {
        if (authService.isSuperAdmin(req.session.role)) {
            const areas = await areaService.getAreas();
            return res.json({ areas: areas.map(a => a.name), list: areas });
        }
        const own = Array.isArray(req.session.areas) ? req.session.areas : [];
        res.json({ areas: own, list: (await areaService.getAreas()).filter(a => own.includes(a.name)) });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load areas.' });
    }
});

// Full management listing: each area plus how many OLTs, routers, and
// users currently reference it.
router.get('/manage', requireApiAuth, requireAreaManager, async (req, res) => {
    try {
        const all = await areaService.getAreas();

        const olts = oltStore.getOlts();
        const routers = deviceStore.getRouters();
        const maps = (await areaService.mapAreas(await scopeFor(req.session, oltStore), oltStore.findOlt)).areas;

        const areas = await Promise.all(all.map(async (a) => ({
            id: a.id,
            name: a.name,
            oltCount: olts.filter(o => o.area === a.name).length,
            routerCount: routers.filter(r => r.area === a.name).length,
            mapAreaCount: maps.filter(m => m.pop === a.name).length,
            userCount: await areaService.countUsersInArea(a.name),
        })));

        res.json({ areas });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load areas.' });
    }
});

// The areas of the map and the POP area each belongs to.
router.get('/map', requireApiAuth, requireAreaManager, async (req, res) => {
    try {
        res.json(await areaService.mapAreas(await scopeFor(req.session, oltStore), oltStore.findOlt));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load the areas of the map.' });
    }
});

// { areas: [{ id, popAreaId }] }; popAreaId null: no POP area.
router.put('/map', requireApiAuth, requireAreaManager, async (req, res) => {
    const isId = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;
    const rows = Array.isArray(req.body?.areas) ? req.body.areas : [];
    if (!rows.length || rows.length > 5000 || !rows.every(r => isId(r?.id) && (r.popAreaId === null || isId(r.popAreaId)))) return res.status(400).json({ error: 'Choose the areas and a POP area.' });
    try {
        const all = await areaService.getAreas();
        if (rows.some(r => r.popAreaId !== null && !all.some(a => a.id === r.popAreaId))) return res.status(404).json({ error: 'This POP area no longer exists.' });
        const updated = await areaService.setMapAreas(rows);
        await logActivity({
            category: 'TOPOLOGY', action: 'SET_POP_AREA', status: 'SUCCESS', actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'olt_area', targetId: rows.length === 1 ? String(rows[0].id) : `${rows.length} areas`, detail: { areas: rows.slice(0, 200).map(r => ({ id: r.id, pop: all.find(a => a.id === r.popAreaId)?.name ?? null })) }, ipAddress: req.ip
        });
        res.json({ ok: true, updated });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to save the POP areas.' });
    }
});

router.post('/manage', requireApiAuth, requireAreaManager, async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        if (!name) return res.status(400).json({ error: 'Area name is required.' });

        const area = await areaService.ensureArea(name);

        res.status(201).json({ area });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to create area.' });
    }
});

router.patch('/manage/:id', requireApiAuth, requireAreaManager, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const newName = String(req.body?.name || '').trim();
        if (!newName) return res.status(400).json({ error: 'Area name is required.' });

        const existing = await areaService.getAreaById(id);
        if (!existing) return res.status(404).json({ error: 'Area not found.' });

        let renamed;
        try {
            renamed = await areaService.renameAreaRecord(id, newName);
        } catch (err) {
            if (err.code === 'AREA_NAME_TAKEN') return res.status(409).json({ error: err.message });
            throw err;
        }

        if (existing.name !== renamed.name) {
            const clearedOlts = oltStore.renameArea(existing.name, renamed.name);
            const clearedRouters = deviceStore.renameArea(existing.name, renamed.name);
            authService.renameAreaInSessions(existing.name, renamed.name);
            return res.json({ area: renamed, oltsUpdated: clearedOlts, routersUpdated: clearedRouters });
        }

        res.json({ area: renamed, oltsUpdated: 0, routersUpdated: 0 });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to rename area.' });
    }
});

router.delete('/manage/:id', requireApiAuth, requireAreaManager, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const existing = await areaService.getAreaById(id);
        if (!existing) return res.status(404).json({ error: 'Area not found.' });

        await areaService.deleteAreaRecord(id);

        // Devices referencing this area by name are left with no area
        // rather than a dangling reference to a name that no longer
        // exists in the canonical list. Users lose it automatically via
        // the user_areas foreign key's ON DELETE CASCADE.
        const clearedOlts = oltStore.renameArea(existing.name, '');
        const clearedRouters = deviceStore.renameArea(existing.name, '');
        authService.removeAreaFromSessions(existing.name);

        res.json({ deleted: existing, oltsCleared: clearedOlts, routersCleared: clearedRouters });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to delete area.' });
    }
});

module.exports = router;
