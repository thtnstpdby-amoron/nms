// FTTH phase 2B-3c: CSV import of OTBs, ODCs, ODPs or customers of one OLT.
//
// Rules:
//  * adds new rows only. Nothing existing is updated or deleted; a code (or
//    ODP name) that already exists is an error on its row;
//  * the file has the same columns as the CSV export. Relations are codes or
//    names (otb_code, odc_code, odp_area + odp_name). One that is not found is
//    an error; nothing is created or guessed for it;
//  * previewImport() runs in a READ ONLY transaction: PostgreSQL itself
//    refuses any write there;
//  * commitImport() checks every row again, under locks, in the transaction
//    that inserts them. One bad row = nothing is saved. The database triggers
//    (capacity, port, same OLT, ONU/ODP conflict) stay the final authority;
//  * ODP usage comes from ftth_odp_used(); this file only adds the rows of the
//    file itself on top, so that the preview can say which row does not fit.
'use strict';

const crypto = require('crypto');
const { pool } = require('../db/pool.js');
const svc = require('./ftthAssetService.js');
const topologyService = require('./topologyService.js');
const V = require('./ftthValidation.js');
const { COLUMNS: EXPORT_COLUMNS, KINDS } = require('./ftthExportService.js');
const { unguard } = require('../utils/csv.js');
const { CsvError, decodeUtf8, readCsv } = require('../utils/csvRead.js');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_ERRORS_OUT = 500;      // listed in an answer (the total is always given)
const MAX_ROWS_OUT = 200;        // rows shown in the preview table

// CSV column -> field of the form/API body. `int` / `num`: number format is
// checked before the shared validation. `ref`: resolved against the database.
const c = (column, field, type = 'text', required = false) => ({ column, field, type, required });
const SPECS = {
    otb: {
        parse: V.parseOtb, key: 'code',
        columns: [c('code', 'code', 'code', true), c('name', 'name', 'line', true), c('otb_type', 'otbType'), c('status', 'status'),
            c('latitude', 'latitude', 'num'), c('longitude', 'longitude', 'num'), c('address', 'address'),
            c('core_capacity', 'coreCapacity', 'int'), c('cores_used', 'coresUsed', 'int'), c('description', 'description'), c('notes', 'notes')],
    },
    odc: {
        parse: V.parseOdc, key: 'code',
        columns: [c('code', 'code', 'code', true), c('name', 'name', 'line', true), c('otb_code', null, 'ref'), c('status', 'status'),
            c('latitude', 'latitude', 'num'), c('longitude', 'longitude', 'num'), c('address', 'address'),
            c('capacity_ports', 'capacityPorts', 'int'), c('splitter_config', 'splitterConfig'), c('description', 'description'), c('notes', 'notes')],
    },
    odp: {
        parse: V.parseOdp, key: 'name',
        columns: [c('area', null, 'ref', true), c('name', 'name', 'code', true), c('description', 'description'),
            c('latitude', 'latitude', 'num'), c('longitude', 'longitude', 'num'), c('splitter_ports', 'splitterPorts', 'int'), c('odc_code', null, 'ref')],
    },
    customer: {
        parse: (body, options) => V.parseCustomer(body, { ...options, codeRequired: true }), key: 'customer_code',
        columns: [c('customer_code', 'customerCode', 'code', true), c('name', 'name', 'line', true), c('phone', 'phone'), c('address', 'address'),
            c('latitude', 'latitude', 'num'), c('longitude', 'longitude', 'num'), c('service_package', 'servicePackage'),
            c('odp_area', null, 'ref'), c('odp_name', null, 'ref'), c('odp_port', 'odpPort', 'int'), c('onu_index', 'onuIndex'),
            c('installation_status', 'installationStatus'), c('service_status', 'serviceStatus'), c('installed_on', 'installedOn'),
            c('technician_notes', 'technicianNotes')],
    },
};

const importColumns = (kind) => SPECS[kind].columns.map(x => x.column);
// Export columns the server works out itself: accepted in the file, not used.
const ignoredColumns = (kind) => EXPORT_COLUMNS[kind].map(x => x.key).filter(k => !importColumns(kind).includes(k));

const q = (s) => `“${s}”`;
const NUM_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const INT_RE = /^\d+$/;
const MANGLED_RE = /^\d([.,]\d+)?E\+\d+$/i;                 // 6281234567890 saved by a spreadsheet as 6.28E+12
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

// A file that cannot be imported at all (wrong format, header, size).
class ImportFileError extends Error {
    constructor(message, line = null) { super(line ? `Line ${line}: ${message}` : message); this.line = line; }
}
// Commit only: rows that are no longer valid. Nothing was saved.
class ImportRejected extends Error {
    constructor(analysis) { super('import rejected'); this.analysis = analysis; }
}

/* ------------------------------------------------------------------ file -> table */

function readTable(kind, buffer) {
    if (buffer.length > MAX_BYTES) throw new ImportFileError('The file is larger than 2 MB. Split it into smaller files.');
    let parsed;
    try {
        parsed = readCsv(decodeUtf8(buffer), { maxRecords: MAX_ROWS + 1 });
    } catch (err) {
        if (!(err instanceof CsvError)) throw err;
        if (err.message === 'too many records') throw new ImportFileError(`The file has more than ${MAX_ROWS} rows. Split it into smaller files.`);
        throw new ImportFileError(err.message, err.line);
    }
    const [head, ...records] = parsed.records;
    if (!head) throw new ImportFileError('The file is empty.');
    const header = head.cells.map(h => unguard(h.trim()).toLowerCase());
    while (header.length && header.at(-1) === '') header.pop();
    const known = importColumns(kind);
    const ignored = ignoredColumns(kind);
    const bad = header.filter(h => !known.includes(h) && !ignored.includes(h));
    if (bad.length) {
        throw new ImportFileError(`Unknown column${bad.length > 1 ? 's' : ''} ${bad.slice(0, 5).map(h => (h ? q(h.slice(0, 40)) : '(no name)')).join(', ')}. Allowed columns: ${known.join(', ')}.`, head.line);
    }
    const twice = header.find((h, i) => header.indexOf(h) !== i);
    if (twice) throw new ImportFileError(`Column ${q(twice)} appears more than once.`, head.line);
    const missing = SPECS[kind].columns.filter(x => x.required && !header.includes(x.column)).map(x => x.column);
    if (missing.length) throw new ImportFileError(`Missing required column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.`, head.line);
    if (!records.length) throw new ImportFileError('The file has a header but no rows.');
    return {
        header, separator: parsed.separator, ignored: header.filter(h => ignored.includes(h)),
        records,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    };
}

/* ------------------------------------------------------------------ row checks without the database */

function checkFields(kind, header, record) {
    const spec = SPECS[kind];
    const row = { line: record.line, cells: {}, body: {}, errors: [], warnings: [] };
    const fail = (column, message) => row.errors.push({ line: row.line, column, message });
    const extra = record.cells.slice(header.length);
    if (record.cells.length < header.length || extra.some(x => x.trim() !== '')) {
        fail(null, `This row has ${record.cells.length} cells, the header has ${header.length}. Check for a missing or extra separator, or a value that needs quotes.`);
        header.forEach((h, i) => { row.cells[h] = record.cells[i] ?? ''; });
        row.broken = true;
        return row;
    }
    header.forEach((h, i) => { row.cells[h] = unguard(record.cells[i].trim()).trim(); });

    const badColumns = new Set();
    for (const col of spec.columns) {
        const v = row.cells[col.column] ?? '';
        const bad = (msg) => { fail(col.column, msg); badColumns.add(col.column); };
        if (v === '') { if (col.required) bad(`${col.column} is required.`); continue; }
        if (CONTROL_RE.test(v)) { bad(`${col.column} contains a control character that is not allowed.`); continue; }
        if (['code', 'line', 'ref'].includes(col.type) && /[\r\n]/.test(v)) { bad(`${col.column} must be on one line.`); continue; }
        if (col.type === 'code' && MANGLED_RE.test(v)) {
            bad(`${col.column} ${q(v)} looks like a long number shortened by a spreadsheet. Format the column as text and enter the full code.`);
            continue;
        }
        if (col.type === 'num' && !NUM_RE.test(v)) {
            bad(/^[+-]?\d+,\d+$/.test(v) ? `${col.column} must use a point, not a comma, as decimal mark (${v.replace(',', '.')}).` : `${col.column} must be a number, e.g. -7.257472.`);
            continue;
        }
        if (col.type === 'int' && !INT_RE.test(v)) { bad(`${col.column} must be a whole number.`); continue; }
        if (/^[=@]/.test(v)) row.warnings.push({ line: row.line, column: col.column, message: `${col.column} starts with ${q(v[0])}. It is stored as plain text and never run as a formula.` });
        if (col.field) row.body[col.field] = v;
    }
    // Every remaining column through the shared validation, one by one, so a
    // row reports all its problems at once.
    const byField = new Map(spec.columns.filter(x => x.field).map(x => [x.field, x.column]));
    for (const [field, value] of Object.entries(row.body)) {
        if (field === 'latitude' || field === 'longitude') continue;
        const r = spec.parse({ [field]: value }, { partial: true });
        if (!r.ok) { fail(byField.get(field), r.error); badColumns.add(byField.get(field)); }
    }
    if ((row.body.latitude !== undefined || row.body.longitude !== undefined) && !badColumns.has('latitude') && !badColumns.has('longitude')) {
        const r = spec.parse({ latitude: row.body.latitude ?? '', longitude: row.body.longitude ?? '' }, { partial: true });
        if (!r.ok) fail(r.field, r.error);
    }
    row.bad = badColumns;
    return row;
}

/* ------------------------------------------------------------------ database facts */

const distinct = (rows, column) => [...new Set(rows.map(r => r.cells[column]).filter(Boolean))].sort();
const select = async (db, sql, params) => (await db.query(sql, params)).rows;
const pairKey = (a, b) => JSON.stringify([a, b]);

// With lock: true (commit) the rows the import depends on are locked first, in
// a fixed order (ONUs, then ODPs/ODCs by id: the order the triggers use), so
// the figures read afterwards cannot change before the import is committed.
// Areas and boxes without an OLT yet can be used too; of two with one name, that
// of this OLT counts (it comes last, so it wins in the maps below).
// What another POP area has is left out.
async function loadFacts(db, kind, oltId, rows, lock) {
    const pop = require('../olt/oltStore.js').findOlt(oltId)?.area ?? '';
    const popArea = (await db.query('SELECT id FROM areas WHERE name = $1', [pop])).rows[0]?.id ?? 0;
    const freeArea = (t) => `(${t}olt_id = $1 OR (${t}olt_id IS NULL AND (${t}pop_area_id IS NULL OR ${t}pop_area_id = ${popArea})))`;
    const freeBox = (t) => `(${t}olt_id = $1 OR (${t}olt_id IS NULL AND (${t}area_id IS NULL OR ${t}area_id IN (SELECT ar.id FROM olt_areas ar WHERE ${freeArea('ar.')}))))`;
    if (kind === 'otb') {
        return { codes: new Set((await select(db, `SELECT code FROM ftth_otbs WHERE olt_id = $1`, [oltId])).map(x => x.code)) };
    }
    if (kind === 'odc') {
        const otbs = await select(db, `SELECT id, code FROM ftth_otbs WHERE ${freeBox('')} ORDER BY olt_id NULLS FIRST, id ${lock ? 'FOR KEY SHARE' : ''}`, [oltId]);
        return {
            codes: new Set((await select(db, `SELECT code FROM ftth_odcs WHERE olt_id = $1`, [oltId])).map(x => x.code)),
            otbs: new Map(otbs.map(x => [x.code, x])),
        };
    }
    if (kind === 'odp') {
        const codes = distinct(rows, 'odc_code');
        if (lock) {
            await db.query(`SELECT id FROM olt_areas WHERE ${freeArea('')} ORDER BY id FOR KEY SHARE`, [oltId]);
            await db.query(`SELECT id FROM ftth_odcs WHERE ${freeBox('')} AND code = ANY($2::text[]) ORDER BY id FOR NO KEY UPDATE`, [oltId, codes]);
        }
        const areas = await select(db, `SELECT id, name FROM olt_areas WHERE ${freeArea('')} ORDER BY olt_id NULLS FIRST`, [oltId]);
        const odps = await select(db, `SELECT o.area_id, o.name FROM odps o JOIN olt_areas a ON a.id = o.area_id WHERE ${freeArea('a.')}`, [oltId]);
        const odcs = await select(db,
            `SELECT d.id, d.code, d.capacity_ports, (SELECT count(*) FROM odps o WHERE o.odc_id = d.id)::int AS linked
               FROM ftth_odcs d WHERE ${freeBox('d.')} AND d.code = ANY($2::text[]) ORDER BY d.olt_id NULLS FIRST`, [oltId, codes]);
        return {
            areas: new Map(areas.map(x => [x.name, x])),
            odps: new Set(odps.map(x => pairKey(x.area_id, x.name))),
            odcs: new Map(odcs.map(x => [x.code, x])),
        };
    }
    // customer
    const names = distinct(rows, 'odp_name');
    const indexes = distinct(rows, 'onu_index');
    if (lock) {
        await db.query(`SELECT id FROM onus WHERE olt_id = $1 AND onu_index = ANY($2::text[]) ORDER BY id FOR SHARE`, [oltId, indexes]);
        await db.query(
            `SELECT o.id FROM odps o JOIN olt_areas a ON a.id = o.area_id
              WHERE ${freeArea('a.')} AND (o.name = ANY($2::text[])
                 OR o.id IN (SELECT u.odp_id FROM onus u WHERE u.olt_id = $1 AND u.onu_index = ANY($3::text[])))
              ORDER BY o.id FOR NO KEY UPDATE OF o`, [oltId, names, indexes]);
    }
    const codes = await select(db, `SELECT customer_code FROM ftth_customers WHERE customer_code = ANY($1::text[])`, [distinct(rows, 'customer_code')]);
    const odps = await select(db,
        `SELECT o.id, o.name, a.name AS area, o.splitter_ports, ftth_odp_used(o.id) AS used,
                COALESCE((SELECT jsonb_object_agg(c.odp_port, c.customer_code) FROM ftth_customers c WHERE c.odp_id = o.id AND c.odp_port IS NOT NULL), '{}') AS ports
           FROM odps o JOIN olt_areas a ON a.id = o.area_id WHERE ${freeArea('a.')} AND o.name = ANY($2::text[]) ORDER BY a.olt_id NULLS FIRST`, [oltId, names]);
    const onus = await select(db,
        `SELECT u.onu_index, u.odp_id, d.name AS odp_name, c.customer_code
           FROM onus u LEFT JOIN odps d ON d.id = u.odp_id
           LEFT JOIN ftth_customers c ON c.olt_id = u.olt_id AND c.onu_index = u.onu_index
          WHERE u.olt_id = $1 AND u.onu_index = ANY($2::text[])`, [oltId, indexes]);
    const areas = await select(db, `SELECT name FROM olt_areas WHERE ${freeArea('')}`, [oltId]);
    return {
        codes: new Set(codes.map(x => x.customer_code)),
        areas: new Set(areas.map(x => x.name)),
        odps: new Map(odps.map(x => [pairKey(x.area, x.name), { ...x, used: Number(x.used), ports: new Map(Object.entries(x.ports)) }])),
        onus: new Map(onus.map(x => [x.onu_index, x])),
    };
}

/* ------------------------------------------------------------------ row checks against the database and the rest of the file */

// "OTB-1" in the file, "otb-1" in the records: say so instead of "not found".
const notFound = (what, code, names, hint) => {
    const near = [...names].find(n => n.toLowerCase() === code.toLowerCase());
    return `${what} ${q(code)} does not exist on this OLT. ${near ? `Did you mean ${q(near)}? Capital letters matter.` : hint}`;
};

const CHECKS = {
    otb() {},
    odc(row, facts, fail) {
        const code = row.cells.otb_code;
        if (!code || row.bad.has('otb_code')) return;
        const otb = facts.otbs.get(code);
        if (otb) row.body.otbId = otb.id;
        else fail('otb_code', notFound('OTB', code, facts.otbs.keys(), 'Import or add the OTB first.'));
    },
    odp(row, facts, fail) {
        const { area: areaName, odc_code: odcCode } = row.cells;
        if (areaName && !row.bad.has('area')) {
            const area = facts.areas.get(areaName);
            if (area) row.areaId = area.id;
            else fail('area', notFound('Area', areaName, facts.areas.keys(), 'Add the area on the Topology page first.'));
        }
        if (!odcCode || row.bad.has('odc_code')) return;
        const odc = facts.odcs.get(odcCode);
        if (!odc) { fail('odc_code', notFound('ODC', odcCode, facts.odcs.keys(), 'Import or add the ODC first.')); return; }
        row.odcId = odc.id;
        if (row.repeated) return;
        odc.linked++;
        if (odc.capacity_ports != null && odc.linked > odc.capacity_ports) {
            fail('odc_code', `ODC ${q(odc.code)} has no free output port for this row (${odc.capacity_ports} ports, counting the rows above in this file).`);
        }
    },
    customer(row, facts, fail) {
        const { odp_area: area, odp_name: name, odp_port: portText, onu_index: onuIndex } = row.cells;
        const odpBad = row.bad.has('odp_area') || row.bad.has('odp_name');
        let odp = null;
        if (!odpBad && (area || name)) {
            if (!name) fail('odp_name', 'odp_name is required when odp_area is filled in.');
            else if (!area) fail('odp_area', 'odp_area is required when odp_name is filled in (ODP names are unique per area only).');
            else if (!facts.areas.has(area)) fail('odp_area', notFound('Area', area, facts.areas, 'Add the area on the Topology page first.'));
            else {
                odp = facts.odps.get(pairKey(area, name)) ?? null;
                if (!odp) fail('odp_name', `ODP ${q(name)} does not exist in area ${q(area)}. Import or add the ODP first. Capital letters matter.`);
            }
        }
        if (!odpBad && !area && !name && portText) fail('odp_port', 'odp_port needs odp_area and odp_name.');

        let onu = null;
        if (onuIndex && !row.bad.has('onu_index')) {
            onu = facts.onus.get(onuIndex) ?? null;
            if (!onu) fail('onu_index', `ONU ${onuIndex} is not in the ONU list of this OLT.`);
            else if (onu.customer_code) fail('onu_index', `ONU ${onuIndex} is already bound to customer ${onu.customer_code}.`);
            else if (onu.line) fail('onu_index', `ONU ${onuIndex} is already used on line ${onu.line} of this file.`);
            else onu.line = row.line;
        }
        if (!odp) return;
        row.body.odpId = odp.id;
        row.odp = odp;
        if (onu && onu.odp_id != null && onu.odp_id !== odp.id) {
            fail('onu_index', `ONU ${onuIndex} is linked to ODP ${q(onu.odp_name)} in Topology, not to ODP ${q(odp.name)}.`);
            return;
        }
        if (row.repeated) return;
        const port = portText && !row.bad.has('odp_port') ? String(Number(portText)) : null;
        if (port) {
            const holder = odp.ports.get(port);
            if (odp.splitter_ports != null && Number(port) > odp.splitter_ports) fail('odp_port', `Port ${port} does not exist on ODP ${q(odp.name)} (1:${odp.splitter_ports}).`);
            else if (holder) fail('odp_port', `Port ${port} on ODP ${q(odp.name)} is already used by ${holder}.`);
            else odp.ports.set(port, `line ${row.line} of this file`);
        }
        // An ONU already on this ODP keeps its slot; every other customer takes one.
        if (onu && onu.odp_id === odp.id) return;
        odp.used++;
        if (odp.splitter_ports != null && odp.used > odp.splitter_ports) {
            fail('odp_name', `ODP ${q(odp.name)} is full: no free port for this row (${odp.splitter_ports} ports, counting customers, ONUs and the rows above in this file).`);
        }
    },
};

const DUPLICATE = {
    otb: (code) => `An OTB with code ${q(code)} already exists on this OLT. Import only adds new rows.`,
    odc: (code) => `An ODC with code ${q(code)} already exists on this OLT. Import only adds new rows.`,
    odp: (name) => `ODP ${q(name)} already exists in this area. Import only adds new rows.`,
    customer: (code) => `Customer code ${q(code)} is already in use (codes are unique across all OLTs). Import only adds new rows.`,
};

async function analyse(db, { kind, oltId, table, lock = false }) {
    const spec = SPECS[kind];
    const rows = table.records.map(r => checkFields(kind, table.header, r));
    const facts = await loadFacts(db, kind, oltId, rows.filter(r => !r.broken), lock);
    const seen = new Map();
    for (const row of rows) {
        if (row.broken) continue;
        const fail = (column, message) => row.errors.push({ line: row.line, column, message });
        // Same code twice in the file, or already in the database.
        const key = row.cells[spec.key];
        const areaId = kind === 'odp' ? facts.areas.get(row.cells.area)?.id : null;
        if (key && !row.bad.has(spec.key) && (kind !== 'odp' || areaId)) {
            const id = pairKey(areaId, key);
            if (seen.has(id)) { row.repeated = true; fail(spec.key, `${q(key)} is already on line ${seen.get(id)} of this file.`); }
            else seen.set(id, row.line);
            if (kind === 'odp' ? facts.odps.has(id) : facts.codes.has(key)) { row.repeated = true; fail(spec.key, DUPLICATE[kind](key)); }
        }
        CHECKS[kind](row, facts, fail);
        if (row.errors.length) continue;
        // Whole-row validation (defaults, cores used <= capacity, ...).
        const r = spec.parse(row.body);
        if (r.ok) row.value = r.value;
        else fail(spec.columns.find(x => x.field === r.field)?.column ?? null, r.error);
    }
    const errors = rows.flatMap(r => r.errors);
    const invalid = rows.filter(r => r.errors.length).length;
    return { rows, errors, warnings: rows.flatMap(r => r.warnings), invalid, valid: rows.length - invalid };
}

/* ------------------------------------------------------------------ preview, commit */

async function previewImport({ kind, oltId, table }) {
    const { client, release } = await topologyService.checkoutClient();   // r2 (DB-1)
    try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        return await analyse(client, { kind, oltId, table });
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        release();
    }
}

async function insertRow(db, kind, oltId, row, serialFor) {
    if (kind === 'odp') {
        const v = row.value;
        return (await topologyService.createOdp({
            areaId: row.areaId, name: v.name, description: v.description, latitude: v.latitude, longitude: v.longitude,
            splitterPorts: v.splitter_ports, odcId: row.odcId ?? null,
        }, db)).id;
    }
    const values = { olt_id: oltId, ...row.value };
    if (kind === 'customer' && values.onu_index != null) {
        values.onu_serial_snapshot = serialFor(oltId, values.onu_index) ?? null;
        values.onu_bound_at = new Date();
    }
    const ins = svc.insertSql({ otb: 'ftth_otbs', odc: 'ftth_odcs', customer: 'ftth_customers' }[kind], values);
    return (await db.query(ins.text, ins.values)).rows[0].id;
}

// "12-40, 43": which records an import created, short enough for a log row.
function idRanges(ids) {
    const out = [];
    for (const id of [...ids].sort((a, b) => a - b)) {
        const last = out.at(-1);
        if (last && last[1] === id - 1) last[1] = id; else out.push([id, id]);
    }
    return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
}

// Returns { result: { created }, logged } like the other FTTH writes. A row
// refused by the database is reported through err.importRow.
async function commitImport({ kind, oltId, table, fileName, oltExists, session, serialFor = () => null }) {
    let current = null;
    try {
        return await svc.withOltWrite(oltId, { oltExists }, async (db, tx) => {
            const a = await analyse(db, { kind, oltId, table, lock: true });
            if (a.invalid) throw new ImportRejected(a);
            const ids = [];
            for (const row of a.rows) {
                current = row;
                ids.push(await insertRow(db, kind, oltId, row, serialFor));
            }
            current = null;
            await tx.audit({
                session, action: 'IMPORT_CSV', targetType: kind, targetId: null,
                detail: { oltId, kind, rows: ids.length, file: fileName, sha256: table.sha256, createdIds: idRanges(ids) },
            });
            return { created: ids.length };
        });
    } catch (err) {
        if (current && err && typeof err === 'object') err.importRow = current;
        throw err;
    }
}

/* ------------------------------------------------------------------ previews waiting for a commit */

// In memory only (no table). A token belongs to one user, OLT, kind and file
// content, works once, and expires. The server keeps the rows it checked, so
// what is committed is exactly what was previewed.
class PreviewStore {
    constructor({ ttlMs = 10 * 60_000, perUser = 1, max = 10, now = Date.now } = {}) {
        Object.assign(this, { ttlMs, perUser, max, now });
        this.map = new Map();
    }
    prune() { for (const [t, e] of this.map) if (!e.busy && e.expiresAt <= this.now()) this.map.delete(t); }
    put(entry) {
        this.prune();
        const idle = (f) => [...this.map].filter(([, e]) => !e.busy && f(e)).map(([t]) => t);      // oldest first
        const mine = idle(e => e.userId === entry.userId);
        mine.slice(0, Math.max(0, mine.length - this.perUser + 1)).forEach(t => this.map.delete(t));
        idle(() => true).slice(0, Math.max(0, this.map.size - this.max + 1)).forEach(t => this.map.delete(t));
        const token = crypto.randomBytes(24).toString('base64url');
        const expiresAt = this.now() + this.ttlMs;
        this.map.set(token, { ...entry, expiresAt, busy: false });
        setTimeout(() => this.prune(), this.ttlMs + 1000).unref();          // do not keep customer data in memory longer
        return { token, expiresAt };
    }
    // -> entry | 'busy' | null. Another user's token looks like an unknown one.
    take(token, { userId, oltId }) {
        this.prune();
        const e = typeof token === 'string' ? this.map.get(token) : null;
        if (!e || e.userId !== userId || e.oltId !== oltId) return null;
        if (e.busy) return 'busy';
        e.busy = true;
        return e;
    }
    drop(token) { this.map.delete(token); }
    // The user closed the preview: forget their rows now, not after the timeout.
    discard(token, { userId }) {
        const e = this.map.get(token);
        if (e && e.userId === userId && !e.busy) this.map.delete(token);
    }
    release(token) { const e = this.map.get(token); if (e) e.busy = false; }
}

module.exports = {
    KINDS, MAX_BYTES, MAX_ROWS, MAX_ERRORS_OUT, MAX_ROWS_OUT, SPECS, importColumns, ignoredColumns,
    ImportFileError, ImportRejected, readTable, analyse, previewImport, commitImport, idRanges, PreviewStore,
};
