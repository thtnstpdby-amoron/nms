// Shows a refusal from the server (HTTP 409/503 from /api/topology, or a
// refused WebSocket command) as a dialog an operator can act on.
//
// The sentence itself comes from the server (body.error). This module adds
// a title per code and lists the affected items the server sent back. It
// computes nothing: no capacity, no counts.
import { openDialog, esc } from '../utils/ui.js';

const TITLES = {
    ODP_FULL: 'ODP is full',
    PORT_TAKEN: 'Port already in use',
    PORT_OUT_OF_RANGE: 'Port outside the splitter',
    ODP_CONFLICT: 'ODP conflict between customer and ONU',
    SPLITTER_BELOW_USED: 'Splitter too small',
    SPLITTER_BELOW_CUSTOMER_PORT: 'Splitter too small for a customer port',
    HAS_CUSTOMERS: 'Customers are still attached',
    HAS_DEPENDENTS: 'Still in use',
    WRONG_OLT: 'Different OLT',
    OLT_HAS_FTTH_ASSETS: 'OLT still has FTTH assets',
    OLT_DELETE_FAILED: 'OLT not deleted',
    UNBIND_EXCEEDS_CAPACITY: 'ONU cannot be unbound',
    CODE_TAKEN: 'Code already in use',
    ONU_TAKEN: 'ONU already bound',
    HAS_ODCS: 'ODCs are still linked',
    HAS_ODPS: 'ODPs are still linked',
    ODC_FULL: 'ODC has no free output',
    ODC_CAPACITY_BELOW_USED: 'Too few output ports',
    OLT_GONE: 'OLT no longer exists',
    RETRY: 'Please try again',
    TIMEOUT: 'No answer',
    OFFLINE: 'Not connected',
};

// Codes for which a dialog (rather than an inline error line) is shown.
export function isConflict(body) {
    return !!(body && typeof body.code === 'string' && TITLES[body.code]);
}

function listBlock(title, rows) {
    if (!rows?.length) return '';
    return `<div class="text-small" style="margin-top:10px;"><strong>${esc(title)}</strong>
        <ul style="margin:4px 0 0 18px; max-height:180px; overflow:auto;">${rows.map(r => `<li>${r}</li>`).join('')}</ul></div>`;
}

function detailsHtml(body) {
    const d = body.details || {};
    let html = '';
    if (body.code === 'HAS_CUSTOMERS' && d.customers) {
        html += listBlock(`Customers (${d.total})`, d.customers.map(c =>
            `${esc(c.code)} — ${esc(c.name)} <span class="text-muted">(ODP ${esc(c.odpName)}${c.port ? `, port ${esc(c.port)}` : ''})</span>`));
        if (d.total > d.customers.length) html += `<div class="text-small text-muted">…and ${d.total - d.customers.length} more.</div>`;
    }
    if (body.code === 'ODP_CONFLICT' && d.conflicts) {
        html += listBlock('Conflicts', d.conflicts.map(c =>
            `ONU ${esc(c.onuIndex)} → customer ${esc(c.customerCode)} (${esc(c.customerName)}) on ODP ${esc(c.customerOdpName)}`));
    }
    if (body.code === 'HAS_ODCS' && d.odcs) {
        html += listBlock(`ODCs (${d.total})`, d.odcs.map(x => `${esc(x.code)} — ${esc(x.name)}`));
        if (d.total > d.odcs.length) html += `<div class="text-small text-muted">…and ${d.total - d.odcs.length} more.</div>`;
    }
    if (body.code === 'HAS_ODPS' && d.odps) {
        html += listBlock(`ODPs (${d.total})`, d.odps.map(x => `${esc(x.name)} <span class="text-muted">(${esc(x.areaName)})</span>`));
        if (d.total > d.odps.length) html += `<div class="text-small text-muted">…and ${d.total - d.odps.length} more.</div>`;
    }
    if (body.code === 'OLT_HAS_FTTH_ASSETS' && body.dependents) {
        const dep = body.dependents;
        html += listBlock(`OTB (${dep.otb.length})`, dep.otb.map(x => `${esc(x.code)} — ${esc(x.name)}`));
        html += listBlock(`ODC (${dep.odc.length})`, dep.odc.map(x => `${esc(x.code)} — ${esc(x.name)}`));
        html += listBlock(`Customers (${dep.customer.length})`, dep.customer.map(x => `${esc(x.code)} — ${esc(x.name)}`));
        const shown = dep.otb.length + dep.odc.length + dep.customer.length;
        if (dep.total > shown) html += `<div class="text-small text-muted">…and ${dep.total - shown} more.</div>`;
    }
    return html;
}

// Returns a promise that resolves to 'retry' when the operator chose to try
// again (only offered for retryable errors), otherwise to 'close'.
export function showConflictNotice(body, { onRetry } = {}) {
    return new Promise((resolve) => {
        const canRetry = !!(body.retryable && onRetry);
        const dlg = openDialog({
            title: esc(TITLES[body.code] || 'Not saved'),
            description: esc(body.error || 'The change was refused. Nothing was changed.'),
            iconName: body.retryable ? 'info' : 'alert',
            tone: body.retryable ? '' : 'warning',
            width: 520,
            body: detailsHtml(body),
            footer: `
                ${canRetry ? '<button type="button" class="btn btn-primary" data-role="retry">Try again</button>' : ''}
                <button type="button" class="btn${canRetry ? '' : ' btn-primary'}" data-role="close">Close</button>`,
            onClose: (r) => resolve(r === 'retry' ? 'retry' : 'close'),
        });
        if (!dlg.body.innerHTML.trim()) dlg.body.style.display = 'none';
        dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close('close');
        const retryBtn = dlg.el.querySelector('[data-role="retry"]');
        if (retryBtn) retryBtn.onclick = () => dlg.close('retry');
    }).then(async (choice) => {
        if (choice === 'retry' && onRetry) await onRetry();
        return choice;
    });
}
