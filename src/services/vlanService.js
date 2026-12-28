const { pool } = require('../db/pool.js');

// VLAN database module (spec section 8). See the comment on the `vlans`
// table in schema.sql: this is local metadata (name/type/description) for a
// VLAN id, not an attempt to re-implement VLAN provisioning over CLI --
// actual service-port/VLAN assignment already happens through the
// hardware-confirmed plans in zteConfig.js. This module only makes the
// numeric ids the OLT actually uses legible, and tracks which ONUs are on
// which VLAN (from data already read off the OLT elsewhere).

const TYPES = new Set(['internet', 'iptv', 'management', 'voip', 'other']);

function normalizeType(t) {
    const v = String(t ?? 'other').toLowerCase();
    return TYPES.has(v) ? v : 'other';
}

async function listVlans(oltId) {
    const { rows } = await pool.query(
        `SELECT v.*, COUNT(o.id) FILTER (WHERE o.vlan_id = v.vlan_id) AS onu_count
         FROM vlans v
         LEFT JOIN onus o ON o.olt_id = v.olt_id AND o.vlan_id = v.vlan_id
         WHERE v.olt_id = $1
         GROUP BY v.id
         ORDER BY v.vlan_id`,
        [oltId]
    );
    return rows.map(r => ({ ...r, onu_count: Number(r.onu_count) }));
}

// VLAN ids seen on real ONUs but with no metadata row yet -- surfaced so the
// admin can name them, rather than them silently not appearing anywhere.
async function listUndocumentedVlanIds(oltId) {
    const { rows } = await pool.query(
        `SELECT o.vlan_id, COUNT(*) AS onu_count
         FROM onus o
         LEFT JOIN vlans v ON v.olt_id = o.olt_id AND v.vlan_id = o.vlan_id
         WHERE o.olt_id = $1 AND o.vlan_id IS NOT NULL AND v.id IS NULL
         GROUP BY o.vlan_id
         ORDER BY o.vlan_id`,
        [oltId]
    );
    return rows.map(r => ({ vlan_id: r.vlan_id, onu_count: Number(r.onu_count) }));
}

class VlanError extends Error {
    constructor(message, field = null) {
        super(message);
        this.name = 'VlanError';
        this.field = field;
    }
}

function validate({ vlanId, name, vlanType, description }) {
    const id = Number(vlanId);
    if (!Number.isInteger(id) || id < 1 || id > 4094) {
        throw new VlanError('VLAN id must be an integer between 1 and 4094', 'vlanId');
    }
    if (name !== undefined && name !== null && String(name).length > 64) {
        throw new VlanError('Name is too long (max 64 characters)', 'name');
    }
    if (description !== undefined && description !== null && String(description).length > 256) {
        throw new VlanError('Description is too long (max 256 characters)', 'description');
    }
    return { id, name: name ?? null, vlanType: normalizeType(vlanType), description: description ?? null };
}

async function createVlan(oltId, input) {
    const v = validate(input);
    try {
        const { rows } = await pool.query(
            `INSERT INTO vlans (olt_id, vlan_id, name, vlan_type, description)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING *`,
            [oltId, v.id, v.name, v.vlanType, v.description]
        );
        return rows[0];
    } catch (err) {
        if (err.code === '23505') throw new VlanError(`VLAN ${v.id} already exists for this OLT`, 'vlanId');
        throw err;
    }
}

async function updateVlan(oltId, vlanId, input) {
    const v = validate({ ...input, vlanId });
    const { rows } = await pool.query(
        `UPDATE vlans SET name = $3, vlan_type = $4, description = $5, updated_at = now()
         WHERE olt_id = $1 AND vlan_id = $2
         RETURNING *`,
        [oltId, v.id, v.name, v.vlanType, v.description]
    );
    if (!rows[0]) throw new VlanError(`VLAN ${vlanId} is not registered for this OLT`, 'vlanId');
    return rows[0];
}

// Protects a VLAN that's actually in use (spec: "lindungi profil yang sedang
// digunakan ONU dari penghapusan tidak sengaja" -- the same rule the spec
// states for profiles applies here).
async function deleteVlan(oltId, vlanId) {
    const { rows: usage } = await pool.query(
        `SELECT COUNT(*) AS n FROM onus WHERE olt_id = $1 AND vlan_id = $2`,
        [oltId, vlanId]
    );
    const n = Number(usage[0].n);
    if (n > 0) {
        throw new VlanError(`${n} ONU(s) currently use VLAN ${vlanId} (as last read from the OLT). Reassign them before deleting.`, 'vlanId');
    }
    const { rowCount } = await pool.query(
        `DELETE FROM vlans WHERE olt_id = $1 AND vlan_id = $2`,
        [oltId, vlanId]
    );
    if (!rowCount) throw new VlanError(`VLAN ${vlanId} is not registered for this OLT`, 'vlanId');
    return { deleted: true };
}

// Called whenever an ONU's live config is read or changed elsewhere
// (oltSshManager.getOnuConfig), the same "cache what we just read" pattern
// olt_onu_pppoe already uses. vlanId may be null (freshly registered ONU with
// no service-port line yet, or a read that failed) -- that's recorded too,
// since it's still the truest thing we currently know.
async function upsertOnuVlan(oltId, onuIndex, vlanId) {
    await pool.query(
        `INSERT INTO onus (olt_id, onu_index, vlan_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (olt_id, onu_index)
         DO UPDATE SET vlan_id = EXCLUDED.vlan_id, updated_at = now()`,
        [oltId, onuIndex, vlanId]
    );
}

async function listOnusOnVlan(oltId, vlanId, { limit = 200 } = {}) {
    const { rows } = await pool.query(
        `SELECT onu_index, updated_at FROM onus WHERE olt_id = $1 AND vlan_id = $2 ORDER BY onu_index LIMIT $3`,
        [oltId, vlanId, Math.min(Number(limit) || 200, 1000)]
    );
    return rows;
}

module.exports = {
    VlanError, listVlans, listUndocumentedVlanIds, createVlan, updateVlan, deleteVlan,
    upsertOnuVlan, listOnusOnVlan
};
