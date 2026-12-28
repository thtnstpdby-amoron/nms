const logger = require('../utils/logger.js');
const { pool } = require('../db/pool.js');
const { encrypt, decrypt } = require('../utils/crypto.js');

// --------------------------------------------------------- Job History

async function recordJob(job) {
    try {
        await pool.query(`
            INSERT INTO olt_config_jobs
                (olt_id, olt_name, onu_index, kind, requested_by, status, commands, failed_step, error, saved, started_at, finished_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, now())
        `, [
            job.oltId, job.oltName ?? null, job.onuIndex ?? null, job.kind, job.requestedBy ?? null,
            job.status, JSON.stringify(job.commands ?? []), job.failedStep ?? null,
            job.error ?? null, job.saved ?? null, job.startedAt ?? new Date()
        ]);
    } catch (err) {
        logger.error('OLT-CONFIG', `Could not record config job: ${err.message}`);
    }
}

async function listJobs(oltId, { onuIndex = null, limit = 30 } = {}) {
    const { rows } = await pool.query(`
        SELECT id, olt_id, olt_name, onu_index, kind, requested_by, status, commands, failed_step, error, saved, started_at, finished_at
        FROM olt_config_jobs
        WHERE olt_id = $1 AND ($2::text IS NULL OR onu_index = $2)
        ORDER BY started_at DESC
        LIMIT $3
    `, [oltId, onuIndex, Math.min(Number(limit) || 30, 200)]);
    return rows;
}

// --------------------------------------------------------- PPPoE Cache

async function upsertPppoe(oltId, onuIndex, { username, vlanProfile = null }) {
    try {
        await pool.query(`
            INSERT INTO olt_onu_pppoe (olt_id, onu_index, username, vlan_profile, read_at)
            VALUES ($1, $2, $3, $4, now())
            ON CONFLICT (olt_id, onu_index) DO UPDATE SET
                username = EXCLUDED.username,
                vlan_profile = EXCLUDED.vlan_profile,
                read_at = now()
        `, [oltId, onuIndex, username ?? null, vlanProfile]);
    } catch (err) {
        logger.error('OLT-CONFIG', `Could not cache PPPoE username: ${err.message}`);
    }
}

async function deletePppoe(oltId, onuIndex) {
    try {
        await pool.query(`DELETE FROM olt_onu_pppoe WHERE olt_id = $1 AND onu_index = $2`, [oltId, onuIndex]);
    } catch (err) {
        logger.error('OLT-CONFIG', `Could not delete cached PPPoE username: ${err.message}`);
    }
}

async function getPppoe(oltId, onuIndex) {
    const { rows } = await pool.query(
        `SELECT username, vlan_profile, read_at FROM olt_onu_pppoe WHERE olt_id = $1 AND onu_index = $2`,
        [oltId, onuIndex]
    );
    return rows[0] ?? null;
}

async function listPppoeAges(oltId) {
    const { rows } = await pool.query(
        `SELECT onu_index, read_at FROM olt_onu_pppoe WHERE olt_id = $1`, [oltId]
    );
    return new Map(rows.map(r => [r.onu_index, new Date(r.read_at).getTime()]));
}

// --------------------------------------------------------- Unsaved Ledger

// The payload is what recoverUnsaved replays after an OLT reboot, so it has to
// keep the PPPoE password (a replayed registration is refused without one). It
// is stored encrypted, like the credentials in oltlist.json, and listing the
// ledger for the browser leaves it out completely.
function protectPayload(payload) {
    if (!payload?.pppoePassword) return payload || {};
    return { ...payload, pppoePassword: encrypt(String(payload.pppoePassword)) };
}

// Rows written before the password was encrypted are plain text; decrypt()
// returns those unchanged.
function revealPayload(payload) {
    if (!payload?.pppoePassword) return payload;
    return { ...payload, pppoePassword: decrypt(payload.pppoePassword) };
}

// Logs the JSON payload to the queue so it can be re-run later if the OLT crashes
async function recordUnsavedChange(oltId, targetType, targetId, operation, payload) {
    try {
        await pool.query(`
            INSERT INTO olt_unsaved_changes (olt_id, target_type, target_id, operation, payload)
            VALUES ($1, $2, $3, $4, $5::jsonb)
        `, [oltId, targetType, targetId, operation, JSON.stringify(protectPayload(payload))]);
    } catch (err) {
        logger.error('OLT-CONFIG', `Could not record unsaved change: ${err.message}`);
    }
}

// Fetches the queue chronologically to replay the exact sequence of events.
// Payloads are as stored: read them with revealPayload(), on the backend only.
async function getUnsavedChanges(oltId) {
    const { rows } = await pool.query(
        `SELECT id, target_type, target_id, operation, payload, created_at 
         FROM olt_unsaved_changes 
         WHERE olt_id = $1 
         ORDER BY created_at ASC`,
        [oltId]
    );
    return rows;
}

// The same list for the browser: never contains the PPPoE password.
async function listUnsavedChanges(oltId) {
    return (await getUnsavedChanges(oltId)).map(row => {
        if (!row.payload || typeof row.payload !== 'object') return row;
        const { pppoePassword, ...payload } = row.payload;
        return { ...row, payload };
    });
}

async function deleteUnsavedChange(id) {
    try {
        await pool.query(`DELETE FROM olt_unsaved_changes WHERE id = $1`, [id]);
    } catch (err) {
        logger.error('OLT-CONFIG', `Could not delete unsaved change ${id}: ${err.message}`);
    }
}

// Wipes the queue when an admin manually clicks "Write to Flash"
async function clearUnsavedChanges(oltId) {
    try {
        await pool.query(`DELETE FROM olt_unsaved_changes WHERE olt_id = $1`, [oltId]);
    } catch (err) {
        logger.error('OLT-CONFIG', `Could not clear unsaved changes: ${err.message}`);
    }
}

module.exports = { 
    recordJob, listJobs, 
    upsertPppoe, deletePppoe, getPppoe, listPppoeAges,
    recordUnsavedChange, getUnsavedChanges, listUnsavedChanges, revealPayload, deleteUnsavedChange, clearUnsavedChanges 
};