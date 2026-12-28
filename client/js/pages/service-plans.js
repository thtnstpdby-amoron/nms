// Billing: the service plans with their prices, and the plan of every ONU.

import { store } from '../core/store.js';
import { api } from '../utils/api.js';
import { canManagePlans } from '../utils/roles.js';
import { openFormWindow } from '../components/windows.js';
import { money, planSpeed, openAssignPlan } from '../components/servicePlans.js';
import {
    icon, esc, pageHeader, emptyState, confirmDialog, toast, searchInputHtml, bindSearchInput, onuStatusBadge, fmtNumber
} from '../utils/ui.js';

const PER_PAGE = 100;
const keyOf = (o) => `${o.oltId}|${o.index}`;

export function renderServicePlansPage({ appView }) {
    if (!canManagePlans(store.currentUser)) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'Service Plans' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available for your role', desc: 'Service plans are managed by administrators and billing users.' })}</div></div>`;
        return () => {};
    }

    let alive = true;
    let plans = null, currency = 'IDR', onus = null, summary = null, error = '';
    const view = { q: '', olt: 'all', plan: 'all', page: 0 };
    const selected = new Set();

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Service Plans',
                subtitle: 'What customers can buy, what it costs per month, and which ONU has which plan.',
                actions: `<button id="plan-reload" type="button" class="btn">${icon('refresh')}Reload</button>
                          <button id="plan-add" type="button" class="btn btn-primary">${icon('plus')}Add plan</button>`
            })}
            <div id="plan-error" class="form-error" role="alert"></div>
            <div class="stat-strip" id="plan-stats"></div>
            <section class="card">
                <div class="card-header"><div class="card-header-title">${icon('tag')}<h3>Plans and prices</h3></div></div>
                <div class="table-scroll"><table class="data-table">
                    <thead><tr><th>Plan</th><th>Speed (down / up)</th><th class="align-right">Price per month</th><th class="align-right">ONUs</th><th>State</th><th class="align-right">Actions</th></tr></thead>
                    <tbody id="plan-rows"></tbody>
                </table></div>
            </section>
            <section class="card">
                <div class="card-header"><div class="card-header-title">${icon('onu')}<h3>Plan of each ONU</h3></div></div>
                <div class="toolbar">
                    ${searchInputHtml({ id: 'plan-search', placeholder: 'Search name, serial, customer, PPPoE, ODP…' })}
                    <select id="plan-olt" class="input-field input-sm" aria-label="Filter by OLT"></select>
                    <select id="plan-filter" class="input-field input-sm" aria-label="Filter by plan"></select>
                    <span class="toolbar-spacer"></span>
                    <button type="button" class="btn btn-sm" id="plan-select-all"></button>
                </div>
                <div class="table-scroll"><table class="data-table">
                    <thead><tr><th class="td-select"><input type="checkbox" class="row-select-checkbox" id="plan-page-all" aria-label="Select this page"></th>
                        <th>ONU</th><th>OLT / PON</th><th>Status</th><th>PPPoE account</th><th>ODP</th><th>Plan</th><th class="align-right">Price</th></tr></thead>
                    <tbody id="plan-onus"></tbody>
                </table></div>
                <div class="table-footer"><span id="plan-count"></span>
                    <div class="pagination">
                        <button type="button" class="btn btn-sm btn-icon" id="plan-prev" aria-label="Previous page">${icon('chevronLeft')}</button>
                        <span class="page-info" id="plan-page"></span>
                        <button type="button" class="btn btn-sm btn-icon" id="plan-next" aria-label="Next page">${icon('chevronRight')}</button>
                    </div></div>
            </section>
            <div class="bulk-bar" id="plan-bulk" style="display:none">
                <span class="bulk-count" id="plan-bulk-count"></span>
                <button type="button" class="btn btn-sm btn-primary" id="plan-assign">${icon('tag')}Set plan…</button>
                <button type="button" class="btn btn-sm btn-ghost" id="plan-clear">${icon('x')}Clear</button>
            </div>
        </div>`;
    const $ = (id) => appView.querySelector(`#${id}`);

    async function load() {
        try {
            const [p, o] = await Promise.all([api('/api/billing/plans'), api('/api/billing/onus')]);
            if (!alive) return;
            ({ plans, currency } = p);
            ({ onus, summary } = o);
            const known = new Set(onus.map(keyOf));
            for (const k of selected) if (!known.has(k)) selected.delete(k);
            error = '';
        } catch (err) { error = err.message; }
        if (alive) render();
    }

    function filtered() {
        return (onus ?? []).filter(o => {
            if (view.olt !== 'all' && o.oltId !== view.olt) return false;
            if (view.plan === 'none' ? o.plan : view.plan !== 'all' && String(o.plan?.id) !== view.plan) return false;
            return !view.q || [o.name, o.serial, o.customer, o.customerCode, o.pppoeUsername, o.router, o.odp, o.area, o.pon, o.index].some(v => v && String(v).toLowerCase().includes(view.q));
        });
    }

    function renderPlans() {
        $('plan-rows').innerHTML = !plans ? `<tr class="empty-state"><td colspan="6">${emptyState({ iconName: error ? 'alertCircle' : 'clock', title: error ? 'Could not load' : 'Loading…' })}</td></tr>`
            : !plans.length ? `<tr class="empty-state"><td colspan="6">${emptyState({ iconName: 'tag', title: 'No plans yet', desc: 'Add your first plan, for example “Home 20” with its speed and monthly price. Then select ONUs below and set their plan.' })}</td></tr>`
            : plans.map(p => `
                <tr class="data-row" data-id="${p.id}">
                    <td><strong>${esc(p.name)}</strong>${p.description ? `<div class="text-xs text-muted">${esc(p.description)}</div>` : ''}</td>
                    <td>${esc(planSpeed(p) || '—')}</td>
                    <td class="align-right td-num">${esc(money(p.price, currency))}</td>
                    <td class="align-right td-num">${fmtNumber(p.onuCount)}</td>
                    <td>${p.active ? '<span class="badge badge-success badge-sm">Offered</span>' : '<span class="badge badge-neutral badge-sm">Not offered</span>'}</td>
                    <td class="align-right"><div class="table-actions"><button type="button" class="btn btn-sm" data-act="edit">Edit</button><button type="button" class="btn btn-sm btn-danger-outline" data-act="delete">Delete</button></div></td>
                </tr>`).join('');
    }

    function render() {
        $('plan-error').textContent = error;
        renderPlans();
        const s = summary ?? { onus: 0, withPlan: 0, monthly: 0 };
        $('plan-stats').innerHTML = `
            <div class="stat"><span class="stat-label">Total per month</span><span class="stat-value">${esc(money(s.monthly, currency))}</span></div>
            <div class="stat"><span class="stat-label">ONUs with a plan</span><span class="stat-value">${fmtNumber(s.withPlan)}</span></div>
            <div class="stat"><span class="stat-label">Without a plan</span><span class="stat-value ${s.onus > s.withPlan ? 'text-warning' : ''}">${fmtNumber(s.onus - s.withPlan)}</span></div>`;
        const olts = new Map((onus ?? []).map(o => [o.oltId, o.oltName]));
        if (!olts.has(view.olt)) view.olt = 'all';
        $('plan-olt').innerHTML = '<option value="all">All OLTs</option>' + [...olts].map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('');
        $('plan-olt').value = view.olt;
        if (!['all', 'none'].includes(view.plan) && !plans?.some(p => String(p.id) === view.plan)) view.plan = 'all';
        $('plan-filter').innerHTML = '<option value="all">All plans</option><option value="none">Without a plan</option>' + (plans ?? []).map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
        $('plan-filter').value = view.plan;
        renderOnus();
    }

    let pageKeys = [];
    function renderOnus() {
        const all = filtered();
        const pages = Math.max(1, Math.ceil(all.length / PER_PAGE));
        view.page = Math.min(view.page, pages - 1);
        const rows = all.slice(view.page * PER_PAGE, (view.page + 1) * PER_PAGE);
        pageKeys = rows.map(keyOf);
        $('plan-onus').innerHTML = rows.length ? rows.map(o => `
            <tr class="data-row ${selected.has(keyOf(o)) ? 'is-selected' : ''}" data-key="${esc(keyOf(o))}">
                <td class="td-select"><input type="checkbox" class="row-select-checkbox" ${selected.has(keyOf(o)) ? 'checked' : ''} aria-label="Select ${esc(o.name || o.serial || o.index)}"></td>
                <td><a class="cell-primary" style="color:inherit" href="#/olt/${encodeURIComponent(o.oltId)}/onu/${encodeURIComponent(o.index)}">${esc(o.name || o.serial || o.index)}</a>
                    ${o.customer ? `<div class="text-xs text-muted">${esc(o.customer)}${o.customerCode ? ` · ${esc(o.customerCode)}` : ''}</div>` : ''}</td>
                <td>${esc(o.oltName)}${o.pon ? ` <span class="text-tertiary">· ${esc(o.pon)}</span>` : ''}</td>
                <td>${o.status === 'missing' ? '<span class="badge badge-warning badge-sm" data-tip="The OLT does not report this ONU any more.">Not on the OLT</span>' : onuStatusBadge(o.status, { small: true })}</td>
                <td>${o.pppoeUsername ? `${esc(o.pppoeUsername)}${o.router ? `<div class="text-xs text-muted">${esc(o.router)}</div>` : ''}` : '<span class="text-tertiary">Not linked</span>'}</td>
                <td>${o.odp ? esc(o.odp) : '<span class="text-tertiary">—</span>'}</td>
                <td>${o.plan ? esc(o.plan.name) : '<span class="text-tertiary">No plan</span>'}</td>
                <td class="align-right td-num">${o.plan ? esc(money(o.plan.price, currency)) : '—'}</td>
            </tr>`).join('') : `<tr class="empty-state"><td colspan="8">${emptyState({ iconName: onus ? 'search' : 'clock', title: onus ? (onus.length ? 'No ONU matches' : 'No ONUs yet') : error ? 'Could not load' : 'Loading…' })}</td></tr>`;
        $('plan-count').textContent = `${fmtNumber(all.length)} ONUs`;
        $('plan-page').textContent = `${view.page + 1} / ${pages}`;
        $('plan-prev').disabled = view.page === 0;
        $('plan-next').disabled = view.page >= pages - 1;
        $('plan-select-all').textContent = `Select all ${fmtNumber(all.length)}`;
        $('plan-select-all').disabled = !all.length;
        const on = pageKeys.filter(k => selected.has(k)).length;
        $('plan-page-all').checked = on > 0 && on === pageKeys.length;
        $('plan-page-all').indeterminate = on > 0 && on < pageKeys.length;
        $('plan-bulk').style.display = selected.size ? 'flex' : 'none';
        $('plan-bulk-count').textContent = `${selected.size} selected`;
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
                { id: 'active', label: 'Offered to new customers', type: 'checkbox', value: plan ? plan.active : true }
            ],
            saveText: 'Save',
            onSave: async (v) => {
                if (plan && plan.onuCount && Number(v.price) !== plan.price && !await confirmDialog({
                    title: 'Change the price?', message: `${plan.onuCount} ONU${plan.onuCount === 1 ? ' has' : 's have'} this plan. The new price applies to all of them.`, confirmLabel: 'Change price' })) return false;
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
        if (!await confirmDialog({ title: 'Delete plan?', message: `<strong>${esc(plan.name)}</strong> is deleted. This works only when no ONU has it.`, tone: 'danger', confirmLabel: 'Delete plan' })) return;
        try { await api(`/api/billing/plans/${plan.id}`, { method: 'DELETE' }); } catch (err) { toast({ title: 'Not deleted', message: err.message, tone: 'danger' }); }
        load();
    });
    bindSearchInput($('plan-search').parentElement, (v) => { view.q = v.trim().toLowerCase(); view.page = 0; renderOnus(); });
    $('plan-olt').onchange = (e) => { view.olt = e.target.value; view.page = 0; renderOnus(); };
    $('plan-filter').onchange = (e) => { view.plan = e.target.value; view.page = 0; renderOnus(); };
    $('plan-prev').onclick = () => { view.page--; renderOnus(); };
    $('plan-next').onclick = () => { view.page++; renderOnus(); };
    $('plan-select-all').onclick = () => { filtered().forEach(o => selected.add(keyOf(o))); renderOnus(); };
    $('plan-page-all').onchange = (e) => { pageKeys.forEach(k => e.target.checked ? selected.add(k) : selected.delete(k)); renderOnus(); };
    $('plan-onus').addEventListener('change', (e) => {
        const k = e.target.closest('tr')?.dataset.key;
        if (!k) return;
        if (e.target.checked) selected.add(k); else selected.delete(k);
        renderOnus();
    });
    $('plan-clear').onclick = () => { selected.clear(); renderOnus(); };
    $('plan-assign').onclick = async () => {
        const list = onus.filter(o => selected.has(keyOf(o)));
        const same = new Set(list.map(o => o.plan?.id ?? null));
        if (await openAssignPlan(list.map(o => ({ oltId: o.oltId, index: o.index })), { currentId: same.size === 1 ? [...same][0] : null })) { selected.clear(); load(); }
    };

    render();
    load();
    return () => { alive = false; };
}
