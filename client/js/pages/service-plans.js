// The service plans with their prices. Clients get a plan on the Clients page.

import { store } from '../core/store.js';
import { api } from '../utils/api.js';
import { canManagePlans, isSuperAdmin } from '../utils/roles.js';
import { loadClients } from '../components/clients.js';
import { mountRegistrationProfiles } from '../components/registrationProfiles.js';
import { openFormWindow } from '../components/windows.js';
import { money, planSpeed } from '../components/servicePlans.js';
import {
    icon, esc, pageHeader, emptyState, confirmDialog, toast, fmtNumber
} from '../utils/ui.js';

export function renderServicePlansPage({ appView }) {
    if (!canManagePlans(store.currentUser)) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'Service Plans' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available for your role', desc: 'Service plans are managed by administrators.' })}</div></div>`;
        return () => {};
    }

    let alive = true;
    let plans = null, currency = 'IDR', clients = null, profiles = [], error = '';
    const owner = isSuperAdmin(store.currentUser);

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Service Plans',
                subtitle: 'What clients can buy, and what it costs per month. Choose the plan of a client on the Clients page.',
                actions: `<button id="plan-reload" type="button" class="btn">${icon('refresh')}Reload</button>
                          <button id="plan-add" type="button" class="btn btn-primary">${icon('plus')}Add plan</button>`
            })}
            <div id="plan-error" class="form-error" role="alert"></div>
            <div class="stat-strip" id="plan-stats"></div>
            <section class="card">
                <div class="card-header"><div class="card-header-title">${icon('tag')}<h3>Plans and prices</h3></div></div>
                <div class="table-scroll"><table class="data-table">
                    <thead><tr><th>Plan</th><th>Speed (down / up)</th><th class="align-right">Price per month</th><th class="align-right">Clients</th><th>State</th><th class="align-right">Actions</th></tr></thead>
                    <tbody id="plan-rows"></tbody>
                </table></div>
            </section>
            <div id="plan-profiles"></div>
        </div>`;
    const $ = (id) => appView.querySelector(`#${id}`);

    async function load() {
        try {
            const [p, c] = await Promise.all([api('/api/billing/plans'), loadClients()]);
            if (!alive) return;
            ({ plans, currency } = p);
            clients = c.customers;
            error = '';
        } catch (err) { error = err.message; }
        if (alive) render();
    }

    function renderPlans() {
        $('plan-rows').innerHTML = !plans ? `<tr class="empty-state"><td colspan="6">${emptyState({ iconName: error ? 'alertCircle' : 'clock', title: error ? 'Could not load' : 'Loading…' })}</td></tr>`
            : !plans.length ? `<tr class="empty-state"><td colspan="6">${emptyState({ iconName: 'tag', title: 'No plans yet', desc: 'Add your first plan, for example “Home 20” with its speed and monthly price. Then select clients on the Clients page and set their plan.' })}</td></tr>`
            : plans.map(p => `
                <tr class="data-row" data-id="${p.id}">
                    <td><strong>${esc(p.name)}</strong>${p.description ? `<div class="text-xs text-muted">${esc(p.description)}</div>` : ''}${owner ? `<div class="text-xs ${p.registrationProfileId ? 'text-muted' : 'text-warning'}">${p.registrationProfileId ? `Registration: ${esc(profiles.find(x => x.id === p.registrationProfileId)?.name ?? '…')}` : 'No registration profile'}</div>` : ''}</td>
                    <td>${esc(planSpeed(p) || '—')}</td>
                    <td class="align-right td-num">${esc(money(p.price, currency))}</td>
                    <td class="align-right td-num">${fmtNumber(p.clientCount)}</td>
                    <td>${p.active ? '<span class="badge badge-success badge-sm">Offered</span>' : '<span class="badge badge-neutral badge-sm">Not offered</span>'}</td>
                    <td class="align-right"><div class="table-actions"><button type="button" class="btn btn-sm" data-act="edit">Edit</button><button type="button" class="btn btn-sm btn-danger-outline" data-act="delete">Delete</button></div></td>
                </tr>`).join('');
    }

    function render() {
        $('plan-error').textContent = error;
        renderPlans();
        const active = (clients ?? []).filter(c => c.serviceStatus === 'active');
        const missing = active.filter(c => !c.plan).length;
        $('plan-stats').innerHTML = `
            <div class="stat"><span class="stat-label">Total per month</span><span class="stat-value">${esc(money(active.reduce((s, c) => s + (c.plan?.price ?? 0), 0), currency))}</span></div>
            <div class="stat"><span class="stat-label">Active clients</span><span class="stat-value">${fmtNumber(active.length)}</span></div>
            <a class="stat" href="#/clients?show=noplan" style="color:inherit"><span class="stat-label">Active without a plan</span><span class="stat-value ${missing ? 'text-warning' : ''}">${fmtNumber(missing)}</span></a>`;
    }

    function planForm(plan = null) {
        openFormWindow({
            title: plan ? `Edit plan: ${plan.name}` : 'Add plan',
            fields: [
                { id: 'name', label: 'Name', value: plan?.name ?? '' },
                { id: 'price', label: `Price per month (${currency})`, value: plan ? String(plan.price) : '', placeholder: '200000' },
                { id: 'downloadMbps', label: 'Download speed in Mbps (optional)', value: plan?.downloadMbps ?? '' },
                { id: 'uploadMbps', label: 'Upload speed in Mbps (optional)', value: plan?.uploadMbps ?? '' },
                { id: 'description', label: 'Description (optional)', value: plan?.description ?? '' },
                ...(owner ? [{ id: 'registrationProfileId', label: 'Registration profile (ZTE OLT)', type: 'select', value: String(plan?.registrationProfileId ?? ''), options: [{ value: '', label: 'None' }, ...profiles.map(x => ({ value: String(x.id), label: x.name }))] }] : []),
                { id: 'active', label: 'Offered to new customers', type: 'checkbox', value: plan ? plan.active : true }
            ],
            saveText: 'Save',
            onSave: async (v) => {
                if (owner) v.registrationProfileId = Number(v.registrationProfileId) || null;
                if (plan && plan.clientCount && Number(v.price) !== plan.price && !await confirmDialog({
                    title: 'Change the price?', message: `${plan.clientCount} client${plan.clientCount === 1 ? ' has' : 's have'} this plan. The new price applies to all of them.`, confirmLabel: 'Change price' })) return false;
                try {
                    await api(plan ? `/api/billing/plans/${plan.id}` : '/api/billing/plans', { method: plan ? 'PATCH' : 'POST', body: v });
                    await load();
                } catch (err) {
                    toast({ title: 'Not saved', message: err.message, tone: 'danger' });
                    return false;
                }
            }
        });
    }

    $('plan-add').onclick = () => planForm();
    $('plan-reload').onclick = load;
    $('plan-rows').addEventListener('click', async (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        const plan = plans?.find(p => String(p.id) === e.target.closest('tr')?.dataset.id);
        if (!plan || !act) return;
        if (act === 'edit') return planForm(plan);
        if (!await confirmDialog({ title: 'Delete plan?', message: `<strong>${esc(plan.name)}</strong> is deleted. This works only when no client has it.`, tone: 'danger', confirmLabel: 'Delete plan' })) return;
        try { await api(`/api/billing/plans/${plan.id}`, { method: 'DELETE' }); } catch (err) { toast({ title: 'Not deleted', message: err.message, tone: 'danger' }); }
        load();
    });
    render();
    load();
    const unmount = owner ? mountRegistrationProfiles($('plan-profiles'), { onChange: (list) => { profiles = list; renderPlans(); } }) : null;
    return () => { alive = false; unmount?.(); };
}
