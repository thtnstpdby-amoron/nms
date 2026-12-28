import { hasAdminPrivileges } from '../utils/roles.js';


import { store } from '../core/store.js';
import { icon, esc, pageHeader } from '../utils/ui.js';
import { createDataTable } from '../components/dataTable.js';
import { createWindow } from '../components/windows.js';

const STATUS_CLASS = {
    SUCCESS: 'success',
    FAILED: 'failed',
    WARNING: 'warning',
    INFO: 'info'
};

const CATEGORY_LABEL = {
    AUTH: 'Authentication',
    USER: 'Users',
    ROUTER: 'Routers',
    NETWORK: 'Network',
    PPPOE: 'PPPoE',
    INTERFACE: 'Interfaces',
    SYSTEM: 'System',
    SECURITY: 'Security',
    DATABASE: 'Database',
    OLT: 'OLT',
    ONU: 'ONU',
    TOPOLOGY: 'Topology',
    FTTH: 'FTTH',
    BILLING: 'Billing',
    JOB: 'Jobs'
};

const ACTION_LABEL = {
    LOGIN: 'User Login',
    LOGOUT: 'User Logout',
    CREATE: 'Created',
    UPDATE: 'Updated',
    DELETE: 'Deleted',
    PPPOE_DISCONNECT: 'PPPoE Disconnected',
    CONNECT_ROUTER: 'Router Connected',
};

function labelCategory(category) {
    return CATEGORY_LABEL[category] ?? category;
}

function labelAction(action) {
    if (!action) return '-';

    if (ACTION_LABEL[action]) {
        return ACTION_LABEL[action];
    }

    return action
        .replace(/_/g, ' ')
        .toLowerCase()
        .replace(/\b\w/g, c => c.toUpperCase());
}

function badge(status) {
    const cls = STATUS_CLASS[status] ?? 'info';

    const tone = { success: 'success', failed: 'danger', warning: 'warning', info: 'info' }[cls] ?? 'neutral';
    return `<span class="badge badge-${tone} badge-sm"><span class="dot"></span>${esc(status ?? '-')}</span>`;
}

function renderValue(value, depth = 0) {
    if (value === null || value === undefined) {
        return `<span class="text-tertiary">null</span>`;
    }
    if (typeof value !== 'object') {
        return `<div class="detail-value" style="padding-left:${depth * 14}px">${esc(String(value))}</div>`;
    }
    if (Array.isArray(value)) {
        return value.map(item => renderValue(item, depth + 1)).join('');
    }
    return Object.entries(value)
        .map(([key, val]) => `
            <div class="detail-node" style="padding-left:${depth * 14}px">
                <div class="detail-key">${esc(key)}</div>
                ${renderValue(val, depth + 1)}
            </div>`)
        .join('');
}

function renderDetailContent(log) {
    let detail = log.detail;

    if (typeof detail === 'string') {
        try {
            detail = JSON.parse(detail);
        } catch {}
    }

    return `
        <div class="activity-detail-content">
            <dl class="kv">
                <dt>Status</dt><dd>${badge(log.status)}</dd>
                <dt>Category</dt><dd>${esc(labelCategory(log.category))}</dd>
                <dt>Action</dt><dd>${esc(labelAction(log.action))}</dd>
                <dt>Time</dt><dd>${esc(new Date(log.created_at).toLocaleString())}</dd>
                <dt>User</dt><dd>${esc(log.actor_username ?? '-')}</dd>
                <dt>Role</dt><dd>${esc(log.actor_role ?? '-')}</dd>
                <dt>IP address</dt><dd class="text-mono">${esc(log.ip_address ?? '-')}</dd>
                <dt>Target</dt><dd>${esc(log.target_type ?? '-')} <span class="text-mono">${esc(log.target_id ?? '')}</span></dd>
            </dl>
            <div class="code-head mt-3"><span>Detail</span></div>
            <div class="detail-tree">
                ${detail && typeof detail === 'object'
                    ? renderValue(detail)
                    : `<pre class="code-block">${esc(detail ?? '-')}</pre>`}
            </div>
        </div>
    `;
}

export function renderActivityLogPage({ appView }) {
    // The server refuses it for other roles as well.
    if (!hasAdminPrivileges(store.currentUser)) {
        window.location.hash = '#/';
        return () => {};
    }

    let currentPage = 1;
    let totalPages = 1;

    let searchTerm = '';
    let categoryFilter = '';
    let searchDebounceTimer = null;

    let openDetail = null;

    function matchesFilters(log) {
        if (categoryFilter && log.category !== categoryFilter) return false;

        if (searchTerm) {
            const haystack = [
                log.actor_username,
                log.action,
                labelAction(log.action),
                log.category,
                labelCategory(log.category),
                log.target_type,
                log.target_id,
                log.status
            ].filter(Boolean).join(' ').toLowerCase();

            if (!haystack.includes(searchTerm.toLowerCase())) return false;
        }

        return true;
    }

    function visibleLogs() {
        return store.activityLogs.filter(matchesFilters);
    }

    appView.innerHTML = `
        <div class="page activity-page">
            ${pageHeader({
                title: 'Activity Log',
                subtitle: 'Audit trail of sign-ins, configuration changes and device actions.',
                backId: 'btn-back',
                backLabel: 'Back to overview',
                actions: `<button id="activity-refresh-btn" type="button" class="btn">${icon('refresh')}Refresh</button>`
            })}

            <section class="card">
                <div class="toolbar">
                    <div class="search-input grow-search">${icon('search')}<input id="activity-search-input" class="input-field" type="search" placeholder="Search user, action, target…" autocomplete="off"></div>
                    <select id="activity-category-select" class="input-field input-auto" aria-label="Category">
                        <option value="">All categories</option>
                        ${Object.keys(CATEGORY_LABEL).map(key =>
                            `<option value="${key}">${CATEGORY_LABEL[key]}</option>`
                        ).join('')}
                    </select>
                </div>
                <div id="activity-error"></div>
                <div class="table-container">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Time</th>
                                <th>User</th>
                                <th>Category</th>
                                <th>Action</th>
                                <th>Status</th>
                            </tr>
                        </thead>
                        <tbody id="activity-log-body"><tr class="loading-row"><td colspan="5"><div class="loading-block"><span class="spinner"></span>Loading activity…</div></td></tr></tbody>
                    </table>
                </div>
                <div class="table-footer activity-pagination">
                    <span class="text-xs text-muted">Click a row for full details</span>
                    <div class="pagination">
                        <button id="activity-prev-btn" type="button" class="btn btn-sm">${icon('chevronLeft', { size: 14 })}Previous</button>
                        <span id="activity-page-label" class="text-xs text-muted"></span>
                        <button id="activity-next-btn" type="button" class="btn btn-sm">Next${icon('chevronRight', { size: 14 })}</button>
                    </div>
                </div>
            </section>
        </div>
    `;

    const pageLabel = appView.querySelector('#activity-page-label');

    function openDetailWindow(log) {
        const { body, close } = createWindow({
            title: 'Activity Details',
            width: 560,
            height: 560,
            resizable: true,
            minWidth: 360,
            minHeight: 320,
            onClose: () => { openDetail = null; },
        });

        body.innerHTML = renderDetailContent(log);
        openDetail = { logId: log.id, body };
    }

    const table = createDataTable({
        tbody: appView.querySelector('#activity-log-body'),
        columns: 5,
        emptyMessage: 'No activity found.',
        getId: (log) => log.id,

        buildRow: () => `
            <td class="td-time"></td>
            <td class="td-user"></td>
            <td class="td-category"></td>
            <td class="td-action"></td>
            <td class="td-status"></td>
        `,

        bindRow: (tr) => {
            tr.classList.add('is-clickable');
            tr.onclick = () => openDetailWindow(tr._logData);
        },

        updateRow: (tr, log) => {
            tr._logData = log;
            tr.querySelector('.td-time').textContent = new Date(log.created_at).toLocaleString();
            tr.querySelector('.td-user').textContent = log.actor_username ?? '-';
            tr.querySelector('.td-category').textContent = labelCategory(log.category);
            tr.querySelector('.td-action').textContent = labelAction(log.action);
            tr.querySelector('.td-status').innerHTML = badge(log.status);
        },
    });

    const PAGE_SIZE = 50;

    async function load(page = 1) {
        try {
            const result = await store.loadActivityLogs({
                page,
                limit: PAGE_SIZE,
                ...(searchTerm ? { search: searchTerm } : {}),
                ...(categoryFilter ? { category: categoryFilter } : {}),
            });
            currentPage = result.page;
            totalPages = result.pages;
            appView.querySelector('#activity-error').innerHTML = '';
            table.render(visibleLogs());
            pageLabel.textContent = `Page ${currentPage} / ${totalPages}`;
            appView.querySelector('#activity-prev-btn').disabled = currentPage <= 1;
            appView.querySelector('#activity-next-btn').disabled = currentPage >= totalPages;
        } catch (err) {
            console.error(err);
            const el = appView.querySelector('#activity-error');
            if (el) el.innerHTML = `<div class="alert alert-danger" style="margin:12px">${icon('alertCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">Could not load activity</div><div class="alert-text">${esc(err.message)}</div></div></div>`;
            if (!store.activityLogs?.length) table.render([]);
        }
    }

    const listener = () => {
        table.render(visibleLogs());
        pageLabel.textContent = `Page ${currentPage} / ${totalPages}`;

        if (openDetail) {
            const updated = store.activityLogs.find(l => l.id === openDetail.logId);
            if (updated) {
                openDetail.body.innerHTML = renderDetailContent(updated);
            }
        }
    };

    store.subscribe(listener);

    appView.querySelector('#btn-back').onclick = () => {
        window.location.hash = '#/';
    };

    appView.querySelector('#activity-refresh-btn').onclick = () => load(currentPage);

    appView.querySelector('#activity-prev-btn').onclick = () => {
        if (currentPage > 1) load(currentPage - 1);
    };

    appView.querySelector('#activity-next-btn').onclick = () => {
        if (currentPage < totalPages) load(currentPage + 1);
    };

    appView.querySelector('#activity-search-input').addEventListener('input', (e) => {
        searchTerm = e.target.value.trim();

        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => load(1), 300);
    });

    appView.querySelector('#activity-category-select').addEventListener('change', (e) => {
        categoryFilter = e.target.value;
        load(1);
    });

    load();

    return () => {
        store.unsubscribe(listener);
    };
}
