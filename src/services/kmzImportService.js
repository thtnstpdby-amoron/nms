// Import of a map file (KMZ/KML) into the network: ODP, ODC, ODPD/OTB,
// closures, poles, servers and cables.
//
//   analyse(file)                 what each place in the file is (no database)
//   plan(db, items, options)      what an import would do now: new, already there,
//                                 connections. Writes nothing.
//   commit(items, options, ...)   the same plan, saved in one transaction
//
// Nothing gets an OLT here. The areas are made without one, and a box belongs
// to an OLT as soon as a client of that OLT is on it (see schema.sql).
'use strict';

const { pool } = require('../db/pool.js');
const { withOltWrite, insertSql } = require('./ftthAssetService.js');
const { haversineMeters } = require('../utils/geo.js');

const KINDS = ['odp', 'odc', 'odpd', 'otb', 'closure', 'pole', 'pop', 'slack', 'other', 'cable'];
const POINT_KINDS = new Set(['closure', 'pole', 'pop', 'slack', 'other']);
const SPLITTERS = [2, 4, 8, 16, 32, 64];
const END_METERS = 15;          // a cable ends at a box this close to its end
const SAME_METERS = 50;         // the same pole or closure as before
const DEFAULTS = {
    odpSplitter: 4, odcPorts: 16,
    splitterFromText: false,    // use "1:8" of the description when there is exactly one
    keepText: false,            // save the description as a note
    updateExisting: false,      // move what exists already to the place in the file
    connect: true,              // ODP -> ODC -> ODPD where the file makes it clear
    kinds: {},                  // { pole: false } leaves out all poles
    types: {},                  // { "12": "closure", "13": "skip" } choice of the user for one row
};

const norm = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const clip = (s, n) => (s == null || s === '' ? null : String(s).slice(0, n));
const metres = (a, b) => haversineMeters({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] });
const pathLength = (p) => p.reduce((sum, x, i) => (i ? sum + metres(p[i - 1], x) : 0), 0);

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

/** What someone wrote about the place, without the lines read into fields. */
function ownText(place) {
    return place.description.replace(/^\s*(?:Infrastructure Type|Area Code|Area Name|Cable Specification)\s*:.*$/gim, '')
        .replace(/^\s*Original Description\s*:\s*/im, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** 8 for one "1:8"; null when there is none or several. */
function splitterIn(text) {
    const all = [...String(text).matchAll(/(?<![\d.:/])1\s*[:/]\s*(\d{1,2})(?![\d:/])/g)].map(m => Number(m[1]));
    return all.length === 1 && SPLITTERS.includes(all[0]) ? all[0] : null;
}

function analyse(file) {
    const items = [];
    const areas = new Map();        // code -> name
    for (const place of file.places) {
        const fields = fieldsOf(place);
        const text = ownText(place);
        const declared = pick(fields, 'INFRASTRUCTURE TYPE', 'TYPE', 'TIPE', 'JENIS');
        const areaCode = pick(fields, 'AREA CODE', 'KODE AREA');
        const areaName = pick(fields, 'AREA NAME', 'AREA', 'NAMA AREA');
        if (areaCode && areaName && !areas.has(norm(areaCode))) areas.set(norm(areaCode), { code: areaCode.toUpperCase().slice(0, 32), name: areaName.slice(0, 128) });
        const base = { folder: place.folders.join(' / '), text, areaCode, areaName, name: clip(place.name, 128) };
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
            const spec = pick(fields, 'CABLE SPECIFICATION', 'CABLE TYPE', 'SPEC')
                ?? [...place.folders].reverse().find(f => /\d+\s*(?:C|CORE)\b/i.test(f))?.replace(/^(?:TARIK\s+)?KABEL\s+/i, '') ?? (/\d+\s*(?:C|CORE)\b/i.test(place.name) ? place.name : null);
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
    const ports = (v, list, fallback) => (list.includes(Number(v)) ? Number(v) : fallback);
    o.odpSplitter = ports(raw.odpSplitter, SPLITTERS, DEFAULTS.odpSplitter);
    o.odcPorts = Number.isInteger(Number(raw.odcPorts)) && Number(raw.odcPorts) >= 1 && Number(raw.odcPorts) <= 1024 ? Number(raw.odcPorts) : DEFAULTS.odcPorts;
    for (const k of ['splitterFromText', 'keepText', 'updateExisting', 'connect']) if (typeof raw[k] === 'boolean') o[k] = raw[k];
    o.kinds = {};
    for (const k of KINDS) o.kinds[k] = raw.kinds?.[k] !== false;
    o.types = {};
    for (const [id, kind] of Object.entries(raw.types ?? {}).slice(0, 25000)) if (kind === 'skip' || KINDS.includes(kind)) o.types[id] = kind;
    return o;
}

/* ------------------------------------------------------------------ plan */

const tableKind = (kind) => (kind === 'odpd' ? 'otb' : POINT_KINDS.has(kind) ? 'point' : kind);

async function existing(db) {
    const q = async (sql) => (await db.query(sql)).rows;
    const [areas, odps, odcs, otbs, points, cables] = [
        await q('SELECT id, name, code FROM olt_areas WHERE olt_id IS NULL'),
        await q('SELECT o.id, o.name, o.latitude, o.longitude, o.odc_id, a.name AS area FROM odps o JOIN olt_areas a ON a.id = o.area_id'),
        await q('SELECT d.id, d.code AS name, d.latitude, d.longitude, d.otb_id, d.capacity_ports, (SELECT count(*) FROM odps o WHERE o.odc_id = d.id)::int AS linked FROM ftth_odcs d'),
        await q('SELECT id, code AS name, latitude, longitude FROM ftth_otbs'),
        await q('SELECT id, kind, name, latitude, longitude FROM ftth_points'),
        await q('SELECT id, name, path FROM ftth_cables')
    ];
    return { areas, odps, odcs, otbs, points, cables };
}

const grid = (at) => [Math.floor(at[0] * 1000), Math.floor(at[1] * 1000)];         // cells of about 110 m

/** Everything an import does, worked out before the first row is written. */
async function plan(db, items, options) {
    const now = await existing(db);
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
            row.action = options.updateExisting ? 'update' : 'exists';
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
    const spoken = (cable, b) => ` ${norm(`${cable.it.name} ${cable.it.text}`)} `.includes(` ${norm(b.it.name.replace(/ (?:E|G|PPOE)$/i, ''))} `);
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
        const say = (child, parent, why) => { if (!childOf.has(child)) childOf.set(child, new Map()); const m = childOf.get(child); if (!m.has(parent) || why === 'list') m.set(parent, why); };
        // "1. ODP-SDY-1" in the text of an ODC
        for (const parent of boxes.filter(b => ['odc', 'otb'].includes(b.table))) {
            const words = ` ${norm(parent.it.text)} `;
            if (words.length < 5) continue;
            for (const child of boxes) {
                if (child === parent || !parentKind[child.table]?.includes(parent.table)) continue;
                const name = norm(child.it.name.replace(/ (?:E|G|PPOE)$/i, ''));
                if (name.length > 4 && words.includes(` ${name} `)) say(child, parent, 'list');
            }
        }
        // one cable with an ODC at one end and an ODP at the other
        for (const c of cables) {
            const { a, b } = c.ends;
            if (!a || !b) continue;
            for (const [p, q] of [[a, b], [b, a]]) {
                for (const table of ['odc', 'otb']) {
                    const parents = p.all.filter(x => x.table === table);
                    const kids = q.all.filter(x => parentKind[x.table]?.includes(table));
                    const otherSide = q.all.some(x => x.table === table);
                    if (parents.length === 1 && kids.length === 1 && !otherSide) say(kids[0], parents[0], 'cable');
                }
            }
        }
        // a box that stands next to its ODC on the same place, and nothing else says where it hangs
        for (const [child, parents] of childOf) {
            const listed = [...parents].filter(([, why]) => why === 'list');
            const use = listed.length ? listed : [...parents];
            if (use.length === 1) links.push({ child, parent: use[0][0], why: use[0][1] });
            else child.unclear = use.map(([p]) => p.name);
        }
    }
    // A link that exists already stays as it is.
    const kept = links.filter(l => !(l.child.dbId && (l.child.old.odc_id ?? l.child.old.otb_id)));

    /* areas */
    const freeAreas = [];
    const areaOf = (it) => {
        const a = it.area ?? { code: null, name: 'No area' };
        const found = now.areas.find(x => (a.code && x.code && lower(x.code) === lower(a.code)) || lower(x.name) === lower(a.name));
        if (found) return { id: found.id, name: found.name };
        let fresh = freeAreas.find(x => lower(x.name) === lower(a.name) || (a.code && x.code && lower(x.code) === lower(a.code)));
        if (!fresh) freeAreas.push(fresh = { id: null, code: a.code, name: a.name });
        return fresh;
    };
    for (const r of rows) if (r.action === 'create' && r.kind !== 'cable' && (r.it.area || r.kind === 'odp')) r.area = areaOf(r.it);

    return { rows, cables, links: kept, newAreas: freeAreas };
}

/** The plan as the import window shows it. No description leaves the server. */
function summary(p, items) {
    const kinds = {};
    for (const k of KINDS) kinds[k] = { found: 0, create: 0, exists: 0, update: 0, skip: 0 };
    p.rows.forEach(r => {
        const k = kinds[r.kind] ?? kinds[r.it.kind];
        k.found++;
        k[r.action]++;
    });
    const texts = items.filter(i => i.text).length;
    return {
        kinds, texts,
        splitters: items.filter(i => i.kind === 'odp' && splitterIn(i.text)).length,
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

async function commit(items, options, { session, file }) {
    return withOltWrite(null, { oltExists: () => true }, async (db, tx) => {
        await db.query(`SELECT pg_advisory_xact_lock(hashtext('nms-map-import'))`);
        const p = await plan(db, items, options);
        const insert = async (table, values) => { const q = insertSql(table, values); return (await db.query(q.text, q.values)).rows[0].id; };
        for (const a of p.newAreas) a.id = await insert('olt_areas', { olt_id: null, name: a.name, code: a.code });

        const parentOf = new Map(p.links.map(l => [l.child, l.parent]));
        const linked = new Map();
        for (const l of p.links) linked.set(l.parent, (linked.get(l.parent) ?? 0) + 1);
        const counts = {};
        const count = (what) => { counts[what] = (counts[what] ?? 0) + 1; };
        const cut = (s, n) => (options.keepText ? clip(s, n) : null);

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
                    const size = (options.splitterFromText ? splitterIn(it.text) : null) ?? options.odpSplitter;
                    r.dbId = await insert('odps', { ...place, name: r.name, description: cut(it.text, 1000), splitter_ports: size, odc_id: parentId });
                } else if (kind === 'odc') {
                    // Never fewer outputs than the ODPs that hang on it.
                    const ports = Math.max(options.odcPorts, linked.get(r) ?? 0);
                    r.dbId = await insert('ftth_odcs', { ...place, code: r.name, name: r.name, notes: cut(it.text, 4000), capacity_ports: ports, splitter_config: `1:${ports}`, otb_id: parentId });
                } else if (kind === 'otb') {
                    r.dbId = await insert('ftth_otbs', { ...place, code: r.name, name: r.name, notes: cut(it.text, 4000), otb_type: r.kind === 'odpd' ? 'odpd' : null });
                } else {
                    r.dbId = await insert('ftth_points', { ...place, kind: r.kind, name: r.name, type_label: it.typeLabel, notes: cut(it.text, 4000) });
                }
                count(r.kind);
            }
        }
        // An ODC from before with fewer outputs than it has now
        await db.query('UPDATE ftth_odcs d SET capacity_ports = x.n FROM (SELECT odc_id, count(*)::int AS n FROM odps WHERE odc_id = ANY($1::int[]) GROUP BY odc_id) x WHERE x.odc_id = d.id AND d.capacity_ports < x.n',
            [p.links.map(l => l.parent).filter(x => x.table === 'odc').map(x => x.dbId)]);

        for (const c of p.cables) {
            const path = c.it.path.map(([a, b]) => [Math.round(a * 1e7) / 1e7, Math.round(b * 1e7) / 1e7]);
            const line = { path: JSON.stringify(path), length_m: Math.round(pathLength(path)) };
            const end = (row, side) => ({ [`${side}_kind`]: row?.table ?? null, [`${side}_id`]: row?.dbId ?? null });
            if (c.action === 'create') {
                c.dbId = await insert('ftth_cables', { name: c.name, cable_type: c.it.cableType, core_count: c.it.cores, ...line, ...end(c.from, 'from'), ...end(c.to, 'to'), notes: cut(c.it.text, 4000) });
                count('cable');
            } else if (c.action === 'update') {
                await db.query('UPDATE ftth_cables SET path = $2, length_m = $3, updated_at = now() WHERE id = $1', [c.dbId, line.path, line.length_m]);
                count('updated');
            }
        }
        const result = { created: counts, areas: p.newAreas.length, links: p.links.length, exists: p.rows.filter(r => r.action === 'exists').length };
        await tx.audit({ session, action: 'IMPORT_MAP_FILE', targetType: 'network', targetId: null, detail: { file, ...result } });
        return result;
    });
}

module.exports = { KINDS, DEFAULTS, analyse, cleanOptions, plan: (items, options) => plan(pool, items, options), summary, commit, splitterIn };
