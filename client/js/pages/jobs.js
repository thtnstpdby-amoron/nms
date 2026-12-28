// Jobs (beta): work given to technicians.

import { store } from '../core/store.js';
import { api } from '../utils/api.js';
import { canSeeJobs } from '../utils/roles.js';
import { openJobForm } from '../components/jobForm.js';
import { icon, esc, pageHeader, emptyState, confirmDialog, openDialog, toast, fmtDateTime } from '../utils/ui.js';

const STATUS = { assigned: ['info', 'New'], in_progress: ['warning', 'In progress'], done: ['success', 'Done'], cancelled: ['neutral', 'Cancelled'] };
const isOpen = (j) => j.status === 'assigned' || j.status === 'in_progress';
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

export function renderJobsPage({ appView }) {
    const head = (actions = '') => pageHeader({
        title: 'Jobs', titleExtra: '<span class="badge badge-info badge-sm">Beta</span>',
        subtitle: 'Work given to technicians. This feature is new and may still change.', actions
    });
    if (!canSeeJobs(store.currentUser)) {
        appView.innerHTML = `<div class="page">${head()}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available for your role' })}</div></div>`;
        return () => {};
    }
    let alive = true, data = null, error = '', show = 'open';
    appView.innerHTML = `
        <div class="page">
            ${head(`<button type="button" class="btn" id="job-reload">${icon('refresh')}Reload</button><button type="button" class="btn btn-primary" id="job-add" hidden>${icon('plus')}New job</button>`)}
            <section class="card">
                <div class="toolbar"><div class="chip-row" id="job-chips" role="group" aria-label="Filter"></div></div>
                <div id="job-error" class="form-error" role="alert"></div>
                <div class="table-scroll"><table class="data-table">
                    <thead><tr><th>Job</th><th>Where</th><th>Who</th><th>Due</th><th>State</th><th class="align-right">Actions</th></tr></thead>
                    <tbody id="job-rows"></tbody>
                </table></div>
            </section>
        </div>`;
    const $ = (id) => appView.querySelector(`#${id}`);
    const FILTERS = {
        open: ['Open', isOpen], mine: ['For me', j => isOpen(j) && j.assignedTo === store.currentUser?.id],
        closed: ['Closed', j => !isOpen(j)]
    };

    async function load() {
        try { data = await api('/api/jobs'); error = ''; } catch (err) { error = err.message; }
        if (alive) render();
    }

    function actions(j) {
        const b = (act, label, cls = '') => `<button type="button" class="btn btn-sm ${cls}" data-act="${act}">${label}</button>`;
        return [
            j.canWork && j.status === 'assigned' ? b('start', 'Start', 'btn-primary') : '',
            j.canWork ? b('done', 'Finish', j.status === 'in_progress' ? 'btn-primary' : '') : '',
            j.canManage && isOpen(j) ? b('edit', 'Edit') + b('cancel', 'Cancel job', 'btn-danger-outline') : '',
            j.canManage && !isOpen(j) && j.assignedTo ? b('reopen', 'Open again') : ''
        ].join('');
    }

    function render() {
        $('job-error').textContent = error;
        $('job-add').hidden = !data?.canAssign;
        const jobs = data?.jobs ?? [];
        $('job-chips').innerHTML = Object.entries(FILTERS).map(([k, [label, test]]) => `<button type="button" class="chip ${show === k ? 'is-active' : ''}" data-show="${k}">${label}<span class="chip-count">${jobs.filter(test).length}</span></button>`).join('');
        const rows = jobs.filter(FILTERS[show][1]);
        $('job-rows').innerHTML = rows.length ? rows.map(j => {
            const [tone, label] = STATUS[j.status] ?? ['neutral', j.status];
            const late = isOpen(j) && j.dueOn && j.dueOn < today();
            const place = !j.oltId ? '<span class="text-tertiary">—</span>' : j.onuIndex
                ? `<a href="#/olt/${encodeURIComponent(j.oltId)}/onu/${encodeURIComponent(j.onuIndex)}">${esc(j.onuName ?? j.onuIndex)}</a><div class="text-xs text-muted">${esc(j.oltName ?? '')}</div>`
                : `<a href="#/olt-details?id=${encodeURIComponent(j.oltId)}">${esc(j.oltName ?? j.oltId)}</a>`;
            return `<tr class="data-row" data-id="${j.id}">
                <td><strong>${esc(j.title)}</strong> ${j.priority === 'urgent' && isOpen(j) ? '<span class="badge badge-danger badge-sm">Urgent</span>' : ''}
                    ${j.description ? `<div class="text-xs text-muted" style="white-space:pre-line">${esc(j.description)}</div>` : ''}
                    ${j.resultNote ? `<div class="text-xs" style="white-space:pre-line">Result: ${esc(j.resultNote)}</div>` : ''}</td>
                <td>${place}</td>
                <td>${esc(j.assignee)}<div class="text-xs text-muted">from ${esc(j.creator)}</div></td>
                <td>${j.dueOn ? `<span class="${late ? 'text-danger' : ''}">${esc(j.dueOn)}</span>` : '—'}</td>
                <td><span class="badge badge-${tone} badge-sm">${esc(label)}</span>${j.finishedAt ? `<div class="text-xs text-muted">${esc(fmtDateTime(j.finishedAt))}</div>` : ''}</td>
                <td class="align-right"><div class="table-actions">${actions(j)}</div></td></tr>`;
        }).join('') : `<tr class="empty-state"><td colspan="6">${emptyState({ iconName: data ? 'checkCircle' : error ? 'alertCircle' : 'clock', title: data ? 'No jobs here' : error ? 'Could not load' : 'Loading…' })}</td></tr>`;
    }

    async function setStatus(job, status, note) {
        try { await api(`/api/jobs/${job.id}/status`, { method: 'POST', body: { status, note } }); } catch (err) { toast({ title: 'Not changed', message: err.message, tone: 'danger' }); }
        load();
    }

    function finish(job) {
        const dlg = openDialog({
            title: 'Finish job', description: esc(job.title),
            body: '<label class="input-label" for="job-note">What was done (optional)</label><textarea id="job-note" class="input-field w-fill" rows="4" maxlength="2000"></textarea>',
            footer: '<button type="button" class="btn" data-role="cancel">Back</button><button type="button" class="btn btn-primary" data-role="ok">Finish</button>'
        });
        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close();
        dlg.footer.querySelector('[data-role="ok"]').onclick = () => { const note = dlg.body.querySelector('#job-note').value; dlg.close(); setStatus(job, 'done', note); };
    }

    $('job-reload').onclick = load;
    $('job-add').onclick = async () => { if (await openJobForm()) load(); };
    $('job-chips').onclick = (e) => { const k = e.target.closest('[data-show]')?.dataset.show; if (k) { show = k; render(); } };
    $('job-rows').onclick = async (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        const job = data?.jobs.find(j => String(j.id) === e.target.closest('tr')?.dataset.id);
        if (!act || !job) return;
        if (act === 'start') setStatus(job, 'in_progress');
        else if (act === 'done') finish(job);
        else if (act === 'reopen') setStatus(job, 'assigned');
        else if (act === 'edit') { if (await openJobForm(job)) load(); }
        else if (await confirmDialog({ title: 'Cancel this job?', message: `<strong>${esc(job.title)}</strong>. ${esc(job.assignee)} is told about it.`, tone: 'danger', confirmLabel: 'Cancel job', cancelLabel: 'Back' })) setStatus(job, 'cancelled');
    };

    window.addEventListener('nms-job', load);
    const timer = setInterval(() => { if (!document.hidden) load(); }, 30000);
    render();
    load();
    return () => { alive = false; clearInterval(timer); window.removeEventListener('nms-job', load); };
}
