// Routers (MikroTik) — the router list that used to live on the dashboard.
// Same live cards (components/cards.js renderRouters), same add/edit/delete
// commands, area filter and drag-to-reorder (stored in 'customRouterOrder').

import { store } from '../core/store.js';
import { renderRouters } from '../components/cards.js';
import { openFormWindow } from '../components/windows.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { icon, esc, pageHeader, toast, emptyState, isDeviceUp, fmtNumber } from '../utils/ui.js';

export function renderRoutersPage({ appView }) {
    const isTechnician = ['technician', 'lead-technician'].includes(store.currentUser?.role);
    const canEdit = hasAdminPrivileges(store.currentUser);

    if (isTechnician) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'Routers' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available for your role', desc: 'Router management is available to administrators and viewers.' })}</div></div>`;
        return () => {};
    }

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Routers',
                subtitle: 'MikroTik routers providing PPPoE, IP and traffic data. Drag cards to reorder.',
                actions: canEdit ? `<button id="btn-show-add-desktop" type="button" class="btn btn-primary">${icon('plus')}Add Router</button>` : ''
            })}
            <div class="flex-row gap-3 flex-wrap">
                <div class="chip-row" id="router-area-tabs" role="group" aria-label="Filter by area"></div>
                <span class="grow"></span>
                <span class="text-xs text-muted" id="router-summary"></span>
            </div>
            <div id="router-list" class="list-container"></div>
        </div>`;

    const root = appView.querySelector('.page');
    const listEl = document.getElementById('router-list');
    const tabsEl = document.getElementById('router-area-tabs');
    let currentFilter = 'All';

    if (typeof Sortable !== 'undefined') {
        Sortable.create(listEl, {
            animation: 200,
            delay: 150,
            delayOnTouchOnly: true,
            ghostClass: 'sortable-ghost',
            forceFallback: true,
            fallbackClass: 'sortable-drag',
            swapThreshold: 0.65,
            filter: 'button, select, .empty-banner',
            preventOnFilter: false,
            onEnd() {
                const newOrder = Array.from(listEl.children).map(card => card.id.replace('router-card-', '')).filter(Boolean);
                localStorage.setItem('customRouterOrder', JSON.stringify(newOrder));
            }
        });
    }

    function applyFilter() {
        Array.from(listEl.children).forEach(card => {
            if (!card.id?.startsWith('router-card-')) return;
            const area = card.dataset.area || '';
            card.style.display = (currentFilter === 'All' || area === currentFilter) ? '' : 'none';
        });
    }

    function renderTabs() {
        const areas = store.areas || [];
        const tabs = ['All', ...areas];
        const key = `${tabs.join(',')}|${currentFilter}`;
        if (tabsEl._key !== key) {
            tabsEl._key = key;
            tabsEl.innerHTML = tabs.length > 1
                ? tabs.map(a => `<button type="button" class="chip ${a === currentFilter ? 'is-active' : ''}" data-area="${esc(a)}">${esc(a)}</button>`).join('')
                : '';
        }
        applyFilter();
    }

    function renderSummary() {
        const routers = store.routers || [];
        const up = routers.filter(r => isDeviceUp(r.status)).length;
        document.getElementById('router-summary').textContent = routers.length
            ? `${fmtNumber(up)} of ${fmtNumber(routers.length)} connected`
            : '';
    }

    tabsEl.addEventListener('click', (e) => {
        const b = e.target.closest('[data-area]');
        if (!b) return;
        currentFilter = b.dataset.area;
        renderTabs();
    });

    function handleAddRouterClick() {
        openFormWindow({
            title: 'Add Router',
            fields: [
                { id: 'r-name', label: 'Router name', placeholder: 'e.g. Core-BRAS-01' },
                { id: 'r-ip', label: 'IP address', placeholder: '192.168.88.1' },
                { id: 'r-port', label: 'API port', placeholder: 'API Port', type: 'number', value: 8728 },
                { id: 'r-user', label: 'Username', placeholder: 'API username' },
                { id: 'r-pass', label: 'Password', placeholder: 'API password', type: 'password' },
                { id: 'r-area', label: 'Area', placeholder: 'Area', type: 'datalist', options: store.areas }
            ],
            saveText: 'Add Router',
            onSave: (data) => {
                if (!data['r-name'] || !data['r-ip']) {
                    toast({ title: 'Name and IP are required', tone: 'danger' });
                    return false;
                }
                store.addRouter({
                    name: data['r-name'],
                    ip: data['r-ip'],
                    port: data['r-port'],
                    username: data['r-user'],
                    password: data['r-pass'],
                    area: data['r-area']
                });
                toast({ title: 'Router added', message: `Connecting to ${data['r-name']}…`, tone: 'success' });
            }
        });
    }

    root.querySelector('#btn-show-add-desktop')?.addEventListener('click', handleAddRouterClick);

    const onStore = () => {
        renderRouters();
        renderTabs();
        renderSummary();
    };

    store.init();
    store.loadAreas().catch(err => console.error('Failed to load areas:', err));
    store.subscribe(onStore);
    onStore();

    return () => store.unsubscribe(onStore);
}
