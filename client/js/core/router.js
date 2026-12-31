import { renderDashboardPage } from '../pages/dashboard.js';
import { renderRouterDetailsPage } from '../pages/router-details.js';
import { renderOltDetailsPage } from '../pages/olt-details.js';
import { renderOnuDetailsPage } from '../pages/onu-details.js';
import { renderOnuDiscoveryPage } from '../pages/onu-discovery.js';
import { renderOnuRegisterPage } from '../pages/onu-register.js';
import { renderOnuRegisterAdvancedPage } from '../pages/onu-register-advanced.js';
import { renderOnuConfigPage } from '../pages/onu-config.js';
import { renderOltConfigLogPage } from '../pages/olt-config-log.js';
import { renderOltTopologyPage } from '../pages/olt-topology.js';
import { renderPppoePage } from '../pages/pppoe.js';
import { renderIpAddressesPage } from '../pages/ip-addresses.js';
import { renderUsersPage } from '../pages/users.js';
import { renderAreasPage } from '../pages/areas.js';
import { renderMyAccountPage } from '../pages/my-account.js';
import { initializePushNotifications } from './push.js';
import { renderActivityLogPage } from '../pages/activity-log.js';
import { renderBackupPage } from '../pages/backup.js';
import { renderServerUpdatePage } from '../pages/server-update.js';
import { store } from './store.js';
import { hasOltAccess, hasRouterAccess, canSeeAlerts, canSeeCustomers, canSeeJobs, canManagePlans, isSuperAdmin } from '../utils/roles.js';
import { renderOltPonParametersPage } from '../pages/olt-pon-parameters.js';
import { renderPonGridPage } from '../pages/pon-grid.js';
import { renderOltListPage } from '../pages/olt-list.js';
import { renderServicePlansPage } from '../pages/service-plans.js';
import { renderJobsPage } from '../pages/jobs.js';
import { renderJobPage } from '../pages/job.js';
import { renderClientsPage } from '../pages/clients.js';
import { renderClientPage } from '../pages/client.js';
import { renderHomePage } from '../pages/home.js';
import { renderAndroidAppPage } from '../pages/android-app.js';
import { renderRoutersPage } from '../pages/routers.js';
import { renderNotificationsPage } from '../pages/notifications.js';
import { mountShell, updateShell } from './shell.js';
import { icon, esc, emptyState } from '../utils/ui.js';

const routes = {
    '#/router-details': renderRouterDetailsPage,
    '#/olt-details': renderOltDetailsPage,
    '#/pppoe': renderPppoePage,
    '#/ip-addresses': renderIpAddressesPage,
    '#/users': renderUsersPage,
    '#/areas': renderAreasPage,
    '#/my-account': renderMyAccountPage,
    '#/activity-log': renderActivityLogPage,
    '#/backup': renderBackupPage,
    '#/server': renderServerUpdatePage,
    '#/olts': renderOltListPage,
    '#/map': renderMapPage,
    '#/clients': renderClientsPage,
    '#/client': renderClientPage,
    '#/job': renderJobPage,
    '#/plans': renderServicePlansPage,
    '#/jobs': renderJobsPage,
    '#/app': renderAndroidAppPage,
    '#/routers': renderRoutersPage,
    '#/notifications': renderNotificationsPage,
};

// Pages that need more than being signed in. The server refuses the data as
// well; this only avoids empty pages for an old or typed address.
const NEEDS = [
    [/^#\/(olts|olt-details)$/, hasOltAccess],
    [/^#\/olt\/[^/]+\/(?!map$)/, hasOltAccess],
    [/^#\/(routers|router-details|pppoe|ip-addresses)$/, hasRouterAccess],
    [/^#\/notifications$/, canSeeAlerts],
    [/^#\/clients?$/, canSeeCustomers],
    [/^#\/jobs?$/, canSeeJobs],
    [/^#\/plans$/, canManagePlans],
    [/^#\/(users|areas|backup|server|activity-log)$/, isSuperAdmin],
];

const appView = document.getElementById('app-view');
let currentViewCleanup = null;

function renderRouteError(err) {
    console.error('Page failed to render:', err);
    appView.innerHTML = `
        <div class="page">
            <div class="card">
                <div class="empty-state-block">
                    <div class="empty-icon">${icon('alertCircle', { size: 22 })}</div>
                    <div class="empty-title">This page could not be displayed</div>
                    <div class="empty-desc">${esc(err?.message || 'Unexpected error.')}</div>
                    <div class="empty-actions">
                        <button type="button" class="btn btn-primary" onclick="window.location.reload()">Reload</button>
                        <a class="btn" href="#/">Go to dashboard</a>
                    </div>
                </div>
            </div>
        </div>`;
}

// Addresses of the dashboard itself; anything else unknown is a wrong link.
const DASHBOARD_PATHS = new Set(['', '#', '#/', '#/dashboard']);

function renderNotFoundPage() {
    appView.innerHTML = `
        <div class="page">
            <div class="card">
                <div class="empty-state-block">
                    <div class="empty-icon">${icon('search', { size: 22 })}</div>
                    <div class="empty-title">Page not found</div>
                    <div class="empty-desc">This address does not match any page. The link may be old or mistyped.</div>
                    <div class="empty-actions"><a class="btn btn-primary" href="#/">Go to dashboard</a></div>
                </div>
            </div>
        </div>`;
    return () => {};
}

// Leaflet is only fetched when the map is opened. Without an OLT the map
// shows the network of every OLT.
function renderMapPage({ appView, oltId = null, params = null }) {
    let cancelled = false, cleanup = null;
    import('../pages/ftth-map.js').then(({ renderFtthMapPage }) => {
        if (!cancelled) cleanup = renderFtthMapPage({ appView, oltId, params });
    }).catch((err) => { if (!cancelled) renderRouteError(err); });
    return () => { cancelled = true; if (typeof cleanup === 'function') cleanup(); };
}

function renderNotForYou({ appView }) {
    appView.innerHTML = `<div class="page"><div class="card">${emptyState({ iconName: 'lock', title: 'Not available for your role', desc: 'Ask a SA(HAL) if you need this page.', actions: '<a class="btn btn-primary" href="#/">Go to dashboard</a>' })}</div></div>`;
    return () => {};
}

function handleRouting() {
    if (typeof currentViewCleanup === 'function') {
        try { currentViewCleanup(); } catch (err) { console.error('Page cleanup failed:', err); }
    }
    currentViewCleanup = null;

    appView.innerHTML = '';
    updateShell(window.location.hash || '#/');

    try {
        routeTo();
    } catch (err) {
        renderRouteError(err);
    }
}

function routeTo() {

    const hash = window.location.hash || '#/';
    const [path, queryString] = hash.split('?');

    const urlParams = new URLSearchParams(queryString);
    const routerId = urlParams.get('id');

    if (NEEDS.some(([test, allowed]) => test.test(path) && !allowed(store.currentUser))) {
        currentViewCleanup = renderNotForYou({ appView });
        return;
    }

    const onuPppoeMatch = path.match(/^#\/olt\/([^/]+)\/onu\/([^/]+)\/pppoe$/);

    if (onuPppoeMatch) {
        // The PPPoE client now lives inside the ONU details page.
        window.location.replace(`#/olt/${onuPppoeMatch[1]}/onu/${onuPppoeMatch[2]}`);
        return;
    }

    const discoveryMatch = path.match(/^#\/olt\/([^/]+)\/discovery$/);

    if (discoveryMatch) {
        currentViewCleanup = renderOnuDiscoveryPage({
            appView,
            routerId: decodeURIComponent(discoveryMatch[1])
        });
        return;
    }

    const registerMatch = path.match(/^#\/olt\/([^/]+)\/register$/);

    if (registerMatch) {
        currentViewCleanup = renderOnuRegisterPage({
            appView,
            routerId: decodeURIComponent(registerMatch[1]),
            params: urlParams
        });
        return;
    }

    // The previous full registration form (flow style, any VLAN / T-CONT profile).
    const registerAdvancedMatch = path.match(/^#\/olt\/([^/]+)\/register-advanced$/);

    if (registerAdvancedMatch) {
        currentViewCleanup = renderOnuRegisterAdvancedPage({
            appView,
            routerId: decodeURIComponent(registerAdvancedMatch[1]),
            params: urlParams
        });
        return;
    }

    const configLogMatch = path.match(/^#\/olt\/([^/]+)\/config-log$/);

    if (configLogMatch) {
        currentViewCleanup = renderOltConfigLogPage({
            appView,
            routerId: decodeURIComponent(configLogMatch[1])
        });
        return;
    }

    const onuConfigMatch = path.match(/^#\/olt\/([^/]+)\/onu\/([^/]+)\/config$/);

    if (onuConfigMatch) {
        currentViewCleanup = renderOnuConfigPage({
            appView,
            routerId: decodeURIComponent(onuConfigMatch[1]),
            onuIndex: decodeURIComponent(onuConfigMatch[2])
        });
        return;
    }

    const ponParametersMatch = path.match(/^#\/olt\/([^/]+)\/pon-parameters$/);

    if (ponParametersMatch) {
        currentViewCleanup = renderOltPonParametersPage({
            appView,
            routerId: decodeURIComponent(ponParametersMatch[1]) // In your app, routerId acts as the generic deviceId
        });
        return;
    }

    const ponGridMatch = path.match(/^#\/olt\/([^/]+)\/pon-grid$/);

    if (ponGridMatch) {
        currentViewCleanup = renderPonGridPage({
            appView,
            routerId: decodeURIComponent(ponGridMatch[1]),
            params: urlParams
        });
        return;
    }

    const ftthMapMatch = path.match(/^#\/olt\/([^/]+)\/map$/);

    if (ftthMapMatch) {
        currentViewCleanup = renderMapPage({ appView, oltId: decodeURIComponent(ftthMapMatch[1]), params: urlParams });
        return;
    }

    // ONU Bindings was removed (2026-12-25). An old bookmark goes to the
    // OLT's ONU Management page instead of silently opening the Dashboard.
    const oldBindingsMatch = path.match(/^#\/olt\/([^/]+)\/bindings$/);
    if (oldBindingsMatch) {
        window.location.replace(`#/olt-details?id=${oldBindingsMatch[1]}`);
        return;
    }

    const onuMatch = path.match(/^#\/olt\/([^/]+)\/onu\/([^/]+)$/);

    if (onuMatch) {
        currentViewCleanup = renderOnuDetailsPage({
            appView,
            routerId: decodeURIComponent(onuMatch[1]),
            onuIndex: decodeURIComponent(onuMatch[2])
        });
        return;
    }

    const topologyMatch = path.match(/^#\/olt\/([^/]+)\/topology$/);

    if (topologyMatch) {
        currentViewCleanup = renderOltTopologyPage({
            appView,
            routerId: decodeURIComponent(topologyMatch[1])
        });
        return;
    }

    if (path === '#/olt-details') {
        currentViewCleanup = renderOltDetailsPage({
            appView,
            routerId
        });
        return;
    }

    const renderPage = Object.hasOwn(routes, path) ? routes[path]
        : DASHBOARD_PATHS.has(path) ? (hasOltAccess(store.currentUser) ? renderDashboardPage : renderHomePage) : renderNotFoundPage;
    currentViewCleanup = renderPage({
        appView,
        routerId
    });
}

async function syncCurrentUser() {
    try {
        const res = await fetch('/api/session', { credentials: 'same-origin' });
        const body = await res.json();

        if (!res.ok || !body.authenticated) {
            sessionStorage.removeItem('currentUser');
            window.location.href = './login.html';
            return false;
        }

        const user = {
            id: body.id,
            username: body.username,
            role: body.role,
            areas: body.areas,
        };

        store.currentUser = user;
        sessionStorage.setItem('currentUser', JSON.stringify(user));
        return true;
    } catch (err) {
        // Without a confirmed user no page can be shown correctly.
        console.error('Failed to verify session:', err);
        sessionStorage.removeItem('currentUser');
        window.location.href = './login.html';
        return false;
    }
}

window.addEventListener('DOMContentLoaded', async () => {
    const ok = await syncCurrentUser();
    if (!ok) return;

    mountShell();
    handleRouting();

    initializePushNotifications().catch(err => {
        console.error('Push initialization failed:', err);
    });
});

window.addEventListener('hashchange', handleRouting);