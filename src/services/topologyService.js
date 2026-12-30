const { pool } = require('../db/pool.js');
const logger = require('../utils/logger.js');
const ftthSchema = require('./ftthSchema.js');

// r2 (DB-1): a client taken from the pool emits 'error' when its connection is lost while it is
// checked out (database restart, terminated session, broken socket). Without a listener Node
// stops the whole process. The query in progress fails with the same error, so the listener only
// records it; release() then hands the error to the pool, which destroys the broken client
// instead of reusing it.
async function checkoutClient() {
    const client = await pool.connect();
    let lost = null;
    const onError = (err) => {
        if (lost) return;
        lost = err;
        logger.error('DB', `Connection lost during a transaction: ${err.message}`);
    };
    client.on('error', onError);
    return {
        client,
        release() {
            client.removeListener('error', onError);
            client.release(lost || undefined);
        },
    };
}

// The areas of an OLT, and those without an OLT that have an ODP with a client
// of this one. free: also the other areas without an OLT.
async function listAreas(oltId, { free = false } = {}) {
    const installed = await ftthSchema.isInstalled();
    const result = await pool.query(
        `SELECT * FROM olt_areas a WHERE olt_id = $1
            ${installed ? `OR (olt_id IS NULL AND ($2 OR EXISTS (SELECT 1 FROM odps o WHERE o.area_id = a.id AND $1 = ANY(ftth_odp_olts(o.id)))))` : 'AND $2::boolean IS NOT NULL'}
          ORDER BY name ASC`,
        [oltId, free]
    );
    return result.rows;
}

async function listLinkedRouterIds(oltId) {
    const result = await pool.query(
        `SELECT router_id FROM olt_router_links WHERE olt_id = $1 ORDER BY router_id`,
        [oltId]
    );
    return result.rows.map(row => row.router_id);
}

async function setLinkedRouterIds(oltId, routerIds) {
    const uniqueIds = [...new Set((routerIds || []).map(String).filter(Boolean))];
    const { client, release } = await checkoutClient();
    try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM olt_router_links WHERE olt_id = $1`, [oltId]);
        if (uniqueIds.length) {
            await client.query(
                `INSERT INTO olt_router_links (olt_id, router_id)
                 SELECT $1, router_id FROM unnest($2::text[]) AS router_id`,
                [oltId, uniqueIds]
            );
        }
        await client.query('COMMIT');
        return uniqueIds;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        release();
    }
}

async function deleteRouterLinks({ oltId = null, routerId = null } = {}) {
    if (oltId) await pool.query(`DELETE FROM olt_router_links WHERE olt_id = $1`, [oltId]);
    if (routerId) await pool.query(`DELETE FROM olt_router_links WHERE router_id = $1`, [routerId]);
}

async function getArea(id) {
    const result = await pool.query(
        `SELECT * FROM olt_areas WHERE id = $1`,
        [id]
    );
    return result.rows[0] ?? null;
}

async function createArea({ oltId, name, description = null }) {
    const result = await pool.query(
        `
        INSERT INTO olt_areas (olt_id, name, description)
        VALUES ($1, $2, $3)
        RETURNING *
        `,
        [oltId, name, description]
    );
    return result.rows[0];
}

async function updateArea(id, updates) {
    const existing = await getArea(id);
    if (!existing) return null;

    const name = updates.name !== undefined ? updates.name : existing.name;
    const description = updates.description !== undefined ? updates.description : existing.description;

    const result = await pool.query(
        `
        UPDATE olt_areas
        SET name = $1, description = $2, olt_id = $4, updated_at = now()
        WHERE id = $3
        RETURNING *
        `,
        [name, description, id, updates.oltId !== undefined ? updates.oltId : existing.olt_id]
    );
    return result.rows[0];
}

async function deleteArea(id) {
    await pool.query(`DELETE FROM olt_areas WHERE id = $1`, [id]);
}

// assigned_count = ports in use (customers + ONUs, each pair once), read
// from the database (ftthSchema.usedPortsSql). used_ports/free_ports are the
// same figure spelled out for the UI; free_ports is null when the splitter
// size is not recorded.
async function listOdps(areaId) {
    const installed = await ftthSchema.isInstalled();
    const result = await pool.query(
        `
        SELECT d.*, x.used AS assigned_count, x.used AS used_ports,
               ${installed ? 'ftth_odp_olts(d.id)' : 'ARRAY(SELECT olt_id FROM olt_areas WHERE id = d.area_id)'} AS olt_ids,
               CASE WHEN d.splitter_ports IS NULL THEN NULL ELSE GREATEST(d.splitter_ports - x.used, 0) END AS free_ports
        FROM odps d
        CROSS JOIN LATERAL (SELECT ${ftthSchema.usedPortsSql(installed, 'd.id')} AS used) x
        WHERE d.area_id = $1
        ORDER BY d.name ASC
        `,
        [areaId]
    );
    return result.rows;
}

// One ODP's name, splitter size and ports in use (for error messages).
async function getOdpUsage(odpId) {
    const installed = await ftthSchema.isInstalled();
    const result = await pool.query(
        `SELECT d.id, d.name, d.splitter_ports, ${ftthSchema.usedPortsSql(installed, 'd.id')} AS used_ports
           FROM odps d WHERE d.id = $1`,
        [odpId]
    );
    return result.rows[0] ?? null;
}

// Customers on an ODP, or on any ODP of an area (for a 409 answer). Empty
// when the FTTH schema is not installed.
async function listCustomersBlocking({ odpId = null, areaId = null } = {}, limit = 20) {
    if (!(await ftthSchema.isInstalled())) return { total: 0, customers: [] };
    const where = odpId != null ? 'c.odp_id = $1' : 'd.area_id = $1';
    const result = await pool.query(
        `SELECT c.customer_code, c.name, c.odp_port, d.id AS odp_id, d.name AS odp_name, count(*) OVER () AS total
           FROM ftth_customers c JOIN odps d ON d.id = c.odp_id
          WHERE ${where}
          ORDER BY d.name, c.odp_port NULLS LAST, c.customer_code
          LIMIT $2`,
        [odpId != null ? odpId : areaId, limit]
    );
    return {
        total: Number(result.rows[0]?.total ?? 0),
        customers: result.rows.map(r => ({ code: r.customer_code, name: r.name, port: r.odp_port, odpId: r.odp_id, odpName: r.odp_name })),
    };
}

// The customers bound to some ONUs of one OLT, with the customer's ODP.
async function listOnuBindings(oltId, onuIndexes) {
    if (!(await ftthSchema.isInstalled()) || !onuIndexes?.length) return [];
    const result = await pool.query(
        `SELECT c.onu_index, c.customer_code, c.name, c.odp_id, d.name AS odp_name
           FROM ftth_customers c LEFT JOIN odps d ON d.id = c.odp_id
          WHERE c.olt_id = $1 AND c.onu_index = ANY($2::text[])
          ORDER BY c.onu_index`,
        [oltId, onuIndexes]
    );
    return result.rows.map(r => ({ onuIndex: r.onu_index, code: r.customer_code, name: r.name, odpId: r.odp_id, odpName: r.odp_name }));
}

// The customer holding the highest port on an ODP (splitter shrink refused).
async function getHighestCustomerPort(odpId) {
    if (!(await ftthSchema.isInstalled())) return null;
    const result = await pool.query(
        `SELECT customer_code, name, odp_port FROM ftth_customers
          WHERE odp_id = $1 AND odp_port IS NOT NULL ORDER BY odp_port DESC LIMIT 1`,
        [odpId]
    );
    const r = result.rows[0];
    return r ? { code: r.customer_code, name: r.name, port: r.odp_port } : null;
}

async function getOdp(id, db = pool) {
    const result = await db.query(
        `SELECT * FROM odps WHERE id = $1`,
        [id]
    );
    return result.rows[0] ?? null;
}

// odcId (FTTH 2B) is written only when given; without the 2B schema the
// column does not exist and callers never pass it. `db` lets FTTH code run
// this inside its own transaction (see ftthAssetService.withOltWrite).
async function createOdp({ areaId, name, description = null, latitude = null, longitude = null, splitterPorts = null, odcId }, db = pool) {
    const withOdc = odcId !== undefined;
    const result = await db.query(
        `
        INSERT INTO odps (area_id, name, description, latitude, longitude, splitter_ports${withOdc ? ', odc_id' : ''})
        VALUES ($1, $2, $3, $4, $5, $6${withOdc ? ', $7' : ''})
        RETURNING *
        `,
        [areaId, name, description, latitude, longitude, splitterPorts, ...(withOdc ? [odcId] : [])]
    );
    return result.rows[0];
}

async function updateOdp(id, updates, db = pool) {
    const existing = await getOdp(id, db);
    if (!existing) return null;

    const name = updates.name !== undefined ? updates.name : existing.name;
    const description = updates.description !== undefined ? updates.description : existing.description;
    const latitude = updates.latitude !== undefined ? updates.latitude : existing.latitude;
    const longitude = updates.longitude !== undefined ? updates.longitude : existing.longitude;
    const splitterPorts = updates.splitterPorts !== undefined ? updates.splitterPorts : existing.splitter_ports;

    const withOdc = updates.odcId !== undefined;
    const result = await db.query(
        `
        UPDATE odps
        SET name = $1, description = $2, latitude = $3, longitude = $4, splitter_ports = $5, updated_at = now()${withOdc ? ', odc_id = $7' : ''}
        WHERE id = $6
        RETURNING *
        `,
        [name, description, latitude, longitude, splitterPorts, id, ...(withOdc ? [updates.odcId] : [])]
    );
    return result.rows[0];
}

async function deleteOdp(id) {
    await pool.query(`DELETE FROM odps WHERE id = $1`, [id]);
}

async function listOnusForOlt(oltId) {
    const result = await pool.query(
        `
        SELECT
            o.id, o.olt_id, o.onu_index, o.odp_id, o.created_at, o.updated_at,
            o.pppoe_router_id, o.pppoe_username,
            o.pppoe_mac_source, o.pppoe_mac_confidence, o.pppoe_mac_updated_at,
            o.arp_router_id, o.arp_ip, o.arp_mac_source, o.arp_mac_confidence, o.arp_updated_at,
            d.name AS odp_name,
            d.splitter_ports AS odp_splitter_ports,
            d.area_id AS area_id,
            a.name AS area_name
        FROM onus o
        LEFT JOIN odps d ON d.id = o.odp_id
        LEFT JOIN olt_areas a ON a.id = d.area_id
        WHERE o.olt_id = $1
        ORDER BY o.onu_index ASC
        `,
        [oltId]
    );
    return result.rows;
}

async function listOnusForOdp(odpId) {
    const result = await pool.query(
        `SELECT * FROM onus WHERE odp_id = $1 ORDER BY onu_index ASC`,
        [odpId]
    );
    return result.rows;
}

async function assignOnuToOdp(oltId, onuIndex, odpId) {
    const result = await pool.query(
        `
        INSERT INTO onus (olt_id, onu_index, odp_id)
        VALUES ($1, $2, $3)
        ON CONFLICT (olt_id, onu_index)
        DO UPDATE SET odp_id = EXCLUDED.odp_id, updated_at = now()
        RETURNING *
        `,
        [oltId, onuIndex, odpId]
    );
    return result.rows[0];
}

async function bulkAssignOnusToOdp(oltId, onuIndexes, odpId) {
    if (!Array.isArray(onuIndexes) || onuIndexes.length === 0) return [];

    const result = await pool.query(
        `
        INSERT INTO onus (olt_id, onu_index, odp_id)
        SELECT $1, idx, $3
        FROM unnest($2::text[]) AS idx
        ON CONFLICT (olt_id, onu_index)
        DO UPDATE SET odp_id = EXCLUDED.odp_id, updated_at = now()
        RETURNING *
        `,
        [oltId, onuIndexes, odpId]
    );
    return result.rows;
}

// Read-only: the PPPoE account linked to one ONU, with how the link was made.
async function getOnuPppoeLink(oltId, onuIndex) {
    const r = await pool.query(
        `SELECT pppoe_router_id, pppoe_username, pppoe_mac_source, pppoe_mac_confidence, pppoe_mac_updated_at
           FROM onus WHERE olt_id = $1 AND onu_index = $2`,
        [oltId, onuIndex]
    );
    const row = r.rows[0];
    if (!row || !row.pppoe_router_id || !row.pppoe_username) return null;
    return {
        routerId: row.pppoe_router_id,
        username: row.pppoe_username,
        source: row.pppoe_mac_source ?? null,
        confidence: row.pppoe_mac_confidence ?? null,
        updatedAt: row.pppoe_mac_updated_at ?? null
    };
}

// Address of an ONU that is linked by ARP (no PPPoE), or null.
async function getOnuArpIp(oltId, onuIndex) {
    const { rows } = await pool.query('SELECT arp_ip FROM onus WHERE olt_id = $1 AND onu_index = $2', [oltId, onuIndex]);
    return rows[0]?.arp_ip ?? null;
}

async function setOnuPppoeLink(oltId, onuIndex, { routerId = null, username = null } = {}) {
    const result = await pool.query(
        `
        INSERT INTO onus (olt_id, onu_index, pppoe_router_id, pppoe_username, pppoe_mac_source, pppoe_mac_confidence, pppoe_mac_updated_at)
        VALUES ($1, $2, $3, $4, CASE WHEN $3::text IS NULL THEN NULL ELSE 'manual' END, CASE WHEN $3::text IS NULL THEN NULL ELSE 'manual' END, CASE WHEN $3::text IS NULL THEN NULL ELSE now() END)
        ON CONFLICT (olt_id, onu_index)
        DO UPDATE SET pppoe_router_id = EXCLUDED.pppoe_router_id, pppoe_username = EXCLUDED.pppoe_username,
                      pppoe_mac_source = EXCLUDED.pppoe_mac_source, pppoe_mac_confidence = EXCLUDED.pppoe_mac_confidence,
                      pppoe_mac_updated_at = EXCLUDED.pppoe_mac_updated_at, updated_at = now()
        RETURNING *
        `,
        [oltId, onuIndex, routerId, username]
    );
    return result.rows[0];
}

async function setOnuArpLink(oltId, onuIndex, { routerId = null, ip = null } = {}) {
    const result = await pool.query(
        `
        INSERT INTO onus (olt_id, onu_index, arp_router_id, arp_ip, arp_mac_source, arp_mac_confidence, arp_updated_at)
        VALUES ($1, $2, $3, $4, CASE WHEN $3::text IS NULL THEN NULL ELSE 'manual' END, CASE WHEN $3::text IS NULL THEN NULL ELSE 'manual' END, CASE WHEN $3::text IS NULL THEN NULL ELSE now() END)
        ON CONFLICT (olt_id, onu_index)
        DO UPDATE SET arp_router_id = EXCLUDED.arp_router_id, arp_ip = EXCLUDED.arp_ip,
                      arp_mac_source = EXCLUDED.arp_mac_source, arp_mac_confidence = EXCLUDED.arp_mac_confidence,
                      arp_updated_at = EXCLUDED.arp_updated_at, updated_at = now()
        RETURNING *
        `,
        [oltId, onuIndex, routerId, ip]
    );
    return result.rows[0];
}

async function attachTopologyToOnus(oltId, onus) {
    if (!Array.isArray(onus) || onus.length === 0) return onus ?? [];

    try {
        const registryRows = await listOnusForOlt(oltId);
        const byIndex = new Map(registryRows.map(r => [r.onu_index, r]));

        const missing = onus.filter(o => !byIndex.has(o.index));
        if (missing.length > 0) {
            const values = [];
            const placeholders = missing.map((o, i) => {
                values.push(oltId, o.index);
                return `($${i * 2 + 1}, $${i * 2 + 2})`;
            }).join(', ');

            await pool.query(
                `INSERT INTO onus (olt_id, onu_index) VALUES ${placeholders} ON CONFLICT (olt_id, onu_index) DO NOTHING`,
                values
            );
        }

        return onus.map(onu => {
            const row = byIndex.get(onu.index);
            return {
                ...onu,
                odpId: row?.odp_id ?? null,
                odpName: row?.odp_name ?? null,
                odpSplitterPorts: row?.odp_splitter_ports ?? null,
                areaId: row?.area_id ?? null,
                areaName: row?.area_name ?? null,
                pppoeRouterId: row?.pppoe_router_id ?? null,
                pppoeUsername: row?.pppoe_username ?? null,
                pppoeMacSource: row?.pppoe_mac_source ?? null,
                pppoeMacConfidence: row?.pppoe_mac_confidence ?? null,
                pppoeMacUpdatedAt: row?.pppoe_mac_updated_at ?? null,
                arpRouterId: row?.arp_router_id ?? null,
                arpIp: row?.arp_ip ?? null,
                arpMacSource: row?.arp_mac_source ?? null,
                arpMacConfidence: row?.arp_mac_confidence ?? null,
                arpUpdatedAt: row?.arp_updated_at ?? null,
            };
        });
    } catch (err) {
        logger.error('TOPOLOGY', `Failed to attach ODP/area info for OLT ${oltId}: ${err.message}`);
        return onus.map(onu => ({
            ...onu,
            odpId: null,
            odpName: null,
            odpSplitterPorts: null,
            areaId: null,
            areaName: null,
            pppoeRouterId: null,
            pppoeUsername: null,
            pppoeMacSource: null,
            pppoeMacConfidence: null,
            pppoeMacUpdatedAt: null,
            arpRouterId: null,
            arpIp: null,
            arpMacSource: null,
            arpMacConfidence: null,
            arpUpdatedAt: null,
        }));
    }
}

// FTTH assets (OTB, ODC, customers) still attached to an OLT, grouped.
async function getOltFtthDependents(oltId, db = pool) {
    if (!(await ftthSchema.isInstalled(db))) return { total: 0, otb: [], odc: [], customer: [] };
    const result = await db.query(`SELECT kind, id, code, name FROM ftth_olt_dependents($1)`, [oltId]);
    const out = { total: result.rows.length, otb: [], odc: [], customer: [] };
    for (const r of result.rows) out[r.kind]?.push({ id: r.id, code: r.code, name: r.name });
    return out;
}

// Lock key shared by everything that must not interleave with deleting an
// OLT. FTTH CRUD (2B-2) must take pg_advisory_xact_lock_shared on the same
// key and check that the OLT still exists before inserting an asset.
const OLT_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('nms-olt:' || $1, 0))`;
// Shared mode of the same lock, for FTTH writes (ftthAssetService).
const OLT_LOCK_SHARED_SQL = `SELECT pg_advisory_xact_lock_shared(hashtextextended('nms-olt:' || $1, 0))`;

class OltHasFtthAssetsError extends Error {
    constructor(dependents) {
        super('OLT still has FTTH assets');
        this.code = 'OLT_HAS_FTTH_ASSETS';
        this.dependents = dependents;
    }
}

// Delete an OLT's topology in ONE transaction and only if no FTTH asset is
// attached. `removeOlt` (removing the OLT from oltlist.json) runs inside the
// transaction, right before COMMIT: if anything fails, nothing is deleted
// and the caller keeps (or restores) the OLT. Throws OltHasFtthAssetsError
// or the database error; never swallows a failure.
async function deleteOltWithTopology(oltId, { removeOlt } = {}) {
    const { client, release } = await checkoutClient();
    try {
        await client.query('BEGIN');
        await client.query(OLT_LOCK_SQL, [oltId]);
        const dependents = await getOltFtthDependents(oltId, client);
        if (dependents.total > 0) throw new OltHasFtthAssetsError(dependents);
        await client.query(`DELETE FROM onus WHERE olt_id = $1`, [oltId]);
        await client.query(`DELETE FROM olt_areas WHERE olt_id = $1`, [oltId]);
        await client.query(`DELETE FROM olt_router_links WHERE olt_id = $1`, [oltId]);
        if (removeOlt) await removeOlt();
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        release();
    }
}

// Legacy cleanup: logs and swallows errors. No longer used by delete-olt
// (see deleteOltWithTopology); kept unchanged for compatibility.
async function deleteTopologyForOlt(oltId) {
    const { client, release } = await checkoutClient();
    try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM onus WHERE olt_id = $1`, [oltId]);
        await client.query(`DELETE FROM olt_areas WHERE olt_id = $1`, [oltId]);
        await client.query(`DELETE FROM olt_router_links WHERE olt_id = $1`, [oltId]);
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        logger.error('TOPOLOGY', `Failed to clean up topology for deleted OLT ${oltId}: ${err.message}`);
    } finally {
        release();
    }
}

module.exports = {
    listLinkedRouterIds,
    setLinkedRouterIds,
    deleteRouterLinks,
    listAreas,
    getArea,
    createArea,
    updateArea,
    deleteArea,

    listOdps,
    getOdpUsage,
    listCustomersBlocking,
    listOnuBindings,
    getHighestCustomerPort,
    getOdp,
    createOdp,
    updateOdp,
    deleteOdp,

    listOnusForOlt,
    getOnuPppoeLink,
    listOnusForOdp,
    assignOnuToOdp,
    bulkAssignOnusToOdp,
    attachTopologyToOnus,
    setOnuPppoeLink,
    setOnuArpLink,
    getOnuArpIp,

    deleteTopologyForOlt,
    getOltFtthDependents,
    deleteOltWithTopology,
    OltHasFtthAssetsError,
    OLT_LOCK_SQL,
    OLT_LOCK_SHARED_SQL,
    checkoutClient,
};
