const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const oltStore = require('../../olt/oltStore.js');
const deviceStore = require('../../devices/deviceStore.js');
const topologyService = require('../../services/topologyService.js');
const areaService = require('../../services/areaService.js');
const { logActivity } = require('../../services/activityLogger.js');
const { canSeeDevice } = require('../../utils/areaAccess.js');
const { canAccessOlt, canEditNetwork, isSuperAdmin, hasOltAccess } = require('../../utils/roles.js');
const onuHistory = require('../../services/onuHistoryService.js');
const pppoeTraffic = require('../../services/pppoeTrafficService.js');
const onuWeb = require('../../services/onuWebGateway.js');
const ftthSchema = require('../../services/ftthSchema.js');
const { sendDbError } = require('../dbConflicts.js');
const ftthAssetService = require('../../services/ftthAssetService.js');
const { scopeFor, popForNewArea } = require('../../services/popScope.js');

const router = express.Router();

const VALID_SPLITTER_PORTS = [2, 4, 8, 16, 32, 64];

function parseSplitterPorts(raw) {
    if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
    const n = Number(raw);
    if (!Number.isInteger(n) || !VALID_SPLITTER_PORTS.includes(n)) {
        return { ok: false, error: `Splitter ports must be one of: ${VALID_SPLITTER_PORTS.join(', ')}.` };
    }
    return { ok: true, value: n };
}

// FTTH 2B: optional ODP -> ODC link. undefined = not part of the request;
// null / '' = unlink. Needs the 2B schema.
async function parseOdcId(body) {
    if (!body || body.odcId === undefined) return { ok: true, value: undefined };
    const raw = body.odcId;
    if (raw === null || raw === '') return { ok: true, value: null, needsSchema: true };
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0 || n > 2147483647) return { ok: false, error: 'ODC must be an ODC id or empty.' };
    return { ok: true, value: n, needsSchema: true };
}

async function odcLinkAllowed(odc, res) {
    if (!odc.ok) { res.status(400).json({ error: odc.error }); return false; }
    if (odc.needsSchema && !(await ftthSchema.isInstalled())) {
        res.status(400).json({ error: 'ODC links are not enabled on this server yet.', code: 'NOT_ENABLED' });
        return false;
    }
    return true;
}

function sendRefusal(res, err) {
    if (!(err instanceof ftthAssetService.FtthRefusal)) return false;
    res.status(err.status).json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) });
    return true;
}

const oltExists = (id) => !!oltStore.findOlt(id);

function requireTopologyEditor(req, res, next) {
    if (canEditNetwork(req.session?.role)) return next();
    res.status(403).json({ error: 'You do not have permission to edit topology.' });
}

// PPPoE accounts live on routers, not OLTs -- linking an ONU to one is a
// router-management action, not a topology-editing one, so it follows
// the same SA(HAL)-only rule as the PPPoE Secrets page itself
// rather than requireTopologyEditor (which also lets lead-technicians
// in, since that role only ever covers OLT-side topology).
function requireSuperAdmin(req, res, next) {
    if (isSuperAdmin(req.session?.role)) return next();
    res.status(403).json({ error: 'SA(HAL) permission is required.' });
}

// Read-only traffic for one ONU, from the PPPoE session interface of the
// account linked to it (see services/pppoeTrafficService.js). Reads server
// memory only: no router or OLT command is sent. Router data follows the
// router access rule (technicians have none).
const trafficLastReq = new Map();   // session id -> last request time
router.get('/olts/:oltId/onus/:onuIndex/traffic', requireApiAuth, async (req, res) => {
    if (!loadOlt(req.params.oltId, req, res)) return;
    const range = String(req.query.range || '5m');
    if (!pppoeTraffic.isValidRange(range)) {
        return res.status(400).json({ error: `range must be one of: ${Object.keys(pppoeTraffic.RANGES).join(', ')}` });
    }
    if (!onuHistory.isValidOnuIndex(req.params.onuIndex)) {
        return res.status(400).json({ error: 'Invalid ONU index.' });
    }
    // At most one read per second per login session.
    const sid = req.sessionToken || req.ip;
    const now = Date.now();
    if (now - (trafficLastReq.get(sid) || 0) < 1000) return res.status(429).json({ error: 'Too many requests.' });
    trafficLastReq.set(sid, now);
    if (trafficLastReq.size > 5000) trafficLastReq.clear();

    try {
        const link = await topologyService.getOnuPppoeLink(req.params.oltId, req.params.onuIndex);
        if (!link) return res.json({ available: false, reason: 'no-link' });
        const rtr = deviceStore.findRouter(link.routerId);
        if (!rtr) return res.json({ available: false, reason: 'router-missing', link: { routerId: link.routerId, username: link.username, source: link.source, confidence: link.confidence } });
        if (!canSeeDevice(req.session, 'router', rtr.area)) {
            return res.status(403).json({ error: 'You do not have access to router data.', reason: 'no-router-access' });
        }
        const data = pppoeTraffic.getTraffic(link.routerId, link.username, range, now);
        res.json({
            available: true,
            source: 'mikrotik-pppoe-interface',
            link: { routerId: link.routerId, routerName: rtr.name, username: link.username, source: link.source, confidence: link.confidence },
            ...data
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to read ONU traffic.' });
    }
});

// The current address of an ONU: its PPPoE session, else its ARP link.
async function findOnuAddress(oltId, onuIndex) {
    const link = await topologyService.getOnuPppoeLink(oltId, onuIndex);
    if (link) return pppoeTraffic.getActiveAddress(link.routerId, link.username);
    return topologyService.getOnuArpIp(oltId, onuIndex);
}

// A one-time link to the web page of the ONU, through this server.
router.post('/olts/:oltId/onus/:onuIndex/web', requireApiAuth, async (req, res) => {
    const { oltId, onuIndex } = req.params;
    const olt = loadOlt(oltId, req, res);
    if (!olt) return;
    if (!canEditNetwork(req.session.role)) return res.status(403).json({ error: 'Your role cannot open ONU web pages.' });
    if (!onuHistory.isValidOnuIndex(onuIndex)) return res.status(400).json({ error: 'Invalid ONU index.' });

    try {
        const url = await onuWeb.open({ nmsToken: req.sessionToken, findAddress: () => findOnuAddress(oltId, onuIndex) });
        await logActivity({
            category: 'OLT', action: 'OPEN_ONU_WEB', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'onu', targetId: onuIndex, detail: { oltId, oltName: olt.name, onuIndex },
        });
        res.json({ url });
    } catch (err) {
        if (err instanceof onuWeb.OnuWebError) return res.status(err.status).json({ error: err.message });
        console.error(err);
        res.status(500).json({ error: 'Failed to open the ONU web page.' });
    }
});

function loadOlt(oltId, req, res) {
    const olt = oltStore.findOlt(oltId);
    if (!olt) {
        res.status(404).json({ error: 'OLT not found.' });
        return null;
    }
    if (!canAccessOlt(req.session, olt)) {
        res.status(403).json({ error: 'You do not have access to this OLT.' });
        return null;
    }
    return olt;
}

router.get('/olts/:oltId/routers', requireApiAuth, requireSuperAdmin, async (req, res) => {
    const olt = loadOlt(req.params.oltId, req, res);
    if (!olt) return;
    try {
        const routerIds = await topologyService.listLinkedRouterIds(olt.id);
        res.json({ routerIds });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load linked routers.' });
    }
});

router.put('/olts/:oltId/routers', requireApiAuth, requireSuperAdmin, async (req, res) => {
    const olt = loadOlt(req.params.oltId, req, res);
    if (!olt) return;
    const routerIds = Array.isArray(req.body?.routerIds) ? [...new Set(req.body.routerIds.map(String))] : null;
    if (!routerIds) return res.status(400).json({ error: 'routerIds must be an array.' });

    for (const routerId of routerIds) {
        const target = deviceStore.findRouter(routerId);
        if (!target) return res.status(404).json({ error: `Router ${routerId} was not found.` });
        if (!canSeeDevice(req.session, 'router', target.area)) {
            return res.status(403).json({ error: 'You do not have access to one of the selected routers.' });
        }
    }

    try {
        const linkedRouterIds = await topologyService.setLinkedRouterIds(olt.id, routerIds);
        await logActivity({
            category: 'TOPOLOGY', action: 'SET_OLT_ROUTERS', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'olt', targetId: olt.id,
            detail: { oltId: olt.id, oltName: olt.name, routerIds: linkedRouterIds },
        });
        res.json({ routerIds: linkedRouterIds });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to save linked routers.' });
    }
});

// Areas and the ODPs in them: for the POP area they belong to (popScope.js).
router.use(['/areas', '/odps', '/olts/:oltId/areas', '/olts/:oltId/onus'], requireApiAuth, async (req, res, next) => {
    try { req.scope = await scopeFor(req.session, oltStore); next(); } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load the areas.' });
    }
});
const seesArea = (req, areaId) => hasOltAccess(req.session.role) && req.scope.sees(areaId);
const seesOlt = (req, oltId) => canAccessOlt(req.session, oltStore.findOlt(oltId));

function allowArea(areaId, req, res) {
    if (seesArea(req, areaId)) return true;
    res.status(403).json({ error: 'This area does not belong to your POP area.' });
    return false;
}
/** An ONU goes only on an ODP of the POP area of its OLT. */
function samePop(olt, areaId, req, res) {
    const pop = req.scope.popOf(areaId);
    if (!pop || !olt.area || pop === olt.area) return true;
    res.status(409).json({ error: `This ODP belongs to POP area “${pop}”, and the OLT to “${olt.area}”. Nothing was changed.`, code: 'OTHER_POP' });
    return false;
}
const withPop = (req, area) => ({ ...area, pop: req.scope.popOf(area.id) });

// ?free=1 adds the areas and ODPs that belong to no OLT yet.
router.get('/olts/:oltId/areas', requireApiAuth, async (req, res) => {
    if (!loadOlt(req.params.oltId, req, res)) return;
    try {
        const areas = await topologyService.listAreas(req.params.oltId, { free: req.query.free === '1' });
        res.json({ areas: areas.filter(a => seesArea(req, a.id)).map(a => withPop(req, a)) });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load areas.' });
    }
});

// Without an OLT in the path the area belongs to none: its ODPs follow their clients.
router.post(['/olts/:oltId/areas', '/areas'], requireApiAuth, requireTopologyEditor, async (req, res) => {
    const olt = req.params.oltId ? loadOlt(req.params.oltId, req, res) : undefined;
    if (olt === null) return;

    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Area name is required.' });

    try {
        const pop = olt ? { id: null } : await popForNewArea(req.session, req.body?.popAreaId);
        if (pop.error) return res.status(400).json({ error: pop.error, code: 'INVALID', details: { field: 'popAreaId' } });
        const area = await topologyService.createArea({
            oltId: olt?.id ?? null,
            popAreaId: pop.id,
            name,
            description: req.body?.description ?? null,
        });

        await logActivity({
            category: 'TOPOLOGY', action: 'CREATE_AREA', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'olt_area', targetId: String(area.id),
            detail: { oltId: area.olt_id, oltName: olt?.name ?? null, name },
        });

        res.status(201).json({ area });
    } catch (err) {
        console.error(err);
        if (err.code === '23505') return res.status(409).json({ error: 'An area with that name already exists.' });
        res.status(500).json({ error: 'Failed to create area.' });
    }
});

router.patch('/areas/:id', requireApiAuth, requireTopologyEditor, async (req, res) => {
    try {
        const existing = await topologyService.getArea(req.params.id);
        if (!existing) return res.status(404).json({ error: 'Area not found.' });
        if (!allowArea(existing.id, req, res)) return;
        // null takes the area away from its OLT, an id gives it to one.
        const oltId = req.body?.oltId === undefined ? undefined : req.body.oltId === null ? null : String(req.body.oltId);
        if (oltId && !loadOlt(oltId, req, res)) return;
        let popAreaId;
        if (req.body?.popAreaId !== undefined && (req.body.popAreaId || null) !== existing.pop_area_id) {
            const pop = await popForNewArea(req.session, req.body.popAreaId);
            if (pop.error) return res.status(400).json({ error: pop.error, code: 'INVALID', details: { field: 'popAreaId' } });
            popAreaId = pop.id;
        } else if (oltId === null && existing.olt_id !== null && existing.pop_area_id === null) {
            // Without its OLT the area stays in the same POP area.
            popAreaId = (await areaService.getAreas()).find(a => a.name === req.scope.popOf(existing.id))?.id;
        }

        const area = await topologyService.updateArea(req.params.id, {
            oltId, popAreaId,
            name: req.body?.name !== undefined ? String(req.body.name).trim() : undefined,
            description: req.body?.description,
        });

        await logActivity({
            category: 'TOPOLOGY', action: 'EDIT_AREA', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'olt_area', targetId: String(area.id),
            detail: { oltId: existing.olt_id, name: area.name },
        });

        res.json({ area });
    } catch (err) {
        console.error(err);
        if (err.code === '23505') return res.status(409).json({ error: 'An area with that name already exists.' });
        res.status(500).json({ error: 'Failed to update area.' });
    }
});

router.delete('/areas/:id', requireApiAuth, requireTopologyEditor, async (req, res) => {
    try {
        const existing = await topologyService.getArea(req.params.id);
        if (!existing) return res.status(404).json({ error: 'Area not found.' });
        if (!allowArea(existing.id, req, res)) return;

        await topologyService.deleteArea(req.params.id);

        await logActivity({
            category: 'TOPOLOGY', action: 'DELETE_AREA', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'olt_area', targetId: String(req.params.id),
            detail: { oltId: existing.olt_id, name: existing.name },
        });

        res.status(204).end();
    } catch (err) {
        console.error(err);
        if (await sendDbError(res, err, { op: 'delete-area', areaId: req.params.id })) return;
        res.status(500).json({ error: 'Failed to delete area.' });
    }
});

router.get('/areas/:areaId/odps', requireApiAuth, async (req, res) => {
    try {
        const area = await topologyService.getArea(req.params.areaId);
        if (!area) return res.status(404).json({ error: 'Area not found.' });
        if (!allowArea(area.id, req, res)) return;

        // ?oltId= : only the ODPs of that OLT, with free=1 also those of none.
        const { oltId, free } = req.query;
        const odps = (await topologyService.listOdps(req.params.areaId)).filter(o => (oltId
            ? o.olt_ids.includes(oltId) || (free === '1' && !o.olt_ids.length)
            : true));
        res.json({ odps: odps.map(o => ({ ...o, olt_ids: o.olt_ids.filter(id => seesOlt(req, id)) })) });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load ODPs.' });
    }
});

router.post('/areas/:areaId/odps', requireApiAuth, requireTopologyEditor, async (req, res) => {
    try {
        const area = await topologyService.getArea(req.params.areaId);
        if (!area) return res.status(404).json({ error: 'Area not found.' });
        if (!allowArea(area.id, req, res)) return;
        const olt = area.olt_id == null ? null : oltStore.findOlt(area.olt_id);

        const name = String(req.body?.name || '').trim();
        if (!name) return res.status(400).json({ error: 'ODP name is required.' });

        const splitterResult = parseSplitterPorts(req.body?.splitterPorts);
        if (!splitterResult.ok) return res.status(400).json({ error: splitterResult.error });

        const odc = await parseOdcId(req.body);
        if (!(await odcLinkAllowed(odc, res))) return;

        const values = {
            areaId: req.params.areaId,
            name,
            description: req.body?.description ?? null,
            latitude: req.body?.latitude ?? null,
            longitude: req.body?.longitude ?? null,
            splitterPorts: splitterResult.value,
        };
        // With an ODC: one transaction that locks the ODC (free output port)
        // and holds the shared OLT lock (see ftthAssetService.withOltWrite).
        const odp = odc.value != null
            ? (await ftthAssetService.createOdpWithOdc(area.olt_id, { ...values, odcId: odc.value }, { oltExists, scope: req.scope })).result
            : await topologyService.createOdp(values);

        await logActivity({
            category: 'TOPOLOGY', action: 'CREATE_ODP', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'odp', targetId: String(odp.id),
            detail: { oltId: area.olt_id, oltName: olt?.name ?? null, areaId: area.id, areaName: area.name, name, splitterPorts: splitterResult.value, ...(odc.value != null ? { odcId: odc.value } : {}) },
        });

        res.status(201).json({ odp });
    } catch (err) {
        console.error(err);
        if (sendRefusal(res, err)) return;
        if (err.code === '23505') return res.status(409).json({ error: 'An ODP with that name already exists in this area.' });
        res.status(500).json({ error: 'Failed to create ODP.' });
    }
});

router.patch('/odps/:id', requireApiAuth, requireTopologyEditor, async (req, res) => {
    try {
        const existing = await topologyService.getOdp(req.params.id);
        if (!existing) return res.status(404).json({ error: 'ODP not found.' });
        const area = await topologyService.getArea(existing.area_id);
        if (!allowArea(existing.area_id, req, res)) return;

        const splitterResult = parseSplitterPorts(req.body?.splitterPorts);
        if (req.body?.splitterPorts !== undefined) {
            if (!splitterResult.ok) return res.status(400).json({ error: splitterResult.error });

            // With the FTTH schema the database checks this (customers and ONUs,
            // under a row lock); the old ONU-only pre-check is for databases
            // without it.
            if (splitterResult.value !== null && !(await ftthSchema.isInstalled())) {
                const currentOnus = await topologyService.listOnusForOdp(req.params.id);
                if (currentOnus.length > splitterResult.value) {
                    return res.status(409).json({
                        error: `Can't set splitter to ${splitterResult.value} ports -- this ODP already has ${currentOnus.length} ONUs assigned. Reassign some first.`,
                    });
                }
            }
        }

        const odc = await parseOdcId(req.body);
        if (!(await odcLinkAllowed(odc, res))) return;

        const updates = {
            name: req.body?.name !== undefined ? String(req.body.name).trim() : undefined,
            description: req.body?.description,
            latitude: req.body?.latitude,
            longitude: req.body?.longitude,
            splitterPorts: req.body?.splitterPorts !== undefined ? splitterResult.value : undefined,
        };
        const odp = odc.value !== undefined
            ? (await ftthAssetService.updateOdpWithOdc(area.olt_id, Number(req.params.id), { ...updates, odcId: odc.value }, { oltExists, scope: req.scope })).result
            : await topologyService.updateOdp(req.params.id, updates);

        await logActivity({
            category: 'TOPOLOGY', action: 'EDIT_ODP', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'odp', targetId: String(odp.id),
            detail: { oltId: area.olt_id, name: odp.name, splitterPorts: odp.splitter_ports, ...(odc.value !== undefined ? { odcId: odc.value, previousOdcId: existing.odc_id ?? null } : {}) },
        });

        res.json({ odp });
    } catch (err) {
        console.error(err);
        if (sendRefusal(res, err)) return;
        if (err.code === '23505') return res.status(409).json({ error: 'An ODP with that name already exists in this area.' });
        if (await sendDbError(res, err, { op: 'splitter', odpId: req.params.id, requestedSplitter: parseSplitterPorts(req.body?.splitterPorts).value })) return;
        res.status(500).json({ error: 'Failed to update ODP.' });
    }
});

router.delete('/odps/:id', requireApiAuth, requireTopologyEditor, async (req, res) => {
    try {
        const existing = await topologyService.getOdp(req.params.id);
        if (!existing) return res.status(404).json({ error: 'ODP not found.' });
        const area = await topologyService.getArea(existing.area_id);
        if (!allowArea(existing.area_id, req, res)) return;

        await topologyService.deleteOdp(req.params.id);

        await logActivity({
            category: 'TOPOLOGY', action: 'DELETE_ODP', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'odp', targetId: String(req.params.id),
            detail: { oltId: area.olt_id, name: existing.name },
        });

        res.status(204).end();
    } catch (err) {
        console.error(err);
        if (await sendDbError(res, err, { op: 'delete-odp', odpId: req.params.id })) return;
        res.status(500).json({ error: 'Failed to delete ODP.' });
    }
});

router.get('/olts/:oltId/onus', requireApiAuth, async (req, res) => {
    if (!loadOlt(req.params.oltId, req, res)) return;
    try {
        const onus = await topologyService.listOnusForOlt(req.params.oltId);
        res.json({ onus });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load ONUs.' });
    }
});

router.get('/odps/:odpId/onus', requireApiAuth, async (req, res) => {
    try {
        const odp = await topologyService.getOdp(req.params.odpId);
        if (!odp) return res.status(404).json({ error: 'ODP not found.' });
        if (!allowArea(odp.area_id, req, res)) return;

        // The index of an ONU is unique per OLT only: ?oltId= gives those of one.
        const onus = (await topologyService.listOnusForOdp(req.params.odpId))
            .filter(o => (req.query.oltId ? o.olt_id === req.query.oltId : seesOlt(req, o.olt_id)));
        res.json({ onus });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load ONUs for ODP.' });
    }
});

router.patch('/olts/:oltId/onus/:onuIndex', requireApiAuth, requireTopologyEditor, async (req, res) => {
    const olt = loadOlt(req.params.oltId, req, res);
    if (!olt) return;

    try {
        let odpId = req.body?.odpId ?? null;

        if (odpId !== null) {
            const odp = await topologyService.getOdp(odpId);
            if (!odp) return res.status(400).json({ error: 'ODP not found.' });
            if (!allowArea(odp.area_id, req, res) || !samePop(olt, odp.area_id, req, res)) return;       // the ONU makes it an ODP of this OLT

            if (odp.splitter_ports != null && !(await ftthSchema.isInstalled())) {
                const currentOnus = await topologyService.listOnusForOdp(odpId);
                const alreadyThere = currentOnus.some(o => o.onu_index === req.params.onuIndex);
                if (!alreadyThere && currentOnus.length >= odp.splitter_ports) {
                    return res.status(409).json({
                        error: `This ODP's splitter is full (${odp.splitter_ports} of ${odp.splitter_ports} ports in use).`,
                    });
                }
            }
        }

        const onu = await topologyService.assignOnuToOdp(req.params.oltId, req.params.onuIndex, odpId);

        await logActivity({
            category: 'TOPOLOGY', action: 'ASSIGN_ONU_ODP', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'onu', targetId: req.params.onuIndex,
            detail: { oltId: req.params.oltId, oltName: olt.name, onuIndex: req.params.onuIndex, odpId },
        });

        res.json({ onu });
    } catch (err) {
        console.error(err);
        if (await sendDbError(res, err, { op: 'assign', oltId: req.params.oltId, odpId: req.body?.odpId ?? null, onuIndexes: [req.params.onuIndex] })) return;
        res.status(500).json({ error: 'Failed to assign ONU.' });
    }
});

router.post('/olts/:oltId/onus/bulk-assign', requireApiAuth, requireTopologyEditor, async (req, res) => {
    const olt = loadOlt(req.params.oltId, req, res);
    if (!olt) return;

    const onuIndexes = Array.isArray(req.body?.onuIndexes)
        ? req.body.onuIndexes.map(String).filter(Boolean)
        : [];
    if (onuIndexes.length === 0) {
        return res.status(400).json({ error: 'onuIndexes must be a non-empty array.' });
    }

    try {
        let odpId = req.body?.odpId ?? null;

        if (odpId !== null) {
            const odp = await topologyService.getOdp(odpId);
            if (!odp) return res.status(400).json({ error: 'ODP not found.' });
            if (!allowArea(odp.area_id, req, res) || !samePop(olt, odp.area_id, req, res)) return;       // the ONU makes it an ODP of this OLT

            if (odp.splitter_ports != null && !(await ftthSchema.isInstalled())) {
                const currentOnus = await topologyService.listOnusForOdp(odpId);
                const currentIndexes = new Set(currentOnus.map(o => o.onu_index));
                const newAdditions = onuIndexes.filter(idx => !currentIndexes.has(idx)).length;
                const projectedTotal = currentOnus.length + newAdditions;

                if (projectedTotal > odp.splitter_ports) {
                    const freeSlots = Math.max(0, odp.splitter_ports - currentOnus.length);
                    return res.status(409).json({
                        error: `This ODP's splitter only has ${freeSlots} free port(s) (out of ${odp.splitter_ports}) -- you're trying to add ${newAdditions}.`,
                    });
                }
            }
        }

        const onus = await topologyService.bulkAssignOnusToOdp(req.params.oltId, onuIndexes, odpId);

        await logActivity({
            category: 'TOPOLOGY', action: 'BULK_ASSIGN_ONU_ODP', status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'onu', targetId: onuIndexes.join(','),
            detail: { oltId: req.params.oltId, oltName: olt.name, onuIndexes, count: onuIndexes.length, odpId },
        });

        res.json({ onus });
    } catch (err) {
        console.error(err);
        if (await sendDbError(res, err, { op: 'bulk-assign', oltId: req.params.oltId, odpId: req.body?.odpId ?? null, onuIndexes, count: onuIndexes.length })) return;
        res.status(500).json({ error: 'Failed to bulk-assign ONUs.' });
    }
});

// Links an ONU manually to a PPPoE secret or a static ARP entry. Manual
// links are protected from the automatic MAC matching job.
router.put('/olts/:oltId/onus/:onuIndex/pppoe', requireApiAuth, requireSuperAdmin, async (req, res) => {
    const olt = loadOlt(req.params.oltId, req, res);
    if (!olt) return;

    const routerId = req.body?.routerId ? String(req.body.routerId) : null;
    const username = req.body?.username ? String(req.body.username).trim() : null;
    const arpIp = req.body?.arpIp ? String(req.body.arpIp).trim() : null;

    if (username && arpIp) {
        return res.status(400).json({ error: 'Choose either a PPPoE account or an ARP IP address.' });
    }
    if (routerId && !username && !arpIp) {
        return res.status(400).json({ error: 'Choose a PPPoE username or an ARP IP address when linking a router.' });
    }

    if (routerId) {
        const targetRouter = deviceStore.findRouter(routerId);
        if (!targetRouter) return res.status(404).json({ error: 'Router not found.' });
        if (!canSeeDevice(req.session, 'router', targetRouter.area)) {
            return res.status(403).json({ error: 'You do not have access to that router.' });
        }
    }

    try {
        const onu = arpIp
            ? await topologyService.setOnuArpLink(req.params.oltId, req.params.onuIndex, { routerId, ip: arpIp })
            : await topologyService.setOnuPppoeLink(req.params.oltId, req.params.onuIndex, { routerId, username });

        await logActivity({
            category: 'TOPOLOGY', action: arpIp ? 'LINK_ONU_ARP' : (routerId ? 'LINK_ONU_PPPOE' : 'UNLINK_ONU_PPPOE'), status: 'SUCCESS',
            actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
            targetType: 'onu', targetId: req.params.onuIndex,
            detail: { oltId: req.params.oltId, oltName: olt.name, onuIndex: req.params.onuIndex, routerId, username, arpIp },
        });

        res.json({ onu });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update the PPPoE link.' });
    }
});

// Read-only RX / status history for one ONU, from the metrics the poller
// already stores. Same OLT/area access rule as the other per-OLT reads.
router.get('/olts/:oltId/onus/:onuIndex/history', requireApiAuth, async (req, res) => {
    if (!loadOlt(req.params.oltId, req, res)) return;
    const range = String(req.query.range || '24h');
    if (!onuHistory.isValidRange(range)) {
        return res.status(400).json({ error: `range must be one of: ${Object.keys(onuHistory.RANGES).join(', ')}` });
    }
    if (!onuHistory.isValidOnuIndex(req.params.onuIndex)) {
        return res.status(400).json({ error: 'Invalid ONU index.' });
    }
    try {
        res.json(await onuHistory.getOnuHistory(req.params.oltId, req.params.onuIndex, range));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load ONU history.' });
    }
});

module.exports = router;
