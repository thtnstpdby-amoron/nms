// FTTH Map (phase 2A): read-only queries over the EXISTING topology tables
// (olt_areas, odps, onus). No new table and no column is used. This module
// contains SELECT statements only (enforced by test/ftth/safety.test.js).
// Writes, such as moving an ODP, go through the existing /api/topology routes.
'use strict';

const { pool } = require('../db/pool.js');
const ftthSchema = require('./ftthSchema.js');

async function listAreasForOlt(oltId) {
    const result = await pool.query(
        `SELECT id, name, description FROM olt_areas WHERE olt_id = $1 ORDER BY name ASC`,
        [oltId]
    );
    return result.rows;
}

// Every ODP of the OLT with its ports in use. The figure comes from the
// database (ftthSchema.usedPortsSql: ftth_odp_used() once the 2B schema is
// installed, so customers and ONUs are counted and never twice); the map
// shows it and does not compute its own.
async function listOdpsForOlt(oltId) {
    const installed = await ftthSchema.isInstalled();
    const result = await pool.query(
        `
        SELECT o.id, o.area_id, a.name AS area_name, o.name, o.description,
               o.latitude, o.longitude, o.splitter_ports, o.updated_at,
               ${ftthSchema.usedPortsSql(installed, 'o.id')} AS assigned_count
        FROM odps o
        JOIN olt_areas a ON a.id = o.area_id
        WHERE a.olt_id = $1
        ORDER BY a.name ASC, o.name ASC
        `,
        [oltId]
    );
    return result.rows;
}

// ONU -> ODP links confirmed by an operator (onus.odp_id). Only rows that
// have an ODP: the map never infers a link from PON or ONU numbers.
async function listOdpAssignments(oltId) {
    const result = await pool.query(
        `SELECT onu_index, odp_id FROM onus WHERE olt_id = $1 AND odp_id IS NOT NULL`,
        [oltId]
    );
    return result.rows;
}

module.exports = { listAreasForOlt, listOdpsForOlt, listOdpAssignments };
