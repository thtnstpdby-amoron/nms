// OLT Devices — inventory table with search, status/area filters and
// per-device actions. Uses the same WS commands as the old OLT cards
// (connect-olt / disconnect-olt / delete-olt / get-olt-credentials / edit-olt).

import { store } from '../core/store.js';
import { runOltDelete } from '../components/oltDelete.js';
import { isSuperAdmin } from '../utils/roles.js';
import { openAddOltWindow, requestEditOlt } from '../components/oltCards.js';
import { openDeviceNotificationsWindow } from '../components/deviceNotifications.js';
import { openPingWindow } from '../components/pingTool.js';
import { showContextMenu } from '../components/contextMenu.js';
import {
    icon, esc, pageHeader, deviceStatusBadge, isDeviceUp, fmtNumber, fmtTicks,
    vendorLabel, emptyState, confirmDialog, toast, searchInputHtml, bindSearchInput
} from '../utils/ui.js';

const VIEW_KEY = 'nms-olt-list-view';

export function renderOltListPage({ appView }) {
    const canEdit = isSuperAdmin(store.currentUser);
    let view = { q: '', status: 'all', area: 'all', sort: 'name', dir: 1 };
    try { view = { ...view, ...JSON.parse(sessionStorage.getItem(VIEW_KEY) || '{}') }; } catch { /* ignore */ }
    const save = () => { try { sessionStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch { /* ignore */ } };

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'OLT Devices',
                subtitle: 'Manage optical line terminals, their connection state and polling.',
                actions: canEdit ? `<button id="btn-add-olt" type="button" class="btn btn-primary">${icon('plus')}Add OLT</button>` : ''
            })}

            <div class="stat-strip" id="olt-stats"></div>

            <section class="card">
                <div class="toolbar">
                    ${searchInputHtml({ id: 'olt-search', placeholder: 'Search by name, IP or POP area…', value: view.q })}
                    <div class="chip-row" id="olt-status-chips" role="group" aria-label="Filter by status"></div>
                    <span class="toolbar-spacer"></span>
                    <select id="olt-area" class="input-field input-sm" aria-label="Filter by POP area"></select>
                    <button id="olt-reset" type="button" class="btn btn-ghost btn-sm" hidden>${icon('x', { size: 14 })}Reset</button>
                </div>
                <div class="table-scroll">
                    <table class="data-table">
                        <thead><tr>
                            <th class="sortable" data-sort="name">OLT Name<span class="sort-ind">▲</span></th>
                            <th class="sortable" data-sort="ip">IP Address<span class="sort-ind">▲</span></th>
                            <th>Model</th>
                            <th class="sortable" data-sort="status">Status<span class="sort-ind">▲</span></th>
                            <th>POP area</th>
                            <th class="align-right sortable" data-sort="total">Total ONU<span class="sort-ind">▲</span></th>
                            <th class="align-right sortable" data-sort="offline">Offline<span class="sort-ind">▲</span></th>
                            <th class="align-right">Weak RX</th>
                            <th>CPU / RAM</th>
                            <th>Uptime</th>
                            <th class="align-right">Actions</th>
                        </tr></thead>
                        <tbody id="olt-rows"></tbody>
                    </table>
                </div>
                <div class="table-footer"><span id="olt-count"></span>
                    <span class="text-tertiary">Model shows the configured vendor profile. Status and counts update live from SNMP polling.</span></div>
            </section>
        </div>`;

    const $ = (id) => document.getElementById(id);
    const root = appView.querySelector('.page');
    bindSearchInput($('olt-search').parentElement, (v) => { view.q = v.trim().toLowerCase(); save(); render(); });

    function statusKey(o) {
        if (o.status === 'connected') return 'online';
        if (o.status === 'degraded') return 'degraded';
        if (o.status === 'connecting' || o.status === 'authenticating') return 'connecting';
        return 'offline';
    }

    function filtered() {
        const olts = store.olts || [];
        return olts.filter(o => {
            if (view.status !== 'all' && statusKey(o) !== view.status) return false;
            if (view.area !== 'all' && (o.area || '') !== view.area) return false;
            if (view.q && ![o.name, o.ip, o.area, vendorLabel(o.vendorProfile)].filter(Boolean).some(f => String(f).toLowerCase().includes(view.q))) return false;
            return true;
        }).sort((a, b) => {
            const val = (o) => ({
                name: String(o.name).toLowerCase(), ip: String(o.ip).split('.').map(n => n.padStart(3, '0')).join('.'),
                status: statusKey(o), total: o.summary?.totalOnus ?? -1, offline: o.summary?.offlineOnus ?? -1
            })[view.sort];
            const x = val(a), y = val(b);
            return (x > y ? 1 : x < y ? -1 : 0) * view.dir;
        });
    }

    function renderStats() {
        const olts = store.olts || [];
        const c = { online: 0, degraded: 0, connecting: 0, offline: 0 };
        olts.forEach(o => c[statusKey(o)]++);
        const onus = olts.reduce((a, o) => a + (o.summary?.totalOnus || 0), 0);
        const html = `
            <div class="stat"><span class="stat-label">Total OLTs</span><span class="stat-value">${fmtNumber(olts.length)}</span></div>
            <div class="stat"><span class="stat-label"><span class="status-dot is-up"></span>Online</span><span class="stat-value">${fmtNumber(c.online)}</span></div>
            <div class="stat"><span class="stat-label"><span class="status-dot is-warn"></span>Degraded / connecting</span><span class="stat-value">${fmtNumber(c.degraded + c.connecting)}</span></div>
            <div class="stat"><span class="stat-label"><span class="status-dot is-down"></span>Offline</span><span class="stat-value ${c.offline ? 'text-danger' : ''}">${fmtNumber(c.offline)}</span></div>
            <div class="stat"><span class="stat-label">Registered ONUs</span><span class="stat-value">${fmtNumber(onus)}</span></div>`;
        if ($('olt-stats')._last !== html) { $('olt-stats')._last = html; $('olt-stats').innerHTML = html; }

        const chips = [['all', 'All', olts.length], ['online', 'Online', c.online], ['degraded', 'Degraded', c.degraded], ['connecting', 'Connecting', c.connecting], ['offline', 'Offline', c.offline]];
        const chipHtml = chips.map(([k, l, n]) => `<button type="button" class="chip ${view.status === k ? 'is-active' : ''}" data-status="${k}">${l}<span class="chip-count">${n}</span></button>`).join('');
        if ($('olt-status-chips')._last !== chipHtml) { $('olt-status-chips')._last = chipHtml; $('olt-status-chips').innerHTML = chipHtml; }

        const areas = [...new Set(olts.map(o => o.area).filter(Boolean))].sort();
        const areaKey = areas.join('|');
        const sel = $('olt-area');
        if (sel._key !== areaKey) {
            sel._key = areaKey;
            sel.innerHTML = `<option value="all">All POP areas</option>` + areas.map(a => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
        }
        sel.value = areas.includes(view.area) ? view.area : 'all';
        sel.hidden = areas.length === 0;
        $('olt-reset').hidden = !(view.q || view.status !== 'all' || view.area !== 'all');
    }

    function rowHtml(o) {
        const s = o.summary;
        const hw = o.hardware || {};
        const href = `#/olt-details?id=${encodeURIComponent(o.id)}`;
        return `
            <tr class="data-row is-clickable" data-id="${esc(o.id)}">
                <td><a href="${href}" class="cell-primary" style="color:inherit">${esc(o.name)}</a>
                    ${o.rebootAlert ? '<span class="badge badge-danger badge-sm" style="margin-left:6px">Reboot detected</span>' : ''}</td>
                <td class="cell-mono">${esc(o.ip)}</td>
                <td>${esc(vendorLabel(o.vendorProfile))}</td>
                <td>${deviceStatusBadge(o.status, { small: true })}</td>
                <td>${o.area ? esc(o.area) : '<span class="text-tertiary">—</span>'}</td>
                <td class="align-right td-num">${s ? fmtNumber(s.totalOnus) : '—'}</td>
                <td class="align-right td-num">${s ? `<span class="${s.offlineOnus ? 'text-danger' : ''}">${fmtNumber(s.offlineOnus)}</span>` : '—'}</td>
                <td class="align-right td-num">${s ? `<span class="${s.weakSignalOnus ? 'text-warning' : ''}">${fmtNumber(s.weakSignalOnus)}</span>` : '—'}</td>
                <td class="td-num">${hw.cpu != null ? `${hw.cpu}%` : '—'} / ${hw.ram != null ? `${hw.ram}%` : '—'}</td>
                <td class="td-num">${fmtTicks(hw.uptime)}</td>
                <td class="align-right">
                    <div class="table-actions">
                        <a class="btn btn-sm" href="${href}">View</a>
                        <button type="button" class="btn btn-sm btn-icon" data-menu="${esc(o.id)}" aria-label="More actions for ${esc(o.name)}">${icon('more')}</button>
                    </div>
                </td>
            </tr>`;
    }

    function render() {
        renderStats();
        const rows = filtered();
        const all = store.olts || [];
        let html;
        if (!all.length) {
            html = `<tr class="empty-state"><td colspan="11">${emptyState({
                iconName: 'olt', title: 'No OLTs yet',
                desc: canEdit ? 'Add an OLT with its management IP, SNMP community and (for ZTE C300) SSH credentials.' : 'No OLTs are assigned to your POP areas.',
                actions: canEdit ? `<button type="button" class="btn btn-primary" data-act="add">${icon('plus')}Add OLT</button>` : ''
            })}</td></tr>`;
        } else if (!rows.length) {
            html = `<tr class="empty-state"><td colspan="11">${emptyState({ iconName: 'search', title: 'No OLTs match your filters', actions: '<button type="button" class="btn btn-sm" data-act="reset">Reset filters</button>' })}</td></tr>`;
        } else {
            html = rows.map(rowHtml).join('');
        }
        const tb = $('olt-rows');
        if (tb._last !== html) { tb._last = html; tb.innerHTML = html; }
        $('olt-count').textContent = all.length ? `Showing ${rows.length} of ${all.length}` : '';
        root.querySelectorAll('th.sortable').forEach(th => {
            const on = th.dataset.sort === view.sort;
            th.classList.toggle('is-sorted', on);
            th.querySelector('.sort-ind').textContent = on && view.dir < 0 ? '▼' : '▲';
            th.setAttribute('aria-sort', on ? (view.dir > 0 ? 'ascending' : 'descending') : 'none');
        });
    }

    async function deleteOlt(o) {
        const ok = await confirmDialog({
            title: `Delete OLT “${o.name}”?`,
            message: 'The OLT is removed from this system. Nothing is changed on the device itself.',
            impacts: ['Monitoring and polling for this OLT stop immediately.', 'Its topology assignments (areas, ODPs) in this system are removed.', 'Configuration history already recorded is kept.', 'If FTTH assets (OTB, ODC or customers) still belong to this OLT, nothing is deleted and you will see the list.'],
            confirmLabel: 'Delete OLT',
            tone: 'danger',
            typeToConfirm: o.name
        });
        if (!ok) return;
        await runOltDelete(o);
    }

    function openMenu(e, o) {
        const up = isDeviceUp(o.status);
        const items = [
            { label: `${icon('eye')} View details`, action: () => { window.location.hash = `#/olt-details?id=${encodeURIComponent(o.id)}`; } },
            { label: `${icon('bell')} Notifications`, action: () => openDeviceNotificationsWindow('olt', o.id, o.name) }
        ];
        if (canEdit) {
            items.push(
                { label: `${icon('edit')} Edit configuration`, action: () => requestEditOlt(o.id) },
                { label: `${icon(up ? 'unplug' : 'plug')} ${up ? 'Disconnect' : 'Connect'}`, action: () => {
                    if (up) store.disconnectOlt(o.id); else store.connectOlt(o.id);
                    toast({ title: up ? 'Disconnect requested' : 'Connection requested', message: o.name });
                } },
                { label: `${icon('activity')} Ping from server`, action: () => openPingWindow({ mode: 'vps', deviceType: 'olt', deviceId: o.id, initialTarget: o.ip }) },
                { label: `${icon('trash')} Delete OLT`, danger: true, action: () => deleteOlt(o) }
            );
        }
        showContextMenu(e, items);
    }

    root.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-status]');
        if (chip) { view.status = chip.dataset.status; save(); render(); return; }
        if (e.target.closest('[data-act="add"]')) { openAddOltWindow(); return; }
        if (e.target.closest('[data-act="reset"]') || e.target.closest('#olt-reset')) {
            view = { ...view, q: '', status: 'all', area: 'all' };
            $('olt-search').value = '';
            $('olt-search').parentElement.classList.remove('has-value');
            save(); render(); return;
        }
        const th = e.target.closest('th.sortable');
        if (th) { view.dir = view.sort === th.dataset.sort ? -view.dir : 1; view.sort = th.dataset.sort; save(); render(); return; }
        const menuBtn = e.target.closest('[data-menu]');
        if (menuBtn) {
            e.stopPropagation();
            const o = (store.olts || []).find(x => x.id === menuBtn.dataset.menu);
            const r = menuBtn.getBoundingClientRect();
            if (o) openMenu({ preventDefault() {}, clientX: r.right - 180, clientY: r.bottom + 4 }, o);
            return;
        }
        const row = e.target.closest('tr[data-id]');
        if (row && !e.target.closest('a, button')) window.location.hash = `#/olt-details?id=${encodeURIComponent(row.dataset.id)}`;
    });
    root.addEventListener('contextmenu', (e) => {
        const row = e.target.closest('tr[data-id]');
        if (!row) return;
        const o = (store.olts || []).find(x => x.id === row.dataset.id);
        if (o) openMenu(e, o);
    });
    $('olt-area').addEventListener('change', (e) => { view.area = e.target.value; save(); render(); });
    $('btn-add-olt')?.addEventListener('click', openAddOltWindow);

    store.init();
    store.loadAreas().catch(() => {});
    store.subscribe(render);
    render();

    return () => store.unsubscribe(render);
}
