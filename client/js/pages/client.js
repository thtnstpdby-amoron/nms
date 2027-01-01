// One client: the person, the plan, the state of the device and its signal
// over time, the way through the network, and the jobs.

import { store } from '../core/store.js';
import { setPageTitle } from '../core/shell.js';
import { api } from '../utils/api.js';
import { canSeeJobs, canAssignJobs, canRequestJobs, canEditTopology } from '../utils/roles.js';
import {
    odpLabel, deviceBadge, serviceBadge, deviceSince, rxText, dueHtml, fmtDay, phoneHtml, directionsHref, openClientForm, changeClients
} from '../components/clients.js';
import { assignClientOdp, saveOdp, canRoute } from '../components/odpPicker.js';
import { openDropRoute } from '../components/ftth/routeEditor.js';
import { formatDistance } from '../components/ftth/ftthAssetModel.js';
import { housePhotosHtml, bindHousePhotos } from '../components/housePhotos.js';
import { mountOpticalHistory } from '../components/onuHistoryPanels.js';
import { workHistoryHtml } from '../components/workHistory.js';
import { openJobForm, jobRowHtml } from '../components/jobForm.js';
import { money, planSpeed } from '../components/servicePlans.js';
import { INSTALLATION_STATUS } from '../components/ftth/ftthAssetModel.js';
import { icon, esc, pageHeader, emptyState, confirmDialog, toast, fmtDateTime } from '../utils/ui.js';

export function renderClientPage({ appView }) {
    const id = Number(new URLSearchParams(window.location.hash.split('?')[1]).get('id'));
    const user = store.currentUser;
    let alive = true, data = null, jobs = null, work = null, showWork = 'all', history = null;
    appView.innerHTML = '<div class="page" id="client"><div class="loading-block"><span class="spinner"></span>Loading…</div></div>';
    const page = appView.querySelector('#client');

    async function load() {
        try {
            const [d, w, j] = await Promise.all([api(`/api/customers/${id}`), api(`/api/customers/${id}/work`).catch(() => null), canSeeJobs(user) ? api(`/api/jobs?customer=${id}`).catch(() => null) : null]);
            if (!alive) return;
            data = d; work = w?.work ?? work; jobs = j?.jobs.filter(x => x.status !== 'done') ?? null;
            render();
        } catch (err) {
            if (alive && !data) page.innerHTML = `${pageHeader({ title: 'Client' })}<div class="card">${emptyState({ iconName: 'alertCircle', title: err.status === 404 ? 'This client does not exist' : 'Could not load', desc: esc(err.message), actions: '<a class="btn btn-primary" href="#/clients">All clients</a>' })}</div>`;
        }
    }

    const none = '<span class="text-tertiary">—</span>';
    const kv = (rows) => `<dl class="kv">${rows.filter(Boolean).map(([k, v]) => `<dt>${k}</dt><dd>${v ?? none}</dd>`).join('')}</dl>`;
    const text = (v) => v ? esc(v) : null;
    const card = (iconName, title, body, actions = '') => `<section class="card"><div class="card-header"><div class="card-header-title">${icon(iconName)}<h3>${title}</h3></div><div class="card-header-actions">${actions}</div></div><div class="card-body">${body}</div></section>`;
    const num = (v, unit, digits = 1) => v == null ? null : `${Number(v).toFixed(digits)} ${unit}`;

    function render() {
        const c = data.customer, d = c.device;
        setPageTitle(c.name);
        const button = (act, iconName, label, cls = '') => `<button type="button" class="btn ${cls}" data-act="${act}">${icon(iconName)}${label}</button>`;
        const job = canAssignJobs(user) ? button('job', 'list', 'New job') : canRequestJobs(user) ? button('job', 'list', 'Request job') : '';
        // The signal chart keeps its place and period while the rest is drawn again.
        const keep = page.querySelector('#client-signal');
        page.innerHTML = `
            ${pageHeader({
                title: esc(c.name), titleExtra: `${deviceBadge(d)} ${serviceBadge(c.serviceStatus)}`,
                subtitle: esc([c.code, c.area, c.odp && odpLabel(c.odp)].filter(Boolean).join(' · ')),
                actions: `${job}${data.canEdit ? button('edit', 'edit', 'Edit', 'btn-primary') + button('delete', 'trash', 'Delete', 'btn-danger-outline') : ''}`
            })}
            ${housePhotosHtml(c, { user, mayDelete: data.canEdit })}
            <div class="grid grid-2">
                ${card('user', 'Person', kv([
                    ['Phone', phoneHtml(c.phone)], c.phone2 && ['Second phone', phoneHtml(c.phone2)], c.email && ['E-mail', `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>`],
                    ['Address', text(c.address)],
                    ['Map', c.latitude == null ? '<span class="text-tertiary">No place chosen</span>' : `<a href="#/map?client=${c.id}">Show on map</a> · <a href="${directionsHref(c.latitude, c.longitude)}" target="_blank" rel="noopener noreferrer">Directions</a>`],
                    ['Notes', c.notes && `<span class="pre">${esc(c.notes)}</span>`]
                ]))}
                ${card('tag', 'Plan and payment', kv([
                    ['Plan', c.plan ? `<strong>${esc(c.plan.name)}</strong>${planSpeed(c.plan) ? ` · ${esc(planSpeed(c.plan))}` : ''}` : '<span class="text-tertiary">No plan</span>'],
                    c.plan && ['Price per month', esc(money(c.plan.price, data.currency))],
                    ['Next payment', dueHtml(c) + (c.lastPaidOn ? `<div class="text-xs text-tertiary">Last paid: ${esc(fmtDay(c.lastPaidOn))}</div>` : '')],
                    ['Installed on', esc(fmtDay(c.installedOn))], ['Installation', esc(INSTALLATION_STATUS[c.installationStatus]?.label ?? c.installationStatus)],
                    c.billingNotes && ['Payment notes', `<span class="pre">${esc(c.billingNotes)}</span>`]
                ]), data.canBill ? '<button type="button" class="btn btn-sm btn-primary" data-act="paid">Paid</button><button type="button" class="btn btn-sm" data-act="plan">Plan…</button><button type="button" class="btn btn-sm" data-act="due">Next payment…</button>' : '')}
                ${card('onu', 'Device', d.state === 'none' ? emptyState({ iconName: 'onu', title: 'No device yet' }) : kv([
                    ['State', `${deviceBadge(d)} ${esc(deviceSince(d))}`], ['Signal received', rxText(d.rxPowerDbm)], ['Signal sent', num(d.txPowerDbm, 'dBm', 2)],
                    ['Temperature', num(d.temperatureC, '°C')], ['Voltage', num(d.voltageV, 'V', 2)], ['Bias current', num(d.biasCurrentMa, 'mA')], ['Distance', d.distanceMeters == null ? null : `${d.distanceMeters} m`],
                    ['Name', text(d.name)], ['Serial', d.serial && `<span class="text-mono">${esc(d.serial)}</span>`], ['Model', text(d.model)],
                    d.lastOffline && ['Last disconnect', esc(`${fmtDateTime(d.lastOffline)}${d.lastOfflineReason ? ` (${d.lastOfflineReason})` : ''}`)]
                ]), c.network?.onuIndex ? `<a class="btn btn-ghost btn-sm" href="#/olt/${encodeURIComponent(c.network.oltId)}/onu/${encodeURIComponent(c.network.onuIndex)}">Device page ${icon('chevronRight', { size: 14 })}</a>` : '')}
                ${card('topology', 'Connection', kv([
                    ['Area', text(c.area)], ['ODP', c.odp && `${esc(c.odp)}${c.odpPort ? ` · port ${c.odpPort}` : ''}${c.way?.odpLatitude != null ? ` · <a href="${directionsHref(c.way.odpLatitude, c.way.odpLongitude)}" target="_blank" rel="noopener noreferrer">Directions</a>` : ''}`],
                    c.odpId && ['Drop core', c.dropCore ? esc(formatDistance(c.dropCore.lengthM)) : '<span class="text-tertiary">Not drawn yet</span>'],
                    c.way?.throughOdp && ['Behind ODP', esc(c.way.throughOdp)], ['ODC', text(c.way?.odc)], ['OTB', text(c.way?.otb)],
                    c.network && ['OLT', c.network.oltName && `<a href="#/olt-details?id=${encodeURIComponent(c.network.oltId)}">${esc(c.network.oltName)}</a>${c.network.pon ? ` · PON ${esc(c.network.pon)}` : ''}`],
                    ['PPPoE account', text(c.pppoeUsername ?? c.pppoeLogin)], c.router && ['Router', esc(c.router)]
                ]), `${c.can?.place ? `<button type="button" class="btn btn-sm btn-primary" data-act="odp">${icon('mapPin', { size: 14 })}${c.odpId ? 'Change ODP' : 'Assign to ODP'}</button>` : ''}${canRoute(c) ? `<button type="button" class="btn btn-sm" data-act="drop">${icon('topology', { size: 14 })}${c.dropCore ? 'Drop core route' : 'Draw the drop core'}</button>` : ''}${data.canEdit && c.odpId ? '<button type="button" class="btn btn-sm" data-act="no-odp">Take off the ODP</button>' : ''}`)}
            </div>
            <section class="card" id="client-signal" ${d.state === 'none' ? 'hidden' : ''}></section>
            ${jobs ? `<section class="card"><div class="card-header"><div class="card-header-title">${icon('list')}<h3>Jobs</h3></div></div>${jobs.length ? jobs.map(j => jobRowHtml(j)).join('') : emptyState({ iconName: 'checkCircle', title: 'No open jobs for this client' })}</section>` : ''}
            ${work ? workHistoryHtml(work, id, { show: showWork }) : ''}`;
        if (d.state === 'none') return;
        if (keep && history) page.querySelector('#client-signal').replaceWith(keep);
        else {
            history = mountOpticalHistory(page.querySelector('#client-signal'), {
                fetcher: (range) => api(`/api/customers/${id}/history?range=${range}`),
                live: () => { const now = data.customer.device; return now.rxPowerDbm == null ? null : { status: 'online', rxPowerDbm: now.rxPowerDbm }; }
            });
        }
    }

    page.addEventListener('click', async (e) => {
        const kind = e.target.closest('[data-work]')?.dataset.work;
        if (kind) { showWork = kind; page.querySelector('#client-work').outerHTML = workHistoryHtml(work, id, { show: showWork }); return; }
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (!act || !data) return;
        const c = data.customer;
        if (act === 'edit') { if (await openClientForm(id, { canBill: data.canBill })) load(); }
        else if (act === 'odp') {
            if (!await assignClientOdp(c)) return;
            await load();
            // The way of the drop core comes next.
            if (alive && canRoute(data.customer) && !data.customer.dropCore && await openDropRoute(data.customer, { canAddPole: canEditTopology(user) })) load();
        }
        else if (act === 'drop') { if (await openDropRoute(c, { canAddPole: canEditTopology(user) })) load(); }
        else if (act === 'no-odp') {
            if (!await confirmDialog({ title: `Take ${esc(c.name)} off ${esc(odpLabel(c.odp))}?`, message: 'The port becomes free. The device keeps working; only the record changes.', confirmLabel: 'Take off', tone: 'warning' })) return;
            try { await saveOdp([c.id], null); load(); } catch (err) { toast({ title: 'Not changed', message: err.message, tone: 'danger' }); }
        }
        else if (act === 'job') { if (await openJobForm({ customerId: id, ...(c.device.state === 'none' ? { type: 'installation' } : {}) })) load(); }
        else if (['paid', 'plan', 'due'].includes(act)) { if (await changeClients([c], act)) load(); }
        else if (act === 'delete') {
            if (!await confirmDialog({ title: 'Delete client?', message: `<strong>${esc(c.name)}</strong> (${esc(c.code)})`, impacts: ['The contact data, the plan and the payment dates are deleted.', 'The ODP port becomes free. The device itself is not changed.'], tone: 'danger', confirmLabel: 'Delete client' })) return;
            try { await api(`/api/ftth/customers/${id}`, { method: 'DELETE' }); toast({ title: 'Client deleted', message: c.name, tone: 'success' }); window.location.hash = '#/clients'; } catch (err) { toast({ title: 'Not deleted', message: err.message, tone: 'danger' }); }
        }
    });
    bindHousePhotos(page, { client: () => data.customer, reload: load });
    const timer = setInterval(() => { if (!document.hidden && !document.querySelector('.modal-overlay')) load(); }, 30000);
    load();
    return () => { alive = false; clearInterval(timer); history?.destroy?.(); setPageTitle(undefined); };
}
