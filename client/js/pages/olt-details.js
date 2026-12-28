import { store } from '../core/store.js';
import { getStatusColor } from '../utils/formatters.js';
import { createDataTable } from '../components/dataTable.js';
import { renderFilterNav } from '../components/filterNav.js';
import { createWindow } from '../components/windows.js';
import { createLocationPicker } from '../components/locationPicker.js';
import { showContextMenu } from '../components/contextMenu.js';
import { openOnuMenu, onuIdentity, WAN_IP_IMPACTS } from '../components/onuActions.js';
import { resultHtml, isApplied } from '../components/changeFlow.js';
import { openOnuDetailModal, closeOnuDetailModal } from '../components/onuDetailModal.js';
import { lockButtonHtml, toggleIsolation, ensureIsolationData, isolationPendingKey } from '../components/onuIsolation.js';
import { canEditTopology, canManagePlans, hasAdminPrivileges } from '../utils/roles.js';
import { openAssignPlan } from '../components/servicePlans.js';
import { oltSsh } from '../utils/oltSsh.js';
import { oltTabsHtml } from '../core/shell.js';
import { isConflict, showConflictNotice } from '../components/conflictNotice.js';
import {
    icon, esc, pageHeader, onuStatusBadge, opticalCell, deviceStatusBadge, vendorLabel, fmtNumber, fmtTicks,
    searchInputHtml, bindSearchInput, bindDropdown, skeletonRows, confirmDialog, openDialog, toast, emptyState, onuStatusMeta
} from '../utils/ui.js';

async function request(url, options = {}) {
    const response = await fetch(url, {
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        const err = new Error(body.error || 'Request failed.');
        err.status = response.status;
        err.body = body;        // { error, code, details?, retryable? } for 409/503 refusals
        throw err;
    }
    return body;
}

function escapeAttr(value) {
    const el = document.createElement('div');
    el.textContent = value ?? '';
    return el.innerHTML;
}

export function renderOltDetailsPage({ appView, routerId: oltId }) {
    if (!oltId) {
        appView.innerHTML = `<h3>Error: No OLT ID provided.</h3>`;
        return () => {};
    }

    const canManage = canEditTopology(store.currentUser);
    const canManagePppoe = hasAdminPrivileges(store.currentUser);
    const isTouchDevice = (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || navigator.maxTouchPoints > 0;

    const VIEW_STATE_KEY = `oltDetailsView:${oltId}`;

    function loadViewState() {
        let saved = {};
        try { saved = JSON.parse(localStorage.getItem(VIEW_STATE_KEY) || '{}'); } catch {  }
        return {
            filterMode: ['pon', 'area'].includes(saved.filterMode) ? saved.filterMode : 'pon',
            activeFilter: ['online', 'offline', 'los', 'weak', 'all'].includes(saved.activeFilter) ? saved.activeFilter : 'all',
            selectedPon: typeof saved.selectedPon === 'string' ? saved.selectedPon : 'all',
            selectedArea: typeof saved.selectedArea === 'string' ? saved.selectedArea : 'all',
            selectedOdp: typeof saved.selectedOdp === 'string' ? saved.selectedOdp : 'all',
            searchTerm: typeof saved.searchTerm === 'string' ? saved.searchTerm : '',
        };
    }

    function saveViewState() {
        try {
            localStorage.setItem(VIEW_STATE_KEY, JSON.stringify({
                filterMode, activeFilter, selectedPon, selectedArea, selectedOdp, searchTerm,
            }));
        } catch {  }
    }

    let { filterMode, activeFilter, selectedPon, selectedArea, selectedOdp, searchTerm } = loadViewState();

    if (!canManage) filterMode = 'area';

    let oltAreas = [];
    let odpsByArea = {};

    async function loadTopologyMeta() {
        try {
            const { areas } = await request(`/api/topology/olts/${oltId}/areas`);
            oltAreas = areas;
            const lists = await Promise.all(
                areas.map(a => request(`/api/topology/areas/${a.id}/odps`))
            );
            odpsByArea = {};
            areas.forEach((a, i) => { odpsByArea[a.id] = lists[i].odps; });
        } catch (err) {
            console.error('Failed to load topology metadata for', oltId, err);
        }
    }

    function buildOdpPickerOptions() {
        const options = [{ value: '', label: 'Unassigned' }];
        oltAreas.forEach(area => {
            (odpsByArea[area.id] || []).forEach(odp => {
                options.push({ value: String(odp.id), label: `${area.name} / ${odp.name}` });
            });
        });
        options.push({ value: '__new_odp__', label: '+ Create new ODP...' });
        return options;
    }

    let assignWin = null;       // closed when the page is left (it holds a map picker)

    function openAssignFlow(onuIndexes) {
        let currentPicker = null;

        const setCurrentPicker = (picker) => {
            if (currentPicker && currentPicker !== picker) currentPicker.destroy();
            currentPicker = picker;
        };

        const win = assignWin = createWindow({
            title: onuIndexes.length > 1 ? `Assign ${onuIndexes.length} ONUs to ODP` : 'Assign ONU to ODP',
            extraClass: 'win-form',
            width: 460,
            onClose: () => currentPicker?.destroy(),
        });

        renderAssignStep(win, onuIndexes, setCurrentPicker);
    }

    function renderAssignStep(win, onuIndexes, setCurrentPicker) {
        setCurrentPicker(null);

        win.el.querySelector('.win-header-title').textContent =
            onuIndexes.length > 1 ? `Assign ${onuIndexes.length} ONUs to ODP` : 'Assign ONU to ODP';

        win.body.innerHTML = `
            <div class="win-form-scroll" style="max-height: 60vh; overflow-y: auto; overflow-x: hidden; padding-right: 8px;">
                <div class="input-group mb-sm w-fill">
                    <label class="text-small text-muted mb-xs" style="display:block;">ODP</label>
                    <select class="input-field w-fill step-odp-select">
                        ${buildOdpPickerOptions().map(o => `<option value="${o.value}">${escapeAttr(o.label)}</option>`).join('')}
                    </select>
                </div>
                <div class="step-error auth-error" role="alert"></div>
            </div>
            <div class="flex-row justify-end mt-sm" style="gap: 12px; width: 100%; padding-top: 12px; border-top: 1px solid var(--border-color); flex-shrink: 0;">
                <button type="button" class="btn btn-muted step-cancel">Cancel</button>
                <button type="button" class="btn btn-primary step-assign">Assign</button>
            </div>
        `;

        const select = win.body.querySelector('.step-odp-select');
        const errorEl = win.body.querySelector('.step-error');

        win.body.querySelector('.step-cancel').addEventListener('click', win.close);

        select.addEventListener('change', () => {
            if (select.value === '__new_odp__') {
                renderNewOdpStep(win, onuIndexes, setCurrentPicker);
            }
        });

        win.body.querySelector('.step-assign').addEventListener('click', () => {
            if (select.value === '__new_odp__') return;
            const odpId = select.value === '' ? null : Number(select.value);
            doAssign(win, onuIndexes, odpId, errorEl);
        });
    }

    async function doAssign(win, onuIndexes, odpId, errorEl) {
        try {
            if (onuIndexes.length === 1) {
                await request(`/api/topology/olts/${oltId}/onus/${encodeURIComponent(onuIndexes[0])}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ odpId }),
                });
            } else {
                await request(`/api/topology/olts/${oltId}/onus/bulk-assign`, {
                    method: 'POST',
                    body: JSON.stringify({ onuIndexes, odpId }),
                });
            }

            clearSelection();
            store.getOltDetail(oltId);
            win.close();
        } catch (err) {
            errorEl.textContent = err.message;
            if (isConflict(err.body)) {
                showConflictNotice(err.body, { onRetry: () => doAssign(win, onuIndexes, odpId, errorEl) });
            }
        }
    }

    function renderNewOdpStep(win, onuIndexes, setCurrentPicker) {
        win.el.querySelector('.win-header-title').textContent = 'Create New ODP';

        const areaOptions = oltAreas.map(a => ({ value: String(a.id), label: a.name }));
        areaOptions.push({ value: '__new_area__', label: '+ Create new Area...' });

        const initialAreaValue = oltAreas.length > 0 ? areaOptions[0].value : '__new_area__';

        win.body.innerHTML = `
            <div class="win-form-scroll" style="max-height: 60vh; overflow-y: auto; overflow-x: hidden; padding-right: 8px;">
                <div class="input-group mb-sm w-fill">
                    <label class="text-small text-muted mb-xs" style="display:block;">Area</label>
                    <select class="input-field w-fill step-area-select">
                        ${areaOptions.map(o => `<option value="${o.value}" ${o.value === initialAreaValue ? 'selected' : ''}>${escapeAttr(o.label)}</option>`).join('')}
                    </select>
                </div>

                <div class="step-new-area-fields flex-col mb-sm" style="gap:8px; display:none; padding:8px; border:1px solid var(--border-color); border-radius:var(--radius-md);">
                    <div class="input-group w-fill">
                        <label class="text-small text-muted mb-xs" style="display:block;">New Area Name</label>
                        <input type="text" class="input-field w-fill step-area-name">
                    </div>
                    <div class="input-group w-fill">
                        <label class="text-small text-muted mb-xs" style="display:block;">New Area Description</label>
                        <input type="text" class="input-field w-fill step-area-description">
                    </div>
                </div>

                <div class="input-group mb-sm w-fill">
                    <label class="text-small text-muted mb-xs" style="display:block;">ODP Name</label>
                    <input type="text" class="input-field w-fill step-odp-name">
                </div>

                <div class="input-group mb-sm w-fill">
                    <label class="text-small text-muted mb-xs" style="display:block;">Description</label>
                    <input type="text" class="input-field w-fill step-odp-description">
                </div>

                <div class="input-group mb-sm w-fill">
                    <label class="text-small text-muted mb-xs" style="display:block;">Location</label>
                    <div class="step-location-picker"></div>
                </div>

                <div class="step-error auth-error" role="alert"></div>
            </div>

            <div class="flex-row justify-content mt-sm" style="width: 100%; padding-top: 12px; border-top: 1px solid var(--border-color); flex-shrink: 0;">
                <button type="button" class="btn btn-muted step-back">&lt; Back</button>
                <div class="flex-row" style="gap:8px;">
                    <button type="button" class="btn btn-muted step-cancel">Cancel</button>
                    <button type="button" class="btn btn-primary step-create">Create &amp; Assign</button>
                </div>
            </div>
        `;

        const areaSelect = win.body.querySelector('.step-area-select');
        const newAreaFields = win.body.querySelector('.step-new-area-fields');
        const areaNameInput = win.body.querySelector('.step-area-name');
        const areaDescInput = win.body.querySelector('.step-area-description');
        const odpNameInput = win.body.querySelector('.step-odp-name');
        const odpDescInput = win.body.querySelector('.step-odp-description');
        const errorEl = win.body.querySelector('.step-error');

        const picker = createLocationPicker({ latitude: null, longitude: null });
        win.body.querySelector('.step-location-picker').appendChild(picker.element);
        setCurrentPicker(picker);

        const syncNewAreaFieldsVisibility = () => {
            newAreaFields.style.display = areaSelect.value === '__new_area__' ? 'flex' : 'none';
        };

        syncNewAreaFieldsVisibility();
        areaSelect.addEventListener('change', syncNewAreaFieldsVisibility);

        win.body.querySelector('.step-back').addEventListener('click', () => renderAssignStep(win, onuIndexes, setCurrentPicker));
        win.body.querySelector('.step-cancel').addEventListener('click', win.close);

        win.body.querySelector('.step-create').addEventListener('click', async () => {
            const creatingNewArea = areaSelect.value === '__new_area__';
            const odpName = odpNameInput.value.trim();

            if (!odpName) {
                errorEl.textContent = 'ODP name is required.';
                return;
            }

            let areaId = areaSelect.value;

            if (creatingNewArea) {
                const areaName = areaNameInput.value.trim();

                if (!areaName) {
                    errorEl.textContent = 'New area name is required.';
                    return;
                }

                try {
                    const { area } = await request(`/api/topology/olts/${oltId}/areas`, {
                        method: 'POST',
                        body: JSON.stringify({
                            name: areaName,
                            description: areaDescInput.value.trim() || null
                        }),
                    });

                    oltAreas = [...oltAreas, area];
                    odpsByArea[area.id] = [];
                    areaId = area.id;
                } catch (err) {
                    errorEl.textContent = err.message;
                    return;
                }
            }

            const { latitude, longitude } = picker.getValue();

            try {
                const { odp } = await request(`/api/topology/areas/${areaId}/odps`, {
                    method: 'POST',
                    body: JSON.stringify({
                        name: odpName,
                        description: odpDescInput.value.trim() || null,
                        latitude,
                        longitude,
                    }),
                });

                odpsByArea[areaId] = [...(odpsByArea[areaId] || []), odp];
                await doAssign(win, onuIndexes, odp.id, errorEl);
            } catch (err) {
                errorEl.textContent = err.message;
            }
        });
    }

    const COLS = [
        { key: 'pon', label: 'PON / ID' }, { key: 'name', label: 'Name' },
        { key: 'status', label: 'Status' }, { key: 'rx', label: 'RX power' },
        { key: 'serial', label: 'Serial number' }, { key: 'area', label: 'Area' }, { key: 'odp', label: 'ODP' },
        { key: 'distance', label: 'Distance' }
    ];
    const COLS_KEY = 'nms-onu-cols';
    let hiddenCols = new Set();
    try { hiddenCols = new Set(JSON.parse(localStorage.getItem(COLS_KEY) || '["distance"]')); } catch { hiddenCols = new Set(['distance']); }

    appView.innerHTML = `
        <div class="page olt-page">
            ${pageHeader({
                title: '<span id="olt-detail-name">Loading…</span>',
                titleExtra: '<span id="olt-detail-badge"></span>',
                backId: 'btn-back',
                backLabel: 'Back to OLT devices',
                meta: `<span class="meta-item text-mono" id="olt-detail-ip"></span><span class="meta-item" id="olt-detail-vendor"></span><span class="meta-item" id="olt-detail-area"></span>`,
                actions: `
                    <button id="btn-refresh-onus" type="button" class="btn">${icon('refresh')}Refresh</button>
                    ${canManagePppoe ? `<button id="btn-save-flash" type="button" class="btn btn-warning-outline" style="display:none;">${icon('save')}Save to Flash<span id="unsaved-badge" class="badge badge-warning badge-sm" style="display:none;">0</span></button>` : ''}`
            })}

            <div id="olt-tabs"></div>
            <span id="olt-detail-status" hidden></span>

            <div id="reboot-alert-banner" class="alert alert-danger" style="display:none;" role="alert">
                ${icon('alert', { size: 18 })}
                <div class="alert-body">
                    <div class="alert-title">Unexpected OLT reboot detected</div>
                    <div class="alert-text" id="reboot-alert-text">Pending changes were lost from RAM.</div>
                </div>
                <div class="alert-actions"><button type="button" class="btn btn-sm btn-danger" id="btn-recover">Review &amp; re-apply</button></div>
            </div>

            <div class="stat-strip">
                <div class="stat"><span class="stat-label">Total ONUs</span><span class="stat-value" id="olt-detail-total">—</span></div>
                <div class="stat"><span class="stat-label"><span class="status-dot is-up"></span>Online</span><span class="stat-value" id="olt-detail-online">—</span></div>
                <div class="stat"><span class="stat-label"><span class="status-dot is-down"></span>Offline</span><span class="stat-value" id="olt-detail-offline">—</span></div>
                <div class="stat"><span class="stat-label"><span class="status-dot is-warn"></span>Weak RX</span><span class="stat-value" id="olt-detail-weak">—</span></div>
                <div class="stat"><span class="stat-label">${icon('cpu', { size: 13 })}CPU</span><span class="stat-value" id="olt-detail-cpu">—</span></div>
                <div class="stat"><span class="stat-label">${icon('memory', { size: 13 })}RAM</span><span class="stat-value" id="olt-detail-ram">—</span></div>
                <div class="stat"><span class="stat-label">${icon('clock', { size: 13 })}Uptime</span><span class="stat-value" id="olt-detail-uptime">—</span></div>
            </div>

            <div id="onu-error-banner" class="alert alert-neutral" style="display:none;" role="status"></div>

            <section class="card onu-card">
                <div class="card-header">
                    <div class="card-header-title">${icon('onu')}<h3>ONUs</h3><span class="card-header-desc" id="onu-count-label"></span></div>
                    <div class="card-header-actions">
                        <div class="segmented" role="group" aria-label="Group by">
                            ${canManage ? `<button id="btn-filter-mode-pon" type="button">${icon('grid')}By PON</button>` : ''}
                            <button id="btn-filter-mode-area" type="button">${icon('mapPin')}By Area</button>
                        </div>
                        <div class="dropdown">
                            <button type="button" class="btn btn-sm" id="btn-cols" aria-expanded="false">${icon('columns')}Columns</button>
                            <div class="dropdown-panel" id="cols-panel" hidden style="min-width:200px;">
                                <div class="menu-label">Visible columns</div>
                                ${COLS.map(c => `<label class="menu-item check-row"><input type="checkbox" data-col="${c.key}" ${hiddenCols.has(c.key) ? '' : 'checked'}> ${c.label}</label>`).join('')}
                            </div>
                        </div>
                    </div>
                </div>

                <div class="toolbar">
                    ${searchInputHtml({ id: 'onu-search', placeholder: 'Search name, serial or MAC…' })}
                    <select id="pon-filter" class="input-field input-sm" aria-label="PON port"><option value="all">All PONs</option></select>
                    <select id="odp-filter" class="input-field input-sm" style="display:none;" aria-label="ODP"><option value="all">All ODPs</option></select>
                    <div id="onu-filter-nav"></div>
                    <span class="toolbar-spacer"></span>
                    ${canManagePppoe ? `<button id="btn-delete-selected" type="button" class="btn btn-sm btn-danger-outline" style="display:none;">${icon('trash')}Delete selected</button>` : ''}
                </div>

                <div class="onu-layout">
                    <div id="onu-area-nav" class="onu-area-nav"></div>
                    <div class="table-scroll onu-table-wrap ${isTouchDevice ? 'no-select' : ''}">
                        <table class="data-table onu-table" id="onu-table">
                            <thead>
                                <tr>
                                    ${canManage ? '<th class="td-select"><input type="checkbox" id="onu-select-all" aria-label="Select all visible"></th>' : ''}
                                    <th class="sortable col-pon" data-sort="pon" data-tip="PON port : ONU ID">PON / ID<span class="sort-ind">▲</span></th>
                                    <th class="sortable col-name" data-sort="name">Name<span class="sort-ind">▲</span></th>
                                    <th class="sortable col-status" data-sort="status">Status<span class="sort-ind">▲</span></th>
                                    <th class="sortable col-rx" data-sort="rx" data-tip="ONU receive optical power reported by the OLT (SNMP)">RX Power<span class="sort-ind">▲</span></th>
                                    <th class="col-serial">Serial</th>
                                    <th class="col-area">Area</th>
                                    <th class="col-odp">ODP</th>
                                    <th class="sortable col-distance" data-sort="distance">Distance<span class="sort-ind">▲</span></th>
                                    <th class="col-actions">Actions</th>
                                </tr>
                            </thead>
                            <tbody id="onu-table-body">${skeletonRows(canManage ? 10 : 9, 8)}</tbody>
                        </table>
                    </div>
                </div>

                <div class="table-footer">
                    <span id="onu-page-info"></span>
                    <div class="pagination">
                        <select id="onu-page-size" class="input-field input-sm" aria-label="Rows per page" style="width:auto;">
                            <option value="50">50 / page</option><option value="100">100 / page</option><option value="250">250 / page</option><option value="0">All</option>
                        </select>
                        <button type="button" class="btn btn-sm btn-icon" id="onu-prev" aria-label="Previous page">${icon('chevronLeft')}</button>
                        <span class="page-info" id="onu-page-label"></span>
                        <button type="button" class="btn btn-sm btn-icon" id="onu-next" aria-label="Next page">${icon('chevronRight')}</button>
                    </div>
                </div>
            </section>

            <div id="onu-bulk-bar" class="bulk-bar" style="display:none;">
                <span id="onu-bulk-count" class="bulk-count"></span>
                <button id="btn-bulk-assign" type="button" class="btn btn-sm">${icon('mapPin')}Assign to ODP…</button>
                ${canManagePlans(store.currentUser) ? `<button id="btn-bulk-plan" type="button" class="btn btn-sm">${icon('tag')}Set plan…</button>` : ''}
                ${canManagePppoe ? `<button id="btn-bulk-remove-wan" type="button" class="btn btn-sm btn-danger-outline">${icon('unplug')}Remove WAN IP</button>` : ''}
                ${canManagePppoe ? `<button id="btn-bulk-delete" type="button" class="btn btn-sm btn-danger-outline">${icon('trash')}Delete</button>` : ''}
                <button id="btn-bulk-clear" type="button" class="btn btn-sm btn-ghost">${icon('x')}Clear</button>
            </div>
        </div>
    `;

    const colsTable = document.getElementById('onu-table');
    const applyCols = () => COLS.forEach(c => colsTable.classList.toggle(`hide-${c.key}`, hiddenCols.has(c.key)));
    applyCols();
    bindDropdown(document.getElementById('btn-cols'), document.getElementById('cols-panel'));
    document.getElementById('cols-panel').addEventListener('change', (e) => {
        const key = e.target.dataset.col;
        if (!key) return;
        if (e.target.checked) hiddenCols.delete(key); else hiddenCols.add(key);
        try { localStorage.setItem(COLS_KEY, JSON.stringify([...hiddenCols])); } catch { /* ignore */ }
        applyCols();
    });

    let sortKey = 'pon';
    let sortDir = 1;
    let pageSize = Number(sessionStorage.getItem('nms-onu-page-size') || 50);
    let pageNo = 1;
    document.getElementById('onu-page-size').value = String(pageSize);

    const errorEl = document.getElementById('onu-error-banner');

    // Inline operation status (tone: info | success | warning | danger | neutral)
    const showError = (message = '', tone) => {
        const t = tone || (/fail|error|could not|cannot|no unsaved/i.test(message) ? 'danger' : /success|saved|recovered/i.test(message) ? 'success' : 'info');
        const ic = { info: 'info', success: 'checkCircle', warning: 'alert', danger: 'alertCircle', neutral: 'info' }[t];
        errorEl.className = `alert alert-${t}`;
        errorEl.innerHTML = message ? `${icon(ic, { size: 18 })}<div class="alert-body"><div class="alert-text" style="color:var(--color-text)">${esc(message)}</div></div><div class="alert-actions"><button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Dismiss" data-dismiss>${icon('x')}</button></div>` : '';
        errorEl.style.display = message ? 'flex' : 'none';
        errorEl.querySelector('[data-dismiss]')?.addEventListener('click', () => { errorEl.style.display = 'none'; });
    };

    const selected = new Set();
    let anchor = null;
    let visibleOrder = [];

    function clearSelection() {
        selected.clear();
        anchor = null;
        renderSelectionUI();
    }

    function toggleSelected(idx) {
        if (selected.has(idx)) selected.delete(idx);
        else selected.add(idx);
        anchor = idx;
    }

    function renderSelectionUI() {
        document.querySelectorAll('#onu-table-body tr[data-row-id]').forEach(tr => {
            const isSelected = selected.has(tr.getAttribute('data-row-id'));
            tr.classList.toggle('is-selected', isSelected);

            const checkbox = tr.querySelector('.row-select-checkbox');
            if (checkbox) checkbox.checked = isSelected;
        });

        const selectAll = document.getElementById('onu-select-all');

        if (selectAll) {
            const visibleSelectedCount = visibleOrder.filter(idx => selected.has(idx)).length;
            selectAll.checked = visibleOrder.length > 0 && visibleSelectedCount === visibleOrder.length;
            selectAll.indeterminate = visibleSelectedCount > 0 && visibleSelectedCount < visibleOrder.length;
        }

        const bar = document.getElementById('onu-bulk-bar');
        const btnDeleteSelected = document.getElementById('btn-delete-selected');

        if (canManage && selected.size > 0) {
            bar.style.display = 'flex';
            document.getElementById('onu-bulk-count').textContent = `${selected.size} selected`;
            
            if (btnDeleteSelected) {
                btnDeleteSelected.style.display = '';
                btnDeleteSelected.textContent = `Delete Selected (${selected.size})`;
            }
        } else {
            bar.style.display = 'none';
            if (btnDeleteSelected) {
                btnDeleteSelected.style.display = 'none';
            }
        }
    }

    // One bulk delete at a time: a second click (or the second delete button)
    // while one runs would send the same removals to the OLT again.
    let bulkDeleteRunning = false;

    // Remove WAN IP (`no wan-ip 1`) for the selected ONUs. Every ONU is
    // previewed on the backend first (show commands only, nothing is
    // configured); ONUs it refuses (no wan-ip 1, flow style, unreadable) are
    // listed and skipped. One typed confirmation, then each ONU is applied
    // with its own preview token, one after the other. A second click while
    // this runs does nothing. No Save to Flash.
    let bulkWanRunning = false;
    const infoDialog = (title, html) => {
        const dlg = openDialog({ title: esc(title), width: 680, body: html, footer: '<button type="button" class="btn" data-role="close">Close</button>' });
        dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close();
    };
    async function handleBulkRemoveWanIp() {
        if (bulkWanRunning || selected.size === 0) return;
        const olt = (store.olts || []).find(o => o.id === oltId);
        if (olt?.vendorProfile !== 'zte300') {
            toast({ title: 'Not available', message: 'Remove WAN IP is only available for ZTE C300 OLTs.', tone: 'danger' });
            return;
        }
        bulkWanRunning = true;
        try {
            const targets = Array.from(selected);
            const previews = [];
            for (let i = 0; i < targets.length; i++) {
                showError(`Reading configuration ${i + 1} of ${targets.length} (show commands only)…`, 'info');
                const onuIndex = targets[i];
                try {
                    const dry = await oltSsh('olt-remove-wan-ip', { oltId, onuIndex, dryRun: true }, { timeoutMs: 90000 });
                    previews.push({ onuIndex, dry });
                } catch (err) {
                    previews.push({ onuIndex, error: err.message });
                }
            }
            showError('');

            const ready = previews.filter(p => p.dry?.ok && p.dry.planToken);
            const refused = previews.filter(p => !(p.dry?.ok && p.dry.planToken));
            const nameOf = (idx) => onuIdentity(oltId, idx).label;
            const reasonOf = (p) => p.error ?? p.dry?.validation?.message ?? p.dry?.preflight?.errors?.join(' ') ?? 'Refused by the server.';
            const refusedHtml = refused.length
                ? `<div class="alert alert-warning">${icon('alert', { size: 18 })}<div class="alert-body"><div class="alert-title">${refused.length} ONU${refused.length === 1 ? '' : 's'} skipped: nothing is sent to ${refused.length === 1 ? 'it' : 'them'}</div>
                    <ul class="alert-list">${refused.map(p => `<li><strong>${esc(nameOf(p.onuIndex))}</strong>: ${esc(reasonOf(p))}</li>`).join('')}</ul></div></div>`
                : '';

            if (!ready.length) {
                infoDialog('Remove WAN IP: nothing to do', refusedHtml);
                return;
            }

            const count = ready.length;
            const readyHtml = ready.map(p => `
                <div class="mb-3">
                    <div class="text-sm"><strong>${esc(nameOf(p.onuIndex))}</strong> · <span class="text-mono">${esc(p.dry.target?.ifName ?? '')}</span></div>
                    <pre class="code-block">${(p.dry.current ?? []).map(c => `! now: ${esc(c)}`).concat((p.dry.preview ?? []).map(c => esc(c))).join('\n')}</pre>
                </div>`).join('');
            const ok = await confirmDialog({
                title: `Remove WAN IP from ${count} ONU${count > 1 ? 's' : ''}?`,
                message: `Sends <span class="text-mono">no wan-ip 1</span> to each ONU below, one after the other. Passwords are masked.`,
                bodyHtml: `${refusedHtml}${readyHtml}`,
                impacts: WAN_IP_IMPACTS,
                width: 680,
                tone: 'danger',
                confirmLabel: `Remove WAN IP (${count})`,
                typeToConfirm: count > 1 ? `REMOVE WAN ${count}` : String(nameOf(ready[0].onuIndex))
            });
            if (!ok) return;

            let done = 0;
            const failed = [];
            for (let i = 0; i < ready.length; i++) {
                const p = ready[i];
                showError(`Removing WAN IP ${i + 1} of ${count}…`, 'info');
                try {
                    const res = await oltSsh('olt-remove-wan-ip', { oltId, onuIndex: p.onuIndex, planToken: p.dry.planToken }, { timeoutMs: 120000 });
                    if (isApplied(res)) done++;
                    else failed.push({ onuIndex: p.onuIndex, res });
                } catch (err) {
                    failed.push({ onuIndex: p.onuIndex, error: err.message });
                }
            }

            clearSelection();
            store.getOltDetail(oltId);
            loadUnsavedChanges();

            if (failed.length) {
                showError(`Remove WAN IP finished: ${done} done, ${failed.length} not applied or unknown. Check Configuration History for details.`, 'danger');
                infoDialog('Remove WAN IP: not all applied',
                    failed.map(f => `<div class="mb-3"><div class="text-sm"><strong>${esc(nameOf(f.onuIndex))}</strong></div>${f.res ? resultHtml(f.res) : `<div class="alert alert-warning"><div class="alert-body"><div class="alert-title">Result unknown</div><div class="alert-text">${esc(f.error)} Check Configuration History before trying again.</div></div></div>`}</div>`).join(''));
            } else {
                showError('');
                toast({ title: `WAN IP removed from ${done} ONU${done === 1 ? '' : 's'}`, message: 'Remember to Save to Flash.', tone: 'success' });
            }
        } finally {
            bulkWanRunning = false;
            showError('');
        }
    }

    async function handleBulkDelete() {
        if (bulkDeleteRunning) return;
        bulkDeleteRunning = true;
        try { await runBulkDelete(); } finally { bulkDeleteRunning = false; }
    }

    async function runBulkDelete() {
        if (selected.size === 0) return;
        const targets = Array.from(selected);
        const count = targets.length;

        const ok = await confirmDialog({
            title: `Delete ${count} ONU${count > 1 ? 's' : ''} from the OLT?`,
            message: 'The selected ONUs are removed from the OLT running configuration.',
            impacts: [
                'Subscribers on these ONUs lose service immediately.',
                'Each removal runs as a recorded configuration job.',
                'Use “Save to Flash” afterwards to make the removal permanent.'
            ],
            confirmLabel: `Delete ${count} ONU${count > 1 ? 's' : ''}`,
            tone: 'danger',
            typeToConfirm: count > 1 ? `DELETE ${count}` : ''
        });
        if (!ok) return;

        showError(`Deleting ${count} ONU${count > 1 ? 's' : ''} from the OLT…`, 'info');
        let successCount = 0;
        let failCount = 0;

        for (const onuIndex of targets) {
            try {
                const res = await oltSsh('olt-remove-onu', { oltId, onuIndex }, { timeoutMs: 120000 });
                if (res.result?.status === 'success' || res.result?.status === 'applied_unsaved') {
                    successCount++;
                    // The server already leaves this ONU out; show that now.
                    store.getOltDetail(oltId);
                } else {
                    failCount++;
                }
            } catch (err) {
                failCount++;
            }
        }

        clearSelection();
        store.getOltDetail(oltId);

        if (failCount > 0) {
            showError(`Removal finished: ${successCount} removed, ${failCount} failed. Check Configuration History for details.`, 'danger');
        } else {
            showError('');
            toast({ title: `${successCount} ONU${successCount === 1 ? '' : 's'} removed`, message: 'Remember to save to flash.', tone: 'success' });
        }
        loadUnsavedChanges();
    }

    function handleRowClick(e, onu) {
        if (e.target.closest('select, button, a, input')) return;

        const idx = onu.index;

        if (e.shiftKey && anchor != null) {
            const from = visibleOrder.indexOf(anchor);
            const to = visibleOrder.indexOf(idx);

            if (from !== -1 && to !== -1) {
                const [lo, hi] = from < to ? [from, to] : [to, from];

                selected.clear();
                visibleOrder.slice(lo, hi + 1).forEach(i => selected.add(i));
            }
        } else if (e.ctrlKey || e.metaKey) {
            toggleSelected(idx);
        } else {
            selected.clear();
            selected.add(idx);
            anchor = idx;
        }

        renderSelectionUI();
    }

    document.getElementById('onu-select-all')?.addEventListener('change', (e) => {
        if (e.target.checked) visibleOrder.forEach(idx => selected.add(idx));
        else visibleOrder.forEach(idx => selected.delete(idx));

        renderSelectionUI();
    });

    const table = createDataTable({
        tbody: document.getElementById('onu-table-body'),
        columns: canManage ? 10 : 9,
        emptyMessage: 'No ONUs to show. Adjust the filters, or wait for the OLT to complete its first poll.',
        getId: (onu) => onu.index,

        buildRow: () => `
            ${canManage ? '<td class="td-select"><input type="checkbox" class="row-select-checkbox"></td>' : ''}
            <td class="td-pon col-pon cell-mono"></td>
            <td class="td-name col-name"><a class="text-truncate cell-primary onu-link"></a></td>
            <td class="td-status col-status"></td>
            <td class="td-rx col-rx"></td>
            <td class="td-serial col-serial cell-mono"></td>
            <td class="td-area col-area"><span class="text-truncate"></span></td>
            <td class="td-odp col-odp"><span class="text-truncate"></span></td>
            <td class="td-distance col-distance td-num"></td>
            <td class="col-actions"><div class="row-actions">
                <span class="lock-slot"></span>
                <a class="icon-btn row-view" data-tip="View detail" aria-label="View detail">${icon('eye', { size: 17 })}</a>
                <button type="button" class="icon-btn row-more" data-tip="More actions" aria-label="More actions" aria-haspopup="menu" aria-expanded="false">${icon('moreH', { size: 17 })}</button>
            </div></td>
        `,

        bindRow: (tr, onu) => {
            tr.style.cursor = 'pointer';

            // Detail opens as a modal over the list (URL, filters, page and
            // scroll stay). Modified clicks keep the link: new tab / window.
            const plainClick = (e) => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;
            const nameLink = tr.querySelector('.onu-link');
            nameLink.href = `#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(onu.index)}`;
            nameLink.addEventListener('click', (e) => {
                if (!plainClick(e)) return;
                e.preventDefault();
                e.stopPropagation();
                openOnuDetailModal(oltId, onu.index, { opener: nameLink });
            });

            // Row menu: same actions as the ONU detail page. Its clicks never
            // reach the row (no selection change, no navigation).
            // Three independent buttons: Lock/Unlock (isolation), Eye (detail), ⋯ (menu).
            // None of their clicks reach the row (no selection, no navigation).
            const actions = tr.querySelector('.row-actions');
            actions.addEventListener('click', (e) => e.stopPropagation());
            actions.addEventListener('dblclick', (e) => e.stopPropagation());
            const viewBtn = tr.querySelector('.row-view');
            viewBtn.href = `#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(onu.index)}`;
            viewBtn.addEventListener('click', (e) => {
                if (!plainClick(e)) return;
                e.preventDefault();
                openOnuDetailModal(oltId, onu.index, { opener: viewBtn });
            });
            const moreBtn = tr.querySelector('.row-more');
            moreBtn.addEventListener('click', () => openOnuMenu(moreBtn, { oltId, onuIndex: onu.index, skip: ['view'] }));
            tr.querySelector('.lock-slot').addEventListener('click', (e) => {
                const b = e.target.closest('.row-lock');
                if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return;
                toggleIsolation(oltId, onu.index);
            });

            tr.addEventListener('click', (e) => {
                if (!canManage) {
                    if (!e.target.closest('a, button, input, select')) openOnuDetailModal(oltId, onu.index, { opener: viewBtn });
                    return;
                }
                handleRowClick(e, onu);
            });

            tr.addEventListener('dblclick', (e) => {
                if (e.target.closest('select, button, a, input')) return;
                openOnuDetailModal(oltId, onu.index, { opener: viewBtn });
            });

            tr.querySelector('.row-select-checkbox')?.addEventListener('change', (e) => {
                if (e.target.checked) selected.add(onu.index);
                else selected.delete(onu.index);

                anchor = onu.index;
                renderSelectionUI();
            });

            tr.addEventListener('contextmenu', (e) => {
                if (!canManage) return;
                if (isTouchDevice) return;

                if (!selected.has(onu.index)) {
                    selected.clear();
                    selected.add(onu.index);
                    anchor = onu.index;
                    renderSelectionUI();
                }

                const targets = Array.from(selected);

                const items = [];
                if (targets.length === 1) {
                    items.push({ label: `${icon('eye')} Open ONU`, action: () => openOnuDetailModal(oltId, targets[0]) });
                }
                items.push({
                    label: `${icon('mapPin')} Assign to ODP${targets.length > 1 ? ` (${targets.length} ONUs)` : ''}`,
                    action: () => openAssignFlow(targets),
                });
                if (canManagePppoe) {
                    items.push({
                        label: `${icon('unplug')} Remove WAN IP${targets.length > 1 ? ` (${targets.length} ONUs)` : ''}`,
                        danger: true,
                        action: () => handleBulkRemoveWanIp(),
                    });
                    items.push({
                        label: `${icon('trash')} Delete ONU${targets.length > 1 ? `s (${targets.length})` : ''}`,
                        danger: true,
                        action: () => handleBulkDelete(),
                    });
                }
                showContextMenu(e, items);
            });
        },

        updateRow: (tr, onu) => {
            const nameEl = tr.querySelector('.td-name .text-truncate');
            const displayName = onu.name || onu.displaySerial || `ONU ${onu.onuId ?? ''}`;
            nameEl.textContent = displayName;
            nameEl.title = displayName;   // full name on hover when truncated

            const areaEl = tr.querySelector('.td-area .text-truncate');
            areaEl.textContent = onu.areaName ?? '-';
            areaEl.title = onu.areaName ?? '';

            const odpEl = tr.querySelector('.td-odp .text-truncate');
            odpEl.textContent = onu.odpName ?? '-';
            odpEl.title = onu.odpName ?? '';

            // One "PON : ID" cell (e.g. 2/5 : 1); display only, the stored values are unchanged.
            tr.querySelector('.td-pon').textContent = `${onu.ponLabel ?? onu.ponId ?? '-'} : ${onu.onuId ?? '-'}`;
            tr.querySelector('.td-serial').textContent = onu.displaySerial ?? '-';

            const setHtml = (sel, html) => { const el = tr.querySelector(sel); if (el._v !== html) { el._v = html; el.innerHTML = html; } };
            setHtml('.td-status', onuStatusBadge(onu.status, { small: true }));
            setHtml('.td-rx', opticalCell(onu.rxPowerDbm, onu.status, { decimals: 1, badge: true }));
            setHtml('.lock-slot', lockButtonHtml(oltId, onu));
            tr.querySelector('.td-distance').textContent = onu.distanceMeters != null ? `${fmtNumber(onu.distanceMeters)} m` : '—';


            tr.classList.toggle('is-selected', selected.has(onu.index));
        },
    });

    if (isTouchDevice && canManage) {
        const tbodyEl = document.getElementById('onu-table-body');
        const LONG_PRESS_MS = 450;
        const MOVE_CANCEL_PX = 10;

        let pressTimer = null;
        let touchOrigin = null;
        let dragging = false;
        let dragTouchedIds = new Set();

        const rowAtPoint = (x, y) =>
            document.elementFromPoint(x, y)?.closest('tr[data-row-id]') || null;

        const resetPress = () => {
            clearTimeout(pressTimer);
            pressTimer = null;
            touchOrigin = null;
        };

        const endDrag = () => {
            resetPress();
            dragging = false;
            dragTouchedIds.clear();
        };

        tbodyEl.addEventListener('touchstart', (e) => {
            if (e.target.closest('select, button, a, input')) return;

            const touch = e.touches[0];
            const row = rowAtPoint(touch.clientX, touch.clientY);

            if (!row) return;

            touchOrigin = {
                x: touch.clientX,
                y: touch.clientY
            };

            pressTimer = setTimeout(() => {
                pressTimer = null;
                dragging = true;
                dragTouchedIds.clear();

                const idx = row.getAttribute('data-row-id');

                selected.add(idx);
                dragTouchedIds.add(idx);
                anchor = idx;

                renderSelectionUI();
                navigator.vibrate?.(10);
            }, LONG_PRESS_MS);
        }, { passive: true });

        tbodyEl.addEventListener('touchmove', (e) => {
            if (!dragging) {
                if (touchOrigin && pressTimer) {
                    const touch = e.touches[0];
                    const dx = Math.abs(touch.clientX - touchOrigin.x);
                    const dy = Math.abs(touch.clientY - touchOrigin.y);

                    if (dx > MOVE_CANCEL_PX || dy > MOVE_CANCEL_PX) resetPress();
                }

                return;
            }

            e.preventDefault();

            const touch = e.touches[0];
            const row = rowAtPoint(touch.clientX, touch.clientY);

            if (!row) return;

            const idx = row.getAttribute('data-row-id');

            if (dragTouchedIds.has(idx)) return;

            dragTouchedIds.add(idx);
            selected.add(idx);
            anchor = idx;

            renderSelectionUI();
        }, { passive: false });

        tbodyEl.addEventListener('touchend', endDrag);
        tbodyEl.addEventListener('touchcancel', endDrag);
    }

    const filterNavEl = document.getElementById('onu-filter-nav');
    const areaNavEl = document.getElementById('onu-area-nav');

    function matchesSearch(onu) {
        if (!searchTerm) return true;

        const haystack = [onu.name, onu.displaySerial, onu.serial, onu.mac]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();

        if (haystack.includes(searchTerm)) return true;

        const queryHex = searchTerm.replace(/[^0-9a-f]/gi, '');

        if (queryHex.length >= 4 && onu.mac) {
            const macHex = String(onu.mac).replace(/[^0-9a-f]/gi, '').toLowerCase();

            if (macHex.includes(queryHex)) return true;
        }

        return false;
    }

    function isWeakSignal(onu) {
        return onu.status === 'online' &&
            onu.rxPowerDbm != null &&
            onu.rxPowerDbm < -27;
    }

    // Status chips. The counters and the table use these same predicates on
    // the same ONU list, so a chip's count always equals its rows (before the
    // PON/area and search filters). Status is the ONU's current phase state
    // from the OLT poll (ZTE: 2 = los, 5 = dying_gasp, 7 = offline ...);
    // lastOfflineReason is history and is not used to decide LOS.
    const statusOf = (o) => String(o.status ?? 'unknown').toLowerCase();
    const STATUS_FILTERS = {
        all: () => true,
        online: (o) => statusOf(o) === 'online',
        offline: (o) => statusOf(o) !== 'online',   // "Not online": LOS, offline, dying gasp, unknown, ...
        los: (o) => statusOf(o) === 'los',
        weak: (o) => isWeakSignal(o)
    };
    const FILTER_EMPTY = {
        online: 'No online ONUs.',
        offline: 'No ONUs that are not online.',
        los: 'No ONUs with LOS status.',
        weak: 'No online ONUs with weak RX power.'
    };

    function filterOnus(onus) {
        let result = onus.filter(STATUS_FILTERS[activeFilter] ?? STATUS_FILTERS.all);

        if (filterMode === 'pon') {
            if (selectedPon !== 'all') {
                result = result.filter(o => String(o.ponId) === selectedPon);
            }
        } else {
            if (selectedArea === 'unassigned') {
                result = result.filter(o => o.odpId == null);
            } else if (selectedArea !== 'all') {
                result = result.filter(o => String(o.areaId) === selectedArea);

                if (selectedOdp === 'unassigned') {
                    result = result.filter(o => o.odpId == null);
                } else if (selectedOdp !== 'all') {
                    result = result.filter(o => String(o.odpId) === selectedOdp);
                }
            }
        }

        return result.filter(matchesSearch);
    }

    let unsavedChangesCount = 0;

    async function loadUnsavedChanges() {
        try {
            const changes = await oltSsh('olt-get-unsaved', { oltId });
            unsavedChangesCount = changes.length || 0;
            
            const badge = document.getElementById('unsaved-badge');
            if (badge) {
                if (unsavedChangesCount > 0) {
                    badge.textContent = unsavedChangesCount;
                    badge.style.display = '';
                } else {
                    badge.style.display = 'none';
                }
            }
            const flashBtn = document.getElementById('btn-save-flash');
            if (flashBtn) {
                flashBtn.setAttribute('data-tip', unsavedChangesCount > 0
                    ? `${unsavedChangesCount} change(s) are only in RAM. Write them to flash so they survive a reboot.`
                    : 'No unsaved changes — running config matches flash.');
            }
            safeRender();
        } catch (err) {
            console.error('Failed to load unsaved changes:', err);
        }
    }

    function render() {
        const olt = (store.olts || []).find(o => o.id === oltId);

        const saveFlashBtn = document.getElementById('btn-save-flash');
        if (saveFlashBtn) {
            saveFlashBtn.style.display = olt?.vendorProfile === 'zte300' ? '' : 'none';
            if (olt?.vendorProfile === 'zte300' && typeof saveFlashBtn.dataset.loaded === 'undefined') {
                saveFlashBtn.dataset.loaded = 'true';
                loadUnsavedChanges();
            }
        }

        if (!olt) {
            if ((store.olts || []).length && !document.getElementById('olt-missing')) {
                document.getElementById('olt-detail-name').textContent = 'OLT not found';
                errorEl.id = 'olt-missing';
                errorEl.className = 'alert alert-warning';
                errorEl.style.display = 'flex';
                errorEl.innerHTML = `${icon('alert', { size: 18 })}<div class="alert-body"><div class="alert-title">This OLT is not available</div><div class="alert-text">It may have been deleted, or it is outside your assigned areas.</div></div><div class="alert-actions"><a class="btn btn-sm" href="#/olts">Back to OLT devices</a></div>`;
            }
            return;
        }

        const summary = olt.summary || {
            onlineOnus: 0,
            offlineOnus: 0,
            weakSignalOnus: 0,
            totalOnus: 0
        };

        // One entry per ONU index (the table keys rows by index), so every
        // counter is computed on exactly the rows the table can show.
        const rawOnus = store.oltDetails[oltId]?.onus || [];
        const allOnus = rawOnus.length ? [...new Map(rawOnus.map(o => [o.index, o])).values()] : rawOnus;

        document.getElementById('olt-detail-name').textContent = olt.name;
        document.getElementById('olt-detail-ip').textContent = olt.ip;
        document.getElementById('olt-detail-vendor').innerHTML = `${icon('olt', { size: 13 })}${esc(vendorLabel(olt.vendorProfile))}`;
        document.getElementById('olt-detail-area').innerHTML = olt.area ? `${icon('mapPin', { size: 13 })}${esc(olt.area)}` : '';
        const badgeHtml = deviceStatusBadge(olt.status);
        const badgeEl = document.getElementById('olt-detail-badge');
        if (badgeEl._v !== badgeHtml) { badgeEl._v = badgeHtml; badgeEl.innerHTML = badgeHtml; }
        const tabsHtml = oltTabsHtml(oltId, 'olt-details');
        const tabsEl = document.getElementById('olt-tabs');
        if (tabsEl._v !== tabsHtml) { tabsEl._v = tabsHtml; tabsEl.innerHTML = tabsHtml; }

        // Cards, chips and table count the same ONU list once it has arrived
        // (same predicates as the server's summarize()). The olt-list summary
        // is only used before that, so a newer or older summary can never
        // show numbers the table does not have.
        const haveDetail = !!store.oltDetails[oltId];
        const countOf = (pred) => allOnus.filter(pred).length;
        const cards = haveDetail
            ? {
                totalOnus: allOnus.length,
                onlineOnus: countOf(STATUS_FILTERS.online),
                offlineOnus: countOf(STATUS_FILTERS.offline),
                weakSignalOnus: countOf(STATUS_FILTERS.weak)
            }
            : { ...summary, offlineOnus: summary.offlineOnus + (summary.unknownOnus ?? 0) };
        const haveCounts = haveDetail || !!olt.summary;
        document.getElementById('olt-detail-total').textContent = haveCounts ? fmtNumber(cards.totalOnus) : '—';
        document.getElementById('olt-detail-online').textContent = haveCounts ? fmtNumber(cards.onlineOnus) : '—';
        const offEl = document.getElementById('olt-detail-offline');
        offEl.textContent = haveCounts ? fmtNumber(cards.offlineOnus) : '—';
        offEl.classList.toggle('text-danger', cards.offlineOnus > 0);
        const weakEl = document.getElementById('olt-detail-weak');
        weakEl.textContent = haveCounts ? fmtNumber(cards.weakSignalOnus) : '—';
        weakEl.classList.toggle('text-warning', cards.weakSignalOnus > 0);

        // Hardware (SNMP)
        const hw = olt.hardware || {};
        document.getElementById('olt-detail-cpu').textContent = hw.cpu != null ? `${hw.cpu}%` : '—';
        document.getElementById('olt-detail-ram').textContent = hw.ram != null ? `${hw.ram}%` : '—';
        document.getElementById('olt-detail-uptime').textContent = fmtTicks(hw.uptime);

        // Reboot Recovery Logic
        const rebootBanner = document.getElementById('reboot-alert-banner');
        if (olt.rebootAlert && unsavedChangesCount > 0) {
            rebootBanner.style.display = 'flex';
            document.getElementById('reboot-alert-text').textContent = `${unsavedChangesCount} pending configuration change(s) were wiped from RAM by the reboot. Review and re-apply them to restore service configuration.`;
        } else {
            rebootBanner.style.display = 'none';
        }

        // A PON / area / ODP choice restored from localStorage that matches
        // no ONU of this OLT any more (PON emptied, area or ODP removed) would
        // hide every row while its dropdown / area list cannot show it: the
        // "Not online 1, table empty" case. Reset such a choice to "all".
        if (haveDetail && allOnus.length) {
            let reset = false;
            if (selectedPon !== 'all' && !allOnus.some(o => o.ponId != null && String(o.ponId) === selectedPon)) {
                selectedPon = 'all';
                reset = true;
            }
            if (selectedArea !== 'all') {
                const areaHasOnus = selectedArea === 'unassigned'
                    ? allOnus.some(o => o.odpId == null)
                    : allOnus.some(o => String(o.areaId) === selectedArea);
                if (!areaHasOnus) {
                    selectedArea = 'all';
                    selectedOdp = 'all';
                    reset = true;
                }
            }
            if (selectedOdp !== 'all' && selectedArea !== 'all' && selectedArea !== 'unassigned') {
                const inArea = allOnus.filter(o => String(o.areaId) === selectedArea);
                const odpHasOnus = selectedOdp === 'unassigned'
                    ? inArea.some(o => o.odpId == null)
                    : inArea.some(o => String(o.odpId) === selectedOdp);
                if (!odpHasOnus) {
                    selectedOdp = 'all';
                    reset = true;
                }
            }
            if (reset) {
                pageNo = 1;
                saveViewState();
            }
        }

        renderFilterNav(filterNavEl, {
            options: [
                { key: 'all', label: 'All', count: haveDetail ? allOnus.length : summary.totalOnus },
                { key: 'online', label: 'Online', count: haveDetail ? countOf(STATUS_FILTERS.online) : summary.onlineOnus },
                { key: 'offline', label: 'Not online', count: haveDetail ? countOf(STATUS_FILTERS.offline) : summary.offlineOnus + (summary.unknownOnus ?? 0) },
                { key: 'los', label: 'LOS', count: haveDetail ? countOf(STATUS_FILTERS.los) : null },
                { key: 'weak', label: 'Weak RX', count: haveDetail ? countOf(STATUS_FILTERS.weak) : summary.weakSignalOnus },
            ],
            activeKey: activeFilter,
            onSelect: (key) => {
                // Clicking the active chip again switches the filter off (back to All).
                activeFilter = key === activeFilter && key !== 'all' ? 'all' : key;
                pageNo = 1;
                saveViewState();
                safeRender();
            },
            layoutClass: 'flex-row',
        });

        document.getElementById('btn-filter-mode-pon')?.classList.toggle('is-active', filterMode === 'pon');
        document.getElementById('btn-filter-mode-area').classList.toggle('is-active', filterMode === 'area');

        const ponFilter = document.getElementById('pon-filter');
        const odpFilter = document.getElementById('odp-filter');

        ponFilter.style.display = filterMode === 'pon' ? '' : 'none';

        odpFilter.style.display =
            filterMode === 'area' &&
            selectedArea !== 'all' &&
            selectedArea !== 'unassigned'
                ? ''
                : 'none';

        areaNavEl.style.display = filterMode === 'area' ? '' : 'none';
        document.querySelector('.onu-layout').classList.toggle('has-nav', filterMode === 'area');

        if (filterMode === 'pon') {
            const availablePons = [
                ...new Set(allOnus.map(o => o.ponId).filter(p => p != null))
            ].sort((a, b) => a - b);

            const ponLabels = new Map(
                allOnus.filter(o => o.ponId != null).map(o => [o.ponId, o.ponLabel ?? o.ponId])
            );

            const ponsKey = availablePons.map(p => `${p}:${ponLabels.get(p)}`).join(',');

            if (ponFilter._lastPonsKey !== ponsKey) {
                ponFilter._lastPonsKey = ponsKey;

                const current = ponFilter.value;

                ponFilter.innerHTML =
                    '<option value="all">All PONs</option>' +
                    availablePons.map(p => `<option value="${p}">PON ${ponLabels.get(p)}</option>`).join('');

                ponFilter.value =
                    availablePons.includes(Number(current))
                        ? current
                        : 'all';
            }

            // The dropdown shows the PON the table is filtered by (it used to
            // start at "All PONs" while a saved PON still filtered the rows).
            if (ponFilter.value !== selectedPon && [...ponFilter.querySelectorAll('option')].some(op => op.value === selectedPon)) {
                ponFilter.value = selectedPon;
            }
        } else {
            const areaCounts = new Map();

            allOnus.forEach(o => {
                const key = o.areaId != null ? String(o.areaId) : 'unassigned';
                const label = o.areaId != null ? (o.areaName ?? key) : 'Unassigned';
                const entry = areaCounts.get(key) || { label, count: 0 };

                entry.count++;
                areaCounts.set(key, entry);
            });

            const areaOptions = [
                { key: 'all', label: 'All Areas', count: allOnus.length },
                ...[...areaCounts.entries()]
                    .sort((a, b) => a[1].label.localeCompare(b[1].label))
                    .map(([key, v]) => ({
                        key,
                        label: v.label,
                        count: v.count
                    })),
            ];

            renderFilterNav(areaNavEl, {
                options: areaOptions,
                activeKey: selectedArea,
                onSelect: (key) => {
                    if (key === selectedArea) return;

                    selectedArea = key;
                    selectedOdp = 'all';
                    saveViewState();
                    safeRender();
                },
                layoutClass: 'flex-resp-rev',
            });

            if (selectedArea !== 'all' && selectedArea !== 'unassigned') {
                const odpCounts = new Map();

                allOnus
                    .filter(o => String(o.areaId) === selectedArea)
                    .forEach(o => {
                        const key = o.odpId != null ? String(o.odpId) : 'unassigned';
                        const label = o.odpId != null ? (o.odpName ?? key) : 'Unassigned';

                        odpCounts.set(key, label);
                    });

                const availableOdps =
                    [...odpCounts.entries()]
                        .sort((a, b) => a[1].localeCompare(b[1]));

                const odpsKey = availableOdps.map(([k]) => k).join(',');

                if (odpFilter._lastOdpsKey !== odpsKey) {
                    odpFilter._lastOdpsKey = odpsKey;

                    const current = odpFilter.value;

                    odpFilter.innerHTML =
                        '<option value="all">All ODPs</option>' +
                        availableOdps
                            .map(([key, label]) => `<option value="${key}">${label}</option>`)
                            .join('');

                    odpFilter.value =
                        availableOdps.some(([key]) => key === current)
                            ? current
                            : 'all';
                }

                if (odpFilter.value !== selectedOdp && [...odpFilter.querySelectorAll('option')].some(op => op.value === selectedOdp)) {
                    odpFilter.value = selectedOdp;
                }
            }
        }

        const visibleOnus = sortOnus(filterOnus(allOnus));
        const total = visibleOnus.length;
        const pages = pageSize ? Math.max(1, Math.ceil(total / pageSize)) : 1;
        if (pageNo > pages) pageNo = pages;
        const pageItems = pageSize ? visibleOnus.slice((pageNo - 1) * pageSize, pageNo * pageSize) : visibleOnus;

        visibleOrder = pageItems.map(o => o.index);

        if (!haveDetail && olt.summary) {
            // keep skeleton rows until the first ONU list arrives
        } else {
            const narrowed = searchTerm || (filterMode === 'pon' ? selectedPon !== 'all' : selectedArea !== 'all');
            // When the status chip has ONUs but search / PON / area hides them
            // all, say how many are hidden instead of only "No ONUs ...".
            const hidden = total === 0 && narrowed ? countOf(STATUS_FILTERS[activeFilter] ?? STATUS_FILTERS.all) : 0;
            const hiddenNote = hidden
                ? ` ${fmtNumber(hidden)} matching ONU${hidden === 1 ? ' is' : 's are'} hidden by the current search / PON / area filter.`
                : '';
            table.render(pageItems, {
                emptyMessage: activeFilter !== 'all'
                    ? `${FILTER_EMPTY[activeFilter]}${narrowed ? ' (with the current search / PON / area filter)' : ''}${hiddenNote}`
                    : (hiddenNote ? `No ONUs match the current search / PON / area filter.${hiddenNote}` : undefined)
            });
            ensureIsolationData(pageItems);
        }
        renderSelectionUI();

        const from = total ? (pageSize ? (pageNo - 1) * pageSize + 1 : 1) : 0;
        const to = pageSize ? Math.min(total, pageNo * pageSize) : total;
        document.getElementById('onu-page-info').textContent = haveDetail
            ? `Showing ${fmtNumber(from)}–${fmtNumber(to)} of ${fmtNumber(total)}${total !== allOnus.length ? ` (filtered from ${fmtNumber(allOnus.length)})` : ''}`
            : (olt.summary ? 'Loading ONU list…' : 'OLT is not connected — no ONU data.');
        document.getElementById('onu-count-label').textContent = haveDetail ? `${fmtNumber(allOnus.length)} registered` : '';
        document.getElementById('onu-page-label').textContent = `${pageNo} / ${pages}`;
        document.getElementById('onu-prev').disabled = pageNo <= 1;
        document.getElementById('onu-next').disabled = pageNo >= pages;
        if (!olt.summary && !haveDetail) table.render([]);

        document.querySelectorAll('#onu-table th.sortable').forEach(th => {
            const on = th.dataset.sort === sortKey;
            th.classList.toggle('is-sorted', on);
            th.querySelector('.sort-ind').textContent = on && sortDir < 0 ? '▼' : '▲';
        });
    }

    const STATUS_ORDER = { los: 0, offline: 1, dying_gasp: 2, auth_failed: 3, syncing: 4, logging: 5, unknown: 6, online: 7 };
    // Position key for the "PON / ID" column: the PON label's numbers (slot,
    // port: "2/10" -> [2, 10]) then the ONU ID, compared numerically part by
    // part, so 2/10 sorts after 2/9 and ID 10 after ID 9. Falls back to ponId.
    const posKey = (o) => {
        const nums = String(o.ponLabel ?? o.ponId ?? '').match(/\d+/g)?.map(Number) ?? [];
        return [...nums, Number(o.onuId ?? 0)];
    };
    const cmpArr = (x, y) => {
        for (let i = 0; i < Math.max(x.length, y.length); i++) {
            const a = x[i] ?? -1, b = y[i] ?? -1;
            if (a !== b) return a < b ? -1 : 1;
        }
        return 0;
    };
    function sortOnus(list) {
        const key = {
            pon: posKey,
            name: (o) => [String(o.name || o.displaySerial || '').toLowerCase()],
            status: (o) => [STATUS_ORDER[o.status] ?? 6, ...posKey(o)],
            rx: (o) => [o.rxPowerDbm == null ? -999 : o.rxPowerDbm],
            distance: (o) => [o.distanceMeters == null ? -1 : o.distanceMeters]
        }[sortKey] || posKey;
        return list.slice().sort((a, b) => cmpArr(key(a), key(b)) * sortDir);
    }

    document.getElementById('btn-back').onclick = () => {
        window.location.hash = '#/olts';
    };

    document.getElementById('btn-refresh-onus').onclick = () => {
        store.getOltDetail(oltId);
        if (canManage) loadTopologyMeta().then(() => safeRender());
        if (document.getElementById('btn-save-flash')?.dataset.loaded) loadUnsavedChanges();
        toast({ title: 'Refreshing ONU data', message: 'Latest SNMP poll results requested.' });
    };

    document.querySelector('#onu-table thead').addEventListener('click', (e) => {
        const th = e.target.closest('th.sortable');
        if (!th) return;
        sortDir = sortKey === th.dataset.sort ? -sortDir : 1;
        sortKey = th.dataset.sort;
        safeRender();
    });
    document.getElementById('onu-page-size').addEventListener('change', (e) => {
        pageSize = Number(e.target.value);
        sessionStorage.setItem('nms-onu-page-size', String(pageSize));
        pageNo = 1;
        safeRender();
    });
    document.getElementById('onu-prev').onclick = () => { pageNo = Math.max(1, pageNo - 1); safeRender(); };
    document.getElementById('onu-next').onclick = () => { pageNo += 1; safeRender(); };

    document.getElementById('onu-search').value = searchTerm;

    bindSearchInput(document.getElementById('onu-search').parentElement, (value) => {
        searchTerm = value.trim().toLowerCase();
        pageNo = 1;
        saveViewState();
        safeRender();
    });

    document.getElementById('pon-filter').addEventListener('change', (e) => {
        selectedPon = e.target.value;
        pageNo = 1;
        saveViewState();
        safeRender();
    });

    document.getElementById('odp-filter').addEventListener('change', (e) => {
        selectedOdp = e.target.value;
        saveViewState();
        safeRender();
    });

    document.getElementById('btn-filter-mode-pon')?.addEventListener('click', () => {
        if (filterMode === 'pon') return;

        filterMode = 'pon';
        saveViewState();
        safeRender();
    });

    document.getElementById('btn-save-flash')?.addEventListener('click', async () => {
        if (unsavedChangesCount === 0) {
            showError('There are no unsaved configurations pending.', 'neutral');
            return;
        }

        const ok = await confirmDialog({
            title: 'Write configuration to flash?',
            message: `${unsavedChangesCount} pending change(s) will be written to the OLT's startup configuration (the "write" command).`,
            impacts: ['Changes will then survive an OLT reboot.', 'Writing can take up to 60 seconds; the OLT stays in service.'],
            confirmLabel: 'Write to flash'
        });
        if (!ok) return;

        showError('Writing to flash memory… This may take up to 60 seconds.', 'info');
        document.getElementById('btn-save-flash').disabled = true;

        try {
            const res = await oltSsh('olt-write-flash', { oltId }, { timeoutMs: 70000 });
            
 if (res.status === 'success') {
                showError('');
                toast({ title: 'Saved to flash', message: 'Running configuration written to the OLT startup config.', tone: 'success' });
                loadUnsavedChanges(); 
            } else {
                showError('Write failed: ' + (res.failure?.error || 'Unknown error'));
            }
        } catch (err) {
            showError('Failed to write to flash: ' + err.message);
        } finally {
            document.getElementById('btn-save-flash').disabled = false;
        }
    });

    document.getElementById('btn-recover')?.addEventListener('click', async () => {
        const ok = await confirmDialog({
            title: 'Re-apply lost configuration?',
            message: `${unsavedChangesCount} change(s) recorded since the last flash write will be applied to the OLT again, in order.`,
            impacts: ['Each step runs as a recorded configuration job.', 'Affected ONUs may briefly re-provision.'],
            confirmLabel: 'Re-apply now',
            tone: 'warning'
        });
        if (!ok) return;

        showError('Re-applying lost configurations… Please wait.', 'info');
        try {
            const res = await oltSsh('olt-recover-unsaved', { oltId }, { timeoutMs: 120000 });
            loadUnsavedChanges();
            if (res.ok) {
                showError('Configurations successfully recovered and applied.');

                const targetOlt = store.olts.find(o => o.id === oltId);
                if (targetOlt) targetOlt.rebootAlert = false;
                safeRender();
            } else {
                // Failed changes stay recorded, so the button can be used again.
                const list = (res.failures || []).map(f => `${f.operation} ${f.targetId ?? ''}: ${f.error}`).join('; ');
                showError(`${res.recovered} of ${res.total} changes re-applied. Failed: ${list}`, 'danger');
            }
        } catch (err) {
            showError('Recovery failed: ' + err.message);
        }
    });

    document.getElementById('btn-filter-mode-area').addEventListener('click', () => {
        if (filterMode === 'area') return;

        filterMode = 'area';
        saveViewState();
        safeRender();
    });

    document.getElementById('btn-bulk-assign').addEventListener('click', () => {
        if (selected.size === 0) return;

        openAssignFlow(Array.from(selected));
    });

    document.getElementById('btn-bulk-plan')?.addEventListener('click', async () => {
        if (selected.size && await openAssignPlan(Array.from(selected, index => ({ oltId, index })))) clearSelection();
    });

    document.getElementById('btn-delete-selected')?.addEventListener('click', handleBulkDelete);
    document.getElementById('btn-bulk-delete')?.addEventListener('click', handleBulkDelete);
    document.getElementById('btn-bulk-remove-wan')?.addEventListener('click', handleBulkRemoveWanIp);
    document.getElementById('btn-bulk-clear').addEventListener('click', clearSelection);

    const safeRender = () => {
        try {
            render();
        } catch (err) {
            console.error('Failed to render OLT details for', oltId, err);
        }
    };

    store.init();

    // Live updates. After every OLT poll the server broadcasts 'olt-list'
    // (counts only, so a LOS -> offline change does not show there). On each
    // new broadcast, re-read this OLT's ONU list: it is the server's cached
    // poll result, not a new poll of the OLT. At most once per 10 s, and only
    // while the tab is visible; the ONU detail view re-reads every 15 s the same way.
    const DETAIL_REFRESH_MIN_MS = 10000;
    let lastOltsRef = store.olts;
    let lastDetailReq = 0;
    let detailTimer = null;
    const requestDetail = () => {
        if (detailTimer) { clearTimeout(detailTimer); detailTimer = null; }
        lastDetailReq = Date.now();
        store.getOltDetail(oltId);
    };
    // An olt-list update inside the 10 s window used to be dropped, so the
    // ONU list could stay one poll (15 s) behind. Now one re-read is
    // scheduled for the end of the window instead (still at most one per 10 s).
    const requestDetailSoon = () => {
        if (document.hidden) return;
        const wait = DETAIL_REFRESH_MIN_MS - (Date.now() - lastDetailReq);
        if (wait <= 0) { requestDetail(); return; }
        if (!detailTimer) {
            detailTimer = setTimeout(() => {
                detailTimer = null;
                if (!document.hidden) requestDetail();
            }, wait);
        }
    };
    // The router list is broadcast every second. Render only when something this
    // page shows has changed (store data is replaced, never edited in place).
    const renderInputs = () => [
        store.olts, store.oltDetails[oltId], store.areas, store.currentUser,
        ...Object.values(store.pppoeList), ...Object.values(store.pppActive),
        (store.routers || []).map(r => `${r.id}:${r.status}`).join(), isolationPendingKey()
    ];
    let lastInputs = [];
    const listener = () => {
        if (store.olts !== lastOltsRef) {
            lastOltsRef = store.olts;
            requestDetailSoon();
        }
        const inputs = renderInputs();
        if (inputs.length === lastInputs.length && inputs.every((v, i) => v === lastInputs[i])) return;
        lastInputs = inputs;
        safeRender();
    };
    const onVisible = () => { if (!document.hidden) requestDetailSoon(); };
    document.addEventListener('visibilitychange', onVisible);

    store.subscribe(listener);
    requestDetail();

    if (canManage) {
        loadTopologyMeta().then(() => safeRender());
    }

    safeRender();

    return () => {
        closeOnuDetailModal();
        assignWin?.close();
        store.unsubscribe(listener);
        document.removeEventListener('visibilitychange', onVisible);
        if (detailTimer) { clearTimeout(detailTimer); detailTimer = null; }
    };
}