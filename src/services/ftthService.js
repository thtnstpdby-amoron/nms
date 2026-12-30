// FTTH Map (phase 2A): read-only queries over the EXISTING topology tables
// (olt_areas, odps, onus). No new table and no column is used. This module
// contains SELECT statements only (enforced by test/ftth/safety.test.js).
// Writes, such as moving an ODP, go through the existing /api/topology routes.
'use strict';

const { pool } = require('../db/pool.js');
const ftthSchema = require('./ftthSchema.js');

// oltId null: of every OLT. Areas and ODPs without an OLT always come along;
// the route leaves out what the user may not see.
async function listAreas(oltId = null) {
    const result = await pool.query(
        `SELECT * FROM olt_areas WHERE $1::text IS NULL OR olt_id = $1 OR olt_id IS NULL ORDER BY name ASC`,
        [oltId]
    );
    return result.rows;
}

// Every ODP with its ports in use and the OLTs it serves. The figures come
// from the database (ftthSchema.usedPortsSql: ftth_odp_used() once the 2B
// schema is installed, so customers and ONUs are counted and never twice);
// the map shows them and does not compute its own.
async function listOdps(oltId = null) {
    const installed = await ftthSchema.isInstalled();
    const result = await pool.query(
        `
        SELECT * FROM (
            SELECT o.*, a.name AS area_name,
                   ${installed ? 'ftth_odp_olts(o.id)' : 'ARRAY[a.olt_id]'} AS olts,
                   ${ftthSchema.usedPortsSql(installed, 'o.id')} AS assigned_count
            FROM odps o
            JOIN olt_areas a ON a.id = o.area_id
        ) x
        WHERE $1::text IS NULL OR $1 = ANY(olts) OR olts = '{}'
        ORDER BY area_name ASC, name ASC
        `,
        [oltId]
    );
    return result.rows;
}

// ONU -> ODP links confirmed by an operator (onus.odp_id). Only rows that
// have an ODP: the map never infers a link from PON or ONU numbers.
async function listOdpAssignments(oltIds) {
    const result = await pool.query(
        `SELECT olt_id, onu_index, odp_id FROM onus WHERE olt_id = ANY($1::text[]) AND odp_id IS NOT NULL`,
        [oltIds]
    );
    return result.rows;
}

module.exports = { listAreas, listOdps, listOdpAssignments };
