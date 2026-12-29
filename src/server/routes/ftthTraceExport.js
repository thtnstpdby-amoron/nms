// FTTH phase 2B-3a API, mounted inside the /api/ftth router (routes/ftth.js):
//
//   GET /customers/:id/trace                 Customer -> ONU -> ODP -> ODC -> OTB -> OLT
//   GET /olts/:oltId/export?kind=otb|odc|odp|customer   CSV download
//
// Read-only. Same access rule as the map: the user needs access to the OLT
// (canAccessOlt). The customer export (names, phones, addresses) is limited
// further to the topology editors (canEditTopology: admin, SA(HAL),
// lead-technician); OTB/ODC/ODP export and the trace are not. ONU status, serial and PON come
// from the poll state in memory; nothing is sent to an OLT. Every export is
// recorded in the activity log (OLT, kind, row count; not the data itself)
// before the file is sent. A customer export refused because of the role is
// recorded too (status FAILED, code FORBIDDEN; no customer data) before the
// 403 is sent.
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const ftthSchema = require('../../services/ftthSchema.js');
const { buildLiveSnapshot } = require('../../services/ftthLiveStatus.js');
const { loadTraceRows, assembleTrace } = require('../../services/ftthTraceService.js');
const exporter = require('../../services/ftthExportService.js');
const { audit, auditRefusal } = require('../../services/ftthAssetService.js');
const { pool } = require('../../db/pool.js');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { hasOltAccess, canEditCustomers } = require('../../utils/roles.js');
const { csvChunks } = require('../../utils/csv.js');
const { broadcastActivity } = require('./ftthAssets.js');

// Export kinds that only those who edit clients may download.
const EDITOR_ONLY_EXPORTS = new Set(['customer']);

function createFtthTraceExportRouter({ oltStore, getOltConnection = () => undefined, canAccessOlt, canEditTopology, now = Date.now }) {
    if (typeof canEditTopology !== 'function') throw new Error('createFtthTraceExportRouter needs canEditTopology');
    const router = express.Router();

    function loadOlt(oltId, req, res) {
        const olt = oltStore.findOlt(oltId);
        if (!olt) { res.status(404).json({ error: 'OLT not found.' }); return null; }
        if (!canAccessOlt(req.session, olt)) { res.status(403).json({ error: 'You do not have access to this OLT.' }); return null; }
        return olt;
    }

    const parseId = (raw) => {
        const n = Number(raw);
        return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
    };

    const notEnabled = (res) => res.status(404).json({ error: 'OTB, ODC and customer records are not enabled on this server yet.', code: 'NOT_ENABLED' });

    router.get('/customers/:id/trace', requireApiAuth, async (req, res) => {
        try {
            if (!(await ftthSchema.isInstalled())) return notEnabled(res);
            const id = parseId(req.params.id);
            if (!id) return res.status(404).json({ error: 'Customer not found.' });
            const rows = await loadTraceRows(id);
            if (!rows) return res.status(404).json({ error: 'Customer not found.' });
            const olt = loadOlt(rows.customer.olt_id, req, res);
            if (!olt) return;
            const live = buildLiveSnapshot(getOltConnection(olt.id), now());
            res.set('Cache-Control', 'no-store');
            const trace = assembleTrace(rows, { id: olt.id, name: olt.name }, live);
            if (!hasOltAccess(req.session.role)) trace.hops = trace.hops.filter(h => h.kind !== 'olt');
            res.json({ trace });
        } catch (err) {
            console.error(err);
            if (!res.headersSent) res.status(500).json({ error: 'Failed to build the trace.' });
        }
    });

    router.get('/olts/:oltId/export', requireApiAuth, async (req, res) => {
        const olt = loadOlt(req.params.oltId, req, res);
        if (!olt) return;
        const kind = String(req.query.kind ?? '');
        if (!exporter.KINDS.includes(kind)) {
            return res.status(400).json({ error: 'Choose what to export: otb, odc, odp or customer.', code: 'INVALID', details: { field: 'kind' } });
        }
        // Checked here, before any data query: no file. The attempt is
        // recorded as FAILED (who, which OLT, which kind; no customer data)
        // before the 403 goes out. If that row cannot be written the 403 is
        // still sent and the failure goes to the server log.
        if (EDITOR_ONLY_EXPORTS.has(kind) && !canEditCustomers(req.session.role)) {
            const body = { error: 'Only admin, SA(HAL) and lead-technician users can export customers.', code: 'FORBIDDEN' };
            try {
                const row = await auditRefusal({
                    session: req.session, action: 'EXPORT_CSV', targetType: kind, targetId: null,
                    detail: { oltId: olt.id, kind, code: body.code, reason: 'Customer export refused: this role may not export customers.' },
                });
                if (row) broadcastActivity([row]);
                else console.error(`[FTTH] Customer export on OLT ${olt.id} by user ${req.session?.id ?? '?'} (${req.session?.role ?? '?'}) was refused (FORBIDDEN) but the refusal could not be written to the activity log.`);
            } catch (err) {
                console.error('[FTTH] Recording a refused customer export failed:', err?.message);
            }
            return res.status(403).json(body);
        }
        try {
            if (exporter.NEEDS_2B.has(kind) && !(await ftthSchema.isInstalled())) return notEnabled(res);
            const rows = await exporter.exportRows(kind, olt.id);
            const name = exporter.fileName(olt.name || olt.id, kind, new Date(now()));
            // No log row, no file.
            const logged = await audit(pool, {
                session: req.session, action: 'EXPORT_CSV', targetType: kind, targetId: null,
                detail: { oltId: olt.id, kind, rows: rows.length, file: name },
            });
            broadcastActivity([logged]);
            res.set({
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': `attachment; filename="${name}"`,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Export-Rows': String(rows.length),
            });
            await pipeline(Readable.from(csvChunks(exporter.COLUMNS[kind], rows)), res);
        } catch (err) {
            console.error(err);
            if (!res.headersSent) res.status(500).json({ error: 'The export could not be created. Nothing was downloaded.' });
        }
    });

    return router;
}

module.exports = { createFtthTraceExportRouter, EDITOR_ONLY_EXPORTS };
