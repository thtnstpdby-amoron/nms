// Is the FTTH 2B schema (rev1) installed in this database?
//
// The application must run against both databases:
//  * WITH the 2B migration (rev1): capacity, conflicts and splitter changes
//    are enforced by database triggers, and ftth_odp_used() is the ONLY
//    formula for ODP port usage;
//  * WITHOUT it (schema.sql not applied yet): no FTTH tables exist, so no customer
//    can take a port, and port usage is simply the number of ONUs linked
//    to the ODP. That is what ftth_odp_used() returns too when there are no
//    customers, so both modes report the same number.
//
// usedPortsSql() is the one place in the application that decides how ODP
// usage is read. Neither the routes nor the frontend compute it themselves.
'use strict';

const { pool } = require('../db/pool.js');

const CACHE_MS = 30_000;
let cached = null;          // { installed, at }

async function isInstalled(db = pool) {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.installed;
    const r = await db.query(
        `SELECT to_regprocedure('ftth_odp_used(integer)') IS NOT NULL
            AND to_regprocedure('ftth_olt_dependents(text)') IS NOT NULL AS installed`
    );
    const installed = r.rows[0]?.installed === true;
    cached = { installed, at: Date.now() };
    return installed;
}

// SQL expression for "ports in use" on the ODP whose id is `${idExpr}`.
function usedPortsSql(installed, idExpr) {
    return installed
        ? `ftth_odp_used(${idExpr})`
        : `(SELECT count(*) FROM onus u_used WHERE u_used.odp_id = ${idExpr})::int`;
}

function resetCache() { cached = null; }

module.exports = { isInstalled, usedPortsSql, resetCache };
