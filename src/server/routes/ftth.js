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
        const out = links.map(l => ({ onuIndex: String(l.onu_index), odpId: l.odp_id }));
        const known = new Set(out.map(l => l.onuIndex));
        for (const c of customers) {
            if (c.onuIndex && c.odpId && !known.has(String(c.onuIndex))) out.push({ onuIndex: String(c.onuIndex), odpId: c.odpId });
        }
        return out;
    }

    async function networkOf(olt) {
        const [areas, odps, links] = await Promise.all([
            ftthService.listAreasForOlt(olt.id),
            ftthService.listOdpsForOlt(olt.id),
            ftthService.listOdpAssignments(olt.id)
        ]);
        // Phase 2B assets, only when the 2B schema is installed.
        const installed = await ftthSchema.isInstalled();
        const assets = installed ? await ftthAssetService.listForMap(olt.id) : null;
        return {
            areas: areas.map(a => ({ id: a.id, name: a.name, description: a.description ?? null })),
            odps: odps.map(o => {
                const state = coordState(o.latitude, o.longitude);
                return {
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
                    odcId: assets?.odpOdc[o.id] ?? null,
                    updatedAt: o.updated_at ?? null
                };
            }),
            links: allLinks(links, assets?.customers ?? []),
            ftth: { installed },
            otbs: assets?.otbs ?? [],
            odcs: assets?.odcs ?? [],
            customers: assets?.customers ?? [],
            generatedAt: new Date(now()).toISOString()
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
            res.json({ olt: oltFields(req.session, olt), ...permissions(req.session), ...await networkOf(olt), generatedAt: new Date(now()).toISOString() });
        } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'Failed to load map data.' });
        }
    });

    // The same for every OLT of the user in one answer: each row has its oltId.
    router.get('/map', requireApiAuth, async (req, res) => {
        try {
            const olts = oltStore.getOlts().filter(o => canAccessOlt(req.session, o));
            const all = { areas: [], odps: [], links: [], otbs: [], odcs: [], customers: [] };
            let installed = true;
            for (const olt of olts) {
                const net = await networkOf(olt);
                installed = net.ftth.installed;
                for (const key of Object.keys(all)) for (const row of net[key]) all[key].push({ oltId: olt.id, ...row });
            }
            res.json({ olts: olts.map(o => oltFields(req.session, o)), ...permissions(req.session), ...all, ftth: { installed }, generatedAt: new Date(now()).toISOString() });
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

    return router;
}

module.exports = { createFtthRouter, canAccessOlt, canEditTopology, coordState, mapConfig };
