// The dashboard card with everything that is wrong at the clients right now:
// broken fibre first. From here a job is given, or asked for.

import { api } from '../utils/api.js';
import { store } from '../core/store.js';
import { canAssignJobs } from '../utils/roles.js';
import { odpLabel, clientHref, deviceBadge, deviceSince, rxText } from './clients.js';
import { openJobForm } from './jobForm.js';
import { icon, esc, emptyState, fmtNumber } from '../utils/ui.js';

const KINDS = { los: 'LOS', weak: 'Weak signal', offline: 'Offline', power: 'Power off' };
const TITLES = { los: 'No light (LOS)', weak: 'Weak signal', offline: 'Device offline', power: 'Device without power' };
const SHOWN = 8;

export function mountProblemsCard(el) {
    let alive = true, data = null, kind = null, error = '';
    const label = canAssignJobs(store.currentUser) ? 'New job' : 'Request job';
    el.innerHTML = `<section class="card"><div class="card-header"><div class="card-header-title">${icon('alert')}<h3>Clients with a problem</h3></div><div class="chip-row" data-role="kinds"></div></div><div data-role="list"></div></section>`;
    const list = el.querySelector('[data-role="list"]');

    function render() {
        const kinds = data ? Object.keys(KINDS).filter(k => data.counts[k]) : [];
        if (!kinds.includes(kind)) kind = null;
        el.querySelector('[data-role="kinds"]').innerHTML = kinds.map(k => `<button type="button" class="chip ${kind === k ? 'is-active' : ''}" data-kind="${k}">${KINDS[k]}<span class="chip-count">${fmtNumber(data.counts[k])}</span></button>`).join('');
        const rows = (data?.onus ?? []).filter(o => !kind || o.kind === kind).slice(0, SHOWN);
        list.innerHTML = rows.map(o => {
            const device = { state: o.kind, since: o.since };
            const href = o.customerId ? clientHref(o.customerId) : `#/olt/${encodeURIComponent(o.oltId)}/onu/${encodeURIComponent(o.index)}`;
            return `<div class="job-row"><span class="grow"><a href="${href}"><strong>${esc(o.customer ?? o.name)}</strong></a> ${deviceBadge(device)}
                <span class="text-xs text-muted" style="display:block">${esc([o.odp && odpLabel(o.odp), o.oltName, o.pon && `PON ${o.pon}`, deviceSince(device)].filter(Boolean).join(' · '))}</span></span>
                ${o.kind === 'weak' ? rxText(o.rxPowerDbm) : ''}${o.customerId ? `<button type="button" class="btn btn-sm" data-job="${o.customerId}" data-of="${o.kind}">${label}</button>` : ''}</div>`;
        }).join('') || emptyState(data ? { iconName: 'checkCircle', title: 'Every client device is fine' } : { iconName: error ? 'alertCircle' : 'clock', title: error || 'Loading…' });
    }
    async function load() {
        try { data = await api('/api/problems'); } catch (err) { error = err.message; }
        if (alive) render();
    }
    el.addEventListener('click', (e) => {
        const k = e.target.closest('[data-kind]')?.dataset.kind;
        if (k) { kind = kind === k ? null : k; render(); }
        const b = e.target.closest('[data-job]');
        if (b) openJobForm({ customerId: Number(b.dataset.job), title: TITLES[b.dataset.of], priority: b.dataset.of === 'los' ? 'urgent' : 'normal' });
    });
    const timer = setInterval(() => { if (!document.hidden) load(); }, 30000);
    render();
    load();
    return () => { alive = false; clearInterval(timer); };
}
