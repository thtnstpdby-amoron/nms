

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const authService = require('../../services/authService.js');
const areaService = require('../../services/areaService.js');
const oltStore = require('../../olt/oltStore.js');
const deviceStore = require('../../devices/deviceStore.js');

const router = express.Router();

function requireAreaManager(req, res, next) {
    if (authService.isSuperAdmin(req.session?.role)) return next();
    res.status(403).json({ error: 'You do not have permission to manage areas.' });
}

router.get('/', requireApiAuth, async (req, res) => {
    try {
        if (authService.isSuperAdmin(req.session.role)) {
            const areas = await areaService.getAreas();
            return res.json({ areas: areas.map(a => a.name) });
        }
        res.json({ areas: Array.isArray(req.session.areas) ? req.session.areas : [] });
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

        const areas = await Promise.all(all.map(async (a) => ({
            id: a.id,
            name: a.name,
            oltCount: olts.filter(o => o.area === a.name).length,
            routerCount: routers.filter(r => r.area === a.name).length,
            userCount: await areaService.countUsersInArea(a.name),
        })));

        res.json({ areas });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load areas.' });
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
