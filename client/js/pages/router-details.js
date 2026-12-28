import { store } from '../core/store.js';
import { icon, pageHeader, deviceStatusBadge } from '../utils/ui.js';
import { routerTabsHtml } from '../core/shell.js';
import { formatBytes, getStatusColor } from '../utils/formatters.js';
import { mountTimeSeriesChart, updateTimeSeriesChart } from '../components/charts.js';
import { renderInterfaceCards } from '../components/cards.js';
import { openPingWindow } from '../components/pingTool.js';
import { createWindow } from '../components/windows.js';

export function renderRouterDetailsPage({ appView, routerId }) {
    if (!routerId) {
        appView.innerHTML = `<h3>Error: No Router ID provided.</h3>`;
        return;
    }

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: '<span id="detail-name">Loading…</span>',
                titleExtra: '<span id="detail-badge"></span>',
                backId: 'btn-back',
                backLabel: 'Back to routers',
                meta: `<span class="meta-item text-mono" id="detail-ip"></span><span class="meta-item">MikroTik RouterOS API</span>`,
                actions: `
                    <button id="btn-nav-ping" type="button" class="btn">${icon('terminal')}Ping</button>
                    <button id="btn-nav-arp" type="button" class="btn">${icon('list')}ARP table</button>
                    <button id="btn-nav-ip" type="button" class="btn btn-mobile-hide">${icon('globe')}IP addresses</button>
                    <button id="btn-nav-pppoe" type="button" class="btn btn-primary">${icon('key')}PPPoE</button>`
            })}
            ${routerTabsHtml(routerId, 'router-details')}
            <span id="detail-status" hidden></span>

            <div class="stat-strip">
                <div class="stat"><span class="stat-label">${icon('download', { size: 13 })}RX (live)</span><span class="stat-value text-mono" id="detail-rx">—</span></div>
                <div class="stat"><span class="stat-label">${icon('upload', { size: 13 })}TX (live)</span><span class="stat-value text-mono" id="detail-tx">—</span></div>
                <div class="stat"><span class="stat-label">${icon('cpu', { size: 13 })}CPU</span><span class="stat-value" id="detail-cpu">—</span></div>
                <div class="stat"><span class="stat-label">${icon('memory', { size: 13 })}Memory</span><span class="stat-value" id="detail-mem">—</span></div>
                <div class="stat"><span class="stat-label">${icon('network', { size: 13 })}Interfaces</span><span class="stat-value" id="detail-ifcount">—</span></div>
            </div>

            <section class="card">
                <div class="card-header"><div class="card-header-title">${icon('activity')}<h3>Traffic</h3></div><span class="card-header-desc" id="detail-chart-desc">Primary interface · last hour</span></div>
                <div class="card-body">
                    <div class="chart-box chart-box-lg"><canvas id="chart-ts-${routerId}"></canvas></div>
                </div>
            </section>

            <section class="section">
                <div class="section-head"><h3 class="section-title">Interfaces</h3><span class="text-xs text-muted">Live counters from the router</span></div>
                <div id="interface-root" class="iface-grid"></div>
            </section>
        </div>
    `;

    document.getElementById('btn-back').addEventListener('click', () => {
        window.location.hash = '#/routers';
    });

    document.getElementById('btn-nav-pppoe').addEventListener('click', () => {
        window.location.hash = `#/pppoe?id=${routerId}`;
    });

    document.getElementById('btn-nav-ip').addEventListener('click', () => {
        window.location.hash = `#/ip-addresses?id=${routerId}`;
    });

    document.getElementById('btn-nav-ping').addEventListener('click', () => {
        openPingWindow({ mode: 'router', routerId });
    });

    document.getElementById('btn-nav-arp').addEventListener('click', () => {
        let render;
        const win = createWindow({
            title: 'ARP Table', width: 760, height: 520, resizable: true,
            onClose: () => store.unsubscribe(render),
        });
        win.body.innerHTML = `<div class="table-container"><table class="data-table"><thead><tr><th>IP Address</th><th>MAC Address</th><th>Interface</th><th>Type</th><th>Complete</th></tr></thead><tbody></tbody></table></div>`;
        const body = win.body.querySelector('tbody');
        render = () => renderArp(store.arpList[routerId] || [], body);
        store.subscribe(render);
        render();
    });

    store.init();
    mountTimeSeriesChart(routerId);
    store.getRouterDetail(routerId);

    let requestedHistory = false;

    function renderArp(entries = [], body) {
        if (!body) return;
        body.replaceChildren();
        if (entries.length === 0) {
            const row = document.createElement('tr');
            row.innerHTML = '<td colspan="5" class="text-muted">No ARP entries reported yet.</td>';
            body.appendChild(row);
            return;
        }
        [...entries]
            .sort((a, b) => String(a.address || '').localeCompare(String(b.address || ''), undefined, { numeric: true }))
            .forEach(entry => {
                const row = document.createElement('tr');
                [entry.address, entry['mac-address'], entry.interface, entry.dynamic === 'true' || entry.dynamic === true ? 'Dynamic' : 'Static', entry.complete === 'true' || entry.complete === true ? 'Yes' : 'No']
                    .forEach(value => {
                        const cell = document.createElement('td');
                        cell.textContent = value ?? '-';
                        row.appendChild(cell);
                    });
                body.appendChild(row);
            });
    }

    const handleStoreUpdate = () => {
        const router = store.routers.find(r => r.id === routerId);
        if (!router) return;

        const isConnected = router.status === 'connected';

        document.getElementById('detail-name').textContent = router.name;
        document.getElementById('detail-ip').textContent = router.ip;
        const badge = deviceStatusBadge(router.status);
        const badgeEl = document.getElementById('detail-badge');
        if (badgeEl._v !== badge) { badgeEl._v = badge; badgeEl.innerHTML = badge; }

        if (isConnected && router.stats) {
            document.getElementById('detail-rx').textContent = formatBytes(router.stats.rx);
            document.getElementById('detail-tx').textContent = formatBytes(router.stats.tx);
            document.getElementById('detail-cpu').textContent = router.stats.cpu != null ? `${router.stats.cpu}%` : '—';
            document.getElementById('detail-mem').textContent = router.stats.mem != null ? `${router.stats.mem}%` : '—';
        } else {
            ['detail-rx', 'detail-tx', 'detail-cpu', 'detail-mem'].forEach(id => { document.getElementById(id).textContent = '—'; });
        }

        const interfaces = store.routerDetails[routerId]?.interfaces;
        if (interfaces) {
            const primaryInterface = interfaces.find(i =>
                !i.name.toLowerCase().includes('pppoe') &&
                !i.type.toLowerCase().includes('pppoe') &&
                !i.name.toLowerCase().includes('sstp') &&
                !i.type.toLowerCase().includes('sstp')
            );

            document.getElementById('detail-ifcount').textContent = String(interfaces.length);
            if (primaryInterface) {
                document.getElementById('detail-chart-desc').textContent = `${primaryInterface.name} · last hour`;
                if (!requestedHistory) {
                    requestedHistory = true;
                    store.requestHistory(routerId, primaryInterface.name, '1 Hour');
                }

                const historyData = store.historyCache[`${routerId}-${primaryInterface.name}`];
                if (historyData) {
                    updateTimeSeriesChart(routerId, historyData);
                }
            }

            const interfaceContainer = document.getElementById('interface-root');
            renderInterfaceCards(interfaceContainer, interfaces, routerId);
        }
    };

    store.subscribe(handleStoreUpdate);
    handleStoreUpdate();

    return () => {
        store.unsubscribe(handleStoreUpdate);
    };
}
