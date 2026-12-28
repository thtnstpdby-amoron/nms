const { pool } = require('../db/pool.js');

// PON labels (2026-12-23). Human-readable metadata per PON port (line name,
// location, note) for the PON Monitoring page. See
// src/db/migrations/2026-12-pon-labels.sql. Local NMS data only: nothing is
// read from or sent to the OLT, and SNMP/ONU data is not touched.
//
// Input rules (the same limits are enforced again by CHECK constraints):
//   * every value goes into SQL as a bind parameter, never into the SQL text;
//   * text is stored as typed (trimmed, control characters and line breaks
//     turned into spaces); HTML escaping is the page's job (esc()), so a
//     label like "Tiang <01>" stays exactly what the admin typed;
//   * a label needs at least one non-empty field; clearing all three is a
//     delete, which the page does explicitly.

const LIMITS = { lineName: 64, location: 128, note: 256 };
const FIELD_LABEL = { lineName: 'Nama jalur', location: 'Lokasi', note: 'Keterangan' };

class PonLabelError extends Error {
    constructor(message, field = null) {
        super(message);
        this.name = 'PonLabelError';
        this.field = field;
    }
}

function cleanText(value, field) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new PonLabelError(`${FIELD_LABEL[field]} must be text`, field);
    // eslint-disable-next-line no-control-regex
    const s = value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    // Count characters the way PostgreSQL's length() does (code points).
    if ([...s].length > LIMITS[field]) {
        throw new PonLabelError(`${FIELD_LABEL[field]} is too long (max ${LIMITS[field]} characters)`, field);
    }
    return s;
}

function intIn(value, min, max, field, name) {
    const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new PonLabelError(`${name} must be a whole number from ${min} to ${max}`, field);
    }
    return n;
}

function checkOltId(oltId) {
    if (typeof oltId !== 'string' || !oltId || oltId.length > 128) {
        throw new PonLabelError('Unknown OLT', 'oltId');
    }
    return oltId;
}

function portOf(input = {}) {
    return {
        frame: intIn(input.frame ?? 1, 0, 15, 'frame', 'Frame'),
        slot: intIn(input.slot, 0, 63, 'slot', 'Slot'),
        pon: intIn(input.pon, 1, 128, 'pon', 'PON')
    };
}

function fieldsOf(input = {}) {
    const f = {
        lineName: cleanText(input.lineName, 'lineName'),
        location: cleanText(input.location, 'location'),
        note: cleanText(input.note, 'note')
    };
    if (f.lineName == null && f.location == null && f.note == null) {
        throw new PonLabelError('Fill in at least one field (Nama jalur, Lokasi or Keterangan)', 'lineName');
    }
    return f;
}

function actorOf(actor) {
    return typeof actor === 'string' && actor ? actor.slice(0, 64) : null;
}

const COLS = 'frame, slot, pon_id, line_name, location, note, updated_by, created_at, updated_at';

function toApi(r) {
    return {
        frame: r.frame, slot: r.slot, pon: r.pon_id,
        lineName: r.line_name, location: r.location, note: r.note,
        updatedBy: r.updated_by, createdAt: r.created_at, updatedAt: r.updated_at
    };
}

async function listLabels(oltId) {
    checkOltId(oltId);
    const { rows } = await pool.query(
        `SELECT ${COLS} FROM olt_pon_labels WHERE olt_id = $1 ORDER BY frame, slot, pon_id`,
        [oltId]
    );
    return rows.map(toApi);
}

async function createLabel(oltId, input, actor = null) {
    checkOltId(oltId);
    const p = portOf(input);
    const f = fieldsOf(input);
    try {
        const { rows } = await pool.query(
            `INSERT INTO olt_pon_labels (olt_id, frame, slot, pon_id, line_name, location, note, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING ${COLS}`,
            [oltId, p.frame, p.slot, p.pon, f.lineName, f.location, f.note, actorOf(actor)]
        );
        return toApi(rows[0]);
    } catch (err) {
        if (err.code === '23505') {
            throw new PonLabelError(`PON ${p.slot}/${p.pon} already has a label. Reload the page and edit it.`, 'pon');
        }
        throw err;
    }
}

async function updateLabel(oltId, input, actor = null) {
    checkOltId(oltId);
    const p = portOf(input);
    const f = fieldsOf(input);
    const { rows } = await pool.query(
        `UPDATE olt_pon_labels
            SET line_name = $5, location = $6, note = $7, updated_by = $8, updated_at = now()
          WHERE olt_id = $1 AND frame = $2 AND slot = $3 AND pon_id = $4
          RETURNING ${COLS}`,
        [oltId, p.frame, p.slot, p.pon, f.lineName, f.location, f.note, actorOf(actor)]
    );
    if (!rows[0]) throw new PonLabelError(`PON ${p.slot}/${p.pon} has no label to update. Reload the page.`, 'pon');
    return toApi(rows[0]);
}

async function deleteLabel(oltId, input) {
    checkOltId(oltId);
    const p = portOf(input);
    const { rowCount } = await pool.query(
        `DELETE FROM olt_pon_labels WHERE olt_id = $1 AND frame = $2 AND slot = $3 AND pon_id = $4`,
        [oltId, p.frame, p.slot, p.pon]
    );
    if (!rowCount) throw new PonLabelError(`PON ${p.slot}/${p.pon} has no label to delete. Reload the page.`, 'pon');
    return { deleted: true, frame: p.frame, slot: p.slot, pon: p.pon };
}

module.exports = { PonLabelError, LIMITS, listLabels, createLabel, updateLabel, deleteLabel };
