// Discovery: unconfigured ONUs reported by the OLT (`show gpon onu uncfg`,
// via olt-get-uncfg). Selecting one opens the registration workflow with
// slot / PON / serial pre-filled. Read-only page: nothing is changed here.

import { store } from '../core/store.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { createDataTable } from '../components/dataTable.js';
import { oltSsh } from '../utils/oltSsh.js';
import { oltTabsHtml, oltContextLine } from '../core/shell.js';
import { icon, esc, pageHeader, emptyState, searchInputHtml, bindSearchInput, fmtTime } from '../utils/ui.js';

const AUTO_REFRESH_MS = 30000;

export function renderOnuDiscoveryPage({ appView, routerId: oltId }) {
    if (!oltId || !hasAdminPrivileges(store.currentUser)) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'Discovery' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available', desc: 'Discovery requires administrator privileges.' })}</div></div>`;
        return () => {};
    }

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: '<span id="discovery-title">Discovery</span>',
                subtitle: 'Unconfigured ONUs the OLT can see on its PON ports. Select one to register it.',
                backId: 'btn-back',
                backLabel: 'Back to OLT',
                meta: `<span id="discovery-ctx">${oltContextLine(oltId)}</span>`,
                actions: `<button id="btn-refresh" type="button" class="btn">${icon('refresh')}Refresh</button>`
            })}
            ${oltTabsHtml(oltId, 'discovery')}

            <div id="discovery-error"></div>

            <section class="card">
                <div class="toolbar">
                    ${searchInputHtml({ id: 'discovery-search', placeholder: 'Search serial or PON…' })}
                    <span class="toolbar-spacer"></span>
                    <span class="text-xs text-muted flex-row gap-2" id="discovery-status"></span>
                </div>
                <div class="table-container">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th style="width:120px">PON</th>
                                <th>Serial number</th>
                                <th>State</th>
                                <th class="col-actions"></th>
                            </tr>
                        </thead>
                        <tbody id="discovery-rows">${`<tr class="loading-row"><td colspan="4"><div class="loading-block"><span class="spinner"></span>Asking the OLT for unconfigured ONUs…</div></td></tr>`}</tbody>
                    </table>
                </div>
                <div class="card-footer text-xs text-muted">
                    <span id="discovery-count"></span>
                    <span>Refreshes automatically every ${AUTO_REFRESH_MS / 1000} s</span>
                </div>
            </section>
        </div>
    `;

    const $ = (id) => document.getElementById(id);
    let alive = true;
    let loading = false;
    let all = [];
    let query = '';

    const registerHash = (onu) => {
        const q = new URLSearchParams({ slot: onu.slot, pon: onu.pon, serial: onu.serial });
        return `#/olt/${encodeURIComponent(oltId)}/register?${q}`;
    };

    const table = createDataTable({
        tbody: $('discovery-rows'),
        columns: 4,
        emptyMessage: 'No unconfigured ONUs found.',
        getId: (onu) => `${onu.slot}/${onu.pon}/${onu.serial}`,

        buildRow: () => `
            <td class="td-pon text-mono"></td>
            <td class="td-serial text-mono"></td>
            <td class="td-state"></td>
            <td class="col-actions"><a class="btn btn-primary btn-sm td-register">${icon('plusCircle', { size: 14 })}Register</a></td>
        `,

        bindRow: (tr) => {
            tr.classList.add('is-clickable');
            tr.onclick = (e) => {
                if (e.target.closest('a')) return;
                window.location.hash = registerHash(tr._onu);
            };
        },

        updateRow: (tr, onu) => {
            tr._onu = onu;
            tr.querySelector('.td-pon').textContent = `${onu.slot}/${onu.pon}`;
            tr.querySelector('.td-serial').textContent = onu.serial;
            tr.querySelector('.td-state').innerHTML = onu.state ? `<span class="badge badge-info badge-sm">${esc(onu.state)}</span>` : '<span class="text-tertiary">—</span>';
            tr.querySelector('.td-register').href = registerHash(onu);
        }
    });

    function showError(message, tone = 'danger', title = 'Could not read unconfigured ONUs') {
        $('discovery-error').innerHTML = message
            ? `<div class="alert alert-${tone}">${icon('alertCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">${esc(title)}</div><div class="alert-text">${esc(message)}</div></div></div>`
            : '';
    }

    function setTitle() {
        const ctx = $('discovery-ctx');
        const html = oltContextLine(oltId);
        if (ctx && ctx._v !== html) { ctx._v = html; ctx.innerHTML = html; }
    }

    function renderRows() {
        const q = query.trim().toLowerCase();
        const rows = q ? all.filter(o => `${o.slot}/${o.pon} ${o.serial} ${o.state ?? ''}`.toLowerCase().includes(q)) : all;
        table.render(rows);
        $('discovery-count').textContent = all.length
            ? `${rows.length === all.length ? all.length : `${rows.length} of ${all.length}`} unconfigured ONU${all.length === 1 ? '' : 's'}`
            : 'No unconfigured ONUs';
    }

    async function load() {
        if (loading || !alive) return;
        loading = true;
        $('discovery-status').innerHTML = '<span class="spinner"></span>Checking…';

        try {
            const data = await oltSsh('olt-get-uncfg', { oltId });
            if (!alive) return;
            showError('');
            all = data.onus || [];
            renderRows();
            $('discovery-status').textContent = `Updated ${fmtTime(Date.now())}`;

            if (data.raw) {
                showError('The OLT answered, but the list could not be parsed. Raw output: ' + data.raw.slice(0, 300), 'warning', 'Unexpected OLT output');
            }
        } catch (err) {
            if (!alive) return;
            showError(err.message);
            $('discovery-status').textContent = '';
            if (!all.length) table.render([]);
        } finally {
            loading = false;
        }
    }

    bindSearchInput($('discovery-search').closest('.search-input'), (v) => { query = v; renderRows(); });
    $('btn-back').onclick = () => {
        window.location.hash = `#/olt-details?id=${encodeURIComponent(oltId)}`;
    };
    $('btn-refresh').onclick = load;

    store.init();
    setTitle();
    const listener = () => setTitle();
    store.subscribe(listener);

    load();
    const timer = setInterval(load, AUTO_REFRESH_MS);

    return () => {
        alive = false;
        clearInterval(timer);
        store.unsubscribe(listener);
    };
}
