// Import of a map file (KMZ/KML) into the network: ODP, ODC, ODPD/OTB,
// closures, poles, servers and cables.
//
//   analyse(file)                 what each place in the file is (no database)
//   plan(db, items, options)      what an import would do now: new, already there,
//                                 connections. Writes nothing.
//   commit(items, options, ...)   the same plan, saved in one transaction
//
// What counts in the file: the name, where it is, and four lines of the
// description: Infrastructure Type, Area Code, Area Name, Cable Specification.
// (Without them the name and the folder say what something is.) Splitters, ports
// and who hangs on whom are not read from the text: an ODP hangs on an ODC only
// where a cable of the file goes from one to the other.
//
// Nothing gets an OLT here. The new areas belong to a POP area; a box belongs to
// an OLT as soon as a client of that OLT is on it (see schema.sql).
'use strict';

const { pool } = require('../db/pool.js');
const { withOltWrite, insertSql, FtthRefusal } = require('./ftthAssetService.js');
const { adopt } = require('./cableService.js');
const { SEES_ALL, popForNewArea } = require('./popScope.js');
const { haversineMeters } = require('../utils/geo.js');

const KINDS = ['odp', 'odc', 'odpd', 'otb', 'closure', 'pole', 'pop', 'slack', 'other', 'cable'];
const POINT_KINDS = new Set(['closure', 'pole', 'pop', 'slack', 'other']);
const END_METERS = 15;          // a cable ends at a box this close to its end
const SAME_METERS = 50;         // the same pole or closure as before
const DEFAULTS = {
    updateExisting: false,      // move what exists already to the place in the file
    connect: true,              // ODP -> ODC -> ODPD where the file makes it clear
    popAreaId: null,            // the POP area of the new areas
    kinds: {},                  // { pole: false } leaves out all poles
    types: {},                  // { "12": "closure", "13": "skip" } choice of the user for one row
};

const norm = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const clip = (s, n) => (s == null || s === '' ? null : String(s).slice(0, n));
const metres = (a, b) => haversineMeters({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] });

/* ------------------------------------------------------------------ what is it? */

// In this order: "ODPD" also starts with "ODP".
const TYPE_WORDS = [
    ['slack', /^(?:SELECT|SELEK|SLACK|SLEK)\b/], ['closure', /^(?:CLOSUR|KLOSUR|JOINT|JC\b|DOME\b)/],
    ['odpd', /^(?:BOX )?ODPD/], ['odc', /^(?:BOX )?(?:ODC|FDT\b)/], ['odp', /^(?:BOX )?(?:ODP|FAT\b)/], ['otb', /^(?:BOX )?OTB/],
    ['pop', /^(?:SERVER|POP\b|OLT\b)/], ['pole', /^(?:POLE|TIANG|T \d)/],
];
const CABLE_WORD = /^(?:KABEL|CABLE)/;
const typeOf = (s) => { const n = norm(s); return TYPE_WORDS.find(([, re]) => re.test(n))?.[0] ?? null; };

// "Area Code: GLK" lines of the description, and the extra data of a place.
function fieldsOf(place) {
    const out = {};
    for (const line of place.description.split('\n')) {
        const m = /^\s*([A-Za-z][A-Za-z ]{1,30}?)\s*:\s*(.{1,200})$/.exec(line);
        if (/^original description/i.test(line)) break;
        if (m) out[norm(m[1])] ??= m[2].trim();
    }
    for (const [k, v] of Object.entries(place.data)) if (v) out[norm(k)] ??= v;
    return out;
}
const pick = (o, ...keys) => keys.map(k => o[k]).find(v => v && !/^(?:-|N\/?A|NONE|NULL|UNKNOWN)$/i.test(v)) ?? null;

function analyse(file) {
    const items = [];
    const areas = new Map();        // code -> name
    for (const place of file.places) {
        const fields = fieldsOf(place);
        const declared = pick(fields, 'INFRASTRUCTURE TYPE', 'TYPE', 'TIPE', 'JENIS');
        const areaCode = pick(fields, 'AREA CODE', 'KODE AREA');
        const areaName = pick(fields, 'AREA NAME', 'AREA', 'NAMA AREA');
        if (areaCode && areaName && !areas.has(norm(areaCode))) areas.set(norm(areaCode), { code: areaCode.toUpperCase().slice(0, 32), name: areaName.slice(0, 128) });
        const base = { folder: place.folders.join(' / '), areaCode, areaName, name: clip(place.name, 128) };
        place.points.forEach((at, i) => {
            const known = declared ? typeOf(declared) : null;
            const fromName = typeOf(place.name);
            const fromFolder = [...place.folders].reverse().map(typeOf).find(Boolean) ?? null;
            const kind = known ?? (declared && !CABLE_WORD.test(norm(declared)) ? 'other' : fromName ?? fromFolder ?? 'other');
            const untitled = !place.name || /^untitled/i.test(place.name);
            items.push({
                ...base, id: items.length, line: false, at, kind,
                name: `${untitled ? 'Untitled' : base.name}${i ? ` (${i + 1})` : ''}`,
                typeLabel: kind === 'other' && declared ? clip(declared, 64) : null,
                // Without a written type the name decides; the user can correct it.
                guessed: !known, untitled: untitled && !declared
            });
        });
        place.lines.forEach((path, i) => {
            const spec = pick(fields, 'CABLE SPECIFICATION', 'CABLE TYPE', 'SPEC') ?? (/\d+\s*(?:C|CORE)\b/i.test(place.name) ? place.name : null);
            const cores = /(\d{1,4})\s*(?:C|CORE)\b/i.exec(spec ?? '')?.[1];
            items.push({
                ...base, id: items.length, line: true, path, kind: 'cable', name: `${base.name || 'Cable'}${i ? ` (${i + 1})` : ''}`,
                cableType: clip(spec, 64), cores: cores && Number(cores) >= 1 && Number(cores) <= 1000 ? Number(cores) : null,
                guessed: !declared, untitled: false
            });
        });
    }
    // An area that is not written down: from the name (ODP-GLK-1); for an ODP,
    // which needs one, also from the folders. A route folder says little about
    // the closures on it.
    for (const it of items) {
        let hit = it.areaCode ? areas.get(norm(it.areaCode)) ?? { code: it.areaCode.toUpperCase().slice(0, 32), name: (it.areaName ?? it.areaCode).slice(0, 128) } : null;
        if (!hit && it.areaName) hit = [...areas.values()].find(a => norm(a.name) === norm(it.areaName)) ?? { code: null, name: it.areaName.slice(0, 128) };
        for (const words of hit || it.line ? [] : it.kind === 'odp' ? [it.name, it.folder] : [it.name]) {
            const w = ` ${norm(words)} `;
            const found = [...areas.values()].filter(a => w.includes(` ${norm(a.code)} `) || w.includes(` ${norm(a.name)} `));
            if (found.length === 1) { [hit] = found; break; }
        }
        it.area = hit;
        delete it.areaCode; delete it.areaName;
    }
    return items;
}

/* ------------------------------------------------------------------ options */

function cleanOptions(raw = {}) {
    const o = { ...DEFAULTS };
    if (Number.isInteger(raw.popAreaId) && raw.popAreaId > 0) o.popAreaId = raw.popAreaId;
    for (const k of ['updateExisting', 'connect']) if (typeof raw[k] === 'boolean') o[k] = raw[k];
    o.kinds = {};
    for (const k of KINDS) o.kinds[k] = raw.kinds?.[k] !== false;
    o.types = {};
    for (const [id, kind] of Object.entries(raw.types ?? {}).slice(0, 25000)) if (kind === 'skip' || KINDS.includes(kind)) o.types[id] = kind;
    return o;
}

/* ------------------------------------------------------------------ plan */

const tableKind = (kind) => (kind === 'odpd' ? 'otb' : POINT_KINDS.has(kind) ? 'point' : kind);

// Only what this user sees: names of another POP area mean other things.
async function existing(db, scope) {
    const q = async (sql) => (await db.query(sql)).rows;
    const [all, odps, odcs, otbs, points, cables] = [
        await q('SELECT id, name, code FROM olt_areas WHERE olt_id IS NULL'),
        await q('SELECT o.id, o.name, o.latitude, o.longitude, o.odc_id, o.parent_odp_id, o.area_id, a.name AS area FROM odps o JOIN olt_areas a ON a.id = o.area_id'),
        await q('SELECT d.id, d.area_id, d.olt_id, d.code AS name, d.latitude, d.longitude, d.otb_id, d.capacity_ports, (SELECT count(*) FROM odps o WHERE o.odc_id = d.id)::int AS linked FROM ftth_odcs d'),
        await q('SELECT id, area_id, olt_id, code AS name, latitude, longitude FROM ftth_otbs'),
        await q('SELECT id, area_id, kind, name, latitude, longitude FROM ftth_points'),
        await q('SELECT id, name, path, path_edited FROM ftth_cables')
    ];
    const seen = (list) => list.filter(x => scope.sees(x.area_id, x.olt_id));
    const areas = all.filter(a => scope.sees(a.id));
    return { areas, otherAreas: all.filter(a => !areas.includes(a)), odps: seen(odps), odcs: seen(odcs), otbs: seen(otbs), points: seen(points), cables };
}

const grid = (at) => [Math.floor(at[0] * 1000), Math.floor(at[1] * 1000)];         // cells of about 110 m

/** Everything an import does, worked out before the first row is written. */
async function plan(db, items, options, scope = SEES_ALL) {
    const now = await existing(db, scope);
    const rows = [];
    const by = (list, key) => { const m = new Map(); for (const x of list) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
    const lower = (s) => String(s).trim().toLowerCase();
    const odpByName = by(now.odps, x => lower(x.name));
    const odcByName = by(now.odcs, x => lower(x.name));
    const otbByName = by(now.otbs, x => lower(x.name));
    const pointByName = by(now.points, x => `${x.kind}|${lower(x.name)}`);
    const cableByName = by(now.cables, x => lower(x.name));
    const used = new Map();         // names inside this file
    const pos = (x) => (x.latitude == null || x.longitude == null ? null : [Number(x.latitude), Number(x.longitude)]);
    const near = (list, at) => (list ?? []).find(x => pos(x) && metres(pos(x), at) <= SAME_METERS) ?? null;

    for (const it of items) {
        const own = options.types[it.id];
        const kind = it.line ? (own === 'skip' ? 'skip' : 'cable') : own === 'cable' ? it.kind : own ?? (it.untitled ? 'skip' : it.kind);
        if (kind === 'skip' || !options.kinds[kind]) { rows.push({ it, kind, action: 'skip' }); continue; }
        const row = { it, kind, table: tableKind(kind), name: it.name, action: 'create' };
        const key = lower(it.name);
        let found;
        if (kind === 'cable') {
            const [a, b] = [it.path[0], it.path.at(-1)];
            found = (cableByName.get(key) ?? []).find(c => Array.isArray(c.path) && c.path.length > 1
                && ((metres(c.path[0], a) <= 20 && metres(c.path.at(-1), b) <= 20) || (metres(c.path[0], b) <= 20 && metres(c.path.at(-1), a) <= 20)));
        } else if (kind === 'odp') {
            const list = odpByName.get(key) ?? [];
            found = list.find(x => it.area && lower(x.area) === lower(it.area.name)) ?? near(list, it.at);
        } else if (row.table === 'point') found = near(pointByName.get(`${kind}|${key}`), it.at);
        else found = (row.table === 'odc' ? odcByName : otbByName).get(key)?.[0];
        if (found) {
            row.action = options.updateExisting && !found.path_edited ? 'update' : 'exists';      // a route drawn by hand stays
            row.dbId = found.id;
            row.old = found;
        } else if (['odp', 'odc', 'otb'].includes(row.table)) {
            // These need a name of their own.
            const scope = `${row.table}|${row.table === 'odp' ? lower(it.area?.name ?? '') : ''}|`;
            let name = it.name;
            for (let n = 2; used.has(scope + lower(name)); n++) name = `${it.name.slice(0, 58)} (${n})`;
            used.set(scope + lower(name), true);
            row.renamed = name !== it.name;
            row.name = row.table === 'odp' ? name : name.slice(0, 64);
        }
        rows.push(row);
    }

    /* cable ends: the box where the line starts and stops */
    const boxes = rows.filter(r => !r.it.line && r.action !== 'skip' && r.kind !== 'pole');
    const cells = new Map();
    for (const b of boxes) { const k = grid(b.it.at).join(); if (!cells.has(k)) cells.set(k, []); cells.get(k).push(b); }
    const RANK = { otb: 0, odpd: 0, odc: 1, odp: 2, pop: 3, closure: 4, slack: 5, other: 6 };
    const spoken = (cable, b) => ` ${norm(cable.it.name)} `.includes(` ${norm(b.it.name.replace(/ (?:E|G|PPOE)$/i, ''))} `);
    function endAt(cable, at) {
        const [x, y] = grid(at);
        const here = [];
        for (let i = x - 1; i <= x + 1; i++) for (let j = y - 1; j <= y + 1; j++) {
            for (const b of cells.get(`${i},${j}`) ?? []) { const d = metres(b.it.at, at); if (d <= END_METERS) here.push({ b, d }); }
        }
        if (!here.length) return null;
        const named = here.filter(h => spoken(cable, h.b));
        const list = named.length ? named : here;
        list.sort((p, q) => RANK[p.b.kind] - RANK[q.b.kind] || p.d - q.d);
        return { box: list[0].b, sure: list.length === 1 || list.filter(h => h.b.kind === list[0].b.kind).length === 1, all: here.map(h => h.b) };
    }
    const cables = rows.filter(r => r.kind === 'cable' && r.action !== 'skip');
    for (const c of cables) {
        const a = endAt(c, c.it.path[0]);
        const b = endAt(c, c.it.path.at(-1));
        // A short cable between two boxes at one place, or a loop: one end only.
        c.from = a?.box ?? null;
        c.to = b && b.box !== a?.box ? b.box : null;
        c.ends = { a, b };
    }

    /* ODP -> ODC -> ODPD */
    const links = [];
    if (options.connect) {
        const parentKind = { odp: ['odc'], odc: ['otb'] };
        const childOf = new Map();          // child row -> set of possible parents
        const say = (child, parent) => { if (!childOf.has(child)) childOf.set(child, new Set()); childOf.get(child).add(parent); };
        // one cable with an ODC at one end and an ODP at the other
        for (const c of cables) {
            const { a, b } = c.ends;
            if (!a || !b) continue;
            for (const [p, q] of [[a, b], [b, a]]) {
                for (const table of ['odc', 'otb']) {
                    const parents = p.all.filter(x => x.table === table);
                    const kids = q.all.filter(x => parentKind[x.table]?.includes(table));
                    const otherSide = q.all.some(x => x.table === table);
                    if (parents.length === 1 && kids.length === 1 && !otherSide) say(kids[0], parents[0]);
                }
            }
        }
        for (const [child, parents] of childOf) {
            if (parents.size === 1) links.push({ child, parent: [...parents][0] });
            else child.unclear = true;
        }
    }
    // A link that exists already stays as it is.
    // Nothing is linked from one POP area to another.
    const popOfRow = (r) => (r.dbId ? scope.popOf(r.old.area_id, r.old.olt_id) : null);
    const kept = links.filter(l => !(l.child.dbId && (l.child.old.odc_id ?? l.child.old.parent_odp_id ?? l.child.old.otb_id))
        && !(popOfRow(l.child) && popOfRow(l.parent) && popOfRow(l.child) !== popOfRow(l.parent)));

    /* areas */
    const freeAreas = [];
    const areaOf = (it) => {
        const a = it.area ?? { code: null, name: 'No area' };
        const found = now.areas.find(x => (a.code && x.code && lower(x.code) === lower(a.code)) || lower(x.name) === lower(a.name));
        if (found) return { id: found.id, name: found.name };
        let fresh = freeAreas.find(x => lower(x.name) === lower(a.name) || (a.code && x.code && lower(x.code) === lower(a.code)));
        // The name is taken by an area of somebody else's: say which one this is.
        const taken = now.otherAreas.some(x => lower(x.name) === lower(a.name));
        if (!fresh) freeAreas.push(fresh = { id: null, code: a.code, name: taken ? `${a.name} (${[...scope.mine][0] ?? '2'})` : a.name });
        return fresh;
    };
    for (const r of rows) if (r.action === 'create' && r.kind !== 'cable' && (r.it.area || r.kind === 'odp')) r.area = areaOf(r.it);

    return { rows, cables, links: kept, newAreas: freeAreas };
}

/** The plan as the import window shows it. */
function summary(p, items) {
    const kinds = {};
    for (const k of KINDS) kinds[k] = { found: 0, create: 0, exists: 0, update: 0, skip: 0 };
    p.rows.forEach(r => {
        const k = kinds[r.kind] ?? kinds[r.it.kind];
        k.found++;
        k[r.action]++;
    });
    return {
        kinds,
        areas: [...new Map(items.filter(i => i.area).map(i => [i.area.name, i.area])).values()],
        newAreas: p.newAreas.map(a => a.name),
        cables: {
            total: p.cables.length, both: p.cables.filter(c => c.from && c.to).length,
            one: p.cables.filter(c => !!c.from !== !!c.to).length, none: p.cables.filter(c => !c.from && !c.to).length
        },
        links: { odp: p.links.filter(l => l.child.table === 'odp').length, odc: p.links.filter(l => l.child.table === 'odc').length, unclear: p.rows.filter(r => r.unclear).length },
        renamed: p.rows.filter(r => r.renamed).map(r => ({ name: r.it.name, to: r.name })).slice(0, 50),
        rows: p.rows.map(r => ({
            id: r.it.id, name: r.it.name, kind: r.kind, found: r.it.kind, line: r.it.line, guessed: r.it.guessed, untitled: r.it.untitled,
            action: r.action, area: r.it.area?.name ?? null, folder: r.it.folder, at: r.it.at ?? r.it.path[0],
            parent: p.links.find(l => l.child === r)?.parent.name ?? null,
            ends: r.kind === 'cable' ? [r.from?.name ?? null, r.to?.name ?? null] : undefined
        }))
    };
}

/* ------------------------------------------------------------------ commit */

const TABLE = { odp: 'odps', odc: 'ftth_odcs', otb: 'ftth_otbs', point: 'ftth_points', cable: 'ftth_cables' };

async function commit(items, options, { session, file, scope = SEES_ALL }) {
    return withOltWrite(null, { oltExists: () => true }, async (db, tx) => {
        await db.query(`SELECT pg_advisory_xact_lock(hashtext('nms-map-import'))`);
        const p = await plan(db, items, options, scope);
        const pop = p.newAreas.length ? await popForNewArea(session, options.popAreaId, db) : { id: null };
        if (pop.error) throw new FtthRefusal(400, 'POP_NEEDED', `${pop.error} Nothing was saved.`, { field: 'popAreaId' });
        const insert = async (table, values) => { const q = insertSql(table, values); return (await db.query(q.text, q.values)).rows[0].id; };
        for (const a of p.newAreas) a.id = await insert('olt_areas', { olt_id: null, name: a.name, code: a.code, pop_area_id: pop.id });

        const parentOf = new Map(p.links.map(l => [l.child, l.parent]));
        const counts = {};
        const count = (what) => { counts[what] = (counts[what] ?? 0) + 1; };
        const noArea = [];

        // Parents first, so that the children can point to them.
        for (const kind of ['otb', 'odc', 'odp', 'point']) {
            for (const r of p.rows) {
                if (r.table !== kind || r.action === 'skip') continue;
                const { it } = r;
                const parentId = parentOf.get(r)?.dbId ?? null;
                if (r.action !== 'create') {
                    const set = {};
                    if (r.action === 'update') { [set.latitude, set.longitude] = it.at; }
                    if (parentId && kind === 'odp') set.odc_id = parentId;
                    if (parentId && kind === 'odc') set.otb_id = parentId;
                    const cols = Object.keys(set);
                    if (cols.length) await db.query(`UPDATE ${TABLE[kind]} SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [r.dbId, ...Object.values(set)]);
                    if (r.action === 'update') count('updated');
                    continue;
                }
                const place = { latitude: it.at[0], longitude: it.at[1], area_id: r.area?.id ?? null };
                if (kind === 'odp') {
                    r.dbId = await insert('odps', { ...place, name: r.name, odc_id: parentId });
                } else if (kind === 'odc') {
                    r.dbId = await insert('ftth_odcs', { ...place, code: r.name, name: r.name, otb_id: parentId });
                } else if (kind === 'otb') {
                    r.dbId = await insert('ftth_otbs', { ...place, code: r.name, name: r.name, otb_type: r.kind === 'odpd' ? 'odpd' : null });
                } else {
                    r.dbId = await insert('ftth_points', { ...place, kind: r.kind, name: r.name, type_label: it.typeLabel });
                }
                if (!r.area && ['odc', 'otb'].includes(kind)) noArea.push([TABLE[kind], r.dbId]);
                count(r.kind);
            }
        }
        // Cabinets without an area: that of the nearest ODP, now that all are there.
        for (const [table, id] of noArea) await db.query(`UPDATE ${table} SET area_id = NULL WHERE id = $1`, [id]);
        // An ODC from before with fewer outputs than it has now
        await db.query('UPDATE ftth_odcs d SET capacity_ports = x.n FROM (SELECT odc_id, count(*)::int AS n FROM odps WHERE odc_id = ANY($1::int[]) GROUP BY odc_id) x WHERE x.odc_id = d.id AND d.capacity_ports < x.n',
            [p.links.map(l => l.parent).filter(x => x.table === 'odc').map(x => x.dbId)]);

        for (const c of p.cables) {
            const path = c.it.path.map(([a, b]) => [Math.round(a * 1e7) / 1e7, Math.round(b * 1e7) / 1e7]);
            const line = { path: JSON.stringify(path), length_m: 0 };       // the database works it out
            const end = (row, side) => ({ [`${side}_kind`]: row?.table ?? null, [`${side}_id`]: row?.dbId ?? null });
            if (c.action === 'create') {
                c.dbId = await insert('ftth_cables', { name: c.name, cable_type: c.it.cableType, core_count: c.it.cores, ...line, ...end(c.from, 'from'), ...end(c.to, 'to') });
                count('cable');
            } else if (c.action === 'update') {
                await db.query('UPDATE ftth_cables SET path = $2, snapped = false, updated_at = now() WHERE id = $1', [c.dbId, line.path]);
                count('updated');
            }
        }
        await adopt(db, p.cables.filter(c => ['create', 'update'].includes(c.action)).map(c => c.dbId));
        const result = { created: counts, areas: p.newAreas.length, links: p.links.length, exists: p.rows.filter(r => r.action === 'exists').length };
        await tx.audit({ session, action: 'IMPORT_MAP_FILE', targetType: 'network', targetId: null, detail: { file, ...result } });
        return result;
    });
}

module.exports = { KINDS, DEFAULTS, analyse, cleanOptions, plan: (items, options, scope) => plan(pool, items, options, scope), summary, commit };
