// The first page for people who do not work with OLTs: technicians see their
// jobs, administrators see the clients and the payments.

import { store } from '../core/store.js';
import { canManagePlans, canSeeJobs } from '../utils/roles.js';
import { loadClients, odpLabel, clientHref, dueState, dueHtml, deviceBadge, deviceSince } from '../components/clients.js';
import { mountJobsCard } from '../components/jobForm.js';
import { money } from '../components/servicePlans.js';
import { icon, esc, pageHeader, emptyState, fmtNumber } from '../utils/ui.js';

const DOWN = ['los', 'offline', 'power'];

export function renderHomePage({ appView }) {
    const user = store.currentUser;
    const billing = canManagePlans(user);
    let alive = true;
    appView.innerHTML = `
        <div class="page dashboard">
            ${pageHeader({ title: 'Overview', subtitle: billing ? 'Clients, plans and payments.' : 'Your jobs and the clients in your areas.', actions: `<a class="btn btn-primary" href="#/clients">${icon('users')}Clients</a><a class="btn" href="#/map">${icon('mapPin')}Map</a>` })}
            <div id="home-jobs"></div>
            <section class="kpi-grid" id="home-kpis" aria-label="Key numbers"></section>
            <div id="home-lists" class="grid ${billing ? 'grid-2' : ''}"></div>
        </div>`;
    const $ = (id) => appView.querySelector(`#home-${id}`);
    const stopJobs = canSeeJobs(user) ? mountJobsCard($('jobs'), { mine: true }) : null;

    const kpi = (label, value, iconName, tone, show, foot = '') => `<a class="kpi tone-${tone}" href="#/clients${show ? `?show=${show}` : ''}"><div class="kpi-top"><span class="kpi-label">${label}</span><span class="kpi-icon">${icon(iconName)}</span></div><div class="kpi-value">${value}</div><div class="kpi-foot">${foot}</div></a>`;
    const card = (iconName, title, show, rows, html, empty) => `<section class="card"><div class="card-header"><div class="card-header-title">${icon(iconName)}<h3>${title}</h3></div><div class="card-header-actions"><a class="btn btn-ghost btn-sm" href="#/clients?show=${show}">All ${fmtNumber(rows.length)} ${icon('chevronRight', { size: 14 })}</a></div></div>
        ${rows.length ? rows.slice(0, 10).map(c => `<a class="job-row" href="${clientHref(c.id)}"><span class="grow"><strong>${esc(c.name)}</strong><span class="text-xs text-muted" style="display:block">${esc([c.area, c.odp && odpLabel(c.odp), c.phone].filter(Boolean).join(' · '))}</span></span><span class="align-right">${html(c)}</span></a>`).join('') : emptyState({ iconName: 'checkCircle', title: empty })}</section>`;

    async function load() {
        let data;
        try { data = await loadClients(); } catch (err) { if (alive) $('lists').innerHTML = `<section class="card">${emptyState({ iconName: 'alertCircle', title: 'Could not load the clients', desc: esc(err.message) })}</section>`; return; }
        if (!alive) return;
        const all = data.customers;
        const down = all.filter(c => DOWN.includes(c.device.state) || c.device.state === 'weak');
        const late = all.filter(c => dueState(c) === 'late').sort((a, b) => a.dueOn.localeCompare(b.dueOn)), soon = all.filter(c => dueState(c) === 'soon').sort((a, b) => a.dueOn.localeCompare(b.dueOn));
        const month = all.filter(c => c.serviceStatus === 'active').reduce((s, c) => s + (c.plan?.price ?? 0), 0);
        const troubled = card('alert', 'Clients with a problem', 'problem', down, c => `${deviceBadge(c.device)}<span class="text-xs text-muted" style="display:block">${esc(deviceSince(c.device))}</span>`, 'Every device is connected');
        $('kpis').innerHTML = billing ? [
            kpi('Clients', fmtNumber(all.length), 'users', 'primary', '', `${fmtNumber(all.filter(c => c.serviceStatus === 'active').length)} active`),
            kpi('Total per month', esc(money(month, data.currency)), 'tag', 'success', '', 'Plans of active clients'),
            kpi('Overdue', fmtNumber(late.length), 'alert', 'danger', 'late', 'The payment day has passed'),
            kpi('Due in 7 days', fmtNumber(soon.length), 'calendar', 'warning', 'soon'),
            kpi('Without a plan', fmtNumber(all.filter(c => !c.plan).length), 'tag', 'accent', 'noplan'),
            kpi('Suspended', fmtNumber(all.filter(c => c.serviceStatus === 'suspended').length), 'pause', 'los', 'suspended')
        ].join('') : [
            kpi('Clients', fmtNumber(all.length), 'users', 'primary', '', 'In your areas'),
            kpi('Online', fmtNumber(all.filter(c => ['online', 'weak'].includes(c.device.state)).length), 'checkCircle', 'success', ''),
            kpi('Not connected', fmtNumber(all.filter(c => DOWN.includes(c.device.state)).length), 'wifiOff', 'danger', 'problem'),
            kpi('Weak signal', fmtNumber(all.filter(c => c.device.state === 'weak').length), 'signal', 'warning', 'problem')
        ].join('');
        $('lists').innerHTML = billing ? card('alert', 'Overdue', 'late', late, dueHtml, 'Nobody is overdue') + card('calendar', 'Due in 7 days', 'soon', soon, dueHtml, 'Nothing is due this week') : troubled;
    }
    const timer = setInterval(() => { if (!document.hidden) load(); }, 60000);
    load();
    return () => { alive = false; clearInterval(timer); stopJobs?.(); };
}
