// Version of the server, and its update. SA(HAL) only. The work is done by a
// root service of the machine (installer/bin/nms, "nms web-update"); this page
// asks for it and shows how far it is.

import { api } from '../utils/api.js';
import { icon, esc, pageHeader, emptyState, confirmDialog, toast, fmtDateTime } from '../utils/ui.js';

const POLL_MS = 3000;
const ENDED = {
    done: ['success', 'checkCircle', (r) => `The server was updated to ${r.tag}.`],
    failed: ['danger', 'xCircle', () => 'The update did not run.'],
    rolled_back: ['warning', 'rotate', () => 'The update failed. The old version runs again.'],
    broken: ['danger', 'xCircle', () => 'The update failed and the server needs help.']
};

export function renderServerUpdatePage({ appView }) {
    let alive = true, timer = null, server = null, releases = null, releaseError = null, asked = null, away = false;
    appView.innerHTML = `<div class="page">${pageHeader({ title: 'Server Update', subtitle: 'Install a new version of NMS on the server, without a terminal.' })}<div id="server-body" class="flex-col gap-3"><div class="loading-block"><span class="spinner"></span>Loading…</div></div></div>`;
    const body = appView.querySelector('#server-body');

    async function load() {
        clearTimeout(timer);
        try { server = await api('/api/server'); away = false; }
        catch (err) {
            if (!alive) return;
            // The server is off for a moment while it is updated.
            if (server?.busy && !err.status || [502, 503, 504].includes(err.status)) away = true;
            else if (!server) { body.innerHTML = `<div class="card">${emptyState({ iconName: 'alertCircle', title: 'Could not load', desc: esc(err.message) })}</div>`; return; }
        }
        if (!alive) return;
        if (asked && server.run?.tag === asked && server.run.state === 'done') {
            // New program files: this page itself is old now.
            asked = null;
            render();
            toast({ title: 'Server updated', message: `Now running ${server.version}. The page is loaded again.`, tone: 'success' });
            setTimeout(() => window.location.reload(), 2500);
            return;
        }
        render();
        if (server.busy || away) timer = setTimeout(load, POLL_MS);
    }
    async function check(fresh) {
        releases = null; releaseError = null; render();
        try { ({ releases } = await api(`/api/server/releases${fresh ? '?fresh=1' : ''}`)); } catch (err) { releaseError = err.message; }
        if (alive) render();
    }

    function runHtml() {
        const r = server.run;
        if (server.busy || away) return `<section class="card"><div class="card-body flex-row gap-3"><span class="spinner"></span><div><strong>Updating${r?.tag ? ` to ${esc(r.tag)}` : ''}</strong><div class="text-sm text-muted">${away ? 'The server is restarting…' : esc(r?.step ? `${r.step}…` : 'Waiting for the server…')}</div><div class="text-xs text-tertiary mt-1">This takes a few minutes. You can leave this page; the update goes on.</div></div></div></section>`;
        const end = ENDED[r?.state];
        if (!end) return '';
        const [tone, ico, title] = end;
        return `<div class="alert alert-${tone}">${icon(ico, { size: 18 })}<div class="alert-body"><div class="alert-title">${esc(title(r))}</div><div class="alert-text">${esc([r.message, r.finishedAt && fmtDateTime(r.finishedAt)].filter(Boolean).join(' · '))}</div>
            ${server.log ? `<details class="mt-2"><summary>Last lines of the update</summary><pre class="text-xs" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(server.log)}</pre></details>` : ''}</div></div>`;
    }
    function render() {
        if (!server) return;
        const busy = server.busy || away;
        const offer = releaseError ? `<div class="form-error">${esc(releaseError)}</div>`
            : !releases ? '<div class="loading-block"><span class="spinner"></span>Looking for new versions…</div>'
            : !releases.length ? emptyState({ iconName: 'checkCircle', title: 'This is the newest version' })
            : releases.map((r, i) => `<div class="flex-row gap-3 flex-wrap" style="align-items:flex-start;padding:var(--space-3) 0;${i ? 'border-top:1px solid var(--color-border)' : ''}">
                <div class="grow"><strong>${esc(r.tag)}</strong>${i ? '' : ' <span class="badge badge-info badge-sm">Newest</span>'}<div class="text-xs text-muted">${r.publishedAt ? esc(fmtDateTime(r.publishedAt)) : ''}</div>${r.notes ? `<details class="mt-1"><summary class="text-sm">What is new</summary><div class="pre text-sm">${esc(r.notes)}</div></details>` : ''}</div>
                <button type="button" class="btn ${i ? '' : 'btn-primary'}" data-tag="${esc(r.tag)}" ${busy || !server.enabled ? 'disabled' : ''}>${icon('download')}Update</button></div>`).join('');
        body.innerHTML = `${runHtml()}
            ${server.enabled ? '' : `<div class="alert alert-warning">${icon('lock', { size: 18 })}<div class="alert-body"><div class="alert-title">Updating from here is not turned on</div><div class="alert-text">Run this once on the server, as root: <code>nms web-update on</code></div></div></div>`}
            <section class="card"><div class="card-header"><div class="card-header-title">${icon('server')}<h3>Version in use: ${esc(server.version)}</h3></div><div class="card-header-actions"><button type="button" class="btn btn-sm" data-act="check" ${busy ? 'disabled' : ''}>${icon('refresh', { size: 14 })}Check again</button></div></div>
            <div class="card-body">${offer}</div></section>
            <p class="text-sm text-muted">A backup is made before every update. If the new version does not start, the server goes back to the old one by itself. After an update, install the new <a href="#/app">Android app</a> on the phones too.</p>`;
    }

    body.addEventListener('click', async (e) => {
        if (e.target.closest('[data-act="check"]')) return check(true);
        const tag = e.target.closest('[data-tag]')?.dataset.tag;
        if (!tag) return;
        if (!await confirmDialog({ title: `Update the server to ${esc(tag)}?`, message: `Now: <strong>${esc(server.version)}</strong>`, impacts: ['The server is off for about a minute. Nobody can use NMS then, and no alerts are sent.', 'A backup is made first.', 'If it fails, the server goes back to the old version.'], tone: 'warning', confirmLabel: 'Update now' })) return;
        try {
            await api('/api/server/update', { method: 'POST', body: { tag } });
            asked = tag;
        } catch (err) { toast({ title: 'Not started', message: err.message, tone: 'danger' }); }
        load();
    });
    load().then(() => { if (alive && server) check(false); });
    return () => { alive = false; clearTimeout(timer); };
}
