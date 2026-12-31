// Notification center.
// "Recent" is the live feed the server keeps for the bell (latest entries,
// pushed over the WebSocket). "Device history" queries the per-device REST
// endpoint (/api/device-notifications), which returns a longer history.

import { store } from '../core/store.js';
import { alertHref, notificationItemHtml, openAlert, renderMarkAllButton, markAllNotificationsReadWithFeedback } from '../core/shell.js';
import { canAssignJobs } from '../utils/roles.js';
import { openJobForm } from '../components/jobForm.js';
import { clientHref } from '../components/clients.js';
import { labelNotificationCategory } from '../utils/formatters.js';
import { icon, esc, pageHeader, emptyState, isDeviceUp } from '../utils/ui.js';

const CATEGORIES = ['ONU_OFFLINE', 'ONU_WEAK_SIGNAL', 'OLT_DISCONNECT', 'ROUTER_DISCONNECT', 'PPPOE_DISCONNECT'];

export function renderNotificationsPage({ appView }) {
    const jobLabel = canAssignJobs(store.currentUser) ? 'New job' : 'Request job';
    let tab = 'recent';
    let category = 'all';
    let state = 'all';           // all | active | resolved | unread
    let device = '';             // "olt:<id>" | "router:<id>"
    let history = null;
    let historyError = null;
    let loadingHistory = false;

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Alerts',
                subtitle: 'Routers, OLTs and client devices that lost their connection, and weak signals.',
                actions: `<button id="ntf-mark-all" type="button" class="btn">${icon('check')}Mark all as read</button>`
            })}

            <nav class="tabs" aria-label="Notification views">
                <a href="javascript:void 0" class="tab is-active" data-tab="recent">${icon('bell', { size: 15 })}Recent<span class="tab-count" id="ntf-count-recent">0</span></a>
                <a href="javascript:void 0" class="tab" data-tab="device">${icon('history', { size: 15 })}Device history</a>
            </nav>

            <section class="card">
                <div class="toolbar">
                    <div class="chip-row" id="ntf-cats" role="group" aria-label="Category"></div>
                    <span class="toolbar-spacer"></span>
                    <select id="ntf-state" class="input-field input-sm" aria-label="Status filter">
                        <option value="all">All states</option>
                        <option value="active">Active</option>
                        <option value="resolved">Resolved</option>
                        <option value="unread">Unread</option>
                    </select>
                    <select id="ntf-device" class="input-field input-sm" aria-label="Device" hidden></select>
                </div>
                <div id="ntf-list"></div>
                <div class="card-footer" id="ntf-foot"></div>
            </section>
        </div>`;

    const root = appView.querySelector('.page');
    const $ = (id) => document.getElementById(id);

    function deviceOptions() {
        const olts = (store.olts || []).map(o => ({ v: `olt:${o.id}`, l: `OLT · ${o.name}`, up: isDeviceUp(o.status) }));
        const routers = (store.routers || []).map(r => ({ v: `router:${r.id}`, l: `Router · ${r.name}`, up: isDeviceUp(r.status) }));
        return [...olts, ...routers];
    }

    async function loadHistory() {
        if (!device) { history = null; render(); return; }
        const [type, ...rest] = device.split(':');
        const id = rest.join(':');
        loadingHistory = true;
        historyError = null;
        render();
        try {
            history = await store.loadDeviceNotifications(type, id);
        } catch (err) {
            historyError = err.message;
            history = null;
        } finally {
            loadingHistory = false;
            render();
        }
    }

    function applyFilters(items) {
        return items.filter(n => {
            if (category !== 'all' && n.category !== category) return false;
            if (state === 'active' && n.resolved_at) return false;
            if (state === 'resolved' && !n.resolved_at) return false;
            if (state === 'unread' && n.read) return false;
            return true;
        });
    }

    function render() {
        const recent = store.notifications || [];
        $('ntf-count-recent').textContent = String(recent.length);
        root.querySelectorAll('[data-tab]').forEach(t => t.classList.toggle('is-active', t.dataset.tab === tab));
        renderMarkAllButton($('ntf-mark-all'));

        const source = tab === 'recent' ? recent : (history || []);
        const counts = { all: source.length };
        CATEGORIES.forEach(c => { counts[c] = source.filter(n => n.category === c).length; });
        const cats = ['all', ...CATEGORIES];
        const chipHtml = cats.map(c => `<button type="button" class="chip ${category === c ? 'is-active' : ''}" data-cat="${c}">${c === 'all' ? 'All' : esc(labelNotificationCategory(c))}<span class="chip-count">${counts[c] ?? 0}</span></button>`).join('');
        if ($('ntf-cats')._last !== chipHtml) { $('ntf-cats')._last = chipHtml; $('ntf-cats').innerHTML = chipHtml; }

        const sel = $('ntf-device');
        sel.hidden = tab !== 'device';
        const opts = deviceOptions();
        const key = opts.map(o => o.v + o.l).join('|');
        if (sel._key !== key) {
            sel._key = key;
            sel.innerHTML = `<option value="">Select a device…</option>` + opts.map(o => `<option value="${esc(o.v)}">${esc(o.l)}</option>`).join('');
            sel.value = device;
        }

        let html;
        if (tab === 'device' && !device) {
            html = emptyState({ iconName: 'server', title: 'Choose a device', desc: 'Pick an OLT or router to see its notification history (up to 50 most recent).' });
        } else if (tab === 'device' && loadingHistory) {
            html = `<div class="loading-block"><span class="spinner"></span>Loading history…</div>`;
        } else if (tab === 'device' && historyError) {
            html = emptyState({ iconName: 'alertCircle', title: 'Could not load history', desc: esc(historyError), actions: '<button type="button" class="btn btn-sm" data-act="retry">Retry</button>' });
        } else {
            const items = applyFilters(source);
            html = items.length
                ? `<div class="notif-list">${items.map(n => notificationItemHtml(n) + (n.customer_id && tab === 'recent' ? `<div class="notif-actions"><a class="btn btn-sm" href="${clientHref(n.customer_id)}">Client</a>${n.resolved_at ? '' : `<button type="button" class="btn btn-sm" data-job="${esc(n.id)}">${icon('list', { size: 14 })}${jobLabel}</button>`}</div>` : '')).join('')}</div>`
                : emptyState({
                    iconName: source.length ? 'filter' : 'checkCircle',
                    title: source.length ? 'No alerts match these filters' : 'No alerts',
                    desc: source.length ? '' : (tab === 'recent' ? 'You\'re all caught up. New alerts arrive here in real time.' : 'This device has no recorded notifications.'),
                    actions: source.length ? '<button type="button" class="btn btn-sm" data-act="reset">Reset filters</button>' : ''
                });
        }
        const list = $('ntf-list');
        if (list._last !== html) { list._last = html; list.innerHTML = html; }
        $('ntf-foot').innerHTML = tab === 'recent'
            ? `<span>${store.unreadCount || 0} unread · showing the most recent alerts kept by the server</span><span class="text-tertiary">Click an alert to open the client or the device</span>`
            : `<span>${history ? `${history.length} entries` : ''}</span>`;
    }

    root.addEventListener('click', (e) => {
        const t = e.target.closest('[data-tab]');
        if (t) { e.preventDefault(); tab = t.dataset.tab; category = 'all'; render(); return; }
        const c = e.target.closest('[data-cat]');
        if (c) { category = c.dataset.cat; render(); return; }
        if (e.target.closest('[data-act="reset"]')) { category = 'all'; state = 'all'; $('ntf-state').value = 'all'; render(); return; }
        if (e.target.closest('[data-act="retry"]')) { loadHistory(); return; }
        const wanted = e.target.closest('[data-job]')?.dataset.job;
        if (wanted) {
            const n = store.notifications.find(x => String(x.id) === wanted);
            if (n) openJobForm({ customerId: n.customer_id, title: labelNotificationCategory(n.category), description: n.message });
            return;
        }
        const item = e.target.closest('.notif-item');
        const n = item && (tab === 'recent' ? store.notifications : history)?.find(x => String(x.id) === item.dataset.id);
        if (n) openAlert(n);
    });
    $('ntf-state').addEventListener('change', (e) => { state = e.target.value; render(); });
    $('ntf-device').addEventListener('change', (e) => { device = e.target.value; loadHistory(); });
    $('ntf-mark-all').addEventListener('click', async () => {
        const r = await markAllNotificationsReadWithFeedback();
        // Device history rows come from REST; re-read them so their dots match the database.
        if (r && r.updated > 0 && tab === 'device' && device) loadHistory();
    });

    // From a push notification: straight to what it is about, once the list is here.
    let wanted = new URLSearchParams(window.location.hash.split('?')[1]).get('open');
    function openWanted() {
        const n = wanted && (store.notifications || []).find(x => String(x.id) === wanted);
        if (!n) return;
        wanted = null;
        if (alertHref(n) === '#/notifications') store.markNotificationRead(n.id); else openAlert(n);
    }
    const changed = () => { render(); openWanted(); };

    store.init();
    store.getNotifications();
    store.subscribe(changed);
    render();
    setTimeout(openWanted);

    return () => { wanted = null; store.unsubscribe(changed); };
}
