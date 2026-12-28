// The dialog to create or change a job (beta).

import { api } from '../utils/api.js';
import { store } from '../core/store.js';
import { roleLabel } from '../utils/roles.js';
import { esc, openDialog, toast } from '../utils/ui.js';

const PRIORITY = [['urgent', 'Urgent'], ['normal', 'Normal'], ['low', 'Low']];
const option = (value, label, selected) => `<option value="${esc(value)}" ${selected ? 'selected' : ''}>${esc(label)}</option>`;

/** job: an existing job to change, or { oltId, onuIndex, title } to start from. Resolves true when saved. */
export async function openJobForm(job = {}) {
    let users;
    try { ({ users } = await api('/api/jobs/assignees')); } catch (err) { toast({ title: 'Could not load the technicians', message: err.message, tone: 'danger' }); return false; }
    if (job.assignedTo && !users.some(u => u.id === job.assignedTo)) users.unshift({ id: job.assignedTo, username: job.assignee });

    return new Promise((resolve) => {
        const field = (label, control) => `<div class="input-group mb-sm w-fill"><label class="input-label">${label}</label>${control}</div>`;
        const dlg = openDialog({
            title: job.id ? 'Change job' : 'New job', width: 520, dismissible: true,
            body: `
                ${field('Title', `<input class="input-field w-fill" data-f="title" maxlength="120" value="${esc(job.title ?? '')}" autofocus>`)}
                ${field('Who does it', `<select class="input-field w-fill" data-f="assignedTo">${option('', users.length ? 'Choose…' : 'No technician in your areas', !job.assignedTo)}${users.map(u => option(u.id, u.role ? `${u.username} (${roleLabel(u.role)})` : u.username, u.id === job.assignedTo)).join('')}</select>`)}
                ${field('What to do', `<textarea class="input-field w-fill" rows="4" data-f="description" maxlength="2000">${esc(job.description ?? '')}</textarea>`)}
                ${field('Priority', `<select class="input-field w-fill" data-f="priority">${PRIORITY.map(([v, l]) => option(v, l, v === (job.priority ?? 'normal'))).join('')}</select>`)}
                ${field('Due date (optional)', `<input type="date" class="input-field w-fill" data-f="dueOn" value="${esc(job.dueOn ?? '')}">`)}
                ${field('OLT (optional)', `<select class="input-field w-fill" data-f="oltId">${option('', 'None', !job.oltId)}${(store.olts || []).map(o => option(o.id, o.name, o.id === job.oltId)).join('')}</select>`)}
                ${field('ONU (optional)', '<select class="input-field w-fill" data-f="onuIndex"></select>')}
                <div class="form-error" role="alert"></div>`,
            footer: '<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">Save</button>',
            onClose: (saved) => { store.unsubscribe(fillOnus); resolve(saved === true); }
        });
        const f = (name) => dlg.body.querySelector(`[data-f="${name}"]`);
        const ok = dlg.footer.querySelector('[data-role="ok"]');
        const error = dlg.body.querySelector('.form-error');

        // The ONUs of the chosen OLT arrive over the WebSocket.
        let filled = null;
        let wanted = job.onuIndex ?? '';
        function fillOnus() {
            const oltId = f('oltId').value;
            const list = store.oltDetails[oltId]?.onus;
            const key = `${oltId}|${list?.length ?? '-'}`;
            if (key === filled) return;
            if (filled !== null) wanted = f('onuIndex').value || (oltId === job.oltId ? wanted : '');
            filled = key;
            const known = (list ?? []).some(o => String(o.index) === wanted);
            f('onuIndex').innerHTML = option('', !oltId ? 'Choose an OLT first' : list ? 'None' : 'Loading…', !wanted)
                + (wanted && !known ? option(wanted, job.onuName ?? wanted, true) : '')
                + (list ?? []).map(o => option(o.index, [o.name || o.displaySerial || o.index, o.ponLabel && `PON ${o.ponLabel}`].filter(Boolean).join(' · '), String(o.index) === wanted)).join('');
            f('onuIndex').disabled = !oltId;
        }
        const loadOnus = () => { if (f('oltId').value) store.send('get-olt-detail', { id: f('oltId').value }); fillOnus(); };
        f('oltId').onchange = () => { wanted = ''; filled = null; loadOnus(); };
        store.subscribe(fillOnus);
        loadOnus();

        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close(false);
        ok.onclick = async () => {
            ok.disabled = true;
            error.textContent = '';
            const body = Object.fromEntries(['title', 'description', 'priority', 'dueOn', 'oltId', 'onuIndex'].map(k => [k, f(k).value.trim()]));
            body.assignedTo = Number(f('assignedTo').value) || null;
            try {
                await api(job.id ? `/api/jobs/${job.id}` : '/api/jobs', { method: job.id ? 'PATCH' : 'POST', body });
                toast({ title: job.id ? 'Job saved' : 'Job assigned', tone: 'success' });
                dlg.close(true);
            } catch (err) {
                error.textContent = err.message;
                ok.disabled = false;
            }
        };
    });
}
