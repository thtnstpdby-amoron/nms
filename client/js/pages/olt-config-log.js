import { store } from '../core/store.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { mountConfigLogTable } from '../components/configLog.js';
import { oltTabsHtml, oltContextLine } from '../core/shell.js';
import { icon, pageHeader, emptyState } from '../utils/ui.js';

// Configuration history (config jobs) of the whole OLT.
export function renderOltConfigLogPage({ appView, routerId: oltId }) {
    if (!oltId || !hasAdminPrivileges(store.currentUser)) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'Configuration History' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available', desc: 'Configuration history requires administrator privileges.' })}</div></div>`;
        return () => {};
    }

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: '<span id="log-title">Configuration History</span>',
                subtitle: 'Every register, edit, remove and reboot job sent to this OLT, with the exact commands and their result.',
                backId: 'btn-back',
                backLabel: 'Back to OLT',
                meta: `<span id="log-ctx">${oltContextLine(oltId)}</span>`,
                actions: `<button id="btn-refresh" type="button" class="btn">${icon('refresh')}Refresh</button>`
            })}
            ${oltTabsHtml(oltId, 'config-log')}
            <section class="card" id="olt-log"></section>
        </div>
    `;

    const setTitle = () => {
        const ctx = document.getElementById('log-ctx');
        const html = oltContextLine(oltId);
        if (ctx && ctx._v !== html) { ctx._v = html; ctx.innerHTML = html; }
    };

    store.init();
    setTitle();
    const listener = () => setTitle();
    store.subscribe(listener);

    const log = mountConfigLogTable(document.getElementById('olt-log'), { oltId, limit: 100, showOnu: true, withToolbar: true });

    document.getElementById('btn-back').onclick = () => {
        window.location.hash = `#/olt-details?id=${encodeURIComponent(oltId)}`;
    };
    document.getElementById('btn-refresh').onclick = () => log.reload();

    return () => { log.destroy(); store.unsubscribe(listener); };
}
