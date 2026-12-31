// Jobs (beta): how a job looks in a list, and the dialog to give, ask for or
// change one.

import { api } from '../utils/api.js';
import { store } from '../core/store.js';
import { canAssignJobs, roleLabel } from '../utils/roles.js';
import { day, fmtDay, loadClients, mountClientPicker } from './clients.js';
import { esc, icon, emptyState, openDialog, toast } from '../utils/ui.js';

export const JOB_TYPES = {
    installation: { label: 'New installation', icon: 'onu' }, repair: { label: 'Repair', icon: 'zap' }, other: { label: 'Other work', icon: 'list' }
};
const PRIORITY = [['urgent', 'Urgent'], ['normal', 'Normal'], ['low', 'Low']];
const STATUS = {
    requested: ['info', 'Requested'], assigned: ['info', 'New'], in_progress: ['warning', 'In progress'],
    done: ['success', 'Done'], cancelled: ['neutral', 'Cancelled'], rejected: ['neutral', 'Not approved']
};
export const isOpenJob = (j) => j.status === 'assigned' || j.status === 'in_progress';
export const needsAnswer = (j) => j.status === 'requested' || (isOpenJob(j) && !!j.delay);
export const isLate = (j) => isOpenJob(j) && !!j.dueOn && j.dueOn < day();

export function jobBadges(j) {
    const b = (tone, label) => `<span class="badge badge-${tone} badge-sm">${esc(label)}</span>`;
    return [
        b(...(STATUS[j.status] ?? ['neutral', j.status])),
        j.priority === 'urgent' && (isOpenJob(j) || j.status === 'requested') ? b('danger', 'Urgent') : '',
        isLate(j) ? b('danger', 'Late') : '', isOpenJob(j) && j.delay ? b('warning', 'Asks for another day') : ''
    ].join(' ');
}

export function jobRowHtml(j) {
    const team = j.members.map(m => m.username).join(', ');
    return `<a class="job-row" href="#/job?id=${j.id}">
        <span class="grow"><strong>${esc(j.title)}</strong> ${jobBadges(j)}
            <span class="text-xs text-muted" style="display:block">${esc([JOB_TYPES[j.type]?.label, j.customer, team ? `Team: ${team}` : `Asked by ${j.creator}`, j.dueOn && `Deadline ${fmtDay(j.dueOn)}`].filter(Boolean).join(' · '))}</span></span>
        ${icon('chevronRight', { size: 14, cls: 'text-tertiary' })}</a>`;
}

/** The card with the open jobs on the dashboards. */
export function mountJobsCard(el, { mine = false } = {}) {
    const assign = canAssignJobs(store.currentUser);
    let alive = true;
    el.innerHTML = `<section class="card"><div class="card-header"><div class="card-header-title">${icon('list')}<h3>${mine ? 'My jobs' : 'Active jobs'}</h3></div>
        <div class="card-header-actions">${assign ? `<button type="button" class="btn btn-sm btn-primary" data-act="new">${icon('plus', { size: 14 })}New job</button>` : ''}<a class="btn btn-ghost btn-sm" href="#/jobs">All jobs ${icon('chevronRight', { size: 14 })}</a></div></div>
        <div data-role="jobs"></div></section>`;
    const out = el.querySelector('[data-role="jobs"]');
    async function load() {
        try {
            const { jobs } = await api(`/api/jobs${mine ? '?mine=1' : ''}`);
            const list = jobs.filter(j => isOpenJob(j) || needsAnswer(j));
            if (alive) out.innerHTML = list.length ? list.slice(0, 8).map(jobRowHtml).join('') + (list.length > 8 ? `<div class="card-footer"><span>${list.length - 8} more</span></div>` : '') : emptyState({ iconName: 'checkCircle', title: 'No open jobs' });
        } catch (err) { if (alive) out.innerHTML = emptyState({ iconName: 'alertCircle', title: 'Could not load the jobs', desc: esc(err.message) }); }
    }
    el.querySelector('[data-act="new"]')?.addEventListener('click', async () => { if (await openJobForm()) load(); });
    window.addEventListener('nms-job', load);
    const timer = setInterval(() => { if (!document.hidden) load(); }, 60000);
    load();
    return () => { alive = false; clearInterval(timer); window.removeEventListener('nms-job', load); };
}

/**
 * job: an existing job to change (a request is approved with this), or
 * { customerId, title, description, priority } to start from. SA(HAL) gives a
 * job; a lead technician asks for one. Resolves true when saved.
 */
export async function openJobForm(job = {}) {
    const assign = canAssignJobs(store.currentUser);
    const approve = job.status === 'requested';
    let clients, users = [];
    try {
        const [c, u] = await Promise.all([loadClients(), assign ? api('/api/jobs/assignees') : { users: [] }]);
        clients = c.customers;
        users = u.users;
    } catch (err) { toast({ title: 'Could not open the form', message: err.message, tone: 'danger' }); return false; }
    const team = new Set((job.members ?? []).map(m => m.id));
    for (const m of job.members ?? []) if (!users.some(u => u.id === m.id)) users.unshift({ ...m, openJobs: 0 });

    return new Promise((resolve) => {
        const field = (label, control) => `<div class="input-group"><span class="field-label">${label}</span>${control}</div>`;
        const dlg = openDialog({
            title: approve ? 'Approve the request' : job.id ? 'Change job' : assign ? 'New job' : 'Request a job', width: 600,
            description: assign ? '' : 'A SA(HAL) reads your request and decides who does it.',
            body: `<div class="form-stack stack">
                ${field('Client', '<div data-role="client"></div>')}
                ${field('Kind of job', `<select class="input-field w-fill" data-f="type" aria-label="Kind of job">${Object.entries(JOB_TYPES).map(([v, t]) => `<option value="${v}" ${v === (job.type ?? 'repair') ? 'selected' : ''}>${t.label}</option>`).join('')}</select><span class="field-hint" data-role="type-hint" hidden>The team can set the client’s place on the map and register the ONU. Give the client a plan and a PPPoE login first.</span>`)}
                ${field('Title', `<input class="input-field w-fill" data-f="title" maxlength="120" aria-label="Title" placeholder="For example: no signal" value="${esc(job.title ?? '')}">`)}
                ${field('What to do', `<textarea class="input-field w-fill" rows="4" data-f="description" aria-label="What to do" maxlength="2000">${esc(job.description ?? '')}</textarea>`)}
                <div class="form-grid">
                    ${field('Priority', `<select class="input-field w-fill" data-f="priority" aria-label="Priority">${PRIORITY.map(([v, l]) => `<option value="${v}" ${v === (job.priority ?? 'normal') ? 'selected' : ''}>${l}</option>`).join('')}</select>`)}
                    ${field('Deadline', `<input type="date" class="input-field w-fill" data-f="dueOn" aria-label="Deadline" value="${esc(job.dueOn ?? '')}">`)}
                </div>
                ${assign ? field('Who does it (one or more)', users.length ? `<div class="check-list">${users.map(u => `<label><input type="checkbox" data-member="${u.id}" ${team.has(u.id) ? 'checked' : ''}><span class="grow">${esc(u.username)}<span class="text-xs text-muted" style="display:block">${esc([u.role && roleLabel(u.role), `${u.openJobs} open job${u.openJobs === 1 ? '' : 's'}`].filter(Boolean).join(' · '))}</span></span></label>`).join('')}</div>` : '<span class="text-sm text-muted">There are no technicians yet. Add them under User Management.</span>') : ''}
                <div class="form-error" role="alert"></div></div>`,
            footer: `<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">${approve ? 'Approve and give' : job.id ? 'Save' : assign ? 'Give job' : 'Send request'}</button>`,
            onClose: (saved) => resolve(saved === true)
        });
        const f = (name) => dlg.body.querySelector(`[data-f="${name}"]`);
        const ok = dlg.footer.querySelector('[data-role="ok"]'), error = dlg.body.querySelector('.form-error');
        const typed = () => {
            const install = f('type').value === 'installation';
            dlg.body.querySelector('[data-role="type-hint"]').hidden = !install;
            if (install && !f('title').value.trim()) f('title').value = 'New installation';
        };
        f('type').onchange = typed;
        typed();
        const picker = mountClientPicker(dlg.body.querySelector('[data-role="client"]'), { clients, value: job.customerId ?? null });
        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close(false);
        ok.onclick = async () => {
            error.textContent = '';
            const body = Object.fromEntries(['type', 'title', 'description', 'priority', 'dueOn'].map(k => [k, f(k).value.trim()]));
            const client = picker.value();
            // The client of an old job may be deleted: then the job keeps the name.
            if (client || !job.id || job.customerId) body.customerId = client?.id ?? null;
            if (assign) body.members = [...dlg.body.querySelectorAll('[data-member]:checked')].map(e => Number(e.dataset.member));
            ok.disabled = true;
            try {
                await api(job.id ? `/api/jobs/${job.id}` : assign ? '/api/jobs' : '/api/jobs/requests', { method: job.id ? 'PATCH' : 'POST', body });
                toast({ title: approve ? 'Request approved' : job.id ? 'Job saved' : assign ? 'Job given' : 'Request sent', tone: 'success' });
                dlg.close(true);
            } catch (err) { error.textContent = err.message; ok.disabled = false; }
        };
    });
}
