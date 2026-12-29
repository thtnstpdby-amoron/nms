// Clients: everybody who has a connection, with the state of their device,
// their plan and the next due date. Grouped by area, ODP, plan or status.

import { store } from '../core/store.js';
import { api } from '../utils/api.js';
import { hasOltAccess } from '../utils/roles.js';
import {
    loadClients, odpLabel, clientHref, clientText, groupBy, deviceBadge, serviceBadge, rxText, deviceSince, dueHtml, dueState,
    openClientForm, changeClients, DEVICE_STATES
} from '../components/clients.js';
import { money } from '../components/servicePlans.js';
import { SERVICE_STATUS } from '../components/ftth/ftthAssetModel.js';
import { icon, esc, pageHeader, emptyState, confirmDialog, toast, searchInputHtml, bindSearchInput, fmtNumber } from '../utils/ui.js';

const PER_PAGE = 100;
const VIEW_KEY = 'nms-clients-group';

const GROUPS = {
    area: ['Area', c => c.area ?? 'No area'],
    odp: ['ODP', c => c.odp ?? 'No ODP'],
    plan: ['Plan', c => c.plan?.name ?? 'No plan'],
    service: ['Service status', c => SERVICE_STATUS[c.serviceStatus]?.label ?? c.serviceStatus],
    device: ['Device state', c => DEVICE_STATES[c.device.state] ?? 'Not known'],
    due: ['Next payment', c => ({ late: '1 Overdue', soon: '2 Due in 7 days', ok: '3 Later' })[dueState(c)] ?? '4 No payment date']
};
const DOWN = ['los', 'offline', 'power'];
const FILTERS = {
    all: ['All', () => true],
    problem: ['With a problem', c => DOWN.includes(c.device.state) || c.device.state === 'weak'],
    late: ['Overdue', c => dueState(c) === 'late'],
    soon: ['Due in 7 days', c => dueState(c) === 'soon'],
    noplan: ['Without a plan', c => !c.plan],
    suspended: ['Suspended', c => c.serviceStatus === 'suspended'],
    nodevice: ['No device', c => c.device.state === 'none']
};

export function renderClientsPage({ appView }) {
    const byOlt = hasOltAccess(store.currentUser);
    const asked = new URLSearchParams(window.location.hash.split('?')[1]);
    let alive = true, data = null, error = '';
    const saved = localStorage.getItem(VIEW_KEY);
    const view = { q: '', show: Object.hasOwn(FILTERS, asked.get('show')) ? asked.get('show') : 'all', group: saved === '' || Object.hasOwn(GROUPS, saved ?? '-') ? saved : 'area', page: 0 };
    const selected = new Set();

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Clients', subtitle: 'Who is connected, with which plan, and how their device is doing.',
                actions: `<button type="button" class="btn" id="cl-reload">${icon('refresh')}Reload</button><button type="button" class="btn btn-primary" id="cl-add" hidden>${icon('plus')}Add client</button>`
            })}
            <div id="cl-error" class="form-error" role="alert"></div>
            <div id="cl-new" hidden></div>
            <div class="stat-strip" id="cl-stats"></div>
            <section class="card">
                <div class="toolbar">
                    ${searchInputHtml({ id: 'cl-search', placeholder: 'Search name, number, phone, address, ODP…' })}
                    <label class="text-sm text-muted" for="cl-group">Group by</label>
                    <select id="cl-group" class="input-field input-sm">${Object.entries(GROUPS).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join('')}<option value="">Not grouped</option></select>
                    <span class="toolbar-spacer"></span>
                    <button type="button" class="btn btn-sm" id="cl-all" hidden></button>
                </div>
                <div class="toolbar"><div class="chip-row" id="cl-chips" role="group" aria-label="Filter"></div></div>
                <div class="table-scroll"><table class="data-table">
                    <thead><tr><th class="td-select" data-pick hidden><input type="checkbox" class="row-select-checkbox" id="cl-page" aria-label="Select this page"></th>
                        <th>Client</th><th>Address</th><th>Phone</th><th>Device</th><th class="align-right">Signal</th><th>Plan</th><th>Next payment</th><th>Service</th></tr></thead>
                    <tbody id="cl-rows"></tbody>
                </table></div>
                <div class="table-footer"><span id="cl-count"></span>
                    <div class="pagination"><button type="button" class="btn btn-sm btn-icon" id="cl-prev" aria-label="Previous page">${icon('chevronLeft')}</button><span class="page-info" id="cl-pageno"></span><button type="button" class="btn btn-sm btn-icon" id="cl-next" aria-label="Next page">${icon('chevronRight')}</button></div></div>
            </section>
            <div class="bulk-bar" id="cl-bulk" style="display:none">
                <span class="bulk-count" id="cl-bulk-n"></span>
                <button type="button" class="btn btn-sm btn-primary" data-bulk="paid">${icon('checkCircle')}Paid</button>
                <button type="button" class="btn btn-sm" data-bulk="plan">${icon('tag')}Plan…</button>
                <button type="button" class="btn btn-sm" data-bulk="due">${icon('calendar')}Next payment…</button>
                <button type="button" class="btn btn-sm" data-bulk="status">Service…</button>
                <button type="button" class="btn btn-sm btn-ghost" data-bulk="clear">${icon('x')}Clear</button>
            </div>
        </div>`;
    const $ = (id) => appView.querySelector(`#cl-${id}`);
    $('group').value = view.group;

    async function load() {
        try {
            data = await loadClients();
            const known = new Set(data.customers.map(c => c.id));
            for (const id of selected) if (!known.has(id)) selected.delete(id);
            error = '';
        } catch (err) { error = err.message; }
        if (alive) render();
    }

    function filtered() {
        const words = view.q.toLowerCase().split(/\s+/).filter(Boolean);
        const rows = (data?.customers ?? []).filter(c => FILTERS[view.show][1](c) && (!words.length || words.every(w => clientText(c).includes(w))));
        if (!view.group) return rows;
        const key = GROUPS[view.group][1];
        // "No …" groups last.
        const rank = (k) => k.startsWith('No ') ? 1 : 0;
        return rows.map(c => [key(c), c]).sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b, undefined, { numeric: true })).map(x => x[1]);
    }

    function rowHtml(c) {
        const place = [view.group === 'area' ? null : c.area, c.odp && view.group !== 'odp' ? `${odpLabel(c.odp)}${c.odpPort ? `:${c.odpPort}` : ''}` : null, byOlt ? c.network?.oltName : null].filter(Boolean).join(' · ');
        return `<tr class="data-row is-clickable ${selected.has(c.id) ? 'is-selected' : ''}" data-id="${c.id}">
            ${data.canBill ? `<td class="td-select"><input type="checkbox" class="row-select-checkbox" ${selected.has(c.id) ? 'checked' : ''} aria-label="Select ${esc(c.name)}"></td>` : ''}
            <td><a class="cell-primary" style="color:inherit" href="${clientHref(c.id)}">${esc(c.name)}</a><div class="text-xs text-muted">${esc(c.code)}${place ? ` · ${esc(place)}` : ''}</div></td>
            <td>${c.address ? esc(c.address) : '<span class="text-tertiary">—</span>'}</td>
            <td>${c.phone ? `<a href="tel:${esc(c.phone.replace(/[^\d+]/g, ''))}">${esc(c.phone)}</a>` : '<span class="text-tertiary">—</span>'}</td>
            <td>${deviceBadge(c.device)}${c.device.since ? `<div class="text-xs text-muted">${esc(deviceSince(c.device))}</div>` : ''}</td>
            <td class="align-right td-num">${rxText(c.device.rxPowerDbm)}</td>
            <td>${c.plan ? `${esc(c.plan.name)}<div class="text-xs text-muted">${esc(money(c.plan.price, data.currency))}</div>` : '<span class="text-tertiary">No plan</span>'}</td>
            <td>${dueHtml(c)}</td>
            <td>${serviceBadge(c.serviceStatus)}</td></tr>`;
    }

    let shown = [];
    function render() {
        const all = data?.customers ?? [];
        $('error').textContent = error;
        $('add').hidden = !data?.canEdit;
        const n = data?.devicesWithoutClient ?? 0;
        $('new').hidden = !n;
        $('new').innerHTML = n ? `<div class="alert alert-info">${icon('info', { size: 18 })}<div class="alert-body"><div class="alert-title">${fmtNumber(n)} device${n === 1 ? ' has' : 's have'} no client yet</div><div class="alert-text">Add a client for each of them at once, with the name the device has now. You can fill in the address and phone later.</div></div><div class="alert-actions"><button type="button" class="btn btn-sm btn-primary" id="cl-from">Add ${fmtNumber(n)} client${n === 1 ? '' : 's'}</button></div></div>` : '';
        const stat = (label, value, cls = '') => `<div class="stat"><span class="stat-label">${label}</span><span class="stat-value ${cls}">${value}</span></div>`;
        const down = all.filter(c => DOWN.includes(c.device.state)).length, weak = all.filter(c => c.device.state === 'weak').length;
        $('stats').innerHTML = stat('Clients', fmtNumber(all.length)) + stat('Online', fmtNumber(all.filter(c => ['online', 'weak'].includes(c.device.state)).length))
            + stat('Not connected', fmtNumber(down), down ? 'text-danger' : '') + stat('Weak signal', fmtNumber(weak), weak ? 'text-warning' : '')
            + (data?.canBill ? stat('Total per month', esc(money(all.filter(c => c.serviceStatus === 'active').reduce((s, c) => s + (c.plan?.price ?? 0), 0), data.currency))) : '');
        $('chips').innerHTML = Object.entries(FILTERS).map(([k, [label, test]]) => `<button type="button" class="chip ${view.show === k ? 'is-active' : ''}" data-show="${k}">${label}<span class="chip-count">${fmtNumber(all.filter(test).length)}</span></button>`).join('');
        renderRows();
    }

    function renderRows() {
        const canPick = !!data?.canBill;
        const rows = filtered();
        const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE));
        view.page = Math.max(0, Math.min(view.page, pages - 1));
        shown = rows.slice(view.page * PER_PAGE, (view.page + 1) * PER_PAGE);
        const cols = canPick ? 9 : 8;
        const totals = view.group ? groupBy(rows, GROUPS[view.group][1]) : null;
        let last = null;
        appView.querySelector('[data-pick]').hidden = !canPick;
        $('rows').innerHTML = shown.length ? shown.map(c => {
            const key = view.group ? GROUPS[view.group][1](c) : null;
            const head = key !== last ? `<tr class="group-row"><td colspan="${cols}">${esc(view.group === 'due' ? key.slice(2) : key)} <span class="text-muted text-sm">${fmtNumber(totals.get(key).length)}</span></td></tr>` : '';
            last = key;
            return head + rowHtml(c);
        }).join('') : `<tr class="empty-state"><td colspan="${cols}">${!data ? emptyState({ iconName: error ? 'alertCircle' : 'clock', title: error ? 'Could not load' : 'Loading…' })
            : emptyState({ iconName: 'users', title: data.customers.length ? 'No client matches' : 'No clients yet', desc: data.customers.length || !data.canEdit ? '' : 'Add your first client, or add one for every device at once.' })}</td></tr>`;
        $('count').textContent = `${fmtNumber(rows.length)} client${rows.length === 1 ? '' : 's'}`;
        $('pageno').textContent = `${view.page + 1} / ${pages}`;
        $('prev').disabled = view.page === 0;
        $('next').disabled = view.page >= pages - 1;
        $('all').hidden = !canPick || !rows.length;
        $('all').textContent = `Select all ${fmtNumber(rows.length)}`;
        const on = shown.filter(c => selected.has(c.id)).length;
        $('page').checked = on > 0 && on === shown.length;
        $('page').indeterminate = on > 0 && on < shown.length;
        $('bulk').style.display = selected.size ? 'flex' : 'none';
        $('bulk-n').textContent = `${fmtNumber(selected.size)} selected`;
    }

    $('reload').onclick = load;
    $('add').onclick = async () => { const id = await openClientForm(null, { canBill: data.canBill }); if (id) window.location.hash = clientHref(id); };
    $('new').onclick = async (e) => {
        const b = e.target.closest('#cl-from');
        if (!b || !await confirmDialog({ title: `Add ${data.devicesWithoutClient} clients?`, message: 'Each device that has no client gets one, with the name and the ODP it has now. Nothing changes on the devices.', confirmLabel: 'Add clients' })) return;
        b.disabled = true;
        try { const r = await api('/api/customers/from-devices', { method: 'POST' }); toast({ title: `${r.created} clients added`, tone: 'success' }); } catch (err) { toast({ title: 'Not added', message: err.message, tone: 'danger' }); }
        load();
    };
    bindSearchInput($('search').parentElement, (v) => { view.q = v.trim(); view.page = 0; renderRows(); });
    $('group').onchange = (e) => { view.group = e.target.value; view.page = 0; localStorage.setItem(VIEW_KEY, view.group); renderRows(); };
    $('chips').onclick = (e) => { const k = e.target.closest('[data-show]')?.dataset.show; if (k) { view.show = k; view.page = 0; render(); } };
    $('prev').onclick = () => { view.page--; renderRows(); };
    $('next').onclick = () => { view.page++; renderRows(); };
    $('all').onclick = () => { filtered().forEach(c => selected.add(c.id)); renderRows(); };
    $('page').onchange = (e) => { shown.forEach(c => e.target.checked ? selected.add(c.id) : selected.delete(c.id)); renderRows(); };
    $('rows').addEventListener('click', (e) => {
        const id = Number(e.target.closest('tr[data-id]')?.dataset.id);
        if (!id) return;
        if (e.target.matches('.row-select-checkbox')) { if (e.target.checked) selected.add(id); else selected.delete(id); renderRows(); }
        else if (!e.target.closest('a, .td-select')) window.location.hash = clientHref(id);
    });
    $('bulk').onclick = async (e) => {
        const act = e.target.closest('[data-bulk]')?.dataset.bulk;
        if (!act) return;
        if (act !== 'clear' && !await changeClients(data.customers.filter(c => selected.has(c.id)), act)) return;
        selected.clear();
        if (act === 'clear') renderRows(); else load();
    };

    const timer = setInterval(() => { if (!document.hidden && !document.querySelector('.modal-overlay')) load(); }, 60000);
    render();
    load();
    return () => { alive = false; clearInterval(timer); };
}
