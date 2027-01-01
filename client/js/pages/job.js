// One job (beta): the client, what to do and until when, photos and the
// report. The team works on it here, or asks for another day.

import { store } from '../core/store.js';
import { setPageTitle } from '../core/shell.js';
import { api } from '../utils/api.js';
import { canSeeCustomers, canEditCustomers, canEditTopology } from '../utils/roles.js';
import { openJobForm, jobBadges, isLate, JOB_TYPES } from '../components/jobForm.js';
import { installationHtml, openPlaceDialog, openRegisterDialog } from '../components/installation.js';
import { assignClientOdp, canRoute } from '../components/odpPicker.js';
import { openDropRoute } from '../components/ftth/routeEditor.js';
import { formatDistance } from '../components/ftth/ftthAssetModel.js';
import { housePhotosHtml, bindHousePhotos } from '../components/housePhotos.js';
import { shrinkPhoto } from '../utils/photo.js';
import { clientHref, day, deviceBadge, deviceSince, rxText, fmtDay, phoneHtml, directionsHref } from '../components/clients.js';
import { icon, esc, pageHeader, emptyState, confirmDialog, openDialog, toast, fmtDateTime } from '../utils/ui.js';

export function renderJobPage({ appView }) {
    const id = Number(new URLSearchParams(window.location.hash.split('?')[1]).get('id'));
    let alive = true, data = null, sending = '';
    appView.innerHTML = '<div class="page" id="job"><div class="loading-block"><span class="spinner"></span>Loading…</div></div>';
    const page = appView.querySelector('#job');

    async function load() {
        try { data = await api(`/api/jobs/${id}`); if (alive) render(); } catch (err) {
            if (alive) page.innerHTML = `${pageHeader({ title: 'Job' })}<div class="card">${emptyState({ iconName: 'alertCircle', title: err.status === 404 ? 'This job is not there, or not yours any more' : 'Could not load', desc: esc(err.message), actions: '<a class="btn btn-primary" href="#/jobs">All jobs</a>' })}</div>`;
        }
    }
    const card = (iconName, title, body, actions = '') => `<section class="card"><div class="card-header"><div class="card-header-title">${icon(iconName)}<h3>${title}</h3></div><div class="card-header-actions">${actions}</div></div><div class="card-body">${body}</div></section>`;
    const kv = (rows) => `<dl class="kv">${rows.filter(Boolean).map(([k, v]) => `<dt>${k}</dt><dd>${v || '<span class="text-tertiary">—</span>'}</dd>`).join('')}</dl>`;

    function render() {
        const { job: j, client: c, files } = data;
        setPageTitle(j.title);
        const b = (act, label, iconName, cls = '') => `<button type="button" class="btn ${cls}" data-act="${act}">${icon(iconName)}${label}</button>`;
        const open = ['assigned', 'in_progress'].includes(j.status);
        const actions = [
            j.canWork && j.status === 'assigned' ? b('start', 'Start', 'play', 'btn-primary') : '',
            j.canWork || (j.canManage && open) ? b('done', 'Finish', 'checkCircle', j.canWork && j.status === 'in_progress' ? 'btn-primary' : '') : '',
            j.canWork && !j.delay ? b('delay', 'Ask for another day', 'calendar') : '',
            j.canManage && j.status === 'requested' ? b('edit', 'Approve…', 'check', 'btn-primary') + b('reject', 'Refuse', 'x', 'btn-danger-outline') : '',
            j.canManage && open ? b('edit', 'Edit', 'edit') + b('cancel', 'Cancel job', 'x', 'btn-danger-outline') : '',
            j.canWithdraw ? b('withdraw', 'Take back', 'x') : '',
            j.canManage && ['done', 'cancelled'].includes(j.status) && j.members.length ? b('reopen', 'Open again', 'refresh') : ''
        ].join('');
        const delay = open && j.delay ? `<div class="alert alert-warning">${icon('calendar', { size: 18 })}<div class="alert-body"><div class="alert-title">${esc(j.delay.by ?? 'The team')} asks to do this on ${esc(fmtDay(j.delay.to))}</div><div class="alert-text pre">${esc(j.delay.reason)}</div></div>
            ${j.canManage ? '<div class="alert-actions"><button type="button" class="btn btn-sm btn-primary" data-act="yes">Accept</button><button type="button" class="btn btn-sm" data-act="no">Refuse</button></div>' : ''}</div>` : '';
        page.innerHTML = `
            ${pageHeader({ title: esc(j.title), titleExtra: jobBadges(j), subtitle: esc([JOB_TYPES[j.type]?.label, j.customer].filter(Boolean).join(' · ')), actions })}
            ${delay}
            ${c ? housePhotosHtml(c, { user: store.currentUser, mayDelete: canEditCustomers(store.currentUser) }) : ''}
            ${installationHtml(data)}
            <div class="grid grid-2">
                ${card('list', 'Job', `${j.description ? `<p class="pre">${esc(j.description)}</p>` : ''}${kv([
                    ['Deadline', `<span class="${isLate(j) ? 'text-danger' : ''}">${esc(fmtDay(j.dueOn))}</span>`],
                    ['Team', esc(j.members.map(m => m.username).join(', '))], ['Given by', esc(j.creator)], ['Created', esc(fmtDateTime(j.createdAt))],
                    j.startedAt && ['Started', esc(fmtDateTime(j.startedAt))], j.finishedAt && ['Closed', esc(fmtDateTime(j.finishedAt))]
                ])}`)}
                ${card('user', 'Client', c ? kv([
                    ['Name', `<strong>${esc(c.name)}</strong> ${esc(c.code)}`], ['Phone', phoneHtml(c.phone)], c.phone2 && ['Second phone', phoneHtml(c.phone2)], ['Address', esc(c.address ?? '')],
                    ['Place', c.latitude == null ? '' : `<a href="${directionsHref(c.latitude, c.longitude)}" target="_blank" rel="noopener noreferrer">Directions</a> · <a href="#/map?client=${c.id}">Map</a>`],
                    ['Device', `${deviceBadge(c.device)} ${esc(deviceSince(c.device))}`], ['Signal', rxText(c.device.rxPowerDbm)], c.device.serial && ['Serial', `<span class="text-mono">${esc(c.device.serial)}</span>`],
                    ['ODP', c.odp ? `${esc(c.odp)}${c.odpPort ? ` · port ${c.odpPort}` : ''}${c.way?.odpLatitude != null ? ` · <a href="${directionsHref(c.way.odpLatitude, c.way.odpLongitude)}" target="_blank" rel="noopener noreferrer">Directions</a>` : ''}` : ''],
                    c.odpId && ['Drop core', c.dropCore ? esc(formatDistance(c.dropCore.lengthM)) : '<span class="text-tertiary">Not drawn yet</span>'],
                    c.way?.odc && ['ODC', esc(c.way.odc)], ['Plan', esc(c.plan?.name ?? '')], c.notes && ['Notes', `<span class="pre">${esc(c.notes)}</span>`]
                ]) : `<p class="text-muted">${j.customer ? `${esc(j.customer)} was deleted.` : 'No client.'}</p>`, c ? `${c.can?.place ? `<button type="button" class="btn btn-sm" data-act="odp">${icon('mapPin', { size: 14 })}${c.odpId ? 'ODP and port' : 'Choose ODP'}</button>` : ''}${canRoute(c) ? `<button type="button" class="btn btn-sm" data-act="drop">${icon('topology', { size: 14 })}${c.dropCore ? 'Drop core route' : 'Draw the drop core'}</button>` : ''}${canSeeCustomers(store.currentUser) ? `<a class="btn btn-ghost btn-sm" href="${clientHref(c.id)}">Client page ${icon('chevronRight', { size: 14 })}</a>` : ''}` : '')}
            </div>
            ${card('fileText', 'Report', j.report ? `<p class="pre">${esc(j.report)}</p>` : `<p class="text-muted">${open ? 'Written when the job is finished.' : 'No report.'}</p>`)}
            ${card('archive', `Photos <span class="text-muted text-sm">${files.length || ''}</span>`, `${files.length ? `<div class="photo-grid">${files.map(f => `<div class="photo"><a href="/api/jobs/${id}/files/${f.id}" target="_blank" rel="noopener"><img loading="lazy" src="/api/jobs/${id}/files/${f.id}" alt="Photo by ${esc(f.uploader)}"></a><div class="text-xs text-muted">${esc(f.uploader)} · ${esc(fmtDateTime(f.createdAt))}</div>${j.canManage || (j.canWork && f.uploadedBy === store.currentUser?.id) ? `<button type="button" class="icon-btn" data-photo="${f.id}" aria-label="Delete photo">${icon('trash', { size: 14 })}</button>` : ''}</div>`).join('')}</div>` : '<p class="text-muted">No photos yet.</p>'}`,
                j.canWork ? `<label class="btn btn-sm ${sending ? 'is-disabled' : ''}">${icon('upload', { size: 14 })}${esc(sending || 'Add photos')}<input type="file" accept="image/*" multiple hidden ${sending ? 'disabled' : ''}></label>` : '')}`;
    }

    async function send(path, body, done) {
        try { await api(`/api/jobs/${id}/${path}`, { method: 'POST', body }); if (done) toast({ title: done, tone: 'success' }); load(); return true; } catch (err) { toast({ title: 'Not saved', message: err.message, tone: 'danger' }); load(); return false; }
    }
    /** A dialog whose answer the server checks before it closes, so no text gets lost. */
    function ask({ title, body, label, path, read, done }) {
        const dlg = openDialog({ title, body: `${body}<div class="form-error mt-2" role="alert"></div>`, footer: `<button type="button" class="btn" data-role="cancel">Back</button><button type="button" class="btn btn-primary" data-role="ok">${label}</button>` });
        const ok = dlg.footer.querySelector('[data-role="ok"]');
        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close();
        ok.onclick = async () => {
            ok.disabled = true;
            try { await api(`/api/jobs/${id}/${path}`, { method: 'POST', body: read((n) => dlg.body.querySelector(`[data-f="${n}"]`).value) }); dlg.close(); toast({ title: done, tone: 'success' }); load(); } catch (err) { dlg.body.querySelector('.form-error').textContent = err.message; ok.disabled = false; }
        };
    }

    page.addEventListener('click', async (e) => {
        const photo = e.target.closest('[data-photo]')?.dataset.photo;
        if (photo) {
            if (!await confirmDialog({ title: 'Delete this photo?', tone: 'danger', confirmLabel: 'Delete photo' })) return;
            try { await api(`/api/jobs/${id}/files/${photo}`, { method: 'DELETE' }); } catch (err) { toast({ title: 'Not deleted', message: err.message, tone: 'danger' }); }
            return load();
        }
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (!act || !data) return;
        const j = data.job;
        if (act === 'start') send('status', { status: 'in_progress' });
        else if (act === 'reopen') send('status', { status: 'assigned' }, 'Job opened again');
        else if (act === 'yes' || act === 'no') send('delay/answer', { accept: act === 'yes' }, act === 'yes' ? 'New deadline saved' : 'The deadline stays');
        else if (act === 'edit') { if (await openJobForm(j)) load(); }
        else if (act === 'place') { if (await openPlaceDialog(id, data.client)) load(); }
        else if (act === 'odp') {
            if (!await assignClientOdp(data.client)) return;
            await load();
            if (alive && data.client && canRoute(data.client) && !data.client.dropCore && await openDropRoute(data.client, { canAddPole: canEditTopology(store.currentUser) })) load();
        }
        else if (act === 'drop') { if (await openDropRoute(data.client, { canAddPole: canEditTopology(store.currentUser) })) load(); }
        else if (act === 'onu') { await openRegisterDialog(id, data.client.name); load(); }
        else if (act === 'done') ask({
            title: 'Finish job', label: 'Send report', path: 'status', done: 'Report sent', read: (v) => ({ status: 'done', report: v('report') }),
            body: `<label class="input-label" for="job-report">${j.type === 'repair' ? 'Report: what was wrong, and what was done' : 'Report: what was done'}</label><textarea id="job-report" data-f="report" class="input-field w-fill" rows="5" maxlength="4000" autofocus></textarea>${data.files.length ? '' : '<p class="text-sm text-muted mt-2">There are no photos yet. Add them before you finish, if you have some.</p>'}`
        });
        else if (act === 'delay') ask({
            title: 'Ask for another day', label: 'Send', path: 'delay', done: 'Request sent', read: (v) => ({ to: v('to'), reason: v('reason') }),
            body: `<label class="input-label" for="job-to">New day</label><input id="job-to" type="date" data-f="to" class="input-field w-fill" min="${day()}" value="${day(1)}"><label class="input-label mt-2" for="job-why">Why</label><textarea id="job-why" data-f="reason" class="input-field w-fill" rows="3" maxlength="500"></textarea>`
        });
        else {
            const words = { cancel: ['Cancel this job?', 'The team is told about it.', 'Cancel job', 'cancelled'], reject: ['Refuse this request?', `${esc(j.creator)} is told about it.`, 'Refuse', 'rejected'], withdraw: ['Take the request back?', '', 'Take back', 'cancelled'] }[act];
            if (words && await confirmDialog({ title: words[0], message: `<strong>${esc(j.title)}</strong> ${words[1]}`, tone: 'danger', confirmLabel: words[2], cancelLabel: 'Back' })) send('status', { status: words[3] });
        }
    });
    page.addEventListener('change', async (e) => {
        if (e.target.type !== 'file' || e.target.dataset.house || sending) return;
        const list = [...e.target.files];
        const failed = [];
        for (const [i, file] of list.entries()) {
            sending = `Sending ${i + 1} of ${list.length}…`;
            if (alive) render();
            try {
                const res = await fetch(`/api/jobs/${id}/files`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg' }, body: await shrinkPhoto(file) });
                if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? 'Not saved.');
            } catch (err) { failed.push(err.message); }
        }
        sending = '';
        if (failed.length) toast({ title: `${failed.length} photo${failed.length === 1 ? '' : 's'} not saved`, message: failed[0], tone: 'danger', timeout: 9000 });
        if (alive) load();
    });

    bindHousePhotos(page, { client: () => data.client, reload: load });
    const onJob = (e) => { if (e.detail?.id === id && !sending) load(); };
    window.addEventListener('nms-job', onJob);
    const timer = setInterval(() => { if (!document.hidden && !sending && !document.querySelector('.modal-overlay')) load(); }, 30000);
    load();
    return () => { alive = false; clearInterval(timer); window.removeEventListener('nms-job', onJob); setPageTitle(undefined); };
}
