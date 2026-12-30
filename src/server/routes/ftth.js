// FTTH Map API.
//
//   GET /api/ftth/map-config          basemap settings (no secrets)
//   GET /api/ftth/olts/:oltId/map     areas + ODPs + ONU->ODP links (DB, SELECT only);
//                                     with the 2B schema also OTBs, ODCs, customers
//   GET /api/ftth/map, /live          the same for all OLTs of the user
//   GET /api/ftth/olts/:oltId/live    ONU status from the poll state in memory
//
// Nothing in this file writes to the database, sends SNMP/SSH, or triggers
// a poll. Moving an ODP uses the existing PATCH /api/topology/odps/:id.
// OTB, ODC and customer records (phase 2B-2) are written by the routes in
// ftthAssets.js, mounted below with the same access rules. The customer
// trace and the CSV export (phase 2B-3a, read-only) are in ftthTraceExport.js;
// the CSV import (phase 2B-3c, adds new rows only) is in ftthImport.js.
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const roles = require('../../utils/roles.js');
const { buildLiveSnapshot } = require('../../services/ftthLiveStatus.js');
const ftthSchema = require('../../services/ftthSchema.js');
const ftthAssetService = require('../../services/ftthAssetService.js');
const { createFtthAssetRouter } = require('./ftthAssets.js');
const { createFtthTraceExportRouter } = require('./ftthTraceExport.js');
const { createFtthImportRouter } = require('./ftthImport.js');
const { createNetworkItemRouter } = require('./networkItems.js');
const networkItems = require('../../services/networkItemService.js');

// The map shows the network of the user's areas to every role; the OLT itself
// (name, PON ports, serials) only to those who work with OLTs.
const canAccessOlt = roles.inScope;
const canEditTopology = (session) => roles.canEditNetwork(session?.role);

// A pair is usable on the map only when both values are finite, in range and
// not the (0,0) placeholder. Anything else is "missing" or "invalid", and the
// ODP is listed without a marker instead of being drawn somewhere wrong.
function coordState(lat, lng) {
    if (lat == null && lng == null) return 'missing';
    const a = Number(lat);
    const b = Number(lng);
    if (lat == null || lng == null || !Number.isFinite(a) || !Number.isFinite(b)) return 'invalid';
    if (a < -90 || a > 90 || b < -180 || b > 180) return 'invalid';
    if (a === 0 && b === 0) return 'invalid';
    return 'ok';
}

// Satellite imagery: Esri World Imagery unless another provider is configured
// (see CONFIGURATION.md). The browser loads the tiles itself, so an access key
// inside the URL is visible to every signed-in user.
const ESRI_IMAGERY = {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?blankTile=false',     // 404 instead of a grey "no data" picture
    attribution: 'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener">Esri</a> | Esri, Maxar, Earthstar Geographics, and the GIS User Community'
};

function satelliteBasemap(env = process.env) {
    const url = (env.SATELLITE_TILE_URL || ESRI_IMAGERY.url).trim();
    if (url.toLowerCase() === 'off') return null;
    return {
        id: 'satellite',
        label: 'Satellite',
        url,
        attribution: env.SATELLITE_ATTRIBUTION || (url === ESRI_IMAGERY.url ? ESRI_IMAGERY.attribution : ''),
        maxZoom: 22,
        maxNativeZoom: 19         // closer than this, and where a tile is missing, the map enlarges the last one
    };
}

function mapConfig() {
    const satellite = satelliteBasemap();
    return {
        basemaps: [{
            id: 'osm',
            label: 'Map',
            url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
            maxZoom: 22,
            maxNativeZoom: 19
        }, ...(satellite ? [satellite] : [])],
        liveRefreshMs: 30000
    };
}

// deps: oltStore ({ findOlt }), ftthService, getOltConnection(oltId) -> conn,
// now() for tests.
function createFtthRouter({ oltStore, ftthService, getOltConnection, now = Date.now }) {
    const router = express.Router();

    function loadOlt(req, res) {
        const olt = oltStore.findOlt(req.params.oltId);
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

    router.get('/map-config', requireApiAuth, (req, res) => {
        res.json(mapConfig());
    });

    // Which ONU hangs on which ODP: the links made in Topology, and for the
    // other ONUs the ODP of the client who uses them.
    function allLinks(links, customers) {
        const key = (oltId, onuIndex) => `${oltId}|${onuIndex}`;
        const out = links.map(l => ({ oltId: l.olt_id, onuIndex: String(l.onu_index), odpId: l.odp_id }));
        const known = new Set(out.map(l => key(l.oltId, l.onuIndex)));
        for (const c of customers) {
            if (c.onuIndex && c.odpId && !known.has(key(c.oltId, c.onuIndex))) out.push({ oltId: c.oltId, onuIndex: String(c.onuIndex), odpId: c.odpId });
        }
        return out;
    }

    // The network this user sees, of one OLT or of all of them (only = null).
    // Boxes without an OLT yet are always part of it. oltIds: the OLTs a box
    // serves, as far as the user may know them; oltId: the first of them.
    async function networkOf(session, only) {
        const mine = only ? [only] : oltStore.getOlts().filter(o => canAccessOlt(session, o));
        const ids = new Set(mine.map(o => o.id));
        const oltId = only?.id ?? null;
        const installed = await ftthSchema.isInstalled();
        const [areas, odps, links, assets, customers, points, cables] = await Promise.all([
            ftthService.listAreas(oltId),
            ftthService.listOdps(oltId),
            ftthService.listOdpAssignments([...ids]),
            installed ? ftthAssetService.listForMap(oltId) : { otbs: [], odcs: [] },
            installed ? ftthAssetService.listCustomers([...ids]) : [],
            installed ? networkItems.listPoints() : [],
            installed ? networkItems.listCables() : []
        ]);
        const sees = (olts) => roles.inScopeOfAny(session, olts, oltStore.findOlt);
        const owners = (olts) => { const mineOf = olts.filter(id => ids.has(id)); return { oltId: mineOf[0] ?? null, oltIds: mineOf }; };
        const boxes = (rows) => rows.filter(r => sees(r.oltIds)).map(r => ({ ...r, ownOltId: r.oltId, ...owners(r.oltIds) }));
        const visibleOdps = odps.filter(o => sees(o.olts));
        const otbs = boxes(assets.otbs);
        const odcs = boxes(assets.odcs);
        const seenArea = (id) => id == null || !hiddenAreas.has(id);
        const hiddenAreas = new Set(areas.filter(a => a.olt_id != null && !sees([a.olt_id])).map(a => a.id));
        const shownPoints = points.filter(p => seenArea(p.areaId));
        const shown = {
            otb: new Set(otbs.map(x => x.id)), odc: new Set(odcs.map(x => x.id)),
            odp: new Set(visibleOdps.map(x => x.id)), point: new Set(shownPoints.map(x => x.id))
        };
        const seenEnd = (kind, id) => kind == null || shown[kind].has(id);
        return {
            areas: areas.filter(a => !hiddenAreas.has(a.id)).map(a => ({ id: a.id, name: a.name, code: a.code ?? null, description: a.description ?? null, oltId: a.olt_id })),
            odps: visibleOdps.map(o => {
                const state = coordState(o.latitude, o.longitude);
                return {
                    ...owners(o.olts),
                    id: o.id,
                    areaId: o.area_id,
                    areaName: o.area_name,
                    name: o.name,
                    description: o.description ?? null,
                    latitude: state === 'ok' ? Number(o.latitude) : null,
                    longitude: state === 'ok' ? Number(o.longitude) : null,
                    coordState: state,
                    splitterPorts: o.splitter_ports ?? null,
                    // Ports in use as the database counts them (customers + ONUs).
                    usedPorts: Number(o.assigned_count) || 0,
                    assignedCount: Number(o.assigned_count) || 0,
                    odcId: o.odc_id ?? null,
                    updatedAt: o.updated_at ?? null
                };
            }),
            links: allLinks(links, customers),
            ftth: { installed },
            otbs, odcs, customers,
            points: shownPoints,
            // A cable shows when at least one end is visible, or none is known.
            cables: cables.filter(c => (c.fromKind == null && c.toKind == null) || (c.fromKind && seenEnd(c.fromKind, c.fromId)) || (c.toKind && seenEnd(c.toKind, c.toId)))
        };
    }

    const permissions = (session) => ({ canEdit: canEditTopology(session), canEditCustomers: roles.canEditCustomers(session.role) });
    // Only non-secret OLT fields. No IP, port, community or SSH data.
    const oltFields = (session, olt) => ({
        id: olt.id, name: roles.hasOltAccess(session.role) || roles.canEditCustomers(session.role) ? olt.name : null,
        area: olt.area ?? null, vendorProfile: olt.vendorProfile ?? null
    });
    const liveOf = (session, olt) => {
        const snap = buildLiveSnapshot(getOltConnection(olt.id), now());
        if (!roles.hasOltAccess(session.role)) for (const o of snap.onus) { o.ponLabel = null; o.ponId = null; o.onuId = null; }
        return snap;
    };

    router.get('/olts/:oltId/map', requireApiAuth, async (req, res) => {
        const olt = loadOlt(req, res);
        if (!olt) return;
        try {
            res.json({ olt: oltFields(req.session, olt), ...permissions(req.session), ...await networkOf(req.session, olt), generatedAt: new Date(now()).toISOString() });
        } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'Failed to load map data.' });
        }
    });

    // The same for every OLT of the user in one answer.
    router.get('/map', requireApiAuth, async (req, res) => {
        try {
            const olts = oltStore.getOlts().filter(o => canAccessOlt(req.session, o));
            res.json({ olts: olts.map(o => oltFields(req.session, o)), ...permissions(req.session), ...await networkOf(req.session, null), generatedAt: new Date(now()).toISOString() });
        } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'Failed to load map data.' });
        }
    });

    router.get('/olts/:oltId/live', requireApiAuth, (req, res) => {
        const olt = loadOlt(req, res);
        if (!olt) return;
        res.set('Cache-Control', 'no-store');
        res.json(liveOf(req.session, olt));
    });

    router.get('/live', requireApiAuth, (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ olts: oltStore.getOlts().filter(o => canAccessOlt(req.session, o)).map(o => ({ oltId: o.id, ...liveOf(req.session, o) })) });
    });

    // Phase 2B-2: OTB, ODC, customers, ODP ports, nearest ODP.
    router.use(createFtthAssetRouter({ oltStore, getOltConnection, canAccessOlt, canEditTopology }));

    // Phase 2B-3a: customer trace and CSV export (read-only).
    router.use(createFtthTraceExportRouter({ oltStore, getOltConnection, canAccessOlt, canEditTopology, now }));

    // Phase 2B-3c: CSV import (preview without writing, then all-or-nothing).
    router.use(createFtthImportRouter({ oltStore, getOltConnection, canAccessOlt, canEditTopology, now }));

    // Poles, closures and other points, cables, and the import of map files.
    router.use(createNetworkItemRouter({ oltStore, canEditTopology, now }));

    return router;
}

module.exports = { createFtthRouter, canAccessOlt, canEditTopology, coordState, mapConfig };
