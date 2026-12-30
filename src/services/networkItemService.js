// The things along the cables: poles, closures, servers (POP), cable slack and
// others (ftth_points), and the cables themselves (ftth_cables).
'use strict';

const { pool } = require('../db/pool.js');
const { FtthRefusal, withOltWrite, insertSql, updateSql, diff } = require('./ftthAssetService.js');

const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);

const pointOut = (r) => ({
    id: r.id, kind: r.kind, name: r.name, typeLabel: r.type_label, areaId: r.area_id, areaName: r.area_name ?? null,
    latitude: Number(r.latitude), longitude: Number(r.longitude), notes: r.notes, updatedAt: iso(r.updated_at),
});
const cableOut = (r) => ({
    id: r.id, name: r.name, cableType: r.cable_type, coreCount: r.core_count, lengthM: r.length_m, path: r.path,
    fromKind: r.from_kind, fromId: r.from_id, toKind: r.to_kind, toId: r.to_id, notes: r.notes, updatedAt: iso(r.updated_at),
});

const POINT_SELECT = 'SELECT p.*, a.name AS area_name FROM ftth_points p LEFT JOIN olt_areas a ON a.id = p.area_id';

async function listPoints() {
    return (await pool.query(`${POINT_SELECT} ORDER BY p.kind, p.name, p.id`)).rows.map(pointOut);
}
async function listCables() {
    return (await pool.query('SELECT * FROM ftth_cables ORDER BY name, id')).rows.map(cableOut);
}

const TABLES = {
    point: { table: 'ftth_points', label: 'Point', out: pointOut, cols: ['kind', 'name', 'type_label', 'area_id', 'latitude', 'longitude', 'notes'] },
    cable: { table: 'ftth_cables', label: 'Cable', out: cableOut, cols: ['name', 'cable_type', 'core_count', 'from_kind', 'from_id', 'to_kind', 'to_id', 'notes'] },
};
const END_TABLES = { otb: 'ftth_otbs', odc: 'ftth_odcs', odp: 'odps', point: 'ftth_points' };

async function read(db, what, id) {
    const t = TABLES[what];
    const r = (await db.query(what === 'point' ? `${POINT_SELECT} WHERE p.id = $1` : `SELECT * FROM ${t.table} WHERE id = $1`, [id])).rows[0];
    return r ? t.out(r) : null;
}

const noOlt = { oltExists: () => true };

async function createPoint(values, session) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const q = insertSql('ftth_points', values);
        const row = (await db.query(q.text, q.values)).rows[0];
        await tx.audit({ session, action: 'CREATE_POINT', targetType: 'point', targetId: row.id, detail: { kind: row.kind, name: row.name } });
        return read(db, 'point', row.id);
    });
}

async function update(what, id, values, session) {
    const t = TABLES[what];
    return withOltWrite(null, noOlt, async (db, tx) => {
        const before = (await db.query(`SELECT * FROM ${t.table} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!before) throw new FtthRefusal(404, 'NOT_FOUND', `${t.label} not found.`);
        for (const end of ['from', 'to']) {
            const kind = values[`${end}_kind`];
            if (kind && !(await db.query(`SELECT 1 FROM ${END_TABLES[kind]} WHERE id = $1 FOR KEY SHARE`, [values[`${end}_id`]])).rows[0]) {
                throw new FtthRefusal(400, 'END_NOT_FOUND', 'The box at the end of this cable does not exist any more.', { field: end });
            }
        }
        if (Object.keys(values).length) {
            const q = updateSql(t.table, id, values);
            const after = (await db.query(q.text, q.values)).rows[0];
            await tx.audit({ session, action: `EDIT_${what.toUpperCase()}`, targetType: what, targetId: id, detail: { name: after.name, changes: diff(before, after, t.cols) } });
        }
        return read(db, what, id);
    });
}

async function remove(what, id, session) {
    const t = TABLES[what];
    return withOltWrite(null, noOlt, async (db, tx) => {
        const row = (await db.query(`DELETE FROM ${t.table} WHERE id = $1 RETURNING *`, [id])).rows[0];
        if (!row) throw new FtthRefusal(404, 'NOT_FOUND', `${t.label} not found.`);
        await tx.audit({ session, action: `DELETE_${what.toUpperCase()}`, targetType: what, targetId: id, detail: { kind: row.kind, name: row.name } });
        return t.out(row);
    });
}

module.exports = { listPoints, listCables, createPoint, update, remove };
