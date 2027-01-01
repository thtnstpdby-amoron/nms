// Global application shell: sidebar navigation, top header (breadcrumbs,
// search, connection indicator, notification center, theme, account menu)
// and the Ctrl/Cmd+K command palette.
//
// The shell is mounted once. Pages keep rendering into #app-view exactly as
// before; the router calls updateShell() after every route change so the
// active item, OLT/router context and breadcrumbs stay in sync.

import { store } from './store.js';
import { logout } from './auth.js';
import { getThemePreference, setThemePreference } from './theme.js';
import { playNotificationSound } from './sound.js';
import { isSuperAdmin, canEditTopology, hasOltAccess, hasRouterAccess, canSeeAlerts, canSeeCustomers, canManagePlans, canSeeJobs, roleLabel } from '../utils/roles.js';
import { clientHref, loadClients } from '../components/clients.js';
import { labelNotificationCategory, formatDowntime } from '../utils/formatters.js';
import {
    icon, esc, BRAND_MARK, bindDropdown, toast, installTooltips,
    deviceStatusMeta, onuStatusMeta, fmtRelative, vendorLabel
} from '../utils/ui.js';

const ACTIVE_OLT_KEY = 'nms-active-olt';
const ACTIVE_ROUTER_KEY = 'nms-active-router';
const COLLAPSE_KEY = 'nms-sidebar-collapsed';
// Open/closed sidebar sections, e.g. {"olt":true,"system":false}. Sections
// without a saved value start closed; the section of the page being viewed is
// opened (and saved) on every route change.
const GROUPS_KEY = 'nms-sidebar-groups';

let shellEl = null;
let current = { path: '#/', params: new URLSearchParams(), oltId: null, routerId: null, onuIndex: null };

/* --------------------------------------------------------------- roles */
const user = () => store.currentUser;
const isAdmin = () => isSuperAdmin(user());
const noRouters = () => !hasRouterAccess(user());

/* ------------------------------------------------------- route parsing */
export function parseRoute(hash = window.location.hash || '#/') {
    const [path, qs] = hash.split('?');
    const params = new URLSearchParams(qs);
    let m;
    const out = { path, params, oltId: null, routerId: null, onuIndex: null, page: 'dashboard' };

    if ((m = path.match(/^#\/olt\/([^/]+)\/onu\/([^/]+)\/config$/))) {
        Object.assign(out, { page: 'onu-config', oltId: decodeURIComponent(m[1]), onuIndex: decodeURIComponent(m[2]) });
    } else if ((m = path.match(/^#\/olt\/([^/]+)\/onu\/([^/]+)$/))) {
        Object.assign(out, { page: 'onu-details', oltId: decodeURIComponent(m[1]), onuIndex: decodeURIComponent(m[2]) });
    } else if ((m = path.match(/^#\/olt\/([^/]+)\/register-advanced$/))) {
        Object.assign(out, { page: 'register', oltId: decodeURIComponent(m[1]) });
    } else if ((m = path.match(/^#\/olt\/([^/]+)\/(discovery|register|config-log|pon-parameters|pon-grid|topology|map)$/))) {
        Object.assign(out, { page: m[2], oltId: decodeURIComponent(m[1]) });
    } else if (path === '#/olt-details') {
        Object.assign(out, { page: 'olt-details', oltId: params.get('id') });
    } else if (['#/router-details', '#/pppoe', '#/ip-addresses'].includes(path)) {
        Object.assign(out, { page: path.slice(2), routerId: params.get('id') });
    } else if (path.startsWith('#/') && path.length > 2) {
        out.page = path.slice(2);
    }
    return out;
}

/* ------------------------------------------------------- nav model */
function oltHref(id, sub) {
    const e = encodeURIComponent(id);
    return sub === 'details' ? `#/olt-details?id=${e}` : `#/olt/${e}/${sub}`;
}

// Per-OLT modules, shared by the sidebar and the OLT tab bar.
export function oltModules(oltId) {
    const olt = (store.olts || []).find(o => o.id === oltId);
    const zte = olt?.vendorProfile === 'zte300';
    const admin = isAdmin();
    return [
        { key: 'olt-details', sub: 'details', label: 'ONU Management', short: 'ONUs', icon: 'onu', show: true },
        { key: 'pon-grid', sub: 'pon-grid', label: 'PON Monitoring', short: 'PON Monitoring', icon: 'grid', show: admin },
        { key: 'discovery', sub: 'discovery', label: 'ONU Discovery', short: 'Discovery', icon: 'radar', show: admin && zte },
        { key: 'register', sub: 'register', label: 'ONU Registration', short: 'Register', icon: 'plusCircle', show: admin && zte },
        { key: 'topology', sub: 'topology', label: 'Topology', short: 'Topology', icon: 'topology', show: canEditTopology(user()) },
        { key: 'map', sub: 'map', label: 'FTTH Map', short: 'Map', icon: 'mapPin', show: true },
        { key: 'pon-parameters', sub: 'pon-parameters', label: 'PON Profiles', short: 'Profiles', icon: 'sliders', show: admin && zte },
        { key: 'config-log', sub: 'config-log', label: 'Configuration History', short: 'Config History', icon: 'history', show: admin && zte }
    ].filter(m => m.show).map(m => ({ ...m, href: oltHref(oltId, m.sub) }));
}

function routerModules(routerId) {
    const e = encodeURIComponent(routerId);
    return [
        { key: 'router-details', label: 'Interfaces', icon: 'activity', href: `#/router-details?id=${e}` },
        { key: 'pppoe', label: 'PPPoE', icon: 'key', href: `#/pppoe?id=${e}` },
        { key: 'ip-addresses', label: 'IP Addresses', icon: 'globe', href: `#/ip-addresses?id=${e}` }
    ];
}

export function activeOltId() {
    if (current.oltId) return current.oltId;
    const saved = localStorage.getItem(ACTIVE_OLT_KEY);
    const olts = store.olts || [];
    if (saved && olts.some(o => o.id === saved)) return saved;
    return olts.length === 1 ? olts[0].id : null;
}

function activeRouterId() {
    if (current.routerId) return current.routerId;
    const saved = localStorage.getItem(ACTIVE_ROUTER_KEY);
    const routers = store.routers || [];
    if (saved && routers.some(r => r.id === saved)) return saved;
    return routers.length === 1 ? routers[0].id : null;
}

function navItem({ href, label, iconName, active, sub = false, badge = 0, key = '' }) {
    return `
        <a class="nav-item ${sub ? 'is-sub' : ''} ${active ? 'is-active' : ''} ${badge ? 'has-badge' : ''}" href="${href}" data-tip="${esc(label)}" ${key ? `data-nav="${key}"` : ''} ${active ? 'aria-current="page"' : ''}>
            ${sub ? '' : icon(iconName, { size: 18 })}
            <span class="nav-label">${esc(label)}</span>
            ${badge ? `<span class="nav-badge">${badge > 99 ? '99+' : badge}</span>` : ''}
        </a>`;
}

/* ------------------------------------------------------- nav sections */
function loadGroupState() {
    try {
        const v = JSON.parse(localStorage.getItem(GROUPS_KEY) || '{}');
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
}
let groupState = loadGroupState();
let lastRouteKey = null;

function saveGroupState() {
    try { localStorage.setItem(GROUPS_KEY, JSON.stringify(groupState)); } catch { /* storage full or blocked */ }
}

const OLT_PAGES = ['olts', 'olt-details', 'pon-grid', 'discovery', 'register', 'topology', 'pon-parameters', 'config-log', 'onu-details', 'onu-config'];
const ROUTER_PAGES = ['router-details', 'pppoe', 'ip-addresses'];
const NAV_GROUP_PAGES = {
    overview: ['dashboard', '', 'map'],
    olt: OLT_PAGES,
    'olt-provisioning': ['discovery', 'register', 'olt-details', 'onu-details', 'onu-config'],
    'olt-monitoring': ['pon-grid', 'topology', 'pon-parameters'],
    network: ['routers', ...ROUTER_PAGES],
    clients: ['clients', 'client', 'plans'],
    operations: ['notifications', 'jobs', 'job', 'activity-log', 'backup', 'server'],
    system: ['my-account', 'users', 'areas', 'app']
};

export function navGroupsForPage(page) {
    return Object.keys(NAV_GROUP_PAGES).filter(k => NAV_GROUP_PAGES[k].includes(page));
}

// Opens the section (and sub-group) holding the page being viewed, once per
// route change, so a section the user closes stays closed until they move.
function openActiveGroups() {
    const routeKey = `${current.page}|${current.path}`;
    if (routeKey === lastRouteKey) return;
    lastRouteKey = routeKey;
    let changed = false;
    for (const k of navGroupsForPage(current.page)) {
        if (groupState[k] !== true) { groupState[k] = true; changed = true; }
    }
    if (changed) saveGroupState();
}

function navSection({ key, label, body, sub = false, badge = 0 }) {
    const open = groupState[key] === true;
    return `
        <div class="nav-group${sub ? ' nav-subgroup' : ''}${open ? ' is-open' : ''}" data-group="${key}">
            <button type="button" class="nav-group-toggle" aria-expanded="${open}" aria-controls="nav-group-${key}">
                <span class="nav-group-text">${esc(label)}</span>
                ${badge ? `<span class="nav-group-badge" aria-label="${badge} unread">${badge > 99 ? '99+' : badge}</span>` : ''}
                <span class="nav-group-chevron">${icon('chevronDown', { size: 14 })}</span>
            </button>
            <div class="nav-group-body" id="nav-group-${key}"><div class="nav-group-inner">${body}</div></div>
        </div>`;
}

function renderNav() {
    const nav = shellEl.querySelector('.sidebar-nav');
    openActiveGroups();
    const html = navHtml();
    if (nav._last !== html) {
        nav._last = html;
        nav.innerHTML = html;
    }
    renderContextSwitch((store.olts || []).find(o => o.id === activeOltId()));
}

// Section header click: animate in place (no re-render) and remember it.
function bindNavToggles(nav) {
    nav.addEventListener('click', (e) => {
        const btn = e.target.closest('.nav-group-toggle');
        if (!btn) return;
        const group = btn.closest('.nav-group');
        const key = group.dataset.group;
        const open = !group.classList.contains('is-open');
        groupState[key] = open;
        saveGroupState();
        group.classList.toggle('is-open', open);
        btn.setAttribute('aria-expanded', String(open));
        // The DOM now matches navHtml(); record it so the next store update
        // does not re-render (and cut) the animation.
        nav._last = navHtml();
    });
}

function navHtml() {
    const page = current.page;
    const oltId = activeOltId();
    const olt = (store.olts || []).find(o => o.id === oltId);
    const routerId = activeRouterId();
    const router = (store.routers || []).find(r => r.id === routerId);
    const groups = [];

    groups.push(navSection({
        key: 'overview', label: 'Overview',
        body: navItem({ href: '#/', label: 'Dashboard', iconName: 'dashboard', active: page === 'dashboard' || page === '' })
            // Always listed, also before an OLT exists or is selected.
            + navItem({ href: '#/map', label: 'FTTH Map', iconName: 'mapPin', active: page === 'map' })
    }));

    if (canSeeCustomers(user())) {
        groups.push(navSection({
            key: 'clients', label: 'Clients',
            body: navItem({ href: '#/clients', label: 'Clients', iconName: 'users', active: page === 'clients' || page === 'client' })
                + (canManagePlans(user()) ? navItem({ href: '#/plans', label: 'Service Plans', iconName: 'tag', active: page === 'plans' }) : '')
        }));
    }

    // OLT Devices stays the entry point; the per-OLT pages are split into two
    // sub-groups and Configuration History closes the section.
    let oltItems = navItem({ href: '#/olts', label: 'OLT Devices', iconName: 'olt', active: page === 'olts' });
    if (olt) {
        const byKey = Object.fromEntries(oltModules(olt.id).map(m => [m.key, m]));
        const item = m => navItem({
            href: m.href, label: m.label, iconName: m.icon,
            active: page === m.key || (m.key === 'olt-details' && (page === 'onu-details' || page === 'onu-config')) && OLT_PAGES.includes(page)
        });
        const pick = keys => keys.map(k => byKey[k]).filter(Boolean);
        const prov = pick(['discovery', 'register', 'olt-details']);
        const mon = pick(['pon-grid', 'topology', 'pon-parameters']);
        if (prov.length) oltItems += navSection({ key: 'olt-provisioning', label: 'Provisioning', sub: true, body: prov.map(item).join('') });
        if (mon.length) oltItems += navSection({ key: 'olt-monitoring', label: 'Monitoring & Topology', sub: true, body: mon.map(item).join('') });
        if (byKey['config-log']) oltItems += item(byKey['config-log']);
    } else if ((store.olts || []).length > 1) {
        oltItems += `<div class="nav-sub-hint">Select an OLT to manage ONUs, PON ports and more.</div>`;
    }
    if (hasOltAccess(user())) groups.push(navSection({ key: 'olt', label: 'OLT Management', body: oltItems }));

    if (!noRouters()) {
        let netItems = navItem({ href: '#/routers', label: 'Routers', iconName: 'router', active: page === 'routers' });
        if (router) {
            netItems += routerModules(router.id).map(m => navItem({
                href: m.href, label: m.label, iconName: m.icon, active: page === m.key && ROUTER_PAGES.includes(page)
            })).join('');
        }
        groups.push(navSection({ key: 'network', label: 'Network Services', body: netItems }));
    }

    const alerts = canSeeAlerts(user());
    const unread = alerts ? store.unreadCount || 0 : 0;
    if (alerts || canSeeJobs(user())) groups.push(navSection({
        key: 'operations', label: 'Operations',
        badge: unread, // shown on the header only while the section is closed (CSS)
        body: `
            ${alerts ? navItem({ href: '#/notifications', label: 'Alerts', iconName: 'bell', active: page === 'notifications', badge: unread }) : ''}
            ${canSeeJobs(user()) ? navItem({ href: '#/jobs', label: 'Jobs (Beta)', iconName: 'list', active: page === 'jobs' || page === 'job' }) : ''}
            ${isAdmin() ? navItem({ href: '#/activity-log', label: 'Activity Log', iconName: 'activity', active: page === 'activity-log' }) : ''}
            ${isAdmin() ? navItem({ href: '#/backup', label: 'Backup & Restore', iconName: 'archive', active: page === 'backup' }) : ''}
            ${isAdmin() ? navItem({ href: '#/server', label: 'Server Update', iconName: 'download', active: page === 'server' }) : ''}`
    }));

    groups.push(navSection({
        key: 'system', label: 'System',
        body: `
            ${navItem({ href: '#/my-account', label: 'My Account', iconName: 'user', active: page === 'my-account' })}
            ${isAdmin() ? navItem({ href: '#/users', label: 'User Management', iconName: 'users', active: page === 'users' }) : ''}
            ${isAdmin() ? navItem({ href: '#/areas', label: 'POP areas', iconName: 'mapPin', active: page === 'areas' }) : ''}
            ${navItem({ href: '#/app', label: 'Android App', iconName: 'download', active: page === 'app' })}`
    }));

    return groups.join('');
}

function renderContextSwitch(olt) {
    const wrap = shellEl.querySelector('.sidebar-context');
    const olts = store.olts || [];
    if (!olts.length || !hasOltAccess(user())) { wrap.hidden = true; return; }
    wrap.hidden = false;
    const meta = olt ? deviceStatusMeta(olt.status) : null;
    const html = `
        <div class="dropdown">
            <button type="button" class="context-switch" aria-haspopup="listbox" aria-expanded="false" data-role="ctx-trigger">
                <span class="status-dot ${olt ? (meta.tone === 'success' ? 'is-up' : meta.tone === 'warning' ? 'is-warn' : meta.tone === 'danger' ? 'is-down' : '') : ''}"></span>
                <span class="ctx-text">
                    <span class="ctx-label">Active OLT</span>
                    <span class="ctx-value">${olt ? esc(olt.name) : 'Select an OLT…'}</span>
                </span>
                ${icon('chevronsUpDown', { size: 14 })}
            </button>
            <div class="dropdown-panel" data-role="ctx-panel" hidden style="left:0; right:0; max-height:320px; overflow-y:auto;">
                <div class="menu-label">Switch OLT</div>
                ${olts.map(o => {
                    const m = deviceStatusMeta(o.status);
                    return `<a class="menu-item" href="${oltHref(o.id, 'details')}" data-olt="${esc(o.id)}">
                        <span class="status-dot ${m.tone === 'success' ? 'is-up' : m.tone === 'warning' ? 'is-warn' : m.tone === 'danger' ? 'is-down' : ''}"></span>
                        <span class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(o.name)}</span>
                        ${olt && o.id === olt.id ? icon('check', { size: 14 }) : ''}
                    </a>`;
                }).join('')}
                <div class="menu-sep"></div>
                <a class="menu-item" href="#/olts">${icon('olt')} All OLT devices</a>
            </div>
        </div>`;
    if (wrap._last === html) return;
    wrap._last = html;
    wrap.innerHTML = html;
    const trigger = wrap.querySelector('[data-role="ctx-trigger"]');
    const panel = wrap.querySelector('[data-role="ctx-panel"]');
    const dd = bindDropdown(trigger, panel);
    panel.addEventListener('click', (e) => {
        const a = e.target.closest('a[data-olt]');
        if (a) localStorage.setItem(ACTIVE_OLT_KEY, a.dataset.olt);
        dd.close();
    });
}

/* ------------------------------------------------------- breadcrumbs */
function crumbs() {
    const p = current.page;
    const olt = (store.olts || []).find(o => o.id === current.oltId);
    const router = (store.routers || []).find(r => r.id === current.routerId);
    const oltName = olt?.name ?? 'OLT';
    const list = [];

    const OLT_SUB = {
        'pon-grid': 'PON Monitoring', discovery: 'ONU Discovery', register: 'ONU Registration',
        topology: 'Topology', map: 'FTTH Map', 'pon-parameters': 'PON Profiles', 'config-log': 'Configuration History'
    };

    if (p === 'dashboard' || p === '') {
        list.push({ label: hasOltAccess(user()) ? 'Network Overview' : 'Overview' });
    } else if (p === 'olts') {
        list.push({ label: 'OLT Management', href: '#/olts', hideMobile: true }, { label: 'OLT Devices' });
    } else if (current.oltId) {
        list.push({ label: 'OLT Devices', href: '#/olts', hideMobile: true });
        list.push({ label: oltName, href: oltHref(current.oltId, 'details') });
        if (OLT_SUB[p]) list.push({ label: OLT_SUB[p] });
        if (p === 'onu-details' || p === 'onu-config') {
            const onu = store.oltDetails[current.oltId]?.onus?.find(o => String(o.index) === String(current.onuIndex));
            const onuLabel = onu?.name || onu?.displaySerial || `ONU ${current.onuIndex}`;
            list.push(p === 'onu-config'
                ? { label: onuLabel, href: `#/olt/${encodeURIComponent(current.oltId)}/onu/${encodeURIComponent(current.onuIndex)}` }
                : { label: onuLabel });
            if (p === 'onu-config') list.push({ label: 'Configuration' });
        }
        if (p === 'olt-details') list.push({ label: 'ONU Management' });
    } else if (p === 'routers') {
        list.push({ label: 'Network Services', hideMobile: true }, { label: 'Routers' });
    } else if (p === 'client' || p === 'job') {
        list.push(p === 'client' ? { label: 'Clients', href: '#/clients' } : { label: 'Jobs', href: '#/jobs' });
        list.push({ label: current.title ?? (p === 'client' ? 'Client' : 'Job') });
    } else if (current.routerId) {
        list.push({ label: 'Routers', href: '#/routers', hideMobile: true });
        list.push({ label: router?.name ?? 'Router', href: `#/router-details?id=${encodeURIComponent(current.routerId)}` });
        list.push({ label: { 'router-details': 'Interfaces', pppoe: 'PPPoE', 'ip-addresses': 'IP Addresses' }[p] });
    } else {
        const LABELS = {
            map: ['Overview', 'FTTH Map'], clients: ['', 'Clients'], plans: ['Clients', 'Service Plans'], jobs: ['Operations', 'Jobs'], app: ['System', 'Android App'],
            notifications: ['Operations', 'Alerts'], 'activity-log': ['Operations', 'Activity Log'], backup: ['Operations', 'Backup & Restore'], server: ['Operations', 'Server Update'],
            'my-account': ['System', 'My Account'], users: ['System', 'User Management'], areas: ['System', 'POP areas']
        };
        const [section, label] = LABELS[p] ?? ['', 'Page'];
        if (section) list.push({ label: section, hideMobile: true });
        list.push({ label });
    }

    return list.map((c, i) => {
        const last = i === list.length - 1;
        const sep = i > 0 ? `<span class="crumb-sep ${c.hideMobile ? 'crumb-hide-mobile' : ''}">${icon('chevronRight', { size: 14 })}</span>` : '';
        const cls = c.hideMobile ? 'crumb-hide-mobile' : '';
        if (last) return `${sep}<span class="crumb-current ${cls}" aria-current="page">${esc(c.label)}</span>`;
        return c.href ? `${sep}<a class="${cls}" href="${c.href}">${esc(c.label)}</a>` : `${sep}<span class="${cls}">${esc(c.label)}</span>`;
    }).join('');
}

/** The name of what a detail page shows, once it is loaded. */
export function setPageTitle(title) {
    current.title = title;
    if (shellEl) renderCrumbs();
}

function renderCrumbs() {
    const el = shellEl.querySelector('.breadcrumbs');
    const html = crumbs();
    if (el._last !== html) { el._last = html; el.innerHTML = html; }
    const lastLabel = el.querySelector('.crumb-current')?.textContent;
    document.title = lastLabel ? `${lastLabel} · NMS` : 'NMS';
}

/* ------------------------------------------------------- connection */
function wsState() {
    const ws = store.ws;
    if (!ws) return 'connecting';
    if (ws.readyState === WebSocket.OPEN) return 'live';
    if (ws.readyState === WebSocket.CONNECTING) return 'connecting';
    return 'offline';
}

function renderConn() {
    const s = wsState();
    const map = {
        live: ['is-up is-pulse', 'Live', 'Real-time monitoring connected'],
        connecting: ['is-warn', 'Connecting', 'Connecting to monitoring server…'],
        offline: ['is-down', 'Reconnecting', 'Monitoring connection lost — retrying']
    };
    const [dot, label, tip] = map[s];
    const html = `<span class="status-dot ${dot}"></span><span class="conn-label">${label}</span>`;
    const el = shellEl.querySelector('.conn-indicator');
    if (el._last !== html) { el._last = html; el.innerHTML = html; el.setAttribute('data-tip', tip); }
    const foot = shellEl.querySelector('.sidebar-footer .conn-text');
    foot.textContent = tip;
    shellEl.querySelector('.sidebar-footer .status-dot').className = `status-dot ${dot}`;
}

/* ------------------------------------------------------- notifications */
const CAT_TONE = { ONU_DELETED: 'danger', ONU_WEAK_SIGNAL: 'warning', ONU_OFFLINE: 'danger', OLT_DISCONNECT: 'danger', ROUTER_DISCONNECT: 'danger', PPPOE_DISCONNECT: 'warning' };
const CAT_ICON = { ONU_DELETED: 'unplug', ONU_WEAK_SIGNAL: 'signal', ONU_OFFLINE: 'onu', OLT_DISCONNECT: 'olt', ROUTER_DISCONNECT: 'router', PPPOE_DISCONNECT: 'userX' };

/** The page of what an alert is about: the client, else the ONU, the PPPoE accounts, the OLT or the router. */
export function alertHref(n) {
    const e = encodeURIComponent;
    if (n.customer_id) return clientHref(n.customer_id);
    if (n.onu_olt_id && n.onu_index) return `#/olt/${e(n.onu_olt_id)}/onu/${e(n.onu_index)}`;
    if (n.device_type === 'olt') return `#/olt-details?id=${e(String(n.device_id).split(':')[0])}`;
    if (n.device_type === 'router' && hasRouterAccess(user())) return n.pppoe_user ? `#/pppoe?id=${e(n.device_id)}&find=${e(n.pppoe_user)}` : `#/router-details?id=${e(n.device_id)}`;
    return '#/notifications';
}

export function openAlert(n) {
    if (!n.read) store.markNotificationRead(n.id);
    window.location.hash = alertHref(n);
}

export function notificationItemHtml(n, { asButton = true } = {}) {
    const resolved = !!n.resolved_at;
    const tone = resolved ? 'success' : (CAT_TONE[n.category] ?? 'neutral');
    const downtime = formatDowntime(n.downtime_ms);
    const tag = asButton ? 'button' : 'div';
    return `
        <${tag} ${asButton ? 'type="button"' : ''} class="notif-item ${n.read ? '' : 'unread'} ${resolved ? 'resolved' : ''}" data-id="${esc(n.id)}">
            <span class="notif-icon tone-${tone}">${icon(CAT_ICON[n.category] ?? 'bell')}</span>
            <span class="notif-body">
                <span class="notif-title">${esc(labelNotificationCategory(n.category))}
                    ${resolved ? '<span class="badge badge-success badge-sm">Resolved</span>' : ''}
                </span>
                <span class="notif-msg">${esc(n.message)}</span>
                ${resolved ? `<span class="notif-resolved">${n.category === 'ONU_WEAK_SIGNAL' ? 'Signal is good again' : n.category === 'ONU_DELETED' ? 'Not waiting for an ONU any more' : downtime ? 'Back online' : 'Closed'}${downtime && n.category !== 'ONU_DELETED' ? ` · ${n.category === 'ONU_WEAK_SIGNAL' ? 'weak' : 'down'} for ${esc(downtime)}` : ''}</span>` : ''}
                <span class="notif-meta">
                    <span title="${esc(new Date(n.occurred_at || n.created_at).toLocaleString())}">${esc(fmtRelative(n.occurred_at || n.created_at))}</span>
                    ${n.device_name ? `<span>· ${esc(n.device_name)}</span>` : ''}
                </span>
            </span>
        </${tag}>`;
}

// "Mark all as read" (bell panel and Notifications page share this).
// Enabled while any notification shows the unread dot; while the request
// runs the button shows a spinner and ignores clicks.
export function renderMarkAllButton(btn) {
    if (!btn) return;
    const pending = !!store.markAllPending;
    btn.disabled = pending || !store.hasUnreadNotifications();
    btn.setAttribute('aria-busy', String(pending));
    const html = pending
        ? `<span class="spinner" aria-hidden="true"></span> Marking…`
        : `${icon('check', { size: 14 })} Mark all as read`;
    if (btn._html !== html) { btn._html = html; btn.innerHTML = html; }
}

export async function markAllNotificationsReadWithFeedback() {
    if (store.markAllPending) return null;
    try {
        const r = await store.markAllNotificationsRead();
        toast({
            title: 'All notifications marked as read',
            message: r.updated ? `${r.updated} notification${r.updated === 1 ? '' : 's'} updated.` : 'Nothing was left unread.',
            tone: 'success', timeout: 3000
        });
        return r;
    } catch (err) {
        toast({ title: 'Could not mark notifications as read', message: err.message, tone: 'danger' });
        return null;
    }
}

function renderBell() {
    const badge = shellEl.querySelector('[data-role="bell-badge"]');
    const n = store.unreadCount || 0;
    badge.hidden = n === 0;
    badge.textContent = n > 99 ? '99+' : String(n);
    const panel = shellEl.querySelector('[data-role="notif-panel"]');
    if (!panel.hidden) renderNotifPanel();
}

function renderNotifPanel() {
    const list = shellEl.querySelector('[data-role="notif-list"]');
    const items = store.notifications || [];
    const html = items.length
        ? items.map(n => notificationItemHtml(n)).join('')
        : `<div class="empty-state-block" style="padding:32px 16px;"><div class="empty-icon">${icon('bell', { size: 20 })}</div><div class="empty-title">You're all caught up</div><div class="empty-desc">Disconnected routers, OLTs and client devices, and weak signals, appear here.</div></div>`;
    if (list._last !== html) { list._last = html; list.innerHTML = html; }
    renderMarkAllButton(shellEl.querySelector('[data-role="mark-all"]'));
}

/* ------------------------------------------------------- theme menu */
function renderThemeMenu() {
    const pref = getThemePreference();
    shellEl.querySelectorAll('[data-theme-opt]').forEach(b => {
        const on = b.dataset.themeOpt === pref;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
    });
}

/* ------------------------------------------------------- palette */
function paletteEntries(query) {
    const q = query.trim().toLowerCase();
    const groups = [];
    const match = (...fields) => !q || fields.filter(Boolean).some(f => String(f).toLowerCase().includes(q));

    const pages = [
        { label: 'Dashboard', href: '#/', icon: 'dashboard' },
        { label: 'FTTH Map', href: '#/map', icon: 'mapPin' },
        ...(canSeeCustomers(user()) ? [{ label: 'Clients', href: '#/clients', icon: 'users' }] : []),
        ...(hasOltAccess(user()) ? [{ label: 'OLT Devices', href: '#/olts', icon: 'olt' }] : []),
        ...(!noRouters() ? [{ label: 'Routers', href: '#/routers', icon: 'router' }] : []),
        ...(canSeeAlerts(user()) ? [{ label: 'Alerts', href: '#/notifications', icon: 'bell' }] : []),
        ...(isAdmin() ? [{ label: 'Activity Log', href: '#/activity-log', icon: 'activity' }, { label: 'Backup & Restore', href: '#/backup', icon: 'archive' }, { label: 'Server Update', href: '#/server', icon: 'download' }, { label: 'User Management', href: '#/users', icon: 'users' }, { label: 'POP areas', href: '#/areas', icon: 'mapPin' }] : []),
        ...(canManagePlans(user()) ? [{ label: 'Service Plans', href: '#/plans', icon: 'tag' }] : []),
        ...(canSeeJobs(user()) ? [{ label: 'Jobs', href: '#/jobs', icon: 'list' }] : []),
        { label: 'Android App', href: '#/app', icon: 'download' },
        { label: 'My Account', href: '#/my-account', icon: 'user' }
    ].filter(p => match(p.label)).map(p => ({ ...p, sub: 'Page' }));
    if (pages.length) groups.push(['Pages', pages]);

    if (q.length >= 2) {
        const people = paletteClients.filter(c => match(c.name, c.code, c.phone, c.address, c.pppoeUsername)).slice(0, 8)
            .map(c => ({ label: c.name, sub: [c.code, c.address].filter(Boolean).join(' · '), href: clientHref(c.id), icon: 'user' }));
        if (people.length) groups.push(['Clients', people]);
    }

    const olts = (store.olts || []).filter(o => match(o.name, o.ip, o.area)).slice(0, 8)
        .map(o => ({ label: o.name, sub: `${o.ip} · ${deviceStatusMeta(o.status).label}${o.area ? ` · ${o.area}` : ''}`, href: oltHref(o.id, 'details'), icon: 'olt' }));
    if (olts.length) groups.push(['OLT devices', olts]);

    if (!noRouters()) {
        const routers = (store.routers || []).filter(r => match(r.name, r.ip, r.area)).slice(0, 6)
            .map(r => ({ label: r.name, sub: `${r.ip} · ${deviceStatusMeta(r.status).label}`, href: `#/router-details?id=${encodeURIComponent(r.id)}`, icon: 'router' }));
        if (routers.length) groups.push(['Routers', routers]);
    }

    if (q.length >= 2) {
        const qHex = q.replace(/[^0-9a-f]/g, '');
        const onus = [];
        for (const olt of store.olts || []) {
            for (const onu of store.oltDetails[olt.id]?.onus || []) {
                const macHex = String(onu.mac || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
                if (match(onu.name, onu.displaySerial, onu.serial, onu.description, onu.ipAddress) || (qHex.length >= 4 && macHex.includes(qHex))) {
                    onus.push({
                        label: onu.name || onu.displaySerial || `ONU ${onu.index}`,
                        sub: `${onu.displaySerial ?? ''} · ${olt.name} · PON ${onu.ponLabel ?? onu.ponId ?? '?'} · ${onuStatusMeta(onu.status).label}`,
                        href: `#/olt/${encodeURIComponent(olt.id)}/onu/${encodeURIComponent(onu.index)}`,
                        icon: 'onu'
                    });
                    if (onus.length >= 12) break;
                }
            }
            if (onus.length >= 12) break;
        }
        if (onus.length) groups.push(['ONUs', onus]);
    }
    return groups;
}

let paletteClients = [];
function openPalette() {
    if (document.querySelector('.palette-overlay')) return;
    // Make sure ONU lists are available for searching (cached per OLT).
    (store.olts || []).forEach(o => { if (!store.oltDetails[o.id]) store.getOltDetail(o.id); });

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay palette-overlay';
    overlay.innerHTML = `
        <div class="modal palette" role="dialog" aria-modal="true" aria-label="Search">
            <div class="palette-input-wrap">
                ${icon('search')}
                <input class="palette-input" placeholder="Search OLTs, ONUs (name, serial, MAC), routers, pages…" autocomplete="off" spellcheck="false" aria-label="Search">
                <kbd>Esc</kbd>
            </div>
            <div class="palette-results" role="listbox"></div>
            <div class="palette-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> navigate</span><span><kbd>↵</kbd> open</span><span><kbd>Esc</kbd> close</span></div>
        </div>`;
    document.body.appendChild(overlay);
    const input = overlay.querySelector('.palette-input');
    const results = overlay.querySelector('.palette-results');
    let flat = [];
    let active = 0;

    const draw = () => {
        const groups = paletteEntries(input.value);
        flat = groups.flatMap(([, items]) => items);
        active = Math.min(active, Math.max(0, flat.length - 1));
        let i = 0;
        results.innerHTML = flat.length
            ? groups.map(([label, items]) => `
                <div class="palette-group">${esc(label)}</div>
                ${items.map(it => `
                    <button type="button" class="palette-item ${i === active ? 'is-active' : ''}" data-i="${i++}" role="option">
                        <span class="pi-icon">${icon(it.icon)}</span>
                        <span class="pi-main"><span class="pi-title">${esc(it.label)}</span><span class="pi-sub">${esc(it.sub)}</span></span>
                        ${icon('chevronRight', { size: 14, cls: 'text-tertiary' })}
                    </button>`).join('')}`).join('')
            : `<div class="palette-empty">No results for “${esc(input.value)}”.${input.value.length < 2 ? '' : '<br><span class="text-xs">ONU search covers ONUs of OLTs you can access, once their list has loaded.</span>'}</div>`;
    };
    const go = (idx) => {
        const it = flat[idx];
        if (!it) return;
        close();
        window.location.hash = it.href;
    };
    const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); };
    const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, flat.length - 1); draw(); results.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' }); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); draw(); results.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' }); }
        else if (e.key === 'Enter') { e.preventDefault(); go(active); }
    };
    document.addEventListener('keydown', onKey, true);
    input.addEventListener('input', () => { active = 0; draw(); });
    results.addEventListener('click', (e) => { const b = e.target.closest('.palette-item'); if (b) go(Number(b.dataset.i)); });
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    const refresh = () => { if (overlay.isConnected) draw(); else store.unsubscribe(refresh); };
    store.subscribe(refresh);
    draw();
    if (canSeeCustomers(user())) loadClients().then(d => { paletteClients = d.customers; refresh(); }).catch(() => {});
    input.focus();
}

/* ------------------------------------------------------- mount */
export function mountShell() {
    if (shellEl) return shellEl;
    installTooltips();

    const appView = document.getElementById('app-view');
    const u = user();
    const initials = (u?.username || '?').slice(0, 2);
    const collapsed = localStorage.getItem(COLLAPSE_KEY) === '1';

    shellEl = document.createElement('div');
    shellEl.className = `app-shell${collapsed ? ' is-collapsed' : ''}`;
    shellEl.innerHTML = `
        <aside class="sidebar" aria-label="Main navigation">
            <a class="sidebar-brand" href="#/">
                <span class="brand-mark">${BRAND_MARK}</span>
                <span class="brand-text"><span class="brand-name">NMS</span><span class="brand-sub">Network Management System</span></span>
            </a>
            <div class="sidebar-context" hidden></div>
            <nav class="sidebar-nav"></nav>
            <div class="sidebar-footer">
                <span class="status-dot"></span>
                <span class="conn-text"></span>
                <button type="button" class="icon-btn collapse-btn" data-role="collapse" aria-label="Collapse sidebar" data-tip="Collapse sidebar">${icon('panelLeft')}</button>
            </div>
        </aside>
        <div class="sidebar-backdrop" data-role="backdrop"></div>
        <div class="app-main">
            <header class="topbar">
                <button type="button" class="icon-btn topbar-menu-btn" data-role="menu" aria-label="Open navigation">${icon('menu')}</button>
                <nav class="breadcrumbs" aria-label="Breadcrumb"></nav>
                <div class="topbar-actions">
                    <button type="button" class="search-trigger" data-role="search" aria-label="Search">
                        ${icon('search')}<span>Search…</span><kbd>Ctrl K</kbd>
                    </button>
                    <span class="conn-indicator" role="status"></span>
                    <div class="dropdown" ${canSeeAlerts(u) ? '' : 'hidden'}>
                        <button type="button" class="icon-btn" data-role="bell" aria-label="Alerts" aria-expanded="false" data-tip="Alerts">
                            ${icon('bell')}<span class="dot-badge" data-role="bell-badge" hidden></span>
                        </button>
                        <div class="dropdown-panel notif-panel" data-role="notif-panel" hidden>
                            <div class="notif-panel-header">
                                <h3>Alerts</h3>
                                <button type="button" class="btn btn-ghost btn-sm" data-role="mark-all">${icon('check', { size: 14 })} Mark all as read</button>
                            </div>
                            <div class="notif-panel-list" data-role="notif-list"></div>
                            <div class="notif-panel-footer"><a class="btn btn-ghost btn-sm" href="#/notifications" data-role="view-all">View all alerts</a></div>
                        </div>
                    </div>
                    <div class="dropdown">
                        <button type="button" class="icon-btn" data-role="theme" aria-label="Theme" aria-expanded="false" data-tip="Theme">
                            <span class="theme-ic-light">${icon('sun')}</span><span class="theme-ic-dark">${icon('moon')}</span>
                        </button>
                        <div class="dropdown-panel" data-role="theme-panel" hidden style="min-width:180px;">
                            <div class="menu-label">Appearance</div>
                            <button type="button" class="menu-item" data-theme-opt="light">${icon('sun')} Light</button>
                            <button type="button" class="menu-item" data-theme-opt="dark">${icon('moon')} Dark</button>
                            <button type="button" class="menu-item" data-theme-opt="system">${icon('monitor')} System</button>
                        </div>
                    </div>
                    <div class="dropdown">
                        <button type="button" class="user-chip" data-role="user" aria-label="Account menu" aria-expanded="false">
                            <span class="avatar">${esc(initials)}</span>
                            <span class="user-name">${esc(u?.username || 'Account')}</span>
                            ${icon('chevronDown', { size: 14, cls: 'text-tertiary' })}
                        </button>
                        <div class="dropdown-panel account-panel" data-role="user-panel" hidden>
                            <div class="menu-heading"><strong>${esc(u?.username || 'Account')}</strong><span>${esc(roleLabel(u?.role))}</span></div>
                            <div class="menu-sep"></div>
                            <a class="menu-item" href="#/my-account">${icon('user')} My account</a>
                            ${isAdmin() ? `<a class="menu-item" href="#/activity-log">${icon('activity')} Activity log</a>` : ''}
                            ${isAdmin() ? `<a class="menu-item" href="#/users">${icon('users')} User management</a>` : ''}
                            <div class="menu-sep"></div>
                            <button type="button" class="menu-item is-danger" data-role="logout">${icon('logout')} Log out</button>
                        </div>
                    </div>
                </div>
            </header>
        </div>`;

    document.body.prepend(shellEl);
    shellEl.querySelector('.app-main').appendChild(appView);

    // Sidebar collapse (desktop) / drawer (tablet & mobile)
    shellEl.querySelector('[data-role="collapse"]').onclick = () => {
        const on = shellEl.classList.toggle('is-collapsed');
        localStorage.setItem(COLLAPSE_KEY, on ? '1' : '0');
    };
    const closeDrawer = () => shellEl.classList.remove('is-drawer-open');
    shellEl.querySelector('[data-role="menu"]').onclick = () => shellEl.classList.add('is-drawer-open');
    shellEl.querySelector('[data-role="backdrop"]').onclick = closeDrawer;
    shellEl.querySelector('.sidebar').addEventListener('click', (e) => { if (e.target.closest('a.nav-item, a.menu-item')) closeDrawer(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

    // Search
    bindNavToggles(shellEl.querySelector('.sidebar-nav'));
    shellEl.querySelector('[data-role="search"]').onclick = openPalette;
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
        else if (e.key === '/' && !e.target.closest('input, textarea, select, [contenteditable]')) { e.preventDefault(); openPalette(); }
    });

    // Notifications
    const notifPanel = shellEl.querySelector('[data-role="notif-panel"]');
    const notifDd = bindDropdown(shellEl.querySelector('[data-role="bell"]'), notifPanel, { onOpen: renderNotifPanel });
    shellEl.querySelector('[data-role="mark-all"]').onclick = () => markAllNotificationsReadWithFeedback();
    shellEl.querySelector('[data-role="view-all"]').onclick = () => notifDd.close();
    notifPanel.addEventListener('click', (e) => {
        const item = e.target.closest('.notif-item');
        if (!item) return;
        const n = (store.notifications || []).find(x => String(x.id) === item.dataset.id);
        if (n) { notifDd.close(); openAlert(n); }
    });

    // Theme
    const themeDd = bindDropdown(shellEl.querySelector('[data-role="theme"]'), shellEl.querySelector('[data-role="theme-panel"]'), { onOpen: renderThemeMenu });
    shellEl.querySelectorAll('[data-theme-opt]').forEach(b => b.addEventListener('click', () => {
        setThemePreference(b.dataset.themeOpt);
        renderThemeMenu();
        themeDd.close();
    }));

    // Account
    const userDd = bindDropdown(shellEl.querySelector('[data-role="user"]'), shellEl.querySelector('[data-role="user-panel"]'));
    shellEl.querySelector('[data-role="user-panel"]').addEventListener('click', (e) => { if (e.target.closest('a')) userDd.close(); });
    shellEl.querySelector('[data-role="logout"]').onclick = logout;

    // Live device alerts → toast + sound
    window.addEventListener('trigger-toast-alert', (e) => {
        const n = e.detail || {};
        playNotificationSound();
        toast({
            title: labelNotificationCategory(n.category),
            message: n.message,
            tone: CAT_TONE[n.category] ?? 'info',
            timeout: 7000,
            iconHtml: icon(CAT_ICON[n.category] ?? 'bell', { size: 18 }),
            onClick: () => openAlert(n)
        });
    });

    // A job was given to this user, or changed (beta).
    window.addEventListener('nms-job', (e) => {
        playNotificationSound();
        toast({ title: e.detail?.message ?? 'Jobs', message: e.detail?.title ?? '', tone: 'info', timeout: 7000, iconHtml: icon('list', { size: 18 }), onClick: () => { window.location.hash = e.detail?.id && e.detail.event !== 'removed' ? `#/job?id=${e.detail.id}` : '#/jobs'; } });
    });

    store.subscribe(() => { renderNav(); renderCrumbs(); renderBell(); renderConn(); refreshContextSlots(); });
    setInterval(renderConn, 1500);

    store.init();
    return shellEl;
}

export function updateShell(hash) {
    current = parseRoute(hash);
    if (current.oltId) localStorage.setItem(ACTIVE_OLT_KEY, current.oltId);
    if (current.routerId) localStorage.setItem(ACTIVE_ROUTER_KEY, current.routerId);
    if (!shellEl) return;
    renderNav();
    renderCrumbs();
    renderBell();
    renderConn();
    window.scrollTo({ top: 0 });
}

/* ------------------------------------------------------- OLT tab bar */
// Rendered at the top of every per-OLT page so they read as one device view.
// Per-OLT tab strip. Rendered into a slot that the shell refreshes on every
// store update, so pages opened by URL before the OLT list arrives still get
// the right (permission/vendor dependent) tabs.
export function oltTabsHtml(oltId, activeKey) {
    return `<div class="olt-tabs-slot" data-olt-tabs="${esc(oltId)}" data-active="${esc(activeKey)}">${oltTabsInner(oltId, activeKey)}</div>`;
}

function oltTabsInner(oltId, activeKey) {
    const mods = oltModules(oltId);
    if (mods.length <= 1) return '';
    return `<nav class="tabs olt-tabs" aria-label="OLT sections">${mods.map(m =>
        `<a class="tab ${m.key === activeKey ? 'is-active' : ''}" href="${m.href}">${icon(m.icon, { size: 15 })}${esc(m.short)}</a>`).join('')}</nav>`;
}

export function routerTabsHtml(routerId, activeKey) {
    return `<nav class="tabs" aria-label="Router sections">${routerModules(routerId).map(m =>
        `<a class="tab ${m.key === activeKey ? 'is-active' : ''}" href="${m.href}">${icon(m.icon, { size: 15 })}${esc(m.label)}</a>`).join('')}</nav>`;
}

// Compact OLT identity line for per-OLT page headers.
export function oltContextLine(oltId) {
    return `<span class="ctx-slot" data-olt-ctx="${esc(oltId)}">${oltContextInner(oltId)}</span>`;
}

function oltContextInner(oltId) {
    const olt = (store.olts || []).find(o => o.id === oltId);
    if (!olt) return '';
    const m = deviceStatusMeta(olt.status);
    return `<span class="meta-item"><span class="badge badge-${m.tone} badge-sm"><span class="dot"></span>${esc(m.label)}</span></span>
        <span class="meta-item">${icon('olt', { size: 13 })}${esc(olt.name)}</span>
        <span class="meta-item text-mono">${esc(olt.ip)}</span>
        <span class="meta-item">${esc(vendorLabel(olt.vendorProfile))}</span>`;
}

// Compact router identity line for per-router page headers.
export function routerContextLine(routerId) {
    return `<span class="ctx-slot" data-router-ctx="${esc(routerId)}">${routerContextInner(routerId)}</span>`;
}

function routerContextInner(routerId) {
    const r = (store.routers || []).find(x => x.id === routerId);
    if (!r) return '';
    const m = deviceStatusMeta(r.status);
    return `<span class="meta-item"><span class="badge badge-${m.tone} badge-sm"><span class="dot"></span>${esc(m.label)}</span></span>
        <span class="meta-item">${icon('router', { size: 13 })}${esc(r.name)}</span>
        <span class="meta-item text-mono">${esc(r.ip)}</span>`;
}

// Re-render the context slots above whenever the store changes.
function refreshContextSlots() {
    const swap = (el, html) => { if (el._v !== html) { el._v = html; el.innerHTML = html; } };
    document.querySelectorAll('[data-olt-tabs]').forEach(el => swap(el, oltTabsInner(el.dataset.oltTabs, el.dataset.active)));
    document.querySelectorAll('[data-olt-ctx]').forEach(el => swap(el, oltContextInner(el.dataset.oltCtx)));
    document.querySelectorAll('[data-router-ctx]').forEach(el => swap(el, routerContextInner(el.dataset.routerCtx)));
}
