// FTTH phase 2B-3c API, mounted inside the /api/ftth router (routes/ftth.js):
//
//   GET  /olts/:oltId/import/template?kind=   CSV with only the header line
//   POST /olts/:oltId/import/preview?kind=&file=<name>   body: the file, text/csv
//   POST /olts/:oltId/import/commit           { token }
//   POST /olts/:oltId/import/discard          { token }  forget the preview now
//
// kind = otb | odc | odp | customer. The file is sent as the request body
// (text/csv), so no upload package is needed and nothing is written to disk.
//
// Permissions: the same as every other FTTH write: access to the OLT's area
// and a topology-editor role (admin, SA(HAL), lead-technician). Both are
// checked again at commit. The preview writes nothing, not even a log row. A
// commit writes one IMPORT_CSV activity row in the same transaction as the
// data; a refused commit is recorded as FAILED. Nothing is sent to an OLT.
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { canEditCustomers } = require('../../utils/roles.js');
const ftthSchema = require('../../services/ftthSchema.js');
const importer = require('../../services/ftthImportService.js');
const { auditRefusal } = require('../../services/ftthAssetService.js');
const { describeFtthError } = require('../ftthConflicts.js');
const { toCsv } = require('../../utils/csv.js');
const { broadcastActivity } = require('./ftthAssets.js');

// Shown and logged only: no path, no control characters, not too long.
// eslint-disable-next-line no-control-regex
const cleanFileName = (raw) => String(raw ?? '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || 'import.csv';

function createFtthImportRouter({ oltStore, getOltConnection = () => undefined, canAccessOlt, canEditTopology, now = Date.now }) {
    const router = express.Router();
    const oltExists = (id) => !!oltStore.findOlt(id);
    const previews = new importer.PreviewStore({ now });
    const rawBody = express.raw({ type: 'text/csv', limit: importer.MAX_BYTES, inflate: false });

    const serialFor = (oltId, onuIndex) => {
        const row = (getOltConnection(oltId)?.onus || []).find(o => String(o.index) === String(onuIndex));
        return row ? (row.displaySerial ?? row.serial ?? null) : null;
    };

    // Login, schema, role and OLT are checked before any file data is read.
    async function guard(req, res, next) {
        try {
            if (!(await ftthSchema.isInstalled())) {
                return res.status(404).json({ error: 'OTB, ODC and customer records are not enabled on this server yet.', code: 'NOT_ENABLED' });
            }
        } catch (err) {
            console.error(err);
            return res.status(500).json({ error: 'Failed to check the FTTH database.' });
        }
        // A token belongs to the user who made the preview, so the later steps
        // need no second look at the kind.
        const clients = req.query.kind === undefined || req.query.kind === 'customer';
        if (!(clients ? canEditCustomers(req.session.role) : canEditTopology(req.session))) return res.status(403).json({ error: 'You do not have permission to edit the FTTH network.' });
        const olt = oltStore.findOlt(req.params.oltId);
        if (!olt) return res.status(404).json({ error: 'OLT not found.' });
        if (!canAccessOlt(req.session, olt)) return res.status(403).json({ error: 'You do not have access to this OLT.' });
        req.olt = olt;
        res.set('Cache-Control', 'no-store');
        next();
    }

    function kindOf(req, res, next) {
        req.kind = String(req.query.kind ?? '');
        if (importer.KINDS.includes(req.kind)) return next();
        res.status(400).json({ error: 'Choose what to import: otb, odc, odp or customer.', code: 'INVALID', details: { field: 'kind' } });
    }

    const readFile = (req, res, next) => rawBody(req, res, (err) => {
        if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'The file is larger than 2 MB. Split it into smaller files.', code: 'FILE_TOO_LARGE' });
        if (err) return res.status(400).json({ error: 'The file could not be received. Try again.', code: 'INVALID_FILE' });
        if (!req.is('text/csv')) return res.status(415).json({ error: 'Send the file as text/csv.', code: 'INVALID_FILE' });
        next();
    });

    const errorList = (a) => ({ errors: a.errors.slice(0, importer.MAX_ERRORS_OUT), errorCount: a.errors.length });

    router.get('/olts/:oltId/import/template', requireApiAuth, guard, kindOf, (req, res) => {
        res.set({
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="ftth-import-${req.kind}.csv"`,
            'X-Content-Type-Options': 'nosniff',
        });
        res.send(Buffer.from(toCsv(importer.importColumns(req.kind).map(k => ({ key: k, header: k })), []), 'utf8'));
    });

    router.post('/olts/:oltId/import/preview', requireApiAuth, guard, kindOf, readFile, async (req, res) => {
        const { kind, olt } = req;
        try {
            const table = importer.readTable(kind, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
            const a = await importer.previewImport({ kind, oltId: olt.id, table });
            const file = cleanFileName(req.query.file);
            const ready = a.invalid === 0
                ? previews.put({ userId: req.session.id, oltId: olt.id, kind, file, table })
                : null;
            res.json({
                kind, file, sha256: table.sha256, separator: table.separator,
                columns: table.header.filter(h => !table.ignored.includes(h)),
                ignoredColumns: table.ignored,
                summary: { rows: a.rows.length, valid: a.valid, invalid: a.invalid },
                ...errorList(a),
                warnings: a.warnings.slice(0, importer.MAX_ERRORS_OUT), warningCount: a.warnings.length,
                rows: a.rows.slice(0, importer.MAX_ROWS_OUT).map(r => ({ line: r.line, ok: !r.errors.length, cells: r.cells })),
                token: ready?.token ?? null,
                expiresAt: ready ? new Date(ready.expiresAt).toISOString() : null,
            });
        } catch (err) {
            if (err instanceof importer.ImportFileError) {
                return res.status(400).json({ error: err.message, code: 'INVALID_FILE', details: { line: err.line } });
            }
            console.error(err);
            res.status(500).json({ error: 'The file could not be checked. Nothing was saved.' });
        }
    });

    router.post('/olts/:oltId/import/discard', requireApiAuth, guard, (req, res) => {
        previews.discard(req.body?.token, { userId: req.session.id });
        res.json({ ok: true });
    });

    router.post('/olts/:oltId/import/commit', requireApiAuth, guard, async (req, res) => {
        const { olt, session } = req;
        const token = req.body?.token;
        const entry = previews.take(token, { userId: session.id, oltId: olt.id });
        if (entry === 'busy') return res.status(409).json({ error: 'This import is already running.', code: 'IMPORT_RUNNING' });
        if (!entry) return res.status(410).json({ error: 'This preview has expired or was already used. Check the file again. Nothing was saved.', code: 'PREVIEW_EXPIRED' });
        const { kind, file, table } = entry;

        const refuse = async (mapped, reason) => {
            // Line and code only: no customer data in the log.
            const row = await auditRefusal({
                session, action: 'IMPORT_CSV', targetType: kind, targetId: null,
                detail: { oltId: olt.id, kind, file, sha256: table.sha256, code: mapped.body.code, reason },
            });
            if (row) broadcastActivity([row]);
            if (mapped.headers) res.set(mapped.headers);
            res.status(mapped.status).json(mapped.body);
        };

        try {
            const { result, logged } = await importer.commitImport({ kind, oltId: olt.id, table, fileName: file, oltExists, session, serialFor });
            previews.drop(token);
            broadcastActivity(logged);
            res.status(201).json({ kind, created: result.created });
        } catch (err) {
            if (err instanceof importer.ImportRejected) {
                previews.drop(token);
                const n = err.analysis.invalid;
                return refuse({
                    status: 409,
                    body: {
                        error: `The records changed after the preview: ${n} ${n === 1 ? 'row is' : 'rows are'} no longer valid. Nothing was saved. Correct the file and check it again.`,
                        code: 'IMPORT_CHANGED', details: errorList(err.analysis),
                    },
                }, `${n} of ${err.analysis.rows.length} rows no longer valid; nothing saved.`);
            }
            const mapped = await describeImportError(err, { kind, oltId: olt.id });
            if (mapped) {
                if (mapped.body.retryable) previews.release(token); else previews.drop(token);
                return refuse(mapped, err.importRow ? `Line ${err.importRow.line} was refused; nothing saved.` : 'Refused; nothing saved.');
            }
            previews.drop(token);
            console.error(err);
            res.status(500).json({ error: 'The import failed. Nothing was saved.' });
        }
    });

    return router;
}

// A refusal by the database (a change between the checks and the insert) or
// by withOltWrite, with the line of the file it belongs to.
async function describeImportError(err, { kind, oltId }) {
    const row = err?.importRow ?? null;
    const v = row?.value ?? {};
    const mapped = kind === 'odp' && err?.code === '23505'
        ? { status: 409, body: { error: 'An ODP with that name already exists in this area. Nothing was saved.', code: 'NAME_TAKEN' } }
        : await describeFtthError(err, {
            kind, op: kind === 'customer' ? 'customer' : 'create', oltId,
            code: v.code, customerCode: v.customer_code, odpId: v.odp_id ?? null, port: v.odp_port ?? null, onuIndex: v.onu_index ?? null,
        });
    if (!mapped) return null;
    if (row && !mapped.body.retryable) {
        mapped.body.error = `Line ${row.line}: ${mapped.body.error}`;
        mapped.body.details = { line: row.line };
    } else if (mapped.body.retryable) {
        mapped.body.error = 'Another change to the same records was being saved at the same moment, so the import was stopped. Nothing was saved. Please try again.';
        delete mapped.body.details;
    }
    return mapped;
}

module.exports = { createFtthImportRouter, cleanFileName };
