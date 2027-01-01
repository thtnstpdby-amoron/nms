// Alerts: everything that went wrong, with filters. The server searches all
// alerts it keeps (GET /api/alerts); a new or a closed one reloads the list.

import { store } from '../core/store.js';
import { api } from '../utils/api.js';
import { alertHref, notificationItemHtml, openAlert, renderMarkAllButton, markAllNotificationsReadWithFeedback } from '../core/shell.js';
import { canAssignJobs } from '../utils/roles.js';
import { openJobForm } from '../components/jobForm.js';
import { clientHref } from '../components/clients.js';
import { labelNotificationCategory } from '../utils/formatters.js';
import { icon, esc, pageHeader, emptyState, fmtNumber, searchInputHtml, bindSearchInput } from '../utils/ui.js';

const CATEGORIES = ['ONU_DELETED', 'ONU_OFFLINE', 'ONU_WEAK_SIGNAL', 'OLT_DISCONNECT', 'ROUTER_DISCONNECT', 'PPPOE_DISCONNECT'];
const STATES = [['open', 'Open'], ['closed', 'Closed'], ['unread', 'Unread'], ['all', 'All']];
const PERIODS = [['', 'Any time'], ['1', 'Last 24 hours'], ['7', 'Last 7 days'], ['30', 'Last 30 days']];
const NONE = { category: '', state: 'open', area: '', device: '', days: '', q: '' };

export function renderNotificationsPage({ appView }) {
    const jobLabel = canAssignJobs(store.currentUser) ? 'New job' : 'Request job';
    let alive = true, filter = { ...NONE }, data = null, error = '', loading = 0, seen = store.alertVersion, timer = null;

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Alerts',
                subtitle: 'Clients without an ONU, connections that were lost, and weak signals.',
                actions: `<button id="ntf-mark-all" type="button" class="btn">${icon('check')}Mark all as read</button>`
            })}
            <section class="card">
                <div class="toolbar">
                    <div class="segmented" id="ntf-state" role="group" aria-label="State">${STATES.map(([v, l]) => `<button type="button" data-state="${v}">${l}</button>`).join('')}</div>
                    ${searchInputHtml({ id: 'ntf-search', placeholder: 'Client, ONU, message…' })}
                    <select id="ntf-area" class="input-field input-sm" aria-label="POP area"></select>
                    <select id="ntf-device" class="input-field input-sm" aria-label="Device"></select>
                    <select id="ntf-days" class="input-field input-sm" aria-label="Period">${PERIODS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
                </div>
                <div class="toolbar"><div class="chip-row" id="ntf-cats" role="group" aria-label="Kind of alert"></div></div>
                <div id="ntf-list"></div>
                <div class="card-footer" id="ntf-foot"></div>
            </section>
        </div>`;

    const root = appView.querySelector('.page');
    const $ = (id) => root.querySelector(`#ntf-${id}`);
    const filtered = () => Object.keys(NONE).some(k => filter[k] !== NONE[k]);
    const set = (el, html) => { if (el._last !== html) { el._last = html; el.innerHTML = html; } };

    function url(more) {
        const p = new URLSearchParams(Object.entries(filter).filter(([, v]) => v));
        // A reload keeps as many as are shown.
        if (more) p.set('before', data.alerts.at(-1).id); else if (data?.alerts.length > 50) p.set('limit', String(Math.min(500, data.alerts.length)));
        return `/api/alerts?${p}`;
    }

    async function load({ more = false } = {}) {
        const mine = ++loading;
        try {
            const got = await api(url(more));
            if (!alive || mine !== loading) return;
            data = more ? { ...got, alerts: [...data.alerts, ...got.alerts] } : got;
            error = '';
        } catch (err) {
            if (!alive || mine !== loading) return;
            error = err.message;
        }
        render();
    }

    function render() {
        renderMarkAllButton($('mark-all'));
        root.querySelectorAll('[data-state]').forEach(b => { b.classList.toggle('is-active', b.dataset.state === filter.state); b.setAttribute('aria-pressed', String(b.dataset.state === filter.state)); });

        const counts = data?.counts ?? {};
        const total = Object.values(counts).reduce((s, n) => s + n, 0);
        set($('cats'), ['', ...CATEGORIES].map(c => `<button type="button" class="chip ${filter.category === c ? 'is-active' : ''}" data-cat="${c}">${c ? esc(labelNotificationCategory(c)) : 'All kinds'}<span class="chip-count">${fmtNumber(c ? counts[c] ?? 0 : total)}</span></button>`).join(''));

        const option = (v, l) => `<option value="${esc(v)}">${esc(l)}</option>`;
        const areas = data?.areas ?? [];
        set($('area'), option('', 'All POP areas') + [...new Set([...areas, filter.area].filter(Boolean))].map(a => option(a, a)).join(''));
        $('area').value = filter.area;
        set($('device'), option('', 'All devices') + (store.olts || []).map(o => option(`olt:${o.id}`, `OLT · ${o.name}`)).join('') + (store.routers || []).map(r => option(`router:${r.id}`, `Router · ${r.name}`)).join(''));
        $('device').value = filter.device;
        $('days').value = filter.days;

        let html;
        if (error && !data) html = emptyState({ iconName: 'alertCircle', title: 'Could not load the alerts', desc: esc(error), actions: '<button type="button" class="btn btn-sm" data-act="retry">Retry</button>' });
        else if (!data) html = '<div class="loading-block"><span class="spinner"></span>Loading…</div>';
        else if (data.alerts.length) html = `${error ? `<p class="text-sm text-danger" style="padding:var(--space-3) var(--space-4)">This list may be old: ${esc(error)}</p>` : ''}<div class="notif-list">${data.alerts.map(n => notificationItemHtml(n) + actionsHtml(n)).join('')}</div>`;
        else html = emptyState({
            iconName: filtered() ? 'filter' : 'checkCircle', title: filtered() ? 'No alerts match these filters' : 'No open alerts',
            desc: filtered() ? '' : 'New alerts arrive here in real time.',
            actions: filtered() ? '<button type="button" class="btn btn-sm" data-act="reset">Reset filters</button>' : ''
        });
        set($('list'), html);
        const n = filter.category ? counts[filter.category] ?? 0 : total;
        set($('foot'), data ? `<span>${fmtNumber(data.alerts.length)} of ${fmtNumber(n)}</span><span>${filtered() && data.alerts.length ? '<button type="button" class="btn btn-ghost btn-sm" data-act="reset">Reset filters</button>' : ''}${data.more ? '<button type="button" class="btn btn-sm" data-act="more">Show more</button>' : ''}</span>` : '');
    }

    const actionsHtml = (n) => n.customer_id ? `<div class="notif-actions"><a class="btn btn-sm" href="${clientHref(n.customer_id)}">${n.customer_name ? esc(n.customer_name) : 'Client'}</a>${n.resolved_at ? '' : `<button type="button" class="btn btn-sm" data-job="${esc(n.id)}">${icon('list', { size: 14 })}${jobLabel}</button>`}</div>` : '';

    const change = (part) => { filter = { ...filter, ...part }; data = data && { ...data, alerts: data.alerts.slice(0, 50) }; render(); load(); };
    const reset = () => { $('search').value = ''; $('search').closest('.search-input').classList.remove('has-value'); change(NONE); };

    root.addEventListener('click', (e) => {
        const on = (sel) => e.target.closest(sel);
        if (on('[data-state]')) return change({ state: on('[data-state]').dataset.state });
        if (on('[data-cat]')) return change({ category: on('[data-cat]').dataset.cat });
        const act = on('[data-act]')?.dataset.act;
        if (act === 'reset') return reset();
        if (act === 'retry') return load();
        if (act === 'more') return load({ more: true });
        const find = (id) => data?.alerts.find(x => String(x.id) === id);
        if (on('[data-job]')) {
            const n = find(on('[data-job]').dataset.job);
            const gone = n?.category === 'ONU_DELETED';
            if (n) openJobForm({ customerId: n.customer_id, type: gone ? 'installation' : 'repair', title: gone ? 'New ONU' : labelNotificationCategory(n.category), description: n.message });
            return;
        }
        const n = on('.notif-item') && find(on('.notif-item').dataset.id);
        if (n) openAlert(n);
    });
    let typing = null;
    bindSearchInput($('search').closest('.search-input'), (v) => { clearTimeout(typing); typing = setTimeout(() => { if (alive && v.trim() !== filter.q) change({ q: v.trim() }); }, 250); });
    for (const k of ['area', 'device', 'days']) $(k).addEventListener('change', (e) => change({ [k]: e.target.value }));
    $('mark-all').addEventListener('click', markAllNotificationsReadWithFeedback);

    // From a push notification: straight to what it is about, once the list is here.
    let wanted = new URLSearchParams(window.location.hash.split('?')[1]).get('open');
    function openWanted() {
        const n = wanted && (store.notifications || []).find(x => String(x.id) === wanted);
        if (!n) return;
        wanted = null;
        if (alertHref(n) === '#/notifications') store.markNotificationRead(n.id); else openAlert(n);
    }
    const changed = () => {
        render();
        openWanted();
        if (seen === store.alertVersion) return;
        seen = store.alertVersion;
        clearTimeout(timer);                            // a whole street can go down at once
        timer = setTimeout(() => load(), 300);
    };

    store.init();
    store.getNotifications();
    store.subscribe(changed);
    render();
    load();
    setTimeout(openWanted);

    return () => { alive = false; wanted = null; clearTimeout(timer); clearTimeout(typing); store.unsubscribe(changed); };
}
