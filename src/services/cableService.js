// Cables with their cores, the way they go, and where an ODP gets its light
// from (schema.sql, 2027-01-02). The poles and boxes themselves are in
// networkItemService.js and ftthAssetService.js. scope: see popScope.js.
//
//   routes(ends)          possible ways between two places; saves nothing
//   create / setPath      a cable with its path; the path goes onto the poles
//   detail / updateCore   the cores: number, colour, where from, where to
//   feedOptions / setFeed ODC or ODP, port and core of an ODP
//   adopt                 puts cables that come from a map file on the poles
'use strict';

const { pool } = require('../db/pool.js');
const assets = require('./ftthAssetService.js');
const R = require('./cableRoutes.js');

const { FtthRefusal, withOltWrite, insertSql, updateSql, checkVisible } = assets;
const NEAR = 30;            // a cable this close to a box can be used there
const MEET = 30;            // two cables this close to one box can be joined in it
const TABLES = { otb: 'ftth_otbs', odc: 'ftth_odcs', odp: 'odps', point: 'ftth_points', customer: 'ftth_customers' };
const areaCols = (kind) => (kind === 'customer' ? 'NULL::int AS area_id, olt_id' : ['otb', 'odc'].includes(kind) ? 'area_id, olt_id' : 'area_id, NULL::text AS olt_id');
const popOfRow = (kind, r, scope) => (kind === 'customer' ? scope.oltPop(r.olt_id) : scope.popOf(r.area_id, r.olt_id));
const LABEL = { otb: 'OTB or ODPD', odc: 'ODC', odp: 'ODP', point: 'closure', customer: 'client' };
const noOlt = { oltExists: () => true };
const refuse = (status, code, message, field) => { throw new FtthRefusal(status, code, message, field ? { field } : undefined); };

/** "odc:12" -> { kind, id }; null when it is something else. */
function parseRef(raw, kinds = Object.keys(TABLES)) {
    const m = /^([a-z]+):([1-9][0-9]{0,9})$/.exec(String(raw ?? ''));
    return m && kinds.includes(m[1]) && Number(m[2]) <= 2147483647 ? { kind: m[1], id: Number(m[2]) } : null;
}

/** A box or client: { kind, id, name, at, areaId, oltId? }. Refuses what the user may not see. */
async function place(db, ref, scope, field) {
    const name = { otb: 'code', odc: 'code', odp: 'name', point: 'name', customer: 'name' }[ref.kind];
    const row = (await db.query(`SELECT id, ${name} AS name, latitude, longitude, ${areaCols(ref.kind)}${ref.kind === 'customer' ? ', odp_id, odp_port' : ''} FROM ${TABLES[ref.kind]} WHERE id = $1`, [ref.id])).rows[0];
    if (!row) refuse(400, 'NOT_FOUND', `The selected ${LABEL[ref.kind]} does not exist any more.`, field);
    const pop = popOfRow(ref.kind, row, scope);
    if (!scope.all && !scope.mine.has(pop)) refuse(403, 'NO_ACCESS', `The selected ${LABEL[ref.kind]} is outside your POP areas.`, field);
    return {
        ...ref, name: row.name, at: row.latitude == null ? null : [Number(row.latitude), Number(row.longitude)], areaId: row.area_id,
        pop, odpId: row.odp_id, odpPort: row.odp_port
    };
}

const polesIn = async (db, scope) => (await db.query(`SELECT id, latitude, longitude, area_id FROM ftth_points WHERE kind = 'pole'`)).rows
    .filter(p => !scope || scope.sees(p.area_id)).map(p => ({ id: p.id, at: [Number(p.latitude), Number(p.longitude)] }));

/* ------------------------------------------------------------------ paths */

/** What a user has drawn, checked: numbers, and real poles at their real place. */
async function cleanPath(db, raw, scope, { from, to, within = 4 }) {
    const wrong = () => refuse(400, 'INVALID', 'The path of the cable is not valid. Draw it again.', 'path');
    if (!Array.isArray(raw) || raw.length < 2 || raw.length > 2000) wrong();
    const poles = await polesIn(db, scope);
    const byId = new Map(poles.map(p => [p.id, p]));
    let path = raw.map((p) => {
        if (!Array.isArray(p)) wrong();
        const [lat, lng, id] = p;
        if (typeof lat !== 'number' || typeof lng !== 'number' || !(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) wrong();
        const pole = byId.get(id);
        return pole ? [...pole.at, pole.id] : [Math.round(lat * 1e7) / 1e7, Math.round(lng * 1e7) / 1e7];
    });
    if (from?.at) path[0] = from.at;
    if (to?.at) path[path.length - 1] = to.at;
    path = path.filter((p, i) => i === 0 || i === path.length - 1 || p[0] !== path[i - 1][0] || p[1] !== path[i - 1][1]);
    return R.snap(path, poles, { within, fixed: [!!from?.at, !!to?.at] });
}

const ends = (c) => ['from', 'to'].map(s => (c[`${s}_kind`] ? { kind: c[`${s}_kind`], id: c[`${s}_id`] } : null));
async function endPlaces(db, cable) {
    const out = [];
    for (const e of ends(cable)) {
        const row = e && (await db.query(`SELECT latitude, longitude FROM ${TABLES[e.kind]} WHERE id = $1`, [e.id])).rows[0];
        out.push(row?.latitude == null ? null : { at: [Number(row.latitude), Number(row.longitude)] });
    }
    return out;
}

/** May this user see (an end of) this cable? */
async function seesCable(db, cable, scope) {
    if (scope.all) return true;
    for (const e of ends(cable)) {
        const row = e ? (await db.query(`SELECT ${areaCols(e.kind)} FROM ${TABLES[e.kind]} WHERE id = $1`, [e.id])).rows[0] : cable;
        if (row && scope.mine.has(popOfRow(e?.kind, row, scope))) return true;
    }
    return false;
}
async function cableRow(db, id, scope, lock = '') {
    const row = (await db.query(`SELECT * FROM ftth_cables WHERE id = $1 ${lock}`, [id])).rows[0];
    if (!row) refuse(404, 'NOT_FOUND', 'Cable not found.');
    if (!await seesCable(db, row, scope)) refuse(403, 'NO_ACCESS', 'This cable is outside your POP areas.');
    return row;
}
async function visibleCables(db, scope) {
    const { rows } = await db.query('SELECT * FROM ftth_cables');
    if (scope.all) return rows;
    const seen = await endAreas(db);
    return rows.filter(c => popsOf(c, seen, scope).some(p => scope.mine.has(p)));
}

/** kind -> id -> { area_id, olt_id }: for the POP areas of many cables at once. */
async function endAreas(db = pool) {
    const out = {};
    for (const [kind, table] of Object.entries(TABLES)) out[kind] = new Map((await db.query(`SELECT id, ${areaCols(kind)} FROM ${table}`)).rows.map(r => [r.id, r]));
    return out;
}
/** Names of the POP areas of a cable: those of its two ends. */
function popsOf(cable, seen, scope) {
    const out = ends(cable).map(e => { const row = e ? seen[e.kind].get(e.id) : cable; return row ? popOfRow(e?.kind, row, scope) : null; });
    return [...new Set(out.filter(Boolean))];
}

async function routes({ from, to, scope }) {
    const a = await place(pool, from, scope, 'from'), b = await place(pool, to, scope, 'to');
    for (const p of [a, b]) if (!p.at) refuse(409, 'NO_LOCATION', `“${p.name}” has no place on the map yet. Set its location first.`);
    if (a.kind === b.kind && a.id === b.id) refuse(400, 'INVALID', 'A cable goes from one box to another.', 'to');
    const all = await visibleCables(pool, scope);
    const own = all.find(c => c.to_kind === b.kind && c.to_id === b.id && c.core_count === 1);
    const poles = await polesIn(pool, scope);
    const along = all.filter(c => c !== own && !(c.to_kind === 'customer' && c.to_id !== b.id && c.from_id !== a.id)).map(c => c.path);
    const found = R.suggest({ from: a.at, to: b.at, poles, cables: along });
    // The poles and cables around, for an editor that has no map of its own.
    const near = Math.max(400, R.metres(a.at, b.at));
    const slim = ({ kind, id, name, at }) => ({ kind, id, name, at });
    return { from: slim(a), to: slim(b), span: R.SPAN, routes: found, current: b.kind === 'customer' ? own?.path ?? null : null, poles: poles.filter(p => R.metres(p.at, a.at) <= near || R.metres(p.at, b.at) <= near), cables: along.filter(p => Math.min(R.distanceTo(p, a.at), R.distanceTo(p, b.at)) <= near) };
}

/* ------------------------------------------------------------------ cables */

const cableOut = (r) => ({
    id: r.id, name: r.name, cableType: r.cable_type, coreCount: r.core_count, lengthM: r.length_m, path: r.path,
    fromKind: r.from_kind, fromId: r.from_id, toKind: r.to_kind, toId: r.to_id, notes: r.notes, pathEdited: r.path_edited, updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at,
});
const shown = async (db, id) => cableOut((await db.query('SELECT * FROM ftth_cables WHERE id = $1', [id])).rows[0]);

/** The cables this user sees, each with its POP areas. */
async function list(scope) {
    const seen = await endAreas();
    return (await pool.query('SELECT * FROM ftth_cables ORDER BY name, id')).rows.map(c => ({ ...cableOut(c), pops: popsOf(c, seen, scope) }))
        .filter(c => scope.all || c.pops.some(p => scope.mine.has(p)));
}

// Two ends in two POP areas: not for a new cable.
function onePop(a, b) {
    if (a?.pop && b?.pop && a.pop !== b.pop) refuse(409, 'OTHER_POP', `“${a.name}” belongs to POP area “${a.pop}”, and “${b.name}” to “${b.pop}”. Nothing was saved.`, 'to');
}

/**
 * A new cable. To a client: its drop core, from the ODP the client is on; an
 * older one is replaced. To an ODP that hangs on `from`: one core feeds it.
 */
async function create({ from, to, name, cableType, coreCount, path, coreNumber, notes }, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const b = to && await place(db, to, scope, 'to');
        if (b?.kind === 'customer') {
            if (!b.odpId) refuse(409, 'NO_ODP', 'Put the client on an ODP first.');
            from = { kind: 'odp', id: b.odpId };
            coreCount = 1;
            await db.query(`DELETE FROM ftth_cables WHERE to_kind = 'customer' AND to_id = $1`, [b.id]);
        }
        const a = from && await place(db, from, scope, 'from');
        onePop(a, b);
        if (a && b && a.kind === b.kind && a.id === b.id) refuse(400, 'INVALID', 'A cable goes from one box to another.', 'to');
        const clean = await cleanPath(db, path, scope, { from: a, to: b });
        const label = name || (coreCount === 1 ? `Drop core ${b?.name ?? a?.name ?? ''}`.trim() : `Cable ${[a?.name, b?.name].filter(Boolean).join(' – ')}`.trim());
        const q = insertSql('ftth_cables', {
            name: label.slice(0, 128), cable_type: cableType ?? (coreCount === 1 ? 'Drop core' : null), core_count: coreCount, path: JSON.stringify(clean), length_m: 0, notes: notes ?? null,
            from_kind: a?.kind ?? null, from_id: a?.id ?? null, to_kind: b?.kind ?? null, to_id: b?.id ?? null, path_edited: true, snapped: true
        });
        const row = (await db.query(q.text, q.values)).rows[0];
        if (b?.kind === 'customer') {
            await db.query(`UPDATE ftth_cores SET from_kind = 'odp', from_id = $2, from_port = $3, to_kind = 'customer', to_id = $4 WHERE cable_id = $1`, [row.id, b.odpId, b.odpPort, b.id]);
        } else if (b?.kind === 'odp' && coreCount && a && ['odc', 'odp'].includes(a.kind)) {
            const odp = (await db.query('SELECT odc_id, parent_odp_id FROM odps WHERE id = $1 FOR NO KEY UPDATE', [b.id])).rows[0];
            if ((a.kind === 'odc' ? odp.odc_id : odp.parent_odp_id) === a.id) {
                const core = (await db.query('SELECT id FROM ftth_cores WHERE cable_id = $1 AND number = $2', [row.id, coreNumber ?? 1])).rows[0];
                if (!core) refuse(400, 'INVALID', `This cable has no core ${coreNumber}.`, 'coreNumber');
                await connect(db, b.id, core.id);
            }
        }
        await tx.audit({ session, action: 'CREATE_CABLE', targetType: 'cable', targetId: row.id, detail: { name: row.name, cores: coreCount, from: a?.name ?? null, to: b?.name ?? null, lengthM: row.length_m } });
        return shown(db, row.id);
    });
}

const COLS = ['name', 'cable_type', 'core_count', 'from_kind', 'from_id', 'to_kind', 'to_id', 'notes'];
/** Name, type, number of cores, ends and notes. An end at a box is drawn there. */
async function update(id, values, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const before = await cableRow(db, id, scope, 'FOR UPDATE');
        const next = { ...before, ...values };
        const moved = ['from', 'to'].filter(s => values[`${s}_kind`] !== undefined && (next[`${s}_kind`] !== before[`${s}_kind`] || next[`${s}_id`] !== before[`${s}_id`]));
        if (before.to_kind === 'customer' && (moved.length || next.core_count !== 1)) refuse(409, 'DROP_CORE', 'This is the drop core of a client: one core, from the ODP of the client. Change the ODP of the client instead.');
        if (moved.length) {
            const [a, b] = await Promise.all(ends(next).map(e => e && place(db, e, scope)));
            if (a && b && a.kind === b.kind && a.id === b.id) refuse(400, 'INVALID', 'A cable goes from one box to another.', 'to');
            onePop(a, b);
            const path = [...before.path];
            if (moved.includes('from') && a?.at) path[0] = a.at;
            if (moved.includes('to') && b?.at) path[path.length - 1] = b.at;
            values = { ...values, path: JSON.stringify(path) };
        }
        if (Object.keys(values).length) {
            const q = updateSql('ftth_cables', id, values);
            const after = (await db.query(q.text, q.values)).rows[0];
            await tx.audit({ session, action: 'EDIT_CABLE', targetType: 'cable', targetId: id, detail: { name: after.name, changes: assets.diff(before, after, COLS) } });
        }
        return shown(db, id);
    });
}

async function remove(id, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const row = await cableRow(db, id, scope, 'FOR UPDATE');
        await db.query('DELETE FROM ftth_cables WHERE id = $1', [id]);
        await tx.audit({ session, action: 'DELETE_CABLE', targetType: 'cable', targetId: id, detail: { name: row.name, cores: row.core_count } });
    });
}

async function setPath(id, path, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const row = await cableRow(db, id, scope, 'FOR UPDATE');
        const [from, to] = await endPlaces(db, row);
        const clean = await cleanPath(db, path, scope, { from, to });
        const after = (await db.query('UPDATE ftth_cables SET path = $2, path_edited = true, snapped = true, updated_at = now() WHERE id = $1 RETURNING length_m', [id, JSON.stringify(clean)])).rows[0];
        await tx.audit({ session, action: 'MOVE_CABLE', targetType: 'cable', targetId: id, detail: { name: row.name, lengthM: { from: row.length_m, to: after.length_m } } });
        return shown(db, id);
    });
}

/* ------------------------------------------------------------------ cores */

const CORE_SELECT = `
    SELECT k.*, c.name AS cable_name, c.core_count,
           u.number AS up_number, u.color AS up_color, uc.id AS up_cable_id, uc.name AS up_cable,
           d.id AS down_id, d.number AS down_number, d.color AS down_color, dc.id AS down_cable_id, dc.name AS down_cable
      FROM ftth_cores k JOIN ftth_cables c ON c.id = k.cable_id
      LEFT JOIN ftth_cores u ON u.id = k.from_core_id LEFT JOIN ftth_cables uc ON uc.id = u.cable_id
      LEFT JOIN ftth_cores d ON d.from_core_id = k.id LEFT JOIN ftth_cables dc ON dc.id = d.cable_id`;

async function boxNames(db, rows) {
    const want = {};
    for (const r of rows) for (const s of ['from', 'to']) if (r[`${s}_kind`]) (want[r[`${s}_kind`]] ??= new Set()).add(r[`${s}_id`]);
    const names = new Map();
    for (const [kind, ids] of Object.entries(want)) {
        for (const r of (await db.query(`SELECT id, ${['otb', 'odc'].includes(kind) ? 'code' : 'name'} AS name FROM ${TABLES[kind]} WHERE id = ANY($1::int[])`, [[...ids]])).rows) names.set(`${kind}:${r.id}`, r.name);
    }
    return names;
}
const coreOut = (r, names) => ({
    id: r.id, number: r.number, tube: r.tube, color: r.color, notes: r.notes,
    from: r.from_core_id ? {
        core: { id: r.from_core_id, number: r.up_number, color: r.up_color, cableId: r.up_cable_id, cable: r.up_cable },
        ...(r.from_kind ? { kind: r.from_kind, id: r.from_id, name: names.get(`${r.from_kind}:${r.from_id}`) ?? null } : {})
    } : r.from_kind ? { kind: r.from_kind, id: r.from_id, name: names.get(`${r.from_kind}:${r.from_id}`) ?? null, port: r.from_port } : null,
    to: r.down_id ? { core: { id: r.down_id, number: r.down_number, color: r.down_color, cableId: r.down_cable_id, cable: r.down_cable } }
        : r.to_kind ? { kind: r.to_kind, id: r.to_id, name: names.get(`${r.to_kind}:${r.to_id}`) ?? null } : null,
    free: !r.to_kind && !r.down_id
});

async function coresOf(db, cableIds) {
    const { rows } = await db.query(`${CORE_SELECT} WHERE k.cable_id = ANY($1::int[]) ORDER BY k.cable_id, k.number`, [cableIds]);
    const names = await boxNames(db, rows);
    const out = new Map(cableIds.map(id => [id, []]));
    for (const r of rows) out.get(r.cable_id).push(coreOut(r, names));
    return out;
}

/** Everything a cable could be connected to: boxes on its way, and cables that meet it in one. */
async function boxesNear(db, path, scope, within = NEAR) {
    const lats = path.map(p => p[0]), lngs = path.map(p => p[1]), pad = 0.0004;
    const out = [];
    for (const kind of ['odc', 'odp', 'otb', 'point']) {
        const { rows } = await db.query(`SELECT id, ${['otb', 'odc'].includes(kind) ? 'code' : 'name'} AS name, latitude, longitude, ${areaCols(kind)} FROM ${TABLES[kind]}
            WHERE latitude BETWEEN $1 AND $2 AND longitude BETWEEN $3 AND $4 ${kind === 'point' ? "AND kind IN ('closure', 'pop', 'other')" : ''}`,
        [Math.min(...lats) - pad, Math.max(...lats) + pad, Math.min(...lngs) - pad, Math.max(...lngs) + pad]);
        for (const r of rows) {
            const at = [Number(r.latitude), Number(r.longitude)], d = R.distanceTo(path, at);
            if (d <= within && scope.sees(r.area_id, r.olt_id)) out.push({ kind, id: r.id, name: r.name, at, distanceM: Math.round(d) });
        }
    }
    return out.sort((a, b) => a.distanceM - b.distanceM);
}
const JOINT_ORDER = ['point', 'odp', 'otb', 'odc'];
function meetingPlace(boxes, other) {
    return boxes.filter(b => R.distanceTo(other, b.at) <= MEET).sort((a, b) => JOINT_ORDER.indexOf(a.kind) - JOINT_ORDER.indexOf(b.kind) || a.distanceM - b.distanceM)[0] ?? null;
}

async function detail(id, { scope, canEdit }) {
    const row = await cableRow(pool, id, scope);
    const out = { cable: await shown(pool, id), cores: (await coresOf(pool, [id])).get(id) };
    if (!canEdit) return out;
    // For the choices of the editor.
    const boxes = await boxesNear(pool, row.path, scope);
    for (const e of ends(row)) {
        if (e && e.kind !== 'customer' && !boxes.some(b => b.kind === e.kind && b.id === e.id)) {
            const p = await place(pool, e, scope).catch(() => null);
            if (p?.at) boxes.push({ kind: p.kind, id: p.id, name: p.name, at: p.at, distanceM: 0 });
        }
    }
    const meets = (await visibleCables(pool, scope)).filter(c => c.id !== id && c.core_count).map(c => ({ c, at: meetingPlace(boxes, c.path) })).filter(x => x.at);
    const cores = await coresOf(pool, meets.map(m => m.c.id));
    return {
        ...out, boxes: boxes.map(({ at, ...b }) => b),
        joints: meets.map(m => ({ cableId: m.c.id, cable: m.c.name, at: { kind: m.at.kind, id: m.at.id, name: m.at.name }, cores: cores.get(m.c.id).map(k => ({ id: k.id, number: k.number, tube: k.tube, color: k.color, free: k.free || k.to?.core?.cableId === id })) }))
    };
}

/**
 * values: { number, color, tube, notes, from, port, to }, only what changes.
 * from: { kind, id } (with port), { core } for a joint, or null.
 */
async function updateCore(id, values, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const before = (await db.query('SELECT * FROM ftth_cores WHERE id = $1', [id])).rows[0];
        if (!before) refuse(404, 'NOT_FOUND', 'Core not found.');
        const cable = await cableRow(db, before.cable_id, scope, 'FOR NO KEY UPDATE');
        const set = {};
        for (const k of ['number', 'color', 'tube', 'notes']) if (values[k] !== undefined) set[k] = values[k];
        const ends = 'from' in values || 'port' in values || 'to' in values;
        if (ends && before.to_kind === 'customer') refuse(409, 'DROP_CORE', 'This is the drop core of a client. Its ODP and port are changed with the client.');
        if ('to' in values) {
            const t = values.to && await place(db, values.to, scope, 'to');
            if (t && (await db.query('SELECT 1 FROM ftth_cores WHERE from_core_id = $1', [id])).rows[0]) refuse(409, 'CORE_IN_USE', 'This core goes on in another cable. End that joint first.', 'to');
            set.to_kind = t?.kind ?? null; set.to_id = t?.id ?? null;
        }
        let source;
        if ('from' in values || 'port' in values) {
            const from = 'from' in values ? values.from : before.from_core_id ? { core: before.from_core_id } : before.from_kind ? { kind: before.from_kind, id: before.from_id } : null;
            if (from?.core) {
                const other = (await db.query('SELECT k.*, c.path FROM ftth_cores k JOIN ftth_cables c ON c.id = k.cable_id WHERE k.id = $1', [from.core])).rows[0];
                if (!other) refuse(400, 'NOT_FOUND', 'That core does not exist any more.', 'from');
                await cableRow(db, other.cable_id, scope);
                if (other.to_kind) refuse(409, 'CORE_IN_USE', 'That core is in use already.', 'from');
                if ((await db.query('SELECT 1 WHERE ftth_core_last($1) = ftth_core_last($2)', [id, from.core])).rows[0] && before.from_core_id !== from.core) refuse(409, 'LOOP', 'These cores are joined already. That would be a ring.', 'from');
                const at = other.cable_id === cable.id ? null : meetingPlace(await boxesNear(db, cable.path, scope), other.path);
                if (!at) refuse(409, 'DO_NOT_MEET', 'These two cables do not meet in a box. Move a cable to the closure first.', 'from');
                Object.assign(set, { from_core_id: from.core, from_port: null, from_kind: at.kind, from_id: at.id });
            } else {
                const box = from && await place(db, from, scope, 'from');
                const port = box && box.kind !== 'point' ? ('port' in values ? values.port : 'from' in values ? null : before.from_port) : null;
                source = { box, port };
                Object.assign(set, { from_core_id: null, from_port: null, from_kind: box?.kind ?? null, from_id: box?.id ?? null });
            }
        }
        const cols = Object.keys(set);
        if (cols.length) await db.query(`UPDATE ftth_cores SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...Object.values(set)]);
        if (ends) await settle(db, id, source, scope);
        await tx.audit({ session, action: 'EDIT_CORE', targetType: 'cable', targetId: cable.id, detail: { name: cable.name, core: set.number ?? before.number, changes: assets.diff(before, { ...before, ...set, ...(source ? { from_port: source.port } : {}) }, [...cols, ...(source ? ['from_port'] : [])]) } });
        return { cableId: cable.id };
    });
}

// After a change of a core: an ODP at the end of the chain and the first core
// of the chain say the same about the source.
async function settle(db, coreId, source, scope) {
    const one = async (sql, v) => (await db.query(sql, v)).rows[0];
    const last = await one('SELECT * FROM ftth_cores WHERE id = ftth_core_last($1)', [coreId]);
    const root = await one('SELECT * FROM ftth_cores WHERE id = ftth_core_root($1)', [coreId]);
    if (last.to_kind !== 'odp') {
        if (source?.box) await db.query('UPDATE ftth_cores SET from_port = $2 WHERE id = $1', [root.id, source.port]);
        if (source?.box && source.port) await portFree(db, source.box, source.port, { coreId: root.id });
        return;
    }
    const odp = await one('SELECT id, name, area_id, odc_id, parent_odp_id, feed_port FROM odps WHERE id = $1 FOR NO KEY UPDATE', [last.to_id]);
    const box = source ? source.box : root.from_kind && { kind: root.from_kind, id: root.from_id };
    const port = source ? source.port : root.from_port;
    if (!box) { if (source) await writeFeed(db, odp, null, null, scope); else await db.query('UPDATE odps SET feed_port = feed_port WHERE id = $1', [odp.id]); return; }
    if (['odc', 'odp'].includes(box.kind)) return writeFeed(db, odp, box, port, scope);
    if (odp.odc_id || odp.parent_odp_id) refuse(409, 'OTHER_SOURCE', `ODP “${odp.name}” gets its light from an ODC or ODP. Change that in “Edit ODP” first.`, 'from');
    await db.query('UPDATE ftth_cores SET from_port = $2 WHERE id = $1', [root.id, port]);
}

/** Is this port still free? Ports are written down in several places. */
async function portFree(db, box, port, { odpId = null, coreId = null } = {}) {
    const taken = (await portsOf(db, box)).taken.find(t => t.port === port && !(t.odpId && t.odpId === odpId) && !(t.coreId && t.coreId === coreId));
    if (taken) refuse(409, 'PORT_TAKEN', `Port ${port} of “${box.name ?? LABEL[box.kind]}” is used by ${taken.name}. Choose a free port. Nothing was changed.`, 'port');
}

/** The ports of an ODC, ODP or OTB: { size, taken: [{ port, name, … }] }. */
async function portsOf(db, { kind, id }) {
    const size = { odc: 'SELECT capacity_ports AS n FROM ftth_odcs WHERE id = $1', odp: 'SELECT splitter_ports AS n FROM odps WHERE id = $1', otb: 'SELECT core_capacity AS n FROM ftth_otbs WHERE id = $1' }[kind];
    const taken = [];
    if (kind !== 'otb') taken.push(...(await db.query(`SELECT feed_port AS port, name, id AS "odpId" FROM odps WHERE ${kind === 'odc' ? 'odc_id' : 'parent_odp_id'} = $1 AND feed_port IS NOT NULL`, [id])).rows.map(r => ({ ...r, name: `ODP ${r.name}` })));
    if (kind === 'odp') taken.push(...(await db.query('SELECT odp_port AS port, name FROM ftth_customers WHERE odp_id = $1 AND odp_port IS NOT NULL', [id])).rows);
    for (const r of (await db.query(`SELECT k.id, k.from_port AS port, k.number, c.name FROM ftth_cores k JOIN ftth_cables c ON c.id = k.cable_id WHERE k.from_kind = $1 AND k.from_id = $2 AND k.from_port IS NOT NULL`, [kind, id])).rows) {
        const same = taken.find(t => t.port === r.port);
        if (same) same.coreId = r.id; else taken.push({ port: r.port, name: `core ${r.number} of ${r.name}`, coreId: r.id });
    }
    return { size: (await db.query(size, [id])).rows[0]?.n ?? null, taken: taken.sort((a, b) => a.port - b.port) };
}

/* ------------------------------------------------------------------ where an ODP gets its light from */

async function writeFeed(db, odp, box, port, scope) {
    if (box) {
        await checkVisible(db, box.kind, box.id, scope, 'source', scope.popOf(odp.area_id));
        if (box.kind === 'odc' && odp.odc_id !== box.id) await assets.checkOdcForOdp(db, { odcId: box.id, odpId: odp.id, scope });
        if (port) await portFree(db, box, port, { odpId: odp.id, coreId: (await db.query(`SELECT ftth_core_root(id) AS id FROM ftth_cores WHERE to_kind = 'odp' AND to_id = $1`, [odp.id])).rows[0]?.id });
    }
    await db.query('UPDATE odps SET odc_id = $2, parent_odp_id = $3, feed_port = NULL, updated_at = now() WHERE id = $1', [odp.id, box?.kind === 'odc' ? box.id : null, box?.kind === 'odp' ? box.id : null]);
    if (box && port) await db.query('UPDATE odps SET feed_port = $2 WHERE id = $1', [odp.id, port]);
}

// This core feeds the ODP from now on. The core before it becomes free; a
// drop core that is left over is reported, not deleted.
async function connect(db, odpId, coreId) {
    const old = (await db.query(`SELECT k.id, k.cable_id, c.name, c.core_count FROM ftth_cores k JOIN ftth_cables c ON c.id = k.cable_id WHERE k.to_kind = 'odp' AND k.to_id = $1`, [odpId])).rows[0];
    if (old?.id === coreId) return null;
    if (old) await db.query('UPDATE ftth_cores SET to_kind = NULL, to_id = NULL, from_port = NULL, from_kind = CASE WHEN from_core_id IS NULL THEN NULL ELSE from_kind END, from_id = CASE WHEN from_core_id IS NULL THEN NULL ELSE from_id END WHERE id = $1', [old.id]);
    // The port stays with the ODP: what was joined before it lets go of it too.
    if (old) await db.query(`UPDATE ftth_cores SET from_port = NULL WHERE id = ftth_core_root($1)`, [old.id]);
    if (coreId) {
        const core = (await db.query('SELECT * FROM ftth_cores WHERE id = $1 FOR UPDATE', [coreId])).rows[0];
        if (!core) refuse(400, 'NOT_FOUND', 'That core does not exist any more.', 'core');
        if (core.to_kind || (await db.query('SELECT 1 FROM ftth_cores WHERE from_core_id = $1', [coreId])).rows[0]) refuse(409, 'CORE_IN_USE', `Core ${core.number} of this cable is in use already. Choose another one.`, 'core');
        await db.query(`UPDATE ftth_cores SET to_kind = 'odp', to_id = $2, updated_at = now() WHERE id = $1`, [coreId, odpId]);
        await db.query('UPDATE odps SET feed_port = feed_port WHERE id = $1', [odpId]);        // the trigger copies the source
    }
    return old && old.core_count === 1 ? { id: old.cable_id, name: old.name } : null;
}

/** source: { kind, id } or null. coreId: undefined keeps the core, null: not written down. */
async function setFeed(odpId, { source, port, coreId }, { session, scope }) {
    return withOltWrite(null, noOlt, async (db, tx) => {
        const odp = (await db.query('SELECT * FROM odps WHERE id = $1 FOR NO KEY UPDATE', [odpId])).rows[0];
        if (!odp) refuse(404, 'NOT_FOUND', 'ODP not found.');
        if (!scope.sees(odp.area_id)) refuse(403, 'NO_ACCESS', 'This ODP is outside your POP areas.');
        const box = source && await place(db, source, scope, 'source');
        if (coreId) {
            const core = (await db.query('SELECT r.*, k.cable_id AS cable FROM ftth_cores k JOIN ftth_cores r ON r.id = ftth_core_root(k.id) WHERE k.id = $1', [coreId])).rows[0];
            if (!core) refuse(400, 'NOT_FOUND', 'That core does not exist any more.', 'core');
            await cableRow(db, core.cable, scope);
            if (!box) refuse(400, 'INVALID', 'Choose first where the ODP gets its light from.', 'source');
            if (core.from_kind && (core.from_kind !== box.kind || core.from_id !== box.id)) {
                const other = await place(db, { kind: core.from_kind, id: core.from_id }, scope).catch(() => null);
                refuse(409, 'OTHER_SOURCE', `This core comes from “${other?.name ?? 'another box'}”, not from “${box.name}”. Choose another core, or change it in the cable.`, 'core');
            }
            port ??= core.from_port;
        }
        const left = coreId === undefined ? null : await connect(db, odpId, null);
        await writeFeed(db, odp, box, port, scope);
        if (coreId) await connect(db, odpId, coreId);
        await tx.audit({ session, category: 'TOPOLOGY', action: 'SET_ODP_SOURCE', targetType: 'odp', targetId: odpId, detail: { name: odp.name, source: box ? `${LABEL[box.kind]} ${box.name}` : null, port: port ?? null, coreId: coreId ?? null, previousOdcId: odp.odc_id, previousOdpId: odp.parent_odp_id, previousPort: odp.feed_port } });
        const still = left && (await db.query(`SELECT 1 FROM ftth_cores WHERE cable_id = $1 AND to_kind IS NULL`, [left.id])).rows[0];
        return { leftover: still ? left : null };
    });
}

/** What the ODP form offers for this source. odpId or at: where the ODP is. */
async function feedOptions({ source, odpId = null, at = null }, { scope }) {
    const box = await place(pool, source, scope, 'source');
    const odp = odpId && await place(pool, { kind: 'odp', id: odpId }, scope);
    at = at ?? odp?.at ?? null;
    const near = !at ? [] : (await visibleCables(pool, scope)).filter(c => c.to_kind !== 'customer')
        .map(c => ({ c, d: R.distanceTo(c.path, at) })).filter(x => x.d <= NEAR).sort((a, b) => a.d - b.d);
    const cores = await coresOf(pool, near.map(n => n.c.id));
    const current = odpId ? (await pool.query(`SELECT id, cable_id FROM ftth_cores WHERE to_kind = 'odp' AND to_id = $1`, [odpId])).rows[0] ?? null : null;
    return {
        ports: await portsOf(pool, source), current: current && { coreId: current.id, cableId: current.cable_id }, hasLocation: !!at,
        cables: near.map(({ c, d }) => ({
            id: c.id, name: c.name, cableType: c.cable_type, coreCount: c.core_count, distanceM: Math.round(d),
            reaches: !!box.at && R.distanceTo(c.path, box.at) <= NEAR, cores: cores.get(c.id)
        }))
    };
}

/** Port and core of an ODP, for its panel. */
async function feedOf(odpId, scope, db = pool) {
    const odp = (await db.query('SELECT area_id, odc_id, parent_odp_id, feed_port FROM odps WHERE id = $1', [odpId])).rows[0];
    if (!odp) refuse(404, 'NOT_FOUND', 'ODP not found.');
    if (!scope.sees(odp.area_id)) refuse(403, 'NO_ACCESS', 'This ODP is outside your POP areas.');
    const { rows } = await db.query(`${CORE_SELECT} WHERE k.to_kind = 'odp' AND k.to_id = $1`, [odpId]);
    return { odcId: odp.odc_id, parentOdpId: odp.parent_odp_id, port: odp.feed_port, core: rows[0] ? { ...coreOut(rows[0], await boxNames(db, rows)), cableId: rows[0].cable_id, cable: rows[0].cable_name, coreCount: rows[0].core_count } : null };
}

/* ------------------------------------------------------------------ cables from a map file */

/**
 * Cables that were never put on the poles: now they are, with their ends
 * exactly at their boxes. A drop core between an ODC and an ODP that hangs on
 * it is connected. ids: only these.
 */
async function adopt(db = pool, ids = null) {
    const { rows } = await db.query(`SELECT * FROM ftth_cables WHERE NOT snapped ${ids ? 'AND id = ANY($1::int[])' : ''}`, ids ? [ids] : []);
    if (!rows.length) return 0;
    const poles = await polesIn(db);
    for (const c of rows) {
        const [from, to] = await endPlaces(db, c);
        let { path } = c;
        if (!Array.isArray(path) || path.length < 2) continue;
        path = [...path];
        if (from && R.metres(from.at, path[0]) <= 15) path[0] = from.at;
        if (to && R.metres(to.at, path.at(-1)) <= 15) path[path.length - 1] = to.at;
        await db.query('UPDATE ftth_cables SET path = $2, snapped = true WHERE id = $1', [c.id, JSON.stringify(R.snap(path, poles, { fixed: [!!from, !!to] }))]);
        const e = Object.fromEntries(ends(c).filter(Boolean).map(x => [x.kind, x.id]));
        if (c.core_count === 1 && e.odc && e.odp) {
            await db.query(`UPDATE ftth_cores k SET to_kind = 'odp', to_id = o.id, from_kind = 'odc', from_id = o.odc_id, from_port = o.feed_port FROM odps o
                 WHERE k.cable_id = $1 AND k.to_kind IS NULL AND k.from_kind IS NULL AND o.id = $2 AND o.odc_id = $3 AND NOT EXISTS (SELECT 1 FROM ftth_cores x WHERE x.to_kind = 'odp' AND x.to_id = o.id)`, [c.id, e.odp, e.odc]);
        }
    }
    return rows.length;
}

/** A new or moved pole: the cables that pass it hang on it from now on. */
async function snapTo(db, pole) {
    const at = [Number(pole.latitude), Number(pole.longitude)];
    for (const c of (await db.query('SELECT * FROM ftth_cables')).rows) {
        if (c.path.some(p => p[2] === pole.id) || R.distanceTo(c.path, at) > R.SNAP) continue;
        const path = R.snap(c.path, [{ id: pole.id, at }], { fixed: [!!c.from_kind, !!c.to_kind] });
        if (path !== c.path) await db.query('UPDATE ftth_cables SET path = $2, updated_at = now() WHERE id = $1', [c.id, JSON.stringify(path)]);
    }
}

module.exports = { parseRef, routes, list, create, update, remove, setPath, detail, updateCore, setFeed, feedOptions, feedOf, portsOf, adopt, snapTo };
