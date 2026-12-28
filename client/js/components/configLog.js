// Configuration job history (olt-get-config-jobs). Used by the OLT
// "Configuration History" page, the ONU detail page and under the ONU
// register/config forms. Each job shows the exact masked commands it sent.

import { createDataTable } from './dataTable.js';
import { openDialog, icon, esc, fmtDateTime, fmtRelative } from '../utils/ui.js';
import { oltSsh } from '../utils/oltSsh.js';
import { RESULT_META } from './changeFlow.js';

const HIDDEN_KEY = 'onuConfigLogHidden';

const KIND_LABEL = { register: 'Register', edit: 'Edit', reprovision: 'Re-provision', remove: 'Remove', reboot: 'Reboot', 'remove-wan-ip': 'Remove WAN IP', write: 'Save to flash', recover: 'Recover' };
const STATUS_LABEL = { success: 'Success', applied_unsaved: 'Applied, not saved', rolled_back: 'Rolled back', rollback_failed: 'Rollback failed', failed: 'Failed', unknown: 'Result unknown' };

const badge = (status) => {
    const tone = RESULT_META[status]?.tone ?? 'neutral';
    return `<span class="badge badge-${tone} badge-sm"><span class="dot"></span>${esc(STATUS_LABEL[status] ?? status)}</span>`;
};
const kindLabel = (k) => KIND_LABEL[k] ?? k ?? '—';

function stepsSummary(job) {
    const cmds = Array.isArray(job.commands) ? job.commands.filter(c => c.command !== '-- rolling back --') : [];
    if (!cmds.length) return '<span class="text-tertiary">—</span>';
    const ok = cmds.filter(c => c.ok).length;
    return `<span class="text-mono ${ok === cmds.length ? '' : 'text-danger'}">${ok}/${cmds.length}</span>`;
}

function openJobDetail(job) {
    const cmds = Array.isArray(job.commands) ? job.commands : [];
    const meta = RESULT_META[job.status];
    // Reboot: the OLT's answers (e.g. its confirmation question) are the
    // troubleshooting detail the reboot toast does not show, so every
    // command's output is listed, not only failed ones.
    const showAllOutput = job.kind === 'reboot';
    const dlg = openDialog({
        title: `${esc(kindLabel(job.kind))} job`,
        description: `${badge(job.status)} <span class="text-muted">· ${esc(fmtDateTime(job.started_at))}</span>`,
        iconName: 'terminal',
        width: 720,
        body: `
            <dl class="kv kv-2">
                <dt>Action</dt><dd>${esc(kindLabel(job.kind))}</dd>
                <dt>ONU index</dt><dd class="text-mono">${esc(job.onu_index ?? '—')}</dd>
                <dt>Requested by</dt><dd>${esc(job.requested_by ?? '—')}</dd>
                ${job.kind !== 'reboot' ? `<dt>Saved to flash</dt><dd>${job.saved ? 'Yes' : 'No'}</dd>` : ''}
                ${job.failed_step != null ? `<dt>Failed step</dt><dd>${esc(Number(job.failed_step) + 1)}</dd>` : ''}
            </dl>
            ${meta && job.status !== 'success' ? `<div class="alert alert-${meta.tone} mt-3">${icon('alert', { size: 18 })}<div class="alert-body"><div class="alert-title">${esc(meta.title)}</div>${job.error ? `<div class="alert-text">${esc(job.error)}</div>` : ''}</div></div>` : ''}
            <div class="code-head mt-3"><span>${icon('terminal', { size: 14 })}Commands</span><span class="text-tertiary">${cmds.length} · passwords masked</span></div>
            ${cmds.length ? `<ul class="cmd-list">${cmds.map((c, i) => c.command === '-- rolling back --'
                ? `<li class="cmd-sep">Rolling back</li>`
                : `<li class="${c.ok ? 'is-ok' : 'is-fail'}"><span class="cmd-n">${i + 1}</span>${icon(c.ok ? 'check' : 'x', { size: 13 })}<code>${esc(c.command)}</code>${(!c.ok || showAllOutput) && c.output ? `<pre class="cmd-output">${esc(c.output)}</pre>` : ''}</li>`).join('')}</ul>`
                : '<div class="text-muted text-sm">No commands recorded.</div>'}`,
        footer: `<button type="button" class="btn" data-role="close">Close</button>`
    });
    dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close();
}

// The log table. withToolbar adds search + status filter (OLT-wide page).
export function mountConfigLogTable(container, { oltId, onuIndex = null, limit = 30, showOnu = false, withToolbar = false }) {
    let alive = true;
    let jobs = [];
    let filter = 'all';
    let query = '';
    const columns = showOnu ? 6 : 5;

    container.innerHTML = `
        ${withToolbar ? `
            <div class="toolbar">
                <div class="search-input">${icon('search')}<input type="search" class="input-field" data-role="q" placeholder="Search ONU, admin or action…" autocomplete="off"></div>
                <div class="chip-row" data-role="chips"></div>
                <span class="toolbar-spacer"></span>
                <span class="text-xs text-muted" data-role="count"></span>
            </div>` : ''}
        <div data-role="error"></div>
        <div class="table-container">
            <table class="data-table">
                <thead>
                    <tr>
                        <th>Time</th>
                        <th>Action</th>
                        ${showOnu ? '<th>ONU</th>' : ''}
                        <th>Admin</th>
                        <th>Steps</th>
                        <th>Status</th>
                    </tr>
                </thead>
                <tbody data-role="rows"><tr class="loading-row"><td colspan="${columns}"><div class="loading-block"><span class="spinner"></span>Loading history…</div></td></tr></tbody>
            </table>
        </div>`;

    const table = createDataTable({
        tbody: container.querySelector('[data-role="rows"]'),
        columns,
        emptyMessage: 'No configuration changes yet.',
        getId: (job) => String(job.id),

        buildRow: () => `
            <td class="td-time"></td>
            <td class="td-action"></td>
            ${showOnu ? '<td class="td-onu text-mono"></td>' : ''}
            <td class="td-user"></td>
            <td class="td-steps"></td>
            <td class="td-status"></td>
        `,

        bindRow: (tr) => {
            tr.classList.add('is-clickable');
            tr.onclick = () => openJobDetail(tr._job);
        },

        updateRow: (tr, job) => {
            tr._job = job;
            tr.querySelector('.td-time').innerHTML = `<span title="${esc(fmtDateTime(job.started_at))}">${esc(fmtDateTime(job.started_at))}</span><div class="text-2xs text-tertiary">${esc(fmtRelative(job.started_at))}</div>`;
            tr.querySelector('.td-user').textContent = job.requested_by ?? '—';
            tr.querySelector('.td-action').textContent = kindLabel(job.kind);
            const onuCell = tr.querySelector('.td-onu');
            if (onuCell) onuCell.innerHTML = job.onu_index
                ? `<a href="#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(job.onu_index)}" onclick="event.stopPropagation()">${esc(job.onu_index)}</a>`
                : '—';
            tr.querySelector('.td-steps').innerHTML = stepsSummary(job);
            tr.querySelector('.td-status').innerHTML = badge(job.status);
        }
    });

    const errEl = container.querySelector('[data-role="error"]');

    function render() {
        let rows = jobs;
        if (filter === 'failed') rows = rows.filter(j => ['rolled_back', 'rollback_failed', 'failed'].includes(j.status));
        else if (filter !== 'all') rows = rows.filter(j => j.status === filter);
        const q = query.trim().toLowerCase();
        if (q) rows = rows.filter(j => `${j.onu_index ?? ''} ${j.requested_by ?? ''} ${kindLabel(j.kind)} ${j.status}`.toLowerCase().includes(q));
        table.render(rows);
        if (withToolbar) {
            const c = (f) => f === 'all' ? jobs.length : f === 'failed'
                ? jobs.filter(j => ['rolled_back', 'rollback_failed', 'failed'].includes(j.status)).length
                : jobs.filter(j => j.status === f).length;
            container.querySelector('[data-role="chips"]').innerHTML = [['all', 'All'], ['success', 'Success'], ['applied_unsaved', 'Not saved'], ['failed', 'Failed']]
                .map(([f, l]) => `<button type="button" class="chip ${filter === f ? 'is-active' : ''}" data-f="${f}">${l}<span class="chip-count">${c(f)}</span></button>`).join('');
            container.querySelector('[data-role="count"]').textContent = `Latest ${jobs.length} job${jobs.length === 1 ? '' : 's'}`;
        }
    }

    if (withToolbar) {
        container.querySelector('[data-role="chips"]').addEventListener('click', (e) => {
            const b = e.target.closest('[data-f]');
            if (b) { filter = b.dataset.f; render(); }
        });
        container.querySelector('[data-role="q"]').addEventListener('input', (e) => { query = e.target.value; render(); });
    }

    async function reload() {
        try {
            const res = await oltSsh('olt-get-config-jobs', { oltId, onuIndex, limit });
            if (!alive) return;
            errEl.innerHTML = '';
            jobs = Array.isArray(res) ? res : [];
            render();
        } catch (err) {
            if (!alive) return;
            errEl.innerHTML = `<div class="alert alert-danger" style="margin:12px">${icon('alertCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">Could not load history</div><div class="alert-text">${esc(err.message)}</div></div></div>`;
            jobs = [];
            render();
        }
    }

    reload();

    return {
        reload,
        setOnuIndex: (index) => { onuIndex = index; reload(); },
        destroy: () => { alive = false; }
    };
}

// The collapsible "Configuration history" card under an ONU form.
export function mountOnuConfigLog(container, { oltId, onuIndex = null }) {
    let hidden = localStorage.getItem(HIDDEN_KEY) === '1';

    container.className = 'card';
    container.innerHTML = `
        <div class="card-header">
            <div class="card-header-title">${icon('history')}<h3>Configuration history for this ONU</h3></div>
            <div class="card-header-actions"><button type="button" data-role="toggle" class="btn btn-ghost btn-sm"></button></div>
        </div>
        <div data-role="body"></div>`;

    const toggle = container.querySelector('[data-role="toggle"]');
    const body = container.querySelector('[data-role="body"]');
    const apply = () => {
        body.style.display = hidden ? 'none' : '';
        toggle.textContent = hidden ? 'Show' : 'Hide';
    };

    toggle.onclick = () => {
        hidden = !hidden;
        localStorage.setItem(HIDDEN_KEY, hidden ? '1' : '0');
        apply();
    };
    apply();

    return mountConfigLogTable(body, { oltId, onuIndex });
}
