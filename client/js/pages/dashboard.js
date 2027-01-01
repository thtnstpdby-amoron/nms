// Network Overview — the NOC landing page.
//
// Every number on this page is computed from live backend data:
//  - OLT list + per-OLT summary/hardware: 'olt-list' WS broadcast
//  - ONU status breakdown (online / offline / LOS / unknown): per-ONU SNMP
//    `status` from 'get-olt-detail' (the app's only validated status source)
//  - Traffic: aggregate router RX/TX from the 'router-list' broadcast,
//    sampled while this page is open (no history is invented)
//  - Events: notification history + activity log REST endpoint

import { store } from '../core/store.js';
import { openAddOltWindow } from '../components/oltCards.js';
import { isSuperAdmin, hasRouterAccess, canSeeAlerts, canSeeJobs } from '../utils/roles.js';
import { mountJobsCard } from '../components/jobForm.js';
import { mountProblemsCard } from '../components/problemsCard.js';
import { formatBytes } from '../utils/formatters.js';
import { notificationItemHtml, openAlert } from '../core/shell.js';
import {
    icon, esc, pageHeader, deviceStatusBadge, isDeviceUp, onuHealthBucket,
    fmtNumber, fmtTime, fmtRelative, fmtTicks, vendorLabel, emptyState
} from '../utils/ui.js';

const DETAIL_REFRESH_MS = 30000;
const TRAFFIC_POINTS = 60;

function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function labelAction(action) {
    if (!action) return '—';
    return String(action).replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
}

export function renderDashboardPage({ appView }) {
    const user = store.currentUser;
    const alerts = canSeeAlerts(user);
    const isTechnician = !hasRouterAccess(store.currentUser);
    const canEdit = isSuperAdmin(store.currentUser);

    appView.innerHTML = `
        <div class="page dashboard">
            ${pageHeader({
                title: 'Network Overview',
                subtitle: 'Monitor your OLT infrastructure and GPON network status.',
                meta: `
                    <span class="meta-item" id="dash-ws"></span>
                    <span class="meta-item">${icon('clock', { size: 13 })}<span>Last update <span id="dash-updated">—</span></span></span>`,
                actions: `
                    <button id="dash-refresh" type="button" class="btn">${icon('refresh')}Refresh</button>
                    ${canEdit ? `<button id="dash-add-olt" type="button" class="btn btn-primary">${icon('plus')}Add OLT</button>` : ''}`
            })}

            <div id="dash-alerts" class="stack"></div>

            <div id="dash-jobs"></div>

            <section class="kpi-grid" id="dash-kpis" aria-label="Key metrics"></section>

            <div class="grid grid-dash">
                <section class="card" aria-labelledby="olt-status-title">
                    <div class="card-header">
                        <div class="card-header-title">${icon('olt')}<h3 id="olt-status-title">OLT Status</h3></div>
                        <div class="card-header-actions"><a class="btn btn-ghost btn-sm" href="#/olts">View all ${icon('chevronRight', { size: 14 })}</a></div>
                    </div>
                    <div class="card-body flush">
                        <div class="table-scroll">
                            <table class="data-table">
                                <thead><tr>
                                    <th>OLT</th><th>Status</th><th class="align-right">ONUs</th><th class="align-right">Online</th>
                                    <th class="align-right">Offline</th><th class="align-right">Weak RX</th><th>CPU / RAM</th><th>Uptime</th><th></th>
                                </tr></thead>
                                <tbody id="dash-olt-rows"></tbody>
                            </table>
                        </div>
                    </div>
                </section>

                <section class="card" aria-labelledby="health-title">
                    <div class="card-header">
                        <div class="card-header-title">${icon('activity')}<h3 id="health-title">ONU Health</h3></div>
                        <span class="card-header-desc" id="health-scope"></span>
                    </div>
                    <div class="card-body">
                        <div class="health-wrap">
                            <div class="donut-wrap"><canvas id="dash-donut" aria-label="ONU status distribution" role="img"></canvas>
                                <div class="donut-center"><span class="donut-value" id="donut-total">—</span><span class="donut-label">ONUs</span></div>
                            </div>
                            <ul class="legend" id="dash-legend"></ul>
                        </div>
                        <div class="health-note" id="health-note"></div>
                    </div>
                </section>
            </div>

            <div id="dash-problems"></div>

            <div class="grid grid-dash">
                ${isTechnician ? '' : `
                <section class="card" aria-labelledby="traffic-title">
                    <div class="card-header">
                        <div class="card-header-title">${icon('signal')}<h3 id="traffic-title">Network Traffic</h3>
                            <span class="badge badge-info badge-sm"><span class="dot"></span>Live</span></div>
                        <div class="card-header-actions">
                            <select id="traffic-source" class="input-field input-sm" aria-label="Traffic source" style="width:auto;min-width:170px;"></select>
                        </div>
                    </div>
                    <div class="card-body">
                        <div class="traffic-now">
                            <div class="traffic-stat"><span class="swatch" style="background:var(--chart-rx)"></span><span class="text-muted text-xs">RX (download)</span><strong id="traffic-rx">—</strong></div>
                            <div class="traffic-stat"><span class="swatch" style="background:var(--chart-tx)"></span><span class="text-muted text-xs">TX (upload)</span><strong id="traffic-tx">—</strong></div>
                        </div>
                        <div class="chart-box" id="traffic-box"><canvas id="dash-traffic"></canvas></div>
                        <div class="text-xs text-tertiary mt-sm">Aggregate interface throughput reported by MikroTik routers, sampled live since this page was opened. Per-interface history (1h / 12h / 2w) is on each router's page.</div>
                    </div>
                </section>`}

                <section class="card ${isTechnician ? 'span-all' : ''}" aria-labelledby="events-title" ${alerts ? '' : 'hidden'}>
                    <div class="card-header">
                        <div class="card-header-title">${icon('bell')}<h3 id="events-title">Recent Events</h3></div>
                        <div class="segmented" role="tablist">
                            <button type="button" class="is-active" data-ev="alerts" role="tab">Alerts</button>
                            ${canEdit ? '<button type="button" data-ev="activity" role="tab">Activity</button>' : ''}
                        </div>
                    </div>
                    <div class="card-body flush events-body" id="dash-events"></div>
                    <div class="card-footer"><span id="events-foot"></span><a class="btn btn-ghost btn-sm" id="events-link" href="#/notifications">Open ${icon('chevronRight', { size: 14 })}</a></div>
                </section>
            </div>
        </div>`;

    const $ = (id) => document.getElementById(id);
    let alive = true;
    let eventsTab = 'alerts';
    let activity = null;
    let activityError = null;
    let donut = null;
    let traffic = null;
    let trafficSource = 'all';
    const trafficSamples = [];
    const stopJobs = canSeeJobs(user) ? mountJobsCard($('dash-jobs'), { mine: !canEdit }) : null;
    const stopProblems = alerts ? mountProblemsCard($('dash-problems')) : null;
    let lastTrafficSig = '';

    /* ---------- data helpers ---------- */
    function onuBreakdown() {
        const olts = store.olts || [];
        let total = 0, online = 0, weak = 0;
        olts.forEach(o => {
            total += o.summary?.totalOnus || 0;
            online += o.summary?.onlineOnus || 0;
            weak += o.summary?.weakSignalOnus || 0;
        });
        // Only OLTs that are up are polled; a disconnected OLT keeps a zeroed summary.
        const connected = olts.filter(o => o.summary && isDeviceUp(o.status));
        const loaded = connected.filter(o => store.oltDetails[o.id]);
        const detailComplete = connected.length > 0 && loaded.length === connected.length;
        const b = { online: 0, offline: 0, los: 0, unknown: 0 };
        loaded.forEach(o => (store.oltDetails[o.id].onus || []).forEach(onu => { b[onuHealthBucket(onu.status)]++; }));
        return { total, online, weak, offline: total - online, buckets: b, detailComplete, connectedCount: connected.length };
    }

    function requestDetails() {
        (store.olts || []).forEach(o => { if (o.summary && isDeviceUp(o.status)) store.getOltDetail(o.id); });
    }

    /* ---------- KPIs ---------- */
    function kpi({ label, value, iconName, tone, foot = '', href = '', alert = false }) {
        const tag = href ? 'a' : 'div';
        return `
            <${tag} class="kpi tone-${tone} ${alert ? 'is-alert' : ''}" ${href ? `href="${href}"` : ''}>
                <div class="kpi-top"><span class="kpi-label">${esc(label)}</span><span class="kpi-icon">${icon(iconName)}</span></div>
                <div class="kpi-value">${value}</div>
                <div class="kpi-foot">${foot}</div>
            </${tag}>`;
    }

    function renderKpis(b) {
        const olts = store.olts || [];
        const up = olts.filter(o => isDeviceUp(o.status)).length;
        const down = olts.length - up;
        const pct = (n) => (b.total ? `${((n / b.total) * 100).toFixed(1)}% of ONUs` : '—');
        const pending = '<span class="skeleton" style="width:48px;height:26px;display:inline-block"></span>';
        const losVal = b.detailComplete ? fmtNumber(b.buckets.los) : (b.connectedCount ? pending : '—');
        const offCount = b.detailComplete ? b.buckets.offline : b.offline;

        const html = [
            kpi({ label: 'Total OLT', value: fmtNumber(olts.length), iconName: 'olt', tone: 'primary', href: '#/olts',
                foot: olts.length ? `${olts.filter(o => o.vendorProfile === 'zte300').length} ZTE C300` : 'No OLTs configured' }),
            kpi({ label: 'OLT Online', value: fmtNumber(up), iconName: 'plug', tone: down ? 'warning' : 'success',
                foot: down ? `<span class="text-danger">${down} offline or degraded</span>` : (olts.length ? 'All OLTs reachable' : '—') }),
            kpi({ label: 'Total ONU', value: fmtNumber(b.total), iconName: 'onu', tone: 'accent',
                foot: b.connectedCount < olts.length ? `${olts.length - b.connectedCount} OLT(s) not polled` : 'Across connected OLTs' }),
            kpi({ label: 'ONU Online', value: fmtNumber(b.online), iconName: 'checkCircle', tone: 'success', foot: pct(b.online) }),
            kpi({ label: 'ONU Offline', value: fmtNumber(offCount), iconName: 'wifiOff', tone: 'danger', alert: offCount > 0,
                foot: b.detailComplete ? 'Not online, excluding LOS' : 'Not online (incl. LOS)' }),
            kpi({ label: 'ONU LOS', value: losVal, iconName: 'lightningOff', tone: 'los', alert: b.detailComplete && b.buckets.los > 0,
                foot: b.detailComplete ? 'Loss of signal' : (b.connectedCount ? 'Loading per-ONU status…' : '—') })
        ].join('');
        const el = $('dash-kpis');
        if (el._last !== html) { el._last = html; el.innerHTML = html; }
    }

    /* ---------- alerts (reboot / disconnected) ---------- */
    function renderAlerts() {
        const olts = store.olts || [];
        const reboot = olts.filter(o => o.rebootAlert);
        const down = olts.filter(o => o.status === 'disconnected' || o.status === 'error');
        const parts = [];
        if (reboot.length) {
            parts.push(`
                <div class="alert alert-danger">${icon('alert', { size: 18 })}
                    <div class="alert-body"><div class="alert-title">Unexpected OLT reboot detected</div>
                    <div class="alert-text">${reboot.map(o => esc(o.name)).join(', ')} rebooted. Configuration not yet saved to flash may have been lost — review it on the OLT page.</div></div>
                    <div class="alert-actions">${reboot.slice(0, 3).map(o => `<a class="btn btn-sm" href="#/olt-details?id=${encodeURIComponent(o.id)}">Open ${esc(o.name)}</a>`).join('')}</div>
                </div>`);
        }
        if (down.length) {
            parts.push(`
                <div class="alert alert-warning">${icon('unplug', { size: 18 })}
                    <div class="alert-body"><div class="alert-title">${down.length} OLT${down.length > 1 ? 's' : ''} not connected</div>
                    <div class="alert-text">${down.map(o => esc(o.name)).join(', ')}. ONU counts for these devices are not included above.</div></div>
                    <div class="alert-actions"><a class="btn btn-sm" href="#/olts">Manage OLTs</a></div>
                </div>`);
        }
        const html = parts.join('');
        const el = $('dash-alerts');
        if (el._last !== html) { el._last = html; el.innerHTML = html; el.hidden = !html; }
    }

    /* ---------- OLT table ---------- */
    function renderOltTable() {
        const olts = (store.olts || []).slice().sort((a, b) =>
            Number(isDeviceUp(a.status)) - Number(isDeviceUp(b.status)) || String(a.name).localeCompare(String(b.name)));
        const tbody = $('dash-olt-rows');
        let html;
        if (!olts.length) {
            html = `<tr class="empty-state"><td colspan="9">${emptyState({
                iconName: 'olt', title: 'No OLTs configured',
                desc: canEdit ? 'Add your first OLT to start monitoring PON ports and ONUs.' : 'No OLTs are assigned to your POP areas yet.',
                actions: canEdit ? `<button type="button" class="btn btn-primary" data-act="add-olt">${icon('plus')}Add OLT</button>` : ''
            })}</td></tr>`;
        } else {
            html = olts.slice(0, 8).map(o => {
                const s = o.summary;
                const hw = o.hardware || {};
                const href = `#/olt-details?id=${encodeURIComponent(o.id)}`;
                return `
                    <tr class="data-row is-clickable" data-href="${href}">
                        <td><a class="cell-primary" href="${href}" style="color:inherit">${esc(o.name)}</a><span class="cell-sub text-mono">${esc(o.ip)} · ${esc(vendorLabel(o.vendorProfile))}</span></td>
                        <td>${deviceStatusBadge(o.status, { small: true })}${o.rebootAlert ? ' <span class="badge badge-danger badge-sm">Rebooted</span>' : ''}</td>
                        <td class="align-right td-num">${s ? fmtNumber(s.totalOnus) : '—'}</td>
                        <td class="align-right td-num">${s ? `<span class="text-success">${fmtNumber(s.onlineOnus)}</span>` : '—'}</td>
                        <td class="align-right td-num">${s ? `<span class="${s.offlineOnus ? 'text-danger' : ''}">${fmtNumber(s.offlineOnus)}</span>` : '—'}</td>
                        <td class="align-right td-num">${s ? `<span class="${s.weakSignalOnus ? 'text-warning' : ''}">${fmtNumber(s.weakSignalOnus)}</span>` : '—'}</td>
                        <td class="td-num">${hw.cpu != null ? `${hw.cpu}%` : '—'} / ${hw.ram != null ? `${hw.ram}%` : '—'}</td>
                        <td class="td-num">${fmtTicks(hw.uptime)}</td>
                        <td class="align-right"><a class="btn btn-ghost btn-icon btn-sm" href="${href}" aria-label="Open ${esc(o.name)}">${icon('chevronRight')}</a></td>
                    </tr>`;
            }).join('');
        }
        if (tbody._last !== html) { tbody._last = html; tbody.innerHTML = html; }
    }

    /* ---------- health donut ---------- */
    const HEALTH = [
        { key: 'online', label: 'Online', varName: '--color-success' },
        { key: 'offline', label: 'Offline', varName: '--color-danger' },
        { key: 'los', label: 'LOS', varName: '--color-los' },
        { key: 'unknown', label: 'Unknown', varName: '--color-neutral' }
    ];

    function renderHealth(b) {
        const counts = b.detailComplete ? b.buckets : { online: b.online, offline: b.offline, los: null, unknown: null };
        const total = b.total;
        const oltCount = (store.olts || []).length;
        $('donut-total').textContent = fmtNumber(total);
        $('health-scope').textContent = oltCount ? `${b.connectedCount} of ${oltCount} OLT${oltCount === 1 ? '' : 's'} polled` : '';

        const legend = HEALTH.map(h => {
            const v = counts[h.key];
            const pct = v != null && total ? ` <span class="text-tertiary">${((v / total) * 100).toFixed(1)}%</span>` : '';
            return `<li><span class="swatch" style="background:var(${h.varName})"></span><span class="legend-label">${h.label}</span><span class="legend-value">${v == null ? '<span class="text-tertiary">…</span>' : fmtNumber(v)}${pct}</span></li>`;
        }).join('') + `<li class="legend-extra"><span class="swatch" style="background:var(--color-warning)"></span><span class="legend-label">Weak RX <span class="text-tertiary">(online, &lt; −27 dBm)</span></span><span class="legend-value">${fmtNumber(b.weak)}</span></li>`;
        const lg = $('dash-legend');
        if (lg._last !== legend) { lg._last = legend; lg.innerHTML = legend; }

        $('health-note').textContent = b.detailComplete || !b.connectedCount
            ? ''
            : 'LOS and unknown counts appear once each OLT\'s per-ONU status has loaded.';

        if (typeof Chart === 'undefined') return;
        const data = HEALTH.map(h => counts[h.key] ?? 0);
        const colors = HEALTH.map(h => cssVar(h.varName));
        const empty = data.every(v => v === 0);
        if (!donut) {
            donut = new Chart($('dash-donut').getContext('2d'), {
                type: 'doughnut',
                data: { labels: empty ? ['No data'] : HEALTH.map(h => h.label), datasets: [{ data: empty ? [1] : data, backgroundColor: empty ? [cssVar('--color-bg-subtle')] : colors, borderWidth: 2, borderColor: cssVar('--color-surface'), hoverOffset: 3 }] },
                options: {
                    responsive: true, maintainAspectRatio: false, cutout: '74%', animation: { duration: 300 },
                    plugins: { legend: { display: false }, tooltip: { enabled: !empty, callbacks: { label: (c) => ` ${c.label}: ${c.parsed.toLocaleString()}` } } }
                }
            });
        } else {
            const ds = donut.data.datasets[0];
            ds.data = empty ? [1] : data;
            ds.backgroundColor = empty ? [cssVar('--color-bg-subtle')] : colors;
            ds.borderColor = cssVar('--color-surface');
            donut.data.labels = empty ? ['No data'] : HEALTH.map(h => h.label);
            donut.options.plugins.tooltip.enabled = !empty;
            donut.update('none');
        }
    }

    /* ---------- traffic ---------- */
    function renderTrafficSource() {
        const sel = $('traffic-source');
        if (!sel) return;
        const routers = store.routers || [];
        const key = routers.map(r => `${r.id}:${r.name}`).join('|');
        if (sel._key === key) return;
        sel._key = key;
        sel.innerHTML = `<option value="all">All routers (${routers.length})</option>` +
            routers.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('');
        if (![...sel.options].some(o => o.value === trafficSource)) trafficSource = 'all';
        sel.value = trafficSource;
    }

    function sampleTraffic() {
        const box = $('traffic-box');
        if (!box) return;
        const routers = store.routers || [];
        if (!routers.length) {
            if (box._last !== 'empty') {
                box._last = 'empty';
                traffic?.destroy(); traffic = null;
                box.innerHTML = emptyState({ iconName: 'router', title: 'No routers available', desc: 'Traffic is measured on MikroTik routers. Add one under Network Services → Routers to see live throughput.' });
            }
            $('traffic-rx').textContent = '—';
            $('traffic-tx').textContent = '—';
            return;
        }
        if (box._last === 'empty') { box._last = ''; box.innerHTML = '<canvas id="dash-traffic"></canvas>'; }

        const pick = trafficSource === 'all' ? routers : routers.filter(r => r.id === trafficSource);
        const live = pick.filter(r => r.status === 'connected' && r.stats);
        const sig = live.map(r => `${r.id}:${r.stats.rx}:${r.stats.tx}`).join('|') || `none:${pick.length}`;
        if (sig === lastTrafficSig) return;           // push only on a fresh broadcast
        lastTrafficSig = sig;
        const hasData = live.length > 0;
        const rx = live.reduce((a, r) => a + (Number(r.stats.rx) || 0), 0);
        const tx = live.reduce((a, r) => a + (Number(r.stats.tx) || 0), 0);
        trafficSamples.push({ t: new Date(), rx: hasData ? rx : null, tx: hasData ? tx : null });
        while (trafficSamples.length > TRAFFIC_POINTS) trafficSamples.shift();
        $('traffic-rx').textContent = hasData ? formatBytes(rx) : 'No data';
        $('traffic-tx').textContent = hasData ? formatBytes(tx) : 'No data';
        drawTraffic();
    }

    function drawTraffic() {
        if (typeof Chart === 'undefined' || !$('dash-traffic')) return;
        const labels = trafficSamples.map(s => fmtTime(s.t));
        const rxc = cssVar('--chart-rx');
        const txc = cssVar('--chart-tx');
        const grid = cssVar('--chart-grid');
        const tick = cssVar('--color-text-tertiary');
        if (!traffic || !traffic.canvas.isConnected) {
            traffic?.destroy();
            traffic = new Chart($('dash-traffic').getContext('2d'), {
                type: 'line',
                data: { labels, datasets: [
                    { label: 'RX', data: trafficSamples.map(s => s.rx), borderColor: rxc, backgroundColor: rxc + '1f', fill: true, tension: 0.3, borderWidth: 2, pointRadius: 0, spanGaps: false },
                    { label: 'TX', data: trafficSamples.map(s => s.tx), borderColor: txc, backgroundColor: 'transparent', tension: 0.3, borderWidth: 2, pointRadius: 0, spanGaps: false }
                ] },
                options: {
                    responsive: true, maintainAspectRatio: false, animation: false,
                    interaction: { mode: 'index', intersect: false },
                    plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: ${c.parsed.y == null ? 'no data' : formatBytes(c.parsed.y)}` } } },
                    scales: {
                        x: { grid: { display: false }, ticks: { color: tick, maxTicksLimit: 6, maxRotation: 0, font: { size: 11 } }, border: { display: false } },
                        y: { beginAtZero: true, grid: { color: grid }, border: { display: false }, ticks: { color: tick, maxTicksLimit: 5, font: { size: 11 }, callback: (v) => formatBytes(v) } }
                    }
                }
            });
        } else {
            traffic.data.labels = labels;
            traffic.data.datasets[0].data = trafficSamples.map(s => s.rx);
            traffic.data.datasets[1].data = trafficSamples.map(s => s.tx);
            traffic.update('none');
        }
    }

    /* ---------- events ---------- */
    async function loadActivity() {
        try {
            const res = await fetch('/api/activity-log?limit=8', { credentials: 'same-origin' });
            if (!res.ok) throw new Error('Could not load activity.');
            const data = await res.json();
            activity = data.logs || [];
            activityError = null;
        } catch (err) {
            activityError = err.message;
        }
        if (alive) renderEvents();
    }

    function renderEvents() {
        const el = $('dash-events');
        let html;
        if (eventsTab === 'alerts') {
            const items = store.notifications || [];
            html = items.length
                ? items.slice(0, 8).map(n => notificationItemHtml(n)).join('')
                : emptyState({ iconName: 'checkCircle', title: 'No recent alerts', desc: 'ONU offline, OLT and router disconnect events will appear here as they happen.' });
            $('events-foot').textContent = items.length ? `${store.unreadCount || 0} unread` : '';
            $('events-link').href = '#/notifications';
        } else {
            if (activityError) {
                html = emptyState({ iconName: 'alertCircle', title: 'Activity unavailable', desc: esc(activityError), actions: '<button type="button" class="btn btn-sm" data-act="retry-activity">Retry</button>' });
            } else if (!activity) {
                html = `<div class="loading-block"><span class="spinner"></span>Loading activity…</div>`;
            } else if (!activity.length) {
                html = emptyState({ iconName: 'activity', title: 'No activity recorded yet' });
            } else {
                const tone = { SUCCESS: 'success', FAILED: 'danger', WARNING: 'warning', INFO: 'neutral' };
                html = `<ul class="timeline">${activity.map(l => `
                    <li class="timeline-item">
                        <span class="timeline-dot tone-${tone[l.status] ?? 'neutral'}"></span>
                        <div class="timeline-body">
                            <div class="timeline-title">${esc(labelAction(l.action))} <span class="badge badge-neutral badge-sm">${esc(l.category ?? '')}</span>
                                ${l.status === 'FAILED' ? '<span class="badge badge-danger badge-sm">Failed</span>' : ''}</div>
                            <div class="timeline-meta">${esc(l.actor_username || 'system')} · <span title="${esc(new Date(l.created_at).toLocaleString())}">${esc(fmtRelative(l.created_at))}</span></div>
                        </div>
                    </li>`).join('')}</ul>`;
            }
            $('events-foot').textContent = '';
            $('events-link').href = '#/activity-log';
        }
        if (el._last !== html) { el._last = html; el.innerHTML = html; }
    }

    /* ---------- render loop ---------- */
    function render() {
        if (!alive) return;
        const b = onuBreakdown();
        renderKpis(b);
        renderAlerts();
        renderOltTable();
        renderHealth(b);
        renderTrafficSource();
        sampleTraffic();
        renderEvents();
        $('dash-updated').textContent = fmtTime(new Date());
    }

    let lastSummarySig = '';
    const onStore = () => {
        wsTick();
        const sig = (store.olts || []).map(o => `${o.id}:${o.status}:${o.summary?.totalOnus}:${o.summary?.onlineOnus}`).join('|');
        if (sig !== lastSummarySig) {
            const hadSig = !!lastSummarySig;
            lastSummarySig = sig;
            if (hadSig || !Object.keys(store.oltDetails).length) requestDetails();
        }
        render();
    };

    /* ---------- wiring ---------- */
    $('dash-refresh').onclick = () => {
        requestDetails();
        store.getNotifications();
        if (eventsTab === 'activity') loadActivity();
        render();
    };
    $('dash-add-olt')?.addEventListener('click', openAddOltWindow);
    appView.querySelector('.dashboard').addEventListener('click', (e) => {
        const alertId = e.target.closest('.notif-item')?.dataset.id;
        const alert = alertId && store.notifications.find(n => String(n.id) === alertId);
        if (alert) return openAlert(alert);
        if (e.target.closest('[data-act="add-olt"]')) openAddOltWindow();
        if (e.target.closest('[data-act="retry-activity"]')) { activity = null; activityError = null; renderEvents(); loadActivity(); }
        const row = e.target.closest('tr[data-href]');
        if (row && !e.target.closest('a, button')) window.location.hash = row.dataset.href;
    });
    appView.querySelectorAll('[data-ev]').forEach(b => b.addEventListener('click', () => {
        eventsTab = b.dataset.ev;
        appView.querySelectorAll('[data-ev]').forEach(x => x.classList.toggle('is-active', x === b));
        if (eventsTab === 'activity' && !activity) loadActivity();
        renderEvents();
    }));
    $('traffic-source')?.addEventListener('change', (e) => {
        trafficSource = e.target.value;
        trafficSamples.length = 0;
        lastTrafficSig = '';
        sampleTraffic();
    });

    const onTheme = () => {
        donut?.destroy(); donut = null;
        traffic?.destroy(); traffic = null;
        render();
        drawTraffic();
    };
    window.addEventListener('nms-theme-change', onTheme);

    const wsEl = $('dash-ws');
    const wsTick = () => {
        const open = store.ws && store.ws.readyState === WebSocket.OPEN;
        wsEl.innerHTML = open
            ? `<span class="status-dot is-up is-pulse"></span>Monitoring live`
            : `<span class="status-dot is-warn"></span>Connecting to monitoring…`;
    };

    store.init();
    store.loadAreas().catch(() => {});
    store.subscribe(onStore);
    requestDetails();
    const detailTimer = setInterval(requestDetails, DETAIL_REFRESH_MS);
    const wsTimer = setInterval(wsTick, 2000);
    wsTick();
    render();

    return () => {
        alive = false;
        stopJobs?.();
        stopProblems?.();
        store.unsubscribe(onStore);
        clearInterval(detailTimer);
        clearInterval(wsTimer);
        window.removeEventListener('nms-theme-change', onTheme);
        donut?.destroy();
        traffic?.destroy();
    };
}
