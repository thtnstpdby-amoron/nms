// POP areas: they group OLTs, routers and users, and the areas of the map
// (FTTH map and Topology). Who belongs to a POP area sees what is in it.

import { store } from '../core/store.js';
import { icon, esc, pageHeader, confirmDialog, toast } from '../utils/ui.js';
import { openFormWindow } from '../components/windows.js';
import { isSuperAdmin } from '../utils/roles.js';
import { api } from '../utils/api.js';

const many = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function renderAreasPage({ appView }) {
    if (!isSuperAdmin(store.currentUser)) {
        window.location.hash = '#/';
        return;
    }

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'POP areas',
                subtitle: 'A POP area groups OLTs, routers and users, and areas of the map. A user sees only the network of the own POP areas.',
                backId: 'btn-back-dashboard',
                backLabel: 'Back to overview',
                actions: `<button id="btn-add-area" type="button" class="btn btn-primary">${icon('plus')}Add POP area</button>`
            })}
            <div id="areas-error" class="form-error" role="alert"></div>
            <section class="card">
            <div class="table-container">
                <table class="data-table">
                    <thead><tr><th>POP area</th><th>OLTs</th><th>Routers</th><th>Users</th><th>Map areas</th><th class="align-right">Actions</th></tr></thead>
                    <tbody id="areas-table-body"></tbody>
                </table>
            </div>
            </section>
            <section class="card" id="map-areas"></section>
            <section class="card" id="map-mismatches" hidden></section>
        </div>`;

    const $ = (id) => document.getElementById(id);
    const bodyEl = $('areas-table-body');
    let areas = [], map = null, onlyOpen = false;
    const showError = (message = '') => { if ($('areas-error')) $('areas-error').textContent = message; };

    function renderRows() {
        bodyEl.innerHTML = areas.length ? areas.map(a => `
            <tr data-area-id="${a.id}">
                <td>${esc(a.name)}</td>
                <td class="text-small text-muted">${a.oltCount}</td>
                <td class="text-small text-muted">${a.routerCount}</td>
                <td class="text-small text-muted">${a.userCount}</td>
                <td class="text-small text-muted">${a.mapAreaCount}</td>
                <td class="table-actions">
                    <button class="btn btn-muted btn-edit-area">Rename</button>
                    <button class="btn btn-danger btn-delete-area">Delete</button>
                </td>
            </tr>`).join('') : '<tr><td colspan="6"><div class="empty-banner">No POP areas yet. Add one, then choose it for your OLTs, users and map areas.</div></td></tr>';
    }

    function renderMap() {
        const open = map.areas.filter(a => !a.pop), tips = map.areas.filter(a => a.suggested);
        if (!open.length) onlyOpen = false;
        const shown = onlyOpen ? open : map.areas;
        $('map-areas').innerHTML = `
            <div class="card-header"><div class="card-header-title">${icon('layers')}<h3>Areas of the map</h3></div>
                <div class="card-header-actions">
                    ${open.length ? `<label class="text-small"><input type="checkbox" id="map-only-open" ${onlyOpen ? 'checked' : ''}> Only without POP area (${open.length})</label>` : ''}
                    ${tips.length ? `<button type="button" class="btn btn-sm btn-primary" id="map-use-tips">Use ${many(tips.length, 'suggestion')}</button>` : ''}
                </div></div>
            <div class="card-body">
                <p class="text-small text-muted">These are the areas of the FTTH map and the Topology page. ${open.length ? `<strong>${many(open.length, 'area')} without a POP area: only SA(HAL) sees ${open.length === 1 ? 'it' : 'them'}.</strong>` : ''}</p>
                <div class="table-container"><table class="data-table">
                    <thead><tr><th>Map area</th><th>ODPs</th><th>Other objects</th><th>POP area</th></tr></thead>
                    <tbody>${shown.length ? shown.map(a => `<tr>
                        <td>${esc(a.name)}</td><td class="text-small text-muted">${a.odps}</td><td class="text-small text-muted">${a.others}</td>
                        <td>${a.olt ? `${a.pop ? esc(a.pop) : '<span class="text-muted">None</span>'} <span class="text-small text-muted">· follows OLT ${esc(a.olt)}</span>`
                            : `<select class="input-field input-sm" data-map-area="${a.id}" aria-label="POP area of ${esc(a.name)}"><option value="">Not yet</option>${areas.map(p => `<option value="${p.id}"${p.id === a.popAreaId ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>${a.suggested ? ` <span class="text-small text-muted">Its clients are in ${esc(a.suggested)}</span>` : ''}`}</td></tr>`).join('')
                        : '<tr><td colspan="4"><div class="empty-banner">There are no areas on the map yet.</div></td></tr>'}</tbody>
                </table></div>
            </div>`;
        const box = $('map-mismatches');
        box.hidden = !map.mismatchCount;
        box.innerHTML = `
            <div class="card-header"><div class="card-header-title">${icon('alert')}<h3>Connected across two POP areas</h3></div></div>
            <div class="card-body">
                <p class="text-small text-muted">These were connected before. Nothing is changed by itself: choose another ODP or ODC, or another POP area for the map area. New connections like this are refused.</p>
                <div class="table-container"><table class="data-table"><thead><tr><th>What</th><th>POP area</th><th>Connected to</th><th>POP area</th></tr></thead>
                    <tbody>${map.mismatches.map(m => `<tr><td>${esc(m.from)}</td><td>${esc(m.fromPop)}</td><td>${esc(m.to)}</td><td>${esc(m.toPop)}</td></tr>`).join('')}</tbody></table></div>
                ${map.mismatchCount > map.mismatches.length ? `<p class="text-small text-muted mt-2">${map.mismatchCount - map.mismatches.length} more.</p>` : ''}
            </div>`;
    }

    async function load() {
        try {
            const [a, m] = await Promise.all([api('/api/areas/manage'), api('/api/areas/map')]);
            if (!bodyEl.isConnected) return;
            showError();
            areas = a.areas ?? [];
            map = m;
            renderRows();
            renderMap();
        } catch (error) { showError(error.message); }
    }

    async function assign(rows) {
        try {
            await api('/api/areas/map', { method: 'PUT', body: { areas: rows } });
            toast({ title: 'Saved', message: many(rows.length, 'map area'), tone: 'success' });
        } catch (error) { toast({ title: 'Not saved', message: error.message, tone: 'danger' }); }
        load();
    }

    const openAreaForm = (area = null) => openFormWindow({
        title: area ? `Rename POP area: ${area.name}` : 'Add POP area',
        fields: [{ id: 'area-name', label: 'Name', value: area?.name || '' }],
        saveText: area ? 'Save' : 'Create POP area',
        onSave: async (data) => {
            try {
                const body = { name: data['area-name'] };
                if (area) await api(`/api/areas/manage/${area.id}`, { method: 'PATCH', body });
                else await api('/api/areas/manage', { method: 'POST', body });
                await load();
                await store.loadAreas().catch(() => {});
            } catch (error) { showError(error.message); return false; }
        }
    });

    $('btn-back-dashboard').addEventListener('click', () => { window.location.hash = '#/'; });
    $('btn-add-area').addEventListener('click', () => openAreaForm());
    $('map-areas').addEventListener('change', (e) => {
        if (e.target.id === 'map-only-open') { onlyOpen = e.target.checked; renderMap(); }
        else if (e.target.dataset.mapArea) assign([{ id: Number(e.target.dataset.mapArea), popAreaId: Number(e.target.value) || null }]);
    });
    $('map-areas').addEventListener('click', async (e) => {
        if (!e.target.closest('#map-use-tips')) return;
        const byName = new Map(areas.map(a => [a.name, a.id]));
        const rows = map.areas.filter(a => byName.has(a.suggested)).map(a => ({ id: a.id, popAreaId: byName.get(a.suggested), text: `${a.name} → ${a.suggested}` }));
        if (!rows.length) return;
        const list = rows.slice(0, 12).map(r => esc(r.text));
        if (rows.length > list.length) list.push(`and ${rows.length - list.length} more`);
        if (await confirmDialog({ title: `Use ${many(rows.length, 'suggestion')}?`, message: 'The POP area of most clients in the area:', impacts: list, confirmLabel: 'Use them' })) assign(rows.map(({ id, popAreaId }) => ({ id, popAreaId })));
    });
    bodyEl.addEventListener('click', async (event) => {
        const area = areas.find(a => a.id === Number(event.target.closest('tr[data-area-id]')?.dataset.areaId));
        if (!area) return;
        if (event.target.closest('.btn-edit-area')) openAreaForm(area);
        if (!event.target.closest('.btn-delete-area')) return;
        const uses = [[area.oltCount, 'OLT'], [area.routerCount, 'router'], [area.userCount, 'user'], [area.mapAreaCount, 'map area']].filter(([n]) => n).map(([n, one]) => many(n, one));
        if (!await confirmDialog({
            title: 'Delete POP area?', message: `<strong>${esc(area.name)}</strong>`, tone: 'danger', confirmLabel: 'Delete POP area',
            impacts: uses.length ? [`${uses.join(', ')} will have no POP area.`, ...(area.mapAreaCount ? ['Then only SA(HAL) sees these map areas.'] : []), 'Nothing else is deleted.'] : ['Nothing uses it.']
        })) return;
        try {
            await api(`/api/areas/manage/${area.id}`, { method: 'DELETE' });
            await load();
            await store.loadAreas().catch(() => {});
        } catch (error) { showError(error.message); }
    });

    load();
}
