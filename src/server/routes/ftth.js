// FTTH Map API.
//
//   GET /api/ftth/map-config          basemap settings (no secrets)
//   GET /api/ftth/olts/:oltId/map     areas + ODPs + ONU->ODP links (DB, SELECT only);
//                                     with the 2B schema also OTBs, ODCs, customers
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
const { buildLiveSnapshot } = require('../../services/ftthLiveStatus.js');
const ftthSchema = require('../../services/ftthSchema.js');
const ftthAssetService = require('../../services/ftthAssetService.js');
const { createFtthAssetRouter } = require('./ftthAssets.js');
const { createFtthTraceExportRouter } = require('./ftthTraceExport.js');
const { createFtthImportRouter } = require('./ftthImport.js');

// Same rules as src/server/routes/topology.js (canAccessOlt and
// requireTopologyEditor). Repeated here so that file is not changed in 2A;
// test/ftth/routes.test.js checks both behave the same.
function canAccessOlt(session, olt) {
    if (!session || !olt) return false;
    if (session.role === 'SA(HAL)') return true;
    if (!olt.area) return false;
    return Array.isArray(session.areas) && session.areas.includes(olt.area);
}

function canEditTopology(session) {
    const role = session?.role;
    return role === 'admin' || role === 'SA(HAL)' || role === 'lead-technician';
}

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
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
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
        maxZoom: 19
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
            maxZoom: 19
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

    router.get('/olts/:oltId/map', requireApiAuth, async (req, res) => {
        const olt = loadOlt(req, res);
        if (!olt) return;
        try {
            const [areas, odps, links] = await Promise.all([
                ftthService.listAreasForOlt(olt.id),
                ftthService.listOdpsForOlt(olt.id),
                ftthService.listOdpAssignments(olt.id)
            ]);
            // Phase 2B assets, only when the 2B schema is installed.
            const installed = await ftthSchema.isInstalled();
            const assets = installed ? await ftthAssetService.listForMap(olt.id) : null;
            res.json({
                // Only non-secret OLT fields. No IP, port, community or SSH data.
                olt: { id: olt.id, name: olt.name, area: olt.area ?? null, vendorProfile: olt.vendorProfile ?? null },
                canEdit: canEditTopology(req.session),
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
                links: links.map(l => ({ onuIndex: String(l.onu_index), odpId: l.odp_id })),
                ftth: { installed },
                otbs: assets?.otbs ?? [],
                odcs: assets?.odcs ?? [],
                customers: assets?.customers ?? [],
                generatedAt: new Date(now()).toISOString()
            });
        } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'Failed to load map data.' });
        }
    });

    router.get('/olts/:oltId/live', requireApiAuth, (req, res) => {
        const olt = loadOlt(req, res);
        if (!olt) return;
        res.set('Cache-Control', 'no-store');
        res.json(buildLiveSnapshot(getOltConnection(olt.id), now()));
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
