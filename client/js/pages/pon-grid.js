// PON Monitoring (route: #/olt/<id>/pon-grid).
//
// Data sources (all existing; nothing new is polled from the OLT):
//   * Port layout: `olt-get-cards` (CLI "show card"), read once per page load
//     and on Refresh. Gives slot, card type, card state and port count, so
//     ports without ONUs are drawn too.
//   * ONU state per port: the server's in-memory SNMP poll results
//     (`get-olt-detail`, the same data the ONU list uses). Each ONU carries
//     `ponLabel` = "<slot>/<pon>", decoded by the backend vendor profile.
//     Re-requesting it only reads the server cache; it does not touch the OLT.
//   * On demand only: `olt-get-pon-onus` for the selected port (CLI
//     admin / OMCC / phase table), when the user clicks for it.
//
// Deliberately NOT shown: per-port operational/admin status, traffic and
// "last changed". This system does not poll them (no ifOperStatus), and
// inferring "UP" from ONU counts would be a guess.

import { store } from '../core/store.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { oltSsh } from '../utils/oltSsh.js';
import { oltTabsHtml } from '../core/shell.js';
import {
    icon, esc, pageHeader, emptyState, onuStatusBadge, opticalCell, onuHealthBucket,
    deviceStatusBadge, isDeviceUp, fmtRelative, fmtNumber, RX_WEAK_DBM, RX_WARN_DBM,
    openDialog, confirmDialog, toast, searchInputHtml, bindSearchInput
} from '../utils/ui.js';
import {
    FRAME, LIMITS, FILTERS, EMPTY_LABEL_TEXT, labelKey, labelMap, hasLabel, labelSummary,
    matchesSearch, matchesFilter, formValues, isEmptyForm, formError
} from '../components/ponLabelModel.js';

const DETAIL_REFRESH_MS = 15000;      // server-cache read; matches the OLT fast-poll interval
const STALE_AFTER_MS = 45000;

// Same ifIndex scheme as zteCli.onuIndexOf / vendors/zte300.js.
const ponIfIndex = (slot, pon) => 285278208 + Number(slot) * 256 + Number(pon);
const ifName = (slot, pon) => `gpon-olt_1/${slot}/${pon}`;

function summarize(onus) {
    const s = { total: onus.length, online: 0, los: 0, offline: 0, unknown: 0, weak: 0, worst: null };
    for (const o of onus) {
        const b = onuHealthBucket(o.status);
        s[b] = (s[b] || 0) + 1;
        // Worst RX is taken from online ONUs only: other readings are stale.
        if (o.status === 'online' && o.rxPowerDbm != null) {
            if (s.worst == null || o.rxPowerDbm < s.worst) s.worst = o.rxPowerDbm;
            if (o.rxPowerDbm < RX_WEAK_DBM) s.weak++;
        }
    }
    return s;
}

// Condition of the ONUs on a port (NOT the port's own oper status).
function condition(s, loaded) {
    if (!loaded) return { tone: 'neutral', label: 'Waiting', key: 'pending' };
    if (!s.total) return { tone: 'neutral', label: 'No ONUs', key: 'empty' };
    if (s.online === 0) return { tone: 'danger', label: 'None online', key: 'critical' };
    if (s.los > 0) return { tone: 'danger', label: `${s.los} LOS`, key: 'los' };
    if (s.online < s.total) return { tone: 'warning', label: `${s.total - s.online} offline`, key: 'warn' };
    if (s.weak > 0) return { tone: 'warning', label: `${s.weak} weak`, key: 'weak' };
    return { tone: 'success', label: 'All online', key: 'ok' };
}

function rxTone(dbm) {
    if (dbm == null) return 'na';
    return dbm < RX_WEAK_DBM ? 'bad' : dbm < RX_WARN_DBM ? 'warn' : 'good';
}

function progressBar(s) {
    if (!s.total) return `<span class="pm-bar is-empty" aria-hidden="true"></span>`;
    const seg = (n, cls) => n ? `<span class="${cls}" style="flex-grow:${n}"></span>` : '';
    return `<span class="pm-bar" role="img" aria-label="${s.online} online, ${s.offline} offline, ${s.unknown} unknown, ${s.los} LOS of ${s.total}">${seg(s.online, 'seg-online')}${seg(s.offline, 'seg-offline')}${seg(s.unknown, 'seg-unknown')}${seg(s.los, 'seg-los')}</span>`;
}

export function renderPonGridPage({ appView, routerId: oltId, params }) {
    if (!oltId || !hasAdminPrivileges(store.currentUser)) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'PON Monitoring' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available', desc: 'PON monitoring requires administrator privileges.' })}</div></div>`;
        return () => {};
    }

    appView.innerHTML = `
        <div class="page pm-page">
            ${pageHeader({
                title: 'PON Monitoring',
                subtitle: 'Ports come from the OLT\'s line cards (CLI); ONU state from the live SNMP poll. Nothing is drawn that was not reported.',
                backId: 'btn-back',
                backLabel: 'Back to OLT',
                actions: `
                    <select id="pm-olt" class="input-field pm-olt-select" aria-label="OLT"></select>
                    <button id="pg-refresh" type="button" class="btn">${icon('refresh')}Refresh</button>`
            })}
            ${oltTabsHtml(oltId, 'pon-grid')}

            <section class="card pm-status" id="pm-status"></section>
            <div id="pg-error"></div>
            <div class="pm-toolbar" role="search">
                ${searchInputHtml({ id: 'pm-search', placeholder: 'Cari PON, nama jalur, lokasi, keterangan…' })}
                <select id="pm-filter" class="input-field pm-filter" aria-label="Filter PON">
                    ${FILTERS.map(f => `<option value="${f.key}">${esc(f.label)}</option>`).join('')}
                </select>
                <span class="pm-count text-xs text-muted" id="pm-count" aria-live="polite"></span>
            </div>

            <div class="pm-layout">
                <div class="pm-main" id="pm-main"></div>
                <aside class="card pm-detail" id="pm-detail" aria-live="polite"></aside>
            </div>
        </div>
    `;

    const $ = (id) => document.getElementById(id);
    const root = appView.querySelector('.pm-page');
    let alive = true;
    let cards = null;              // PON line cards from CLI
    let cardsError = null;
    let cardsLoading = true;
    let detailAt = null;           // when this OLT's SNMP detail last arrived (client clock)
    let lastDetailRef = null;
    let selected = params?.get('pon') || null;      // "slot/pon"
    let cli = { key: null, loading: false, data: null, error: null };
    // PON labels (database only). null = not loaded (yet), so cards show no
    // "Belum diberi label" text that might be wrong.
    let labels = null;
    let labelsError = null;
    let search = '';
    let filter = 'all';

    /* ---------------- data ---------------- */
    const olt = () => (store.olts || []).find(o => o.id === oltId);
    const detail = () => store.oltDetails?.[oltId] || null;

    function portsModel() {
        const d = detail();
        const byPort = new Map();
        (d?.onus || []).forEach(o => {
            if (!o.ponLabel) return;
            if (!byPort.has(o.ponLabel)) byPort.set(o.ponLabel, []);
            byPort.get(o.ponLabel).push(o);
        });
        // Slots from CLI. If the card list is unavailable, fall back to the
        // ports that actually have ONUs (empty ports cannot be known then).
        let slots;
        if (cards?.length) {
            slots = cards.map(c => ({ ...c, pons: Array.from({ length: c.ports }, (_, i) => i + 1) }));
        } else {
            const m = new Map();
            [...byPort.keys()].forEach(k => {
                const [sl, pn] = k.split('/').map(Number);
                if (!m.has(sl)) m.set(sl, new Set());
                m.get(sl).add(pn);
            });
            slots = [...m.entries()].sort((a, b) => a[0] - b[0])
                .map(([slot, set]) => ({ slot, realType: null, status: null, pons: [...set].sort((a, b) => a - b), derived: true }));
        }
        slots.forEach(s => {
            s.portData = s.pons.map(pon => {
                const key = `${s.slot}/${pon}`;
                const onus = (byPort.get(key) || []).slice().sort((a, b) => (a.onuId ?? 0) - (b.onuId ?? 0));
                return { key, slot: s.slot, pon, onus, sum: summarize(onus) };
            });
            s.sum = summarize(s.portData.flatMap(p => p.onus));
        });
        return { slots, loaded: !!d };
    }

    /* ---------------- rendering ---------------- */
    function renderOltSelect() {
        const sel = $('pm-olt');
        const me = olt();
        // Only OLTs of the same vendor profile have this page.
        const list = (store.olts || []).filter(o => o.id === oltId || (me && o.vendorProfile === me.vendorProfile));
        const key = list.map(o => `${o.id}:${o.name}`).join('|');
        if (sel._key === key) return;
        sel._key = key;
        sel.innerHTML = list.length
            ? list.map(o => `<option value="${esc(o.id)}" ${o.id === oltId ? 'selected' : ''}>${esc(o.name)}</option>`).join('')
            : `<option value="${esc(oltId)}">${esc(oltId)}</option>`;
    }

    function renderStatus() {
        const o = olt();
        const up = !!o && isDeviceUp(o.status);
        const age = detailAt ? Date.now() - detailAt : null;
        const fresh = up && age != null && age < STALE_AFTER_MS;
        const freshBadge = !detailAt
            ? `<span class="badge badge-neutral badge-sm">WAITING</span>`
            : fresh
                ? `<span class="badge badge-success badge-sm" data-tip="ONU data received within the last ${STALE_AFTER_MS / 1000} s">FRESH</span>`
                : `<span class="badge badge-warning badge-sm" data-tip="${up ? 'No new ONU data recently' : 'OLT is not connected: showing the last data received'}">STALE</span>`;
        const html = `
            <div class="pm-status-row">
                <span class="pm-olt-name">${icon('olt', { size: 16 })}${esc(o?.name ?? oltId)}</span>
                ${o ? deviceStatusBadge(o.status) : ''}
                <span class="pm-sep" aria-hidden="true"></span>
                <span class="text-muted text-sm">ONU state received <strong class="text-body">${detailAt ? esc(fmtRelative(detailAt)) : '—'}</strong></span>
                ${freshBadge}
                <span class="grow"></span>
                <span class="text-xs text-tertiary pm-sources"><span class="src-badge">CLI</span>line cards <span class="src-badge">SNMP</span>ONU state</span>
            </div>`;
        const el = $('pm-status');
        if (el._v !== html) { el._v = html; el.innerHTML = html; }
    }

    const labelOf = (p) => labels?.get(labelKey(p.slot, p.pon)) || null;

    function cardLabelHtml(p) {
        if (!labels) return '';
        const l = labelOf(p);
        const sum = labelSummary(l);
        if (!sum) return `<span class="pm-card-label is-empty">${esc(EMPTY_LABEL_TEXT)}</span>`;
        const tip = [l.lineName && `Nama jalur: ${l.lineName}`, l.location && `Lokasi: ${l.location}`, l.note && `Keterangan: ${l.note}`].filter(Boolean).join('\n');
        return `<span class="pm-card-label" title="${esc(tip)}"><span class="pm-card-label-main">${esc(sum.main)}</span>${sum.sub ? `<span class="pm-card-label-sub">${esc(sum.sub)}</span>` : ''}</span>`;
    }

    function cardHtml(p, loaded) {
        const c = condition(p.sum, loaded);
        const s = p.sum;
        const worst = s.worst != null
            ? `<span class="pm-rx rx-${rxTone(s.worst)}">${s.worst.toFixed(2)} dBm</span>`
            : `<span class="text-tertiary">${s.total ? 'n/a' : '—'}</span>`;
        // The Edit button sits next to the card button (not inside it: a
        // button may not contain another button).
        return `
            <div class="pm-cell">
            <button type="button" class="pm-card cond-${c.key}" data-port="${p.key}" aria-pressed="false">
                <span class="pm-card-head">
                    <span class="pm-card-title">PON ${p.pon}</span>
                    <span class="badge badge-${c.tone} badge-sm"><span class="dot"></span>${esc(c.label)}</span>
                </span>
                ${cardLabelHtml(p)}
                ${loaded ? progressBar(s) : '<span class="pm-bar is-empty"></span>'}
                <span class="pm-card-line"><strong>${loaded ? `${s.online}/${s.total}` : '…'}</strong> online${s.los && c.key !== 'los' ? ` · <span class="text-danger text-strong">${s.los} LOS</span>` : ''}</span>
                <span class="pm-card-rx"><span class="text-muted">Worst RX</span>${loaded ? worst : '…'}</span>
                <span class="pm-card-foot"><span class="src-badge">SNMP</span></span>
            </button>
            ${labels ? `<button type="button" class="icon-btn pm-card-edit" data-act="edit-label" data-port="${p.key}" aria-label="Edit label PON ${p.pon} (slot ${p.slot})" data-tip="Edit label">${icon('edit', { size: 14 })}</button>` : ''}
            </div>`;
    }

    function markSelected() {
        $('pm-main').querySelectorAll('.pm-card').forEach(c => {
            const on = c.dataset.port === selected;
            c.classList.toggle('is-selected', on);
            c.setAttribute('aria-pressed', String(on));
        });
    }

    function renderMain() {
        const main = $('pm-main');
        let html;
        if (cardsLoading && !detail()) {
            html = `<section class="card"><div class="loading-block"><span class="spinner"></span>Reading line cards from the OLT…</div></section>`;
        } else {
            const { slots, loaded } = portsModel();
            if (!slots.length) {
                html = `<section class="card">${cardsLoading
                    ? '<div class="loading-block"><span class="spinner"></span>Reading line cards from the OLT…</div>'
                    : emptyState({ iconName: 'grid', title: cardsError ? 'No port data' : 'No PON cards found', desc: cardsError ? 'The line cards could not be read and no ONU data has arrived yet.' : 'The OLT did not report any GPON line card.' })}</section>`;
            } else {
                const all = slots.flatMap(s => s.portData);
                if (!selected || !all.some(p => p.key === selected)) {
                    selected = (all.find(p => p.sum.total) || all[0]).key;
                }
                // Search/filter choose which cards are drawn; counts stay those of the whole slot.
                const active = !!search.trim() || filter !== 'all';
                const shown = slots.map(s => ({ ...s, visible: s.portData.filter(p =>
                    matchesSearch(p, labelOf(p), search) && matchesFilter(p.sum, labelOf(p), filter, loaded)) }))
                    .filter(s => !active || s.visible.length);
                const nShown = shown.reduce((n, s) => n + s.visible.length, 0);
                setCount(active ? `${nShown} dari ${all.length} PON` : `${all.length} PON`);
                html = !shown.length
                    ? `<section class="card">${emptyState({ iconName: 'search', title: 'Tidak ada PON yang cocok',
                        desc: (filter === 'down' || filter === 'weak') && !loaded ? 'Data ONU belum diterima.' : 'Ubah kata pencarian atau filter.' })}</section>`
                    : shown.map(s => `
                    <section class="card pm-slot">
                        <div class="pm-slot-head">
                            <span class="pm-slot-title">Slot ${esc(s.slot)}</span>
                            ${s.realType ? `<span class="text-muted text-mono text-sm">${esc(s.realType)}</span>` : ''}
                            ${s.status ? `<span class="badge badge-${/^INSERVICE$/i.test(s.status) ? 'success' : 'warning'} badge-sm">${esc(s.status)}</span>` : ''}
                            ${s.derived ? `<span class="badge badge-neutral badge-sm" data-tip="Line cards could not be read: only ports with ONUs are shown">Ports with ONUs only</span>` : ''}
                            <span class="grow"></span>
                            <span class="text-sm text-muted">${loaded ? `<strong class="text-body">${fmtNumber(s.sum.online)}</strong> / ${fmtNumber(s.sum.total)} ONUs online` : 'Waiting for ONU data…'}</span>
                        </div>
                        <div class="pm-grid">${s.visible.map(p => cardHtml(p, loaded)).join('')}</div>
                    </section>`).join('') + `
                    <div class="pm-legend text-xs text-muted">
                        <span><i class="seg-online"></i>Online</span><span><i class="seg-offline"></i>Offline</span>
                        <span><i class="seg-unknown"></i>Unknown</span><span><i class="seg-los"></i>LOS</span>
                        <span class="grow"></span>
                        <span>Card badges describe the ONUs on the port, not the port's own oper status.</span>
                    </div>`;
            }
        }
        if (main._v !== html) { main._v = html; main.innerHTML = html; }
        markSelected();
    }

    function detailLabelHtml(p) {
        if (labelsError) return `<div class="pm-label-box text-xs text-muted">${icon('alert', { size: 14 })}<span>Label tidak dapat dibaca: ${esc(labelsError)}</span></div>`;
        if (!labels) return '';
        const l = labelOf(p);
        const row = (name, v) => `<div><dt>${name}</dt><dd>${v ? esc(v) : '<span class="text-tertiary">—</span>'}</dd></div>`;
        return `
            <div class="pm-label-box">
                <div class="pm-label-head">
                    <span class="text-strong text-sm">Label</span>
                    <button type="button" class="btn btn-sm btn-ghost" data-act="edit-label" data-port="${p.key}">${icon('edit', { size: 14 })}Edit</button>
                </div>
                ${hasLabel(l)
                    ? `<dl class="pm-kv pm-label-kv">${row('Nama jalur', l.lineName)}${row('Lokasi', l.location)}${row('Keterangan', l.note)}</dl>`
                    : `<div class="text-sm text-tertiary">${esc(EMPTY_LABEL_TEXT)}</div>`}
            </div>`;
    }

    function setCount(text) {
        const el = $('pm-count');
        if (el && el.textContent !== text) el.textContent = text;
    }

    function renderDetail() {
        const el = $('pm-detail');
        const { slots, loaded } = portsModel();
        const slot = slots.find(s => s.portData.some(p => p.key === selected));
        const p = slot?.portData.find(x => x.key === selected);
        if (!p) {
            const html = (cardsLoading && !detail())
                ? `<div class="loading-block"><span class="spinner"></span>Loading…</div>`
                : emptyState({ iconName: 'grid', title: 'Select a PON port', desc: 'Choose a port to see its ONUs.' });
            if (el._v !== html) { el._v = html; el._port = null; el.innerHTML = html; }
            return;
        }
        const s = p.sum;
        const c = condition(s, loaded);
        // ifIndex: taken from the ONU indexes the OLT reported when possible.
        const ifIdx = p.onus[0]?.index ? String(p.onus[0].index).split('.')[0] : String(ponIfIndex(p.slot, p.pon));
        const cliOpen = cli.key === p.key;

        const rows = p.onus.map(o => `
            <tr class="is-clickable" tabindex="0" data-href="#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(o.index)}">
                <td><div class="text-mono text-xs">${esc(`1/${p.slot}/${p.pon}:${o.onuId ?? '?'}`)}</div>
                    <div class="pm-onu-name" title="${esc(o.name || '')}">${esc(o.name || o.displaySerial || '—')}</div></td>
                <td>${onuStatusBadge(o.status, { small: true })}</td>
                <td class="col-actions">${opticalCell(o.rxPowerDbm, o.status, { decimals: 2, badge: true })}</td>
            </tr>`).join('');

        const cliBlock = !cliOpen ? '' : cli.loading
            ? `<div class="loading-block"><span class="spinner"></span>Reading ${esc(ifName(p.slot, p.pon))} from the OLT…</div>`
            : cli.error
                ? `<div class="alert alert-danger">${icon('xCircle', { size: 16 })}<div class="alert-body"><div class="alert-text">${esc(cli.error)}</div></div></div>`
                : `<div class="table-container"><table class="data-table">
                        <thead><tr><th>ONU ID</th><th>Admin</th><th>OMCC</th><th>Phase</th></tr></thead>
                        <tbody>${(cli.data || []).map(o => `<tr><td class="text-mono">${esc(o.onuId)}</td><td>${esc(o.admin ?? '—')}</td><td>${esc(o.omcc ?? '—')}</td><td>${esc(o.phase ?? '—')}</td></tr>`).join('')
                            || '<tr><td colspan="4" class="text-muted">No ONUs provisioned on this port.</td></tr>'}</tbody>
                   </table></div>
                   <div class="text-2xs text-tertiary mt-2">As the OLT reports them (CLI "show gpon onu state"); not translated into online/offline.</div>`;

        const kv = (label, value, cls = '') => `<div><dt>${label}</dt><dd class="${cls}">${value}</dd></div>`;
        const wait = '…';
        const html = `
            <div class="pm-detail-head">
                <div class="min-w-0">
                    <div class="pm-detail-title text-mono">${esc(ifName(p.slot, p.pon))}</div>
                    <div class="text-xs text-muted">Slot ${esc(p.slot)} · PON ${esc(p.pon)}${slot.realType ? ` · ${esc(slot.realType)}` : ''}</div>
                </div>
                <span class="badge badge-${c.tone}"><span class="dot"></span>${esc(c.label)}</span>
            </div>
            ${detailLabelHtml(p)}
            <dl class="pm-kv">
                ${kv('ONUs online', loaded ? `<strong>${s.online}</strong> <span class="text-tertiary">/ ${s.total}</span>` : wait)}
                ${kv('Offline', loaded ? String(s.offline + s.unknown) : wait)}
                ${kv('LOS', loaded ? String(s.los) : wait, s.los ? 'text-danger text-strong' : '')}
                ${kv(`Weak RX <span class="text-tertiary">(&lt; ${RX_WEAK_DBM})</span>`, loaded ? String(s.weak) : wait, s.weak ? 'text-danger text-strong' : '')}
                ${kv('Worst RX', s.worst != null ? `<span class="pm-rx rx-${rxTone(s.worst)}">${s.worst.toFixed(2)} dBm</span>` : '<span class="text-tertiary">—</span>')}
                ${kv('ifIndex', esc(ifIdx), 'text-mono')}
                ${kv('Card state', slot.status ? esc(slot.status) : '<span class="text-tertiary">Not available</span>')}
                ${kv('Source', `<span class="src-badge">SNMP</span>${slot.derived ? '' : '<span class="src-badge">CLI</span>'}`)}
            </dl>
            <div class="pm-note text-xs text-muted">${icon('info', { size: 14 })}<span>Port oper/admin status and traffic are not polled by this system, so they are not shown.</span></div>

            <div class="pm-onus-head">
                <span class="text-strong">ONUs on this port</span>
                <span class="text-xs text-muted">${loaded ? `${s.total} registered` : ''}</span>
            </div>
            <div class="pm-onus">
                ${!loaded ? '<div class="loading-block"><span class="spinner"></span>Waiting for ONU data…</div>'
                  : p.onus.length ? `<table class="data-table pm-onu-table">
                        <thead><tr><th>ONU</th><th>Status</th><th class="col-actions">RX</th></tr></thead>
                        <tbody>${rows}</tbody></table>`
                  : emptyState({ iconName: 'inbox', title: 'No ONUs on this port', desc: 'The SNMP poll reports no registered ONU here.' })}
            </div>

            <div class="pm-cli">
                <button type="button" class="btn btn-sm btn-ghost" data-act="cli" ${cliOpen && cli.loading ? 'disabled' : ''}>${icon('terminal', { size: 14 })}${cliOpen && !cli.loading ? 'Reload' : 'Read'} CLI state from OLT</button>
                ${cliBlock}
            </div>`;
        if (el._v !== html) {
            const samePort = el._port === p.key;
            const scroll = el.querySelector('.pm-onus')?.scrollTop ?? 0;
            el._v = html; el._port = p.key;
            el.innerHTML = html;
            if (samePort) { const list = el.querySelector('.pm-onus'); if (list) list.scrollTop = scroll; }
        }
    }

    function render() {
        if (!alive) return;
        renderOltSelect();
        renderStatus();
        renderMain();
        renderDetail();
    }

    /* ---------------- actions ---------------- */
    function select(key) {
        if (key === selected) return;
        selected = key;
        cli = { key: null, loading: false, data: null, error: null };
        markSelected();
        // Remember the selection in the URL without re-running the router.
        history.replaceState(null, '', `#/olt/${encodeURIComponent(oltId)}/pon-grid?pon=${encodeURIComponent(key)}`);
        renderDetail();
        if (window.matchMedia('(max-width: 1279px)').matches) $('pm-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    async function loadCliState() {
        const key = selected;
        const [slot, pon] = key.split('/').map(Number);
        cli = { key, loading: true, data: null, error: null };
        renderDetail();
        try {
            const { onus } = await oltSsh('olt-get-pon-onus', { oltId, slot, pon });
            if (alive && cli.key === key) cli = { key, loading: false, data: onus, error: null };
        } catch (err) {
            if (alive && cli.key === key) cli = { key, loading: false, data: null, error: err.message };
        }
        if (alive) renderDetail();
    }

    async function loadLabels() {
        try {
            const res = await oltSsh('olt-pon-label-list', { oltId }, { timeoutMs: 20000 });
            if (!alive) return;
            if (res?.ok === false) throw new Error(res.validation?.message || 'Request failed.');
            labels = labelMap(res.labels);
            labelsError = null;
        } catch (err) {
            if (!alive) return;
            labels = null;
            labelsError = err.message;
        }
        if (alive) render();
    }

    function editLabel(key) {
        if (!labels) return;
        const [slot, pon] = key.split('/').map(Number);
        const cur = labels.get(labelKey(slot, pon)) || null;
        const field = (id, name, max, value, ph) => `
            <div class="input-group">
                <label class="input-label" for="pl-${id}">${name}</label>
                <input id="pl-${id}" name="${id}" type="text" class="input-field" maxlength="${max}" value="${esc(value || '')}" placeholder="${esc(ph)}" autocomplete="off">
                <span class="input-hint" data-hint="${id}"></span>
            </div>`;
        const dlg = openDialog({
            title: `Edit label PON ${esc(pon)}`,
            description: `<span class="text-mono">${esc(ifName(slot, pon))}</span> · disimpan di database NMS, tidak dikirim ke OLT`,
            iconName: 'tag',
            width: 460,
            body: `
                <form class="form-stack" data-role="form" novalidate>
                    ${field('lineName', 'Nama jalur', LIMITS.lineName, cur?.lineName, 'contoh: Pasar Utara')}
                    ${field('location', 'Lokasi', LIMITS.location, cur?.location, 'contoh: Desa Sekargadung')}
                    ${field('note', 'Keterangan', LIMITS.note, cur?.note, 'contoh: Tiang 01–18')}
                    <div class="text-xs text-danger" data-role="err" role="alert"></div>
                </form>`,
            footer: `
                ${cur ? `<button type="button" class="btn btn-ghost text-danger" data-role="delete">${icon('trash', { size: 14 })}Hapus label</button><span class="grow"></span>` : ''}
                <button type="button" class="btn" data-role="cancel">Cancel</button>
                <button type="button" class="btn btn-primary" data-role="save">Save</button>`
        });
        const el = dlg.el;
        const form = el.querySelector('[data-role="form"]');
        const errEl = el.querySelector('[data-role="err"]');
        const btns = [...el.querySelectorAll('.modal-footer .btn')];
        const busy = (on) => btns.forEach(b => { b.disabled = on; });
        const showErr = (msg, f = null) => {
            errEl.textContent = msg || '';
            el.querySelectorAll('[data-hint]').forEach(h => { h.textContent = ''; });
            if (f) el.querySelector(`#pl-${f}`)?.focus();
        };
        setTimeout(() => el.querySelector('#pl-lineName')?.focus(), 40);

        const apply = (saved, deleted) => {
            if (deleted) labels.delete(labelKey(slot, pon));
            else labels.set(labelKey(slot, pon), saved);
            render();
        };

        async function doDelete() {
            const ok = await confirmDialog({
                title: `Hapus label PON ${pon}?`,
                message: 'Nama jalur, lokasi dan keterangan port ini dihapus dari database NMS. Data ONU dan OLT tidak berubah.',
                confirmLabel: 'Hapus label', tone: 'danger'
            });
            if (!ok) return;
            busy(true);
            try {
                const res = await oltSsh('olt-pon-label-delete', { oltId, frame: FRAME, slot, pon }, { timeoutMs: 20000 });
                if (res?.ok === false) { showErr(res.validation?.message); return; }
                apply(null, true);
                dlg.close(true);
                toast({ tone: 'success', title: `Label PON ${pon} dihapus` });
            } catch (err) {
                showErr(err.message);
            } finally {
                busy(false);
            }
        }

        async function doSave() {
            const v = formValues(Object.fromEntries(new FormData(form)));
            const bad = formError(v);
            if (bad) { showErr(bad.message, bad.field); return; }
            if (isEmptyForm(v)) {
                if (cur) { await doDelete(); return; }
                showErr('Isi minimal satu kolom.', 'lineName');
                return;
            }
            busy(true);
            try {
                const res = await oltSsh(cur ? 'olt-pon-label-update' : 'olt-pon-label-create',
                    { oltId, frame: FRAME, slot, pon, ...v }, { timeoutMs: 20000 });
                if (res?.ok === false) { showErr(res.validation?.message, res.validation?.field); return; }
                apply(res, false);
                dlg.close(true);
                toast({ tone: 'success', title: `Label PON ${pon} disimpan` });
            } catch (err) {
                showErr(err.message);
            } finally {
                busy(false);
            }
        }

        el.querySelector('[data-role="cancel"]').onclick = () => dlg.close(false);
        el.querySelector('[data-role="save"]').onclick = doSave;
        el.querySelector('[data-role="delete"]')?.addEventListener('click', doDelete);
        form.addEventListener('submit', (e) => { e.preventDefault(); doSave(); });
        form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); doSave(); } });
    }

    async function loadCards() {
        cardsLoading = true;
        $('pg-error').innerHTML = '';
        render();
        try {
            const res = await oltSsh('olt-get-cards', { oltId });
            if (!alive) return;
            const pon = (res.cards || []).filter(c => c.isPon);
            cards = pon.length ? pon : (res.ponSlots || []).map(s => ({ slot: s.slot, ports: s.ports }));
            cardsError = null;
        } catch (err) {
            if (!alive) return;
            cardsError = err.message;
            $('pg-error').innerHTML = `<div class="alert alert-warning">${icon('alert', { size: 18 })}<div class="alert-body"><div class="alert-title">Could not read the line cards</div><div class="alert-text">${esc(err.message)}. Only ports that have ONUs in the SNMP data are shown.</div></div><div class="alert-actions"><button type="button" class="btn btn-sm" data-act="retry">Retry</button></div></div>`;
        } finally {
            if (alive) { cardsLoading = false; render(); }
        }
    }

    root.addEventListener('click', (e) => {
        const edit = e.target.closest('[data-act="edit-label"]');
        if (edit) { editLabel(edit.dataset.port); return; }
        const card = e.target.closest('.pm-card');
        if (card) { select(card.dataset.port); return; }
        const row = e.target.closest('tr[data-href]');
        if (row) { window.location.hash = row.dataset.href; return; }
        if (e.target.closest('[data-act="cli"]')) { loadCliState(); return; }
        if (e.target.closest('[data-act="retry"]')) loadCards();
    });
    root.addEventListener('keydown', (e) => {
        const row = e.target.closest?.('tr[data-href]');
        if (row && e.key === 'Enter') window.location.hash = row.dataset.href;
    });
    $('pm-olt').addEventListener('change', (e) => {
        if (e.target.value && e.target.value !== oltId) window.location.hash = `#/olt/${encodeURIComponent(e.target.value)}/pon-grid`;
    });
    bindSearchInput(root.querySelector('.pm-toolbar .search-input'), (v) => { search = v; renderMain(); });
    $('pm-filter').addEventListener('change', (e) => { filter = e.target.value; renderMain(); });
    $('btn-back').onclick = () => { window.location.hash = `#/olt-details?id=${encodeURIComponent(oltId)}`; };
    $('pg-refresh').onclick = () => { store.getOltDetail(oltId); loadCards(); };

    const onStore = () => {
        const d = detail();
        if (d && d !== lastDetailRef) { lastDetailRef = d; detailAt = Date.now(); }
        render();
    };

    store.init();
    store.subscribe(onStore);
    store.getOltDetail(oltId);
    // Re-read the server's cached poll results (no OLT traffic) while the page is open.
    const detailTimer = setInterval(() => { const o = olt(); if (o && isDeviceUp(o.status)) store.getOltDetail(oltId); }, DETAIL_REFRESH_MS);
    const ageTimer = setInterval(() => { if (alive) renderStatus(); }, 5000);
    loadCards();
    loadLabels();

    return () => {
        alive = false;
        clearInterval(detailTimer);
        clearInterval(ageTimer);
        store.unsubscribe(onStore);
    };
}
