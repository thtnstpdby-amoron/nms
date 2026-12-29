// ONU detail view: full page (deep links) or the large modal opened from the
// ONU list (components/onuDetailModal.js). Same content and actions in both.
//
// Data sources, and nothing else:
//   - live state: store.oltDetails[oltId].onus (the server's SNMP poll cache;
//     re-read every 15 s while auto refresh is on, like the OLT's own poll)
//   - OLT CLI reads (admins, ZTE only, on demand): olt-get-onu-config,
//     olt-get-cards, olt-get-onu-lan
//   - router PPPoE session: the existing PPPoE section component
//   - history: the read-only /history endpoint (dialogs in components/onuActions.js,
//     inline Optical/Status History panels in components/onuHistoryPanels.js)
// Fields the backend does not collect are labelled as such, never filled in.

import { store } from '../core/store.js';
import { formatMac } from '../utils/formatters.js';
import { isSuperAdmin, canEditTopology, canSeeCustomers, canAssignJobs, canRequestJobs, canOpenOnuWeb } from '../utils/roles.js';
import { money, planSpeed } from '../components/servicePlans.js';
import { clientHref } from '../components/clients.js';
import { openJobForm } from '../components/jobForm.js';
import { oltSsh } from '../utils/oltSsh.js';
import { mountOnuPppoeSection } from '../components/onuPppoeSection.js';
import { mountConfigLogTable } from '../components/configLog.js';
import { mountOpticalHistory, mountStatusHistory } from '../components/onuHistoryPanels.js';
import { isolationBadge, ensureIsolationData, isolationState } from '../components/onuIsolation.js';
import {
    onuIdentity, onuCaps, onuHref, getStatusCli, showConfig, editOnu,
    rxHistory, statusHistory, copySerial, openOnuWeb, openOnuMenu, isOnuBusy, trafficMonitor, canReadTraffic
} from '../components/onuActions.js';
import {
    icon, esc, pageHeader, onuStatusBadge, onuStatusMeta, fmtDateTime, fmtRelative, fmtNumber,
    emptyState, RX_WEAK_DBM, RX_WARN_DBM
} from '../utils/ui.js';

const AUTO_REFRESH_MS = 15000;

function fmtDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    const parts = [];
    if (d) parts.push(`${d}d`);
    if (d || h) parts.push(`${h}h`);
    parts.push(`${m}m`);
    return parts.join(' ');
}

const validDate = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d; };

// RX quality, using the app's existing thresholds (RX_WARN_DBM / RX_WEAK_DBM).
function rxQuality(dbm, status) {
    if (dbm == null || Number.isNaN(Number(dbm))) return { tone: 'na', label: 'No reading' };
    if (status !== 'online') return { tone: 'na', label: 'Last reading' };
    if (dbm < RX_WEAK_DBM) return { tone: 'bad', label: 'Weak' };
    if (dbm < RX_WARN_DBM) return { tone: 'warn', label: 'Marginal' };
    return { tone: 'good', label: 'Good' };
}

const qBadge = (q) => `<span class="q-badge q-${q.tone}">${esc(q.label)}</span>`;
const notAvail = (why) => `<span class="text-tertiary" data-tip="${esc(why)}">Not available</span>`;

// Full-page route (deep links from PON monitoring, notifications, new tabs).
export function renderOnuDetailsPage({ appView, routerId: oltId, onuIndex }) {
    if (!oltId || !onuIndex) {
        appView.innerHTML = `<div class="page">${emptyState({ iconName: 'onu', title: 'ONU not found', desc: 'The link is missing the OLT or ONU.' })}</div>`;
        return () => {};
    }
    const view = mountOnuDetail(appView, { oltId, onuIndex, variant: 'page' });
    return () => view.destroy();
}

function pageHeadHtml() {
    return pageHeader({
        title: '<span id="onu-name" class="onu-title-name">Loading…</span>',
        titleExtra: '<span id="onu-status-badge"></span>',
        backId: 'btn-back',
        backLabel: 'Back to ONU list',
        meta: `<span class="meta-item text-mono" id="onu-ifname"></span>
               <span class="meta-item" id="onu-olt-name"></span>
               <span class="meta-item text-mono" id="onu-serial-meta"></span>`
    });
}

function modalHeadHtml() {
    return `
        <header class="onu-modal-head">
            <div class="onu-modal-ident">
                <div class="onu-modal-title"><h2 id="onu-name" class="onu-title-name">Loading…</h2><span id="onu-status-badge"></span></div>
                <div class="onu-modal-meta">
                    <span class="meta-item" id="onu-olt-name"></span>
                    <span class="meta-item" id="onu-loc"></span>
                    <span class="meta-item text-mono" id="onu-ifname"></span>
                    <span class="meta-item text-mono" id="onu-serial-meta"></span>
                </div>
            </div>
            <button type="button" class="icon-btn onu-modal-close" id="onu-modal-close" data-tip="Close (Esc)" aria-label="Close">${icon('x', { size: 18 })}</button>
        </header>`;
}

// Mounts the ONU detail view into `host`.
//   variant 'page'  : full page (replaces host content)
//   variant 'modal' : host is the modal box; onClose() asks the owner to close it
// Returns { destroy, isBusy }.
export function mountOnuDetail(host, { oltId, onuIndex, variant = 'page', onClose } = {}) {
    const isModal = variant === 'modal';
    const user = store.currentUser;
    const isAdmin = isSuperAdmin(user);
    let alive = true;
    let auto = true;
    let detailRef = null;
    let detailAt = null;
    let pollTimer = null;
    let historyLog = null;
    let cfgLog = null;
    let opticalHist = null;   // set once the view is built; render() may run first
    let activeTab = 'info';

    // OLT CLI reads for this ONU, once per page visit (or on explicit reload).
    const cli = { config: null, configErr: null, configLoading: false, cards: null, lan: null, lanErr: null, lanLoading: false };

    host.innerHTML = `
        <div class="${isModal ? 'onu-modal-inner' : 'page onu-page'} onu-detail">
            ${isModal ? modalHeadHtml() : pageHeadHtml()}

            <nav class="tabs onu-tabs" role="tablist" aria-label="ONU sections">
                <button type="button" class="tab is-active" data-tab="info" role="tab" aria-selected="true">${icon('info', { size: 15 })}Device info</button>
                <button type="button" class="tab" data-tab="wan" role="tab">${icon('globe', { size: 15 })}WAN</button>
                <button type="button" class="tab" data-tab="eth" role="tab">${icon('network', { size: 15 })}Ethernet ports</button>
                <button type="button" class="tab" data-tab="iphost" role="tab">${icon('hash', { size: 15 })}IP host</button>
                <button type="button" class="tab" data-tab="wifi" role="tab">${icon('wifi', { size: 15 })}WiFi</button>
                <button type="button" class="tab" data-tab="history" role="tab" id="tab-history" hidden>${icon('history', { size: 15 })}Config history</button>
            </nav>

            <div class="onu-statusbar">
                <span id="onu-live-badge"></span>
                <span class="text-sm text-muted" id="onu-updated">Waiting for data…</span>
                <span class="grow"></span>
                <button type="button" class="btn btn-ghost btn-sm" id="btn-auto" aria-pressed="true">${icon('play', { size: 14 })}<span>Auto refresh</span></button>
                <button type="button" class="icon-btn" id="btn-refresh" data-tip="Refresh now" aria-label="Refresh now">${icon('refresh')}</button>
            </div>

            <div class="onu-scroll">
            <div id="onu-alert"></div>

            <div class="tab-panel" data-panel="info">
                <div class="onu-cards">
                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('signal')}<h3>Optical signal</h3></div>
                            <button type="button" class="btn btn-ghost btn-sm" data-act="rx">${icon('activity', { size: 14 })}Signal history</button></div>
                        <div class="card-body">
                            <div class="optic-grid">
                                <div class="optic"><span class="optic-label">RX power <small>at ONU</small></span><span class="optic-value" id="v-rx">—</span><span id="q-rx"></span></div>
                                <div class="optic"><span class="optic-label">TX power <small>from ONU</small></span><span class="optic-value" id="v-tx">—</span><span class="text-xs text-tertiary">no threshold defined</span></div>
                                <div class="optic"><span class="optic-label">RX at OLT <small>upstream</small></span><span class="optic-value text-tertiary">—</span><span class="q-badge q-na" data-tip="Upstream RX at the OLT is not polled by this system.">Not polled</span></div>
                            </div>
                            <p class="text-xs text-muted mt-3">RX power is the light the ONU receives from the OLT (downstream). RX at OLT would be the light the OLT receives from this ONU (upstream). They are different measurements.
                            Grading: below ${RX_WARN_DBM} dBm is marginal, below ${RX_WEAK_DBM} dBm is weak.</p>
                            <dl class="kv kv-compact mt-2" id="optic-extra"></dl>
                        </div>
                    </section>

                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('clock')}<h3>Connection</h3></div>
                            <button type="button" class="btn btn-ghost btn-sm" data-act="statushist">${icon('history', { size: 14 })}Status history</button></div>
                        <div class="card-body"><dl class="kv" id="kv-conn"></dl></div>
                    </section>

                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('cpu')}<h3>Device</h3></div>
                            <span id="dev-cli-btn"></span></div>
                        <div class="card-body"><dl class="kv" id="kv-dev"></dl></div>
                    </section>

                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('mapPin')}<h3>ODP</h3></div></div>
                        <div class="card-body" id="odp-body"></div>
                    </section>

                    ${canSeeCustomers(user) ? `<section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('user')}<h3>Client</h3></div></div>
                        <div class="card-body" id="plan-body"></div>
                    </section>` : ''}
                </div>

                <div class="onu-hist-stack">
                    <section class="card" id="optical-hist"></section>
                    <div class="onu-hist-row">
                        <section class="card" id="status-hist"></section>
                        <section class="card cfg-hist-card" id="cfg-hist-card" hidden>
                            <div class="card-header"><div class="card-header-title">${icon('fileText')}<h3>Configuration History</h3></div>
                                <button type="button" class="btn btn-ghost btn-sm" data-act="cfg-all">View all</button></div>
                            <div id="cfg-hist"></div>
                        </section>
                    </div>
                </div>
            </div>

            <div class="tab-panel" data-panel="wan" hidden>
                <div class="onu-cards">
                    <section class="card" id="wan-olt-card">
                        <div class="card-header"><div class="card-header-title">${icon('layers')}<h3>WAN service on the OLT</h3></div>
                            <span id="wan-actions" class="card-header-actions"></span></div>
                        <div class="card-body" id="wan-olt"></div>
                    </section>
                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('globe')}<h3>PPPoE session (router)</h3></div></div>
                        <div class="card-body" id="pppoe-section"></div>
                    </section>
                </div>
                <div class="alert alert-neutral mt-4">${icon('info', { size: 18 })}<div class="alert-body"><div class="alert-text">
                    Gateway, DNS and the ONU's own WAN connection state are kept on the ONU itself. Reading them needs TR-069 (ACS) or OMCI management, which this system does not have, so they are not shown.</div></div></div>
            </div>

            <div class="tab-panel" data-panel="eth" hidden>
                <section class="card">
                    <div class="card-header"><div class="card-header-title">${icon('network')}<h3>Ethernet (LAN) ports</h3></div><span id="eth-actions"></span></div>
                    <div class="card-body" id="eth-body"></div>
                </section>
            </div>

            <div class="tab-panel" data-panel="iphost" hidden>
                <section class="card">
                    <div class="card-header"><div class="card-header-title">${icon('hash')}<h3>IP host</h3></div></div>
                    <div class="card-body" id="iphost-body"></div>
                </section>
            </div>

            <div class="tab-panel" data-panel="wifi" hidden>
                <section class="card"><div class="card-body">
                    ${emptyState({ iconName: 'wifi', title: 'WiFi settings are not available here', desc: 'SSID, band, security, channel and client counts live on the ONU. The OLT does not expose them over the SNMP tables or CLI commands this system uses; that needs TR-069 or OMCI management, which is not implemented. This is not an error with this ONU.' })}
                </div></section>
            </div>

            <div class="tab-panel" data-panel="history" hidden><section class="card" id="onu-history"></section></div>
            </div>

            <div class="onu-actionbar" id="onu-actionbar"></div>
        </div>`;

    const page = host.querySelector('.onu-detail');
    const $ = (id) => page.querySelector(`#${id}`);
    const setHtml = (el, html) => { if (el && el._v !== html) { el._v = html; el.innerHTML = html; } };
    const caps = () => onuCaps(oltId);

    /* ------------------------------------------------------------ tabs */
    const tabs = page.querySelectorAll('[data-tab]');
    function selectTab(name) {
        activeTab = name;
        tabs.forEach(x => { x.classList.toggle('is-active', x.dataset.tab === name); x.setAttribute('aria-selected', String(x.dataset.tab === name)); });
        page.querySelectorAll('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== name; });
        if (name === 'history' && !historyLog) historyLog = mountConfigLogTable($('onu-history'), { oltId, onuIndex, limit: 50 });
        if (name === 'wan' && caps().cli && !cli.config && !cli.configLoading && !cli.configErr) loadConfig();
        render();
    }
    tabs.forEach(t => t.addEventListener('click', () => selectTab(t.dataset.tab)));

    /* ------------------------------------------------- on-demand CLI */
    async function loadConfig() {
        if (cli.configLoading) return;
        cli.configLoading = true; cli.configErr = null;
        render();
        try {
            const [cfg, cards] = await Promise.all([
                oltSsh('olt-get-onu-config', { oltId, onuIndex }, { timeoutMs: 90000 }),
                cli.cards ? Promise.resolve(cli.cards) : oltSsh('olt-get-cards', { oltId }, { timeoutMs: 60000 }).catch(() => null)
            ]);
            if (!alive) return;
            cli.config = cfg; cli.cards = cards;
        } catch (err) {
            if (!alive) return;
            cli.configErr = err.message;
        } finally {
            cli.configLoading = false;
            if (alive) render();
        }
    }

    async function loadLan() {
        if (cli.lanLoading) return;
        cli.lanLoading = true; cli.lanErr = null;
        render();
        try {
            const res = await oltSsh('olt-get-onu-lan', { oltId, onuIndex }, { timeoutMs: 60000 });
            if (alive) cli.lan = { ...res, readAt: new Date() };
        } catch (err) {
            if (alive) cli.lanErr = err.message;
        } finally {
            cli.lanLoading = false;
            if (alive) render();
        }
    }

    /* ---------------------------------------------------------- render */
    function render() {
        if (!alive) return;
        opticalHist?.updateLive();
        const id = onuIdentity(oltId, onuIndex);
        const { olt, onu } = id;
        const c = caps();

        $('tab-history').hidden = !c.cli;
        // Configuration History beside Status History: only OLTs with CLI jobs.
        if (c.cli && !cfgLog) { $('cfg-hist-card').hidden = false; cfgLog = mountConfigLogTable($('cfg-hist'), { oltId, onuIndex, limit: 10 }); }

        const detail = store.oltDetails?.[oltId];
        if (detail && detail !== detailRef) { detailRef = detail; detailAt = Date.now(); }

        if (olt) setHtml($('onu-olt-name'), isModal ? `${icon('olt', { size: 13 })}<span>${esc(olt.name)}</span>` : `${icon('olt', { size: 13 })}<a href="${onuHref.list(oltId)}">${esc(olt.name)}</a>`);
        $('onu-ifname').textContent = id.ifName;
        if (isModal) {
            const loc = id.loc;
            $('onu-loc').textContent = loc ? `Slot ${loc.slot} · PON ${loc.pon} · ONU ID ${loc.onuId}`
                : (id.onu?.ponLabel ? `PON ${id.onu.ponLabel} · ONU ID ${id.onu.onuId ?? '?'}` : '');
        }
        updateAge();

        if (!detail) return;

        if (!onu) {
            $('onu-name').textContent = 'ONU not found';
            setHtml($('onu-alert'), `<div class="alert alert-warning" id="onu-missing">${icon('alert', { size: 18 })}
                <div class="alert-body"><div class="alert-title">This ONU is not in the OLT's latest poll</div>
                <div class="alert-text">It may have been deleted or registered again under another ONU ID.</div></div>
                <div class="alert-actions">${isModal ? '<button type="button" class="btn btn-sm" data-act="close">Close</button>' : `<a class="btn btn-sm" href="${onuHref.list(oltId)}">Back to ONU list</a>`}</div></div>`);
            setHtml($('onu-actionbar'), '');
            return;
        }

        const name = onu.name || onu.displaySerial || `ONU ${onu.onuId ?? ''}`;
        $('onu-name').textContent = name;
        $('onu-name').title = name;
        $('onu-serial-meta').textContent = id.serial ?? '';
        setHtml($('onu-status-badge'), onuStatusBadge(onu.status));
        setHtml($('onu-live-badge'), onuStatusBadge(onu.status));

        const meta = onuStatusMeta(onu.status);
        setHtml($('onu-alert'), onu.status === 'online' ? '' : `
            <div class="alert alert-${meta.tone === 'neutral' ? 'neutral' : meta.tone === 'info' ? 'info' : 'danger'}">${icon(onu.status === 'los' ? 'lightningOff' : 'wifiOff', { size: 18 })}
                <div class="alert-body"><div class="alert-title">ONU is ${esc(meta.label.toLowerCase())}</div>
                <div class="alert-text">${onu.lastOfflineReason ? `Last offline reason reported by the OLT: <strong>${esc(onu.lastOfflineReason)}</strong>. ` : ''}Optical values are the last readings reported.</div></div></div>`);

        renderInfo(onu, id, c);
        if (activeTab === 'wan') renderWan(onu, c);
        if (activeTab === 'eth') renderEth(c);
        if (activeTab === 'iphost') renderIpHost(onu);
        renderActionBar(c);
        pppoeSection.update(onu, { isZte: c.isZte });
    }

    function renderInfo(onu, id, c) {
        const q = rxQuality(onu.rxPowerDbm, onu.status);
        setHtml($('v-rx'), onu.rxPowerDbm != null ? `<span class="pm-rx rx-${q.tone}">${Number(onu.rxPowerDbm).toFixed(2)}</span><small> dBm</small>` : '—');
        setHtml($('q-rx'), qBadge(q));
        setHtml($('v-tx'), onu.txPowerDbm != null ? `${Number(onu.txPowerDbm).toFixed(2)}<small> dBm</small>` : '—');
        const ex = [];
        if (onu.temperatureC != null) ex.push(['Temperature', `${Number(onu.temperatureC).toFixed(1)} °C`]);
        if (onu.voltageV != null) ex.push(['Supply voltage', `${Number(onu.voltageV).toFixed(2)} V`]);
        if (onu.biasCurrentmA != null) ex.push(['Bias current', `${Number(onu.biasCurrentmA).toFixed(2)} mA`]);
        setHtml($('optic-extra'), ex.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join(''));
        $('optic-extra').hidden = !ex.length;

        const lastOn = validDate(onu.lastOnline);
        const lastOff = validDate(onu.lastOffline);
        const when = (d) => d ? `${esc(fmtDateTime(d))} <span class="text-tertiary">(${esc(fmtRelative(d))})</span>` : '—';
        const conn = [
            ['Status', onuStatusBadge(onu.status, { small: true })],
            ['Last online', when(lastOn)],
            ['Last offline', when(lastOff)],
            ['Last offline reason', onu.lastOfflineReason ? `<span class="val-chip">${esc(onu.lastOfflineReason)}</span>` : '—'],
            ['Online for', onu.status === 'online' && lastOn ? `<span id="v-uptime">${fmtDuration(Date.now() - lastOn.getTime())}</span>` : '—'],
            ['Service isolation', isolationBadge(oltId, onu)]
        ];
        ensureIsolationData([onu]);
        setHtml($('kv-conn'), conn.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join(''));

        const form = cli.config?.form;
        const card = id.loc && cli.cards?.cards?.find(x => Number(x.slot) === id.loc.slot);
        const cliCell = (val) => {
            if (val) return esc(val);
            if (!c.cli) return notAvail('Read from the OLT CLI, which is only for SA(HAL).');
            if (cli.configLoading) return '<span class="text-tertiary">Reading…</span>';
            if (cli.configErr) return `<span class="text-danger" data-tip="${esc(cli.configErr)}">Read failed</span>`;
            return cli.config ? '—' : '<span class="text-tertiary">Not read yet</span>';
        };
        const mac = formatMac(onu.mac);
        const dev = [
            ['Serial number', `<span class="text-mono">${esc(id.serial ?? '—')}</span>`],
            ['Type (reported)', esc(onu.model ?? '—')],
            ['Type (configured)', cliCell(form?.onuType)],
            ['Vendor', esc(onu.vendor ?? '—')],
            ['Distance', onu.distanceMeters != null ? `${fmtNumber(onu.distanceMeters)} m` : '—'],
            ['OLT card', card ? `${esc(card.realType || card.cfgType)} <span class="text-tertiary">· slot ${esc(card.slot)}${card.status ? ` · ${esc(card.status)}` : ''}</span>` : cliCell(null)],
            ['Software', onu.softwareVersion ? `<span class="text-mono">${esc(onu.softwareVersion)}</span>` : '—'],
            ['Hardware', onu.hardwareVersion ? `<span class="text-mono">${esc(onu.hardwareVersion)}</span>` : '—'],
            ['MAC address', mac ? `<span class="text-mono">${esc(mac)}</span>` : '—'],
            ...(onu.description ? [['Description', esc(onu.description)]] : [])
        ];
        setHtml($('kv-dev'), dev.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join(''));
        setHtml($('dev-cli-btn'), c.cli && !cli.config ? `<button type="button" class="btn btn-ghost btn-sm" data-act="readcli" ${cli.configLoading ? 'disabled' : ''}>${icon('terminal', { size: 14 })}${cli.configLoading ? 'Reading…' : 'Read from OLT'}</button>` : '');

        const odpHtml = onu.odpName ? `
            <dl class="kv">
                <dt>ODP</dt><dd><strong>${esc(onu.odpName)}</strong></dd>
                <dt>Area</dt><dd>${esc(onu.areaName ?? '—')}</dd>
                <dt>ODP port</dt><dd>${notAvail('The port number on the ODP splitter is not stored by this system.')}</dd>
            </dl>` : `
            <div class="empty-inline">${icon('mapPin', { size: 18 })}<div><strong>Not mapped to an ODP</strong>
                <div class="text-sm text-muted">This ONU has not been assigned to an ODP yet.${canEditTopology(user) ? (isModal ? ' Assign it from the ONU list (right-click the row → Assign to ODP).' : ` Assign it from the <a href="${onuHref.list(oltId)}">ONU list</a> (right-click → Assign to ODP).`) : ''}</div></div></div>
            ${onu.areaName ? `<dl class="kv mt-3"><dt>Area</dt><dd>${esc(onu.areaName)}</dd></dl>` : ''}`;
        setHtml($('odp-body'), odpHtml);

        const plan = onu.servicePlan;
        setHtml($('plan-body'), `<dl class="kv">
            <dt>Client</dt><dd>${onu.customer ? `<a href="${clientHref(onu.customer.id)}"><strong>${esc(onu.customer.name)}</strong></a> ${esc(onu.customer.code)}` : '<span class="text-tertiary">No client yet. Add one on the Clients page.</span>'}</dd>
            <dt>Plan</dt><dd>${plan ? `<strong>${esc(plan.name)}</strong>` : '<span class="text-tertiary">No plan</span>'}</dd>
            ${plan ? `<dt>Price per month</dt><dd>${esc(money(plan.price, plan.currency))}</dd>${planSpeed(plan) ? `<dt>Speed (down / up)</dt><dd>${esc(planSpeed(plan))}</dd>` : ''}` : ''}
            <dt>PPPoE account</dt><dd>${onu.pppoeUsername ? esc(onu.pppoeUsername) : '<span class="text-tertiary">Not linked</span>'}</dd></dl>`);
    }

    function renderWan(onu, c) {
        if (!c.isZte) {
            setHtml($('wan-actions'), '');
            setHtml($('wan-olt'), '<p class="text-sm text-muted">WAN provisioning is read over the CLI only for ZTE C300 OLTs.</p>');
            return;
        }
        if (!c.cli) {
            setHtml($('wan-actions'), '');
            setHtml($('wan-olt'), `<p class="text-sm text-muted">The ONU's WAN service is read from the OLT CLI, which is only for SA(HAL).</p>${onu.ipAddress ? `<dl class="kv mt-2"><dt>IP address (SNMP)</dt><dd class="text-mono">${esc(onu.ipAddress)}</dd></dl>` : ''}`);
            return;
        }
        setHtml($('wan-actions'), `
            <button type="button" class="btn btn-ghost btn-sm" data-act="readcli" ${cli.configLoading ? 'disabled' : ''} data-tip="Read the ONU configuration from the OLT again">${icon('refresh', { size: 14 })}Reload</button>
            <a class="btn btn-sm" href="${onuHref.config(oltId, onuIndex)}">${icon('sliders', { size: 14 })}Edit configuration</a>`);

        if (cli.configLoading && !cli.config) { setHtml($('wan-olt'), `<div class="loading-inline">${icon('refresh', { size: 14, cls: 'spin' })}Reading the ONU configuration from the OLT…</div>`); return; }
        if (cli.configErr) { setHtml($('wan-olt'), `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">Could not read from the OLT</div><div class="alert-text">${esc(cli.configErr)}</div></div></div>`); return; }
        if (!cli.config) { setHtml($('wan-olt'), `<button type="button" class="btn" data-act="readcli">${icon('terminal', { size: 14 })}Read WAN service from OLT</button>`); return; }
        if (!cli.config.exists) { setHtml($('wan-olt'), emptyState({ iconName: 'layers', title: 'No configuration on the OLT', desc: 'The OLT returned no configuration for this ONU.' })); return; }

        const s = cli.config.summary ?? {};
        const f = cli.config.form ?? {};
        const user_ = f.pppoeUsername || s.pppoeUsername;
        const rows = [
            ['Connection type', user_
                ? '<span class="badge badge-info badge-sm">PPPoE</span> <span class="text-xs text-tertiary">login configured on the ONU (routed)</span>'
                : '<span class="badge badge-neutral badge-sm">No PPPoE login</span> <span class="text-xs text-tertiary">bridge, DHCP or static: not visible in the OLT config</span>'],
            ['Config style', f.style ? (f.style === 'service' ? 'Service (wan-ip)' : 'Flow') : '—'],
            ['PPPoE username', user_ ? `<span class="text-mono">${esc(user_)}</span>` : '—'],
            ['PPPoE password', user_ ? (f.pppoePasswordSet ? '<span class="text-tertiary">Set · hidden</span>' : '—') : '—'],
            ['Services', s.services?.length ? s.services.map(x => `<span class="val-chip">${esc(x.name)} · gemport ${esc(x.gemport)} · VLAN ${esc(x.vlan)}</span>`).join(' ') : '—'],
            ['Service-port VLAN', s.vlans?.length ? s.vlans.map(v => `<span class="val-chip">user VLAN ${esc(v.userVlan)} → VLAN ${esc(v.vlan)}</span>`).join(' ') : '—'],
            ['T-CONT profile', esc(f.tcontProfile ?? s.tcontProfile ?? '—')],
            ['Downstream profile', esc(f.downProfile ?? '—')],
            ['VLAN profile', esc(f.vlanProfile ?? '—')],
            ['IP address (SNMP)', onu.ipAddress ? `<span class="text-mono">${esc(onu.ipAddress)}</span>` : '—']
        ];
        setHtml($('wan-olt'), `<dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
            ${(cli.config.warnings || []).length ? `<p class="text-xs text-tertiary mt-2">${cli.config.warnings.map(esc).join('<br>')}</p>` : ''}`);
    }

    function renderEth(c) {
        if (!c.cli) {
            setHtml($('eth-actions'), '');
            setHtml($('eth-body'), emptyState({ iconName: 'network', title: 'Only for SA(HAL)', desc: 'LAN port state is read from the OLT CLI, which only SA(HAL) can use.' }));
            return;
        }
        setHtml($('eth-actions'), cli.lan || cli.lanErr ? `<button type="button" class="btn btn-ghost btn-sm" data-act="readlan" ${cli.lanLoading ? 'disabled' : ''}>${icon('refresh', { size: 14 })}Read again</button>` : '');
        if (cli.lanLoading) { setHtml($('eth-body'), `<div class="loading-inline">${icon('refresh', { size: 14, cls: 'spin' })}Reading LAN ports from the OLT…</div>`); return; }
        if (cli.lanErr) { setHtml($('eth-body'), `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">Could not read LAN ports</div><div class="alert-text">${esc(cli.lanErr)}</div></div></div>`); return; }
        if (!cli.lan) {
            setHtml($('eth-body'), emptyState({ iconName: 'network', title: 'LAN ports have not been read', desc: 'Reading sends one show command to the OLT. Link state per port is shown if the OLT supports it.', actions: `<button type="button" class="btn" data-act="readlan">${icon('terminal', { size: 14 })}Read LAN ports</button>` }));
            return;
        }
        if (!cli.lan.supported) {
            setHtml($('eth-body'), emptyState({ iconName: 'info', title: 'Not available for this ONU / OLT', desc: esc(cli.lan.reason) }));
            return;
        }
        setHtml($('eth-body'), `
            ${cli.lan.warning ? `<div class="alert alert-warning mb-3">${icon('alert', { size: 16 })}<div class="alert-body"><div class="alert-text">${esc(cli.lan.warning)}</div></div></div>` : ''}
            <div class="eth-grid">${cli.lan.ports.map(p => `
                <div class="eth-port ${p.link === 'up' ? 'is-up' : 'is-down'}">
                    <div class="eth-port-head"><strong>LAN ${esc(p.port)}</strong>${p.link === 'up' ? '<span class="badge badge-success badge-sm"><span class="dot"></span>Up</span>' : '<span class="badge badge-danger badge-sm"><span class="dot"></span>Down</span>'}</div>
                    <dl class="kv kv-compact">
                        <dt>Speed</dt><dd>${esc(p.speed ?? '—')}</dd>
                        <dt>Duplex</dt><dd>${esc(p.duplex ?? '—')}</dd>
                        ${p.mac ? `<dt>MAC</dt><dd class="text-mono">${esc(p.mac)}</dd>` : ''}
                    </dl>
                </div>`).join('')}</div>
            <p class="text-xs text-tertiary mt-3">Read ${esc(fmtDateTime(cli.lan.readAt))}. Negotiation and per-port traffic counters are not returned by the OLT command this system uses.</p>`);
    }

    function renderIpHost(onu) {
        setHtml($('iphost-body'), `
            <dl class="kv">
                <dt>ONU IP host (SNMP)</dt><dd>${onu.ipAddress ? `<span class="text-mono">${esc(onu.ipAddress)}</span>` : '—'}</dd>
            </dl>
            <div class="empty-inline mt-4">${icon('info', { size: 18 })}<div><strong>Devices behind the ONU are not listed</strong>
                <div class="text-sm text-muted">The OLT only reports the ONU's own IP host address above. Hostnames, MAC/IP leases and connected devices on the subscriber side need TR-069 or a DHCP-server source, which this system does not have. The PPPoE session address is on the WAN tab.</div></div></div>`);
    }

    /* ------------------------------------------------------ action bar */
    function renderActionBar(c) {
        const traffic = canReadTraffic();
        setHtml($('onu-actionbar'), c.cli ? `
            <a class="btn btn-primary" href="${onuHref.config(oltId, onuIndex)}">${icon('sliders')}<span>Configuration</span></a>
            <button type="button" class="btn" data-act="edit">${icon('edit')}<span>Edit</span></button>
            ${traffic ? `<button type="button" class="btn" data-act="traffic">${icon('activity')}<span>Traffic</span></button>` : ''}
            <button type="button" class="btn" data-act="status">${icon('terminal')}<span>Get status</span></button>
            <button type="button" class="btn" data-act="showconfig">${icon('fileText')}<span>Show config</span></button>
            <button type="button" class="btn" data-act="web">${icon('globe')}<span>Web page</span></button>
            ${jobButton()}
            <button type="button" class="btn" data-act="more" aria-haspopup="menu" aria-expanded="false">${icon('moreH')}<span>Actions</span>${icon('chevronDown', { size: 14 })}</button>`
            : `
            <button type="button" class="btn" data-act="rx">${icon('signal')}<span>Signal history</span></button>
            <button type="button" class="btn" data-act="statushist">${icon('history')}<span>Status history</span></button>
            ${traffic ? `<button type="button" class="btn" data-act="traffic">${icon('activity')}<span>Traffic</span></button>` : ''}
            <button type="button" class="btn" data-act="copy">${icon('copy')}<span>Copy serial</span></button>
            ${jobButton()}
            ${!canOpenOnuWeb(user) ? '' : `<button type="button" class="btn" data-act="web">${icon('globe')}<span>Web page</span></button>`}`);
    }

    function jobButton() {
        const label = canAssignJobs(user) ? 'New job' : canRequestJobs(user) ? 'Request job' : null;
        return label ? `<button type="button" class="btn" data-act="job">${icon('list')}<span>${label}</span></button>` : '';
    }

    page.addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]');
        if (!b || b.disabled) return;
        const act = b.dataset.act;
        if (act === 'rx') rxHistory(oltId, onuIndex);
        else if (act === 'statushist') statusHistory(oltId, onuIndex);
        else if (act === 'web') openOnuWeb(oltId, onuIndex);
        else if (act === 'job') openJobForm({ customerId: onuIdentity(oltId, onuIndex).onu?.customer?.id });
        else if (act === 'copy') copySerial(oltId, onuIndex);
        else if (act === 'traffic') trafficMonitor(oltId, onuIndex);
        else if (act === 'status') getStatusCli(oltId, onuIndex);
        else if (act === 'showconfig') showConfig(oltId, onuIndex);
        else if (act === 'edit') editOnu(oltId, onuIndex, { onApplied: () => { cli.config = null; if (activeTab === 'wan') loadConfig(); else render(); } });
        else if (act === 'readcli') loadConfig();
        else if (act === 'readlan') loadLan();
        else if (act === 'close') onClose?.();
        else if (act === 'cfg-all') selectTab('history');
        else if (act === 'more') openOnuMenu(b, { oltId, onuIndex, skip: ['view', 'config', 'showconfig', 'edit', 'status', 'traffic'] });
    });

    /* ------------------------------------------------- age / refresh */
    function updateAge() {
        const el = $('onu-updated');
        if (!el) return;
        if (!detailAt) { el.textContent = 'Waiting for data…'; return; }
        const s = Math.round((Date.now() - detailAt) / 1000);
        el.textContent = `Updated ${s < 5 ? 'just now' : `${s} s ago`}${auto ? '' : ' · auto refresh paused'}`;
        const up = $('v-uptime');
        const lastOn = validDate(onuIdentity(oltId, onuIndex).onu?.lastOnline);
        if (up && lastOn) up.textContent = fmtDuration(Date.now() - lastOn.getTime());
    }

    // The detail is the server's cached SNMP result; asking for it does not
    // poll the OLT. 15 s matches the server's own fast poll.
    function schedule() {
        clearInterval(pollTimer);
        if (auto) pollTimer = setInterval(() => { if (!document.hidden) store.getOltDetail(oltId); }, AUTO_REFRESH_MS);
    }
    const autoBtn = $('btn-auto');
    const drawAuto = () => {
        autoBtn.setAttribute('aria-pressed', String(auto));
        autoBtn.classList.toggle('is-active', auto);
        autoBtn.innerHTML = `${icon(auto ? 'play' : 'clock', { size: 14 })}<span>${auto ? 'Auto refresh' : 'Paused'}</span>`;
        autoBtn.dataset.tip = auto ? 'Re-reads the latest poll every 15 s. Click to pause.' : 'Click to resume automatic refresh.';
    };
    autoBtn.addEventListener('click', () => { auto = !auto; drawAuto(); schedule(); updateAge(); });
    drawAuto();
    $('btn-refresh').addEventListener('click', () => store.getOltDetail(oltId));
    if (isModal) $('onu-modal-close').addEventListener('click', () => onClose?.());
    else $('btn-back').onclick = () => { window.location.hash = onuHref.list(oltId); };

    const pppoeSection = mountOnuPppoeSection($('pppoe-section'), { oltId, onuIndex, canAdmin: isAdmin });

    // Inline history panels (stored metrics; no OLT polling). Re-read once a
    // minute while auto refresh is on and Device info is the visible tab.
    opticalHist = mountOpticalHistory($('optical-hist'), { oltId, onuIndex });
    const statusHist = mountStatusHistory($('status-hist'), { oltId, onuIndex });
    const histTimer = setInterval(() => {
        if (auto && activeTab === 'info' && !document.hidden) { opticalHist.reload(); statusHist.reload(); }
    }, 60000);

    store.init();
    const listener = () => render();
    store.subscribe(listener);
    store.getOltDetail(oltId);
    render();
    schedule();
    const ageTimer = setInterval(updateAge, 1000);

    // An operation for this ONU is in flight: a CLI read, a write guarded in
    // onuActions, or an isolation change. The modal does not close on an
    // overlay click while this is true.
    const isBusy = () => cli.configLoading || cli.lanLoading || isOnuBusy(oltId, onuIndex)
        || isolationState(oltId, onuIdentity(oltId, onuIndex).onu).state === 'pending';

    return {
        isBusy,
        destroy() {
            if (!alive) return;
            alive = false;
            store.unsubscribe(listener);
            clearInterval(ageTimer);
            clearInterval(pollTimer);
            pppoeSection.destroy();
            historyLog?.destroy();
            cfgLog?.destroy();
            clearInterval(histTimer);
            opticalHist.destroy();
            statusHist.destroy();
        }
    };
}
