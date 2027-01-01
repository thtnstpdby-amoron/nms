// The things along the cables: poles, closures, servers (POP), cable slack and
// others (ftth_points). The cables themselves are in cableService.js.
'use strict';

const { pool } = require('../db/pool.js');
const { FtthRefusal, withOltWrite, insertSql, updateSql, diff } = require('./ftthAssetService.js');
const cables = require('./cableService.js');

const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);

const pointOut = (r) => ({
    id: r.id, kind: r.kind, name: r.name, typeLabel: r.type_label, areaId: r.area_id, areaName: r.area_name ?? null,
    latitude: Number(r.latitude), longitude: Number(r.longitude), notes: r.notes, updatedAt: iso(r.updated_at),
});
const POINT_SELECT = 'SELECT p.*, a.name AS area_name FROM ftth_points p LEFT JOIN olt_areas a ON a.id = p.area_id';

async function listPoints() {
    return (await pool.query(`${POINT_SELECT} ORDER BY p.kind, p.name, p.id`)).rows.map(pointOut);
}
const COLS = ['kind', 'name', 'type_label', 'area_id', 'latitude', 'longitude', 'notes'];
async function read(db, id) {
    const r = (await db.query(`${POINT_SELECT} WHERE p.id = $1`, [id])).rows[0];
    return r ? pointOut(r) : null;
}
const gone = () => new FtthRefusal(404, 'NOT_FOUND', 'Point not found.');
const access = (row, scope) => { if (!scope.sees(row.area_id)) throw new FtthRefusal(403, 'NO_ACCESS', 'This is outside your POP areas.'); };

// After a point is saved: whoever saved it still sees it, and a pole takes the
// cables that pass it.
async function settle(db, row, before, scope) {
    if (!scope.sees(row.area_id)) throw new FtthRefusal(400, 'AREA_NEEDED', 'Choose an area that belongs to your POP area. Nothing was saved.', { field: 'areaId' });
    if (row.kind === 'pole' && (before?.kind !== 'pole' || before.latitude !== row.latitude || before.longitude !== row.longitude)) await cables.snapTo(db, row);
}

const noOlt = { oltExists: () => true };

async function create(values, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const q = insertSql('ftth_points', values);
        const row = (await db.query(q.text, q.values)).rows[0];
        await settle(db, row, null, scope);
        await tx.audit({ session, action: 'CREATE_POINT', targetType: 'point', targetId: row.id, detail: { kind: row.kind, name: row.name } });
        return read(db, row.id);
    });
}

async function update(id, values, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const before = (await db.query('SELECT * FROM ftth_points WHERE id = $1 FOR UPDATE', [id])).rows[0];
        if (!before) throw gone();
        access(before, scope);
        if (Object.keys(values).length) {
            const q = updateSql('ftth_points', id, values);
            const after = (await db.query(q.text, q.values)).rows[0];
            await settle(db, after, before, scope);
            await tx.audit({ session, action: 'EDIT_POINT', targetType: 'point', targetId: id, detail: { name: after.name, changes: diff(before, after, COLS) } });
        }
        return read(db, id);
    });
}

async function remove(id, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const row = (await db.query('DELETE FROM ftth_points WHERE id = $1 RETURNING *', [id])).rows[0];
        if (!row) throw gone();
        access(row, scope);
        await tx.audit({ session, action: 'DELETE_POINT', targetType: 'point', targetId: id, detail: { kind: row.kind, name: row.name } });
    });
}

module.exports = { listPoints, create, update, remove };
