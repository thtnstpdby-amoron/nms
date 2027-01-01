// FTTH Map: the network of every OLT the user has, or of one (oltId). A geographic view of the ODPs stored in the Topology module,
// with ONU status from the poll state the server already holds in memory
// (phase 2A), plus OTB, ODC and customer records (phase 2B-2).
//
// Data: GET /api/ftth/map (DB, read-only) + /live (memory, read-only), and the
// same under /api/ftth/olts/:id for one OLT.
// Writes made by this file: moving or placing an ODP, through the existing
// PATCH /api/topology/odps/:id. Adding and editing OTB, ODC, ODP and
// customers, cables and cores is done by components/ftth/ftthAssetPanel.js, the
// way of a cable by components/ftth/routeEditor.js. Phase 2B-3a adds
// the customer trace overlay and the CSV export menu (both read-only); 2B-3c the
// CSV import (components/ftth/ftthImportDialog.js). The server checks
// permissions on every write. This page never sends a WebSocket command to
// the OLT.
import { loadLeaflet } from '../components/ftth/leaflet.js';
import { openAssignClients } from '../components/assignClients.js';
import { saveOdp } from '../components/odpPicker.js';
import { isConflict, showConflictNotice } from '../components/conflictNotice.js';
import { baseLayer, followMe } from '../components/ftth/tiles.js';
import { createRouteEditor, createPole } from '../components/ftth/routeEditor.js';
import { hasOltAccess, isSuperAdmin, canEditTopology, worksOutside } from '../utils/roles.js';
import { store } from '../core/store.js';
import { icon, esc, toast, confirmDialog, onuStatusBadge, fmtRelative, openDialog, searchInputHtml, bindSearchInput, bindDropdown } from '../utils/ui.js';
import {
    HEALTH, HEALTH_ORDER, buildNetworkModel, onuKey, search, visibleOdps, matchesFilter, DEFAULT_LAYERS,
    coordState, utilizationTone, formatDbm, distanceMeters, onuLabel, editAllowed, customerEditAllowed
} from '../components/ftth/ftthModel.js';
import { odpMarkerHtml, clusterHtml, HEALTH_DOT, otbMarkerHtml, odcMarkerHtml, customerMarkerHtml, candidateMarkerHtml, pointMarkerHtml } from '../components/ftth/ftthIcons.js';
import {
    buildAssetModel, searchAssets, visibleAssets, DEFAULT_ASSET_LAYERS, SERVICE_STATUS, INSTALLATION_STATUS, ASSET_STATUS,
    formatDistance, radiusLabel, otbLabel, POINT_KINDS, pointLabel, SMALL_POINTS, coreDot, coreLabel, boxLabel
} from '../components/ftth/ftthAssetModel.js';
import { createAssetPanel } from '../components/ftth/ftthAssetPanel.js';
import { traceSegments, locatedHops, hopTitle, HOP_LABEL, EXPORT_KINDS, exportUrl, downloadName, exportItemState } from '../components/ftth/ftthTraceModel.js';
import { openImportDialog } from '../components/ftth/ftthImportDialog.js';
import { openMapFileDialog } from '../components/ftth/mapFileDialog.js';
import '../../css/components/ftth-map.css';

const LAYERS_KEY = 'ftth.layers.v1';
const BASEMAP_KEY = 'ftth.basemap.v1';
const SIDEBAR_KEY = 'ftth.sidebarCollapsed';
const POP_KEY = 'ftth.pop.v1';
const LABEL_MIN_ZOOM = 16;
const SMALL_MIN_ZOOM = 16;                              // poles and cable slack, only this close
const WORLD_VIEW = { center: [-2.5, 118], zoom: 5 };   // Indonesia; used only when no ODP has coordinates
const BIG_GROUP = 150;                                 // service groups start collapsed above this many rows
const CUSTOMER_LIST_MAX = 300;                         // rows drawn in the Customers tab before asking to search
const ASSET_KINDS = new Set(['otb', 'odc', 'customer', 'point', 'cable']);

async function getJson(url, options = {}) {
    const res = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...options });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.error || `Request failed (${res.status}).`), { status: res.status, body });
    return body;
}

// A file download (CSV export, 2B-3a). Same rules as getJson: GET to the
// /api/ftth routes with the session cookie; an error answer becomes an Error
// with the server's sentence.
async function getFile(url) {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw Object.assign(new Error(body.error || `The server answered ${res.status}.`), { status: res.status });
    }
    return { blob: await res.blob(), headers: res.headers };
}

function loadLayers() {
    try { return { ...DEFAULT_LAYERS, ...DEFAULT_ASSET_LAYERS, ...JSON.parse(localStorage.getItem(LAYERS_KEY) || '{}') }; }
    catch { return { ...DEFAULT_LAYERS, ...DEFAULT_ASSET_LAYERS }; }
}

const fmtCoord = (v) => Number(v).toFixed(6);
const pctText = (p) => (p == null ? '—' : `${p}%`);

/** oltId null: every OLT. params: ?client=<id> or ?odp=<id> opens it. */
export function renderFtthMapPage({ appView, oltId = null, params = null }) {
    const state = {
        L: null, map: null, config: null,
        mapData: null, live: null, model: null,
        tab: 'network', filter: 'all', query: '',
        layers: loadLayers(),
        selected: null,            // { kind: 'odp'|'otb'|'odc'|'customer', id } | { kind: 'onu', key }
        assets: buildAssetModel(null),
        custFilter: 'all',
        pick: null,                // { cb } while a form waits for a map click
        candidates: null,          // nearest-ODP overlay { layer, markers: Map, chosenId, onPick }
        trace: null,               // customer trace overlay { layer, markers: Map(hopIndex -> marker) }
        route: null,               // { keep: Set, editor, done } while the way of a cable is edited
        pops: [],                  // POP areas this user can choose: [{ id, name }]
        pop: localStorage.getItem(POP_KEY) ?? '',      // only this POP area is shown; '' = all
        feeds: new Map(),          // odp id -> where it gets its signal from
        edit: null,                // { mode: 'move' | 'place', odpId }
        markers: new Map(),        // odp id -> L.Marker
        markerLayer: null,
        openGroups: new Set(),
        timer: null, destroyed: false, loadError: null
    };
    const byOlt = hasOltAccess(store.currentUser);
    const userCanEdit = editAllowed(store.currentUser, true);
    let assetPanel = null;         // created once the page elements exist

    appView.classList.add('is-fullbleed');
    appView.innerHTML = `
        <div class="ftth-page${localStorage.getItem(SIDEBAR_KEY) === '1' || window.matchMedia('(max-width: 899px)').matches ? ' sidebar-collapsed' : ''}" id="ftth-page">
            <div class="ftth-toolbar">
                <button type="button" class="btn btn-icon btn-ghost" id="ftth-toggle-sidebar" data-tip="Toggle panel" aria-label="Toggle panel">${icon('panelLeft')}</button>
                <div class="ftth-title">${icon('mapPin', { size: 18 })}<span>FTTH Map</span></div>
                <div class="ftth-toolbar-spacer"></div>
                <label class="ftth-olt-select" ${byOlt ? '' : 'hidden'}>
                    ${icon('olt', { size: 15 })}
                    <select id="ftth-olt" class="input-field" aria-label="OLT"></select>
                </label>
                <label class="ftth-olt-select" id="ftth-pop-wrap" hidden>
                    ${icon('mapPin', { size: 15 })}
                    <select id="ftth-pop" class="input-field" aria-label="POP area"></select>
                </label>
                <span id="ftth-link" class="ftth-link"></span>
                <div class="dropdown" id="ftth-add-wrap" hidden>
                    <button type="button" class="btn btn-primary" id="ftth-add" aria-haspopup="menu" aria-expanded="false">${icon('plus', { size: 15 })}<span class="hide-sm">Add</span>${icon('chevronDown', { size: 14 })}</button>
                    <div class="dropdown-panel ftth-add-menu" id="ftth-add-menu" role="menu" hidden></div>
                </div>
                <div class="dropdown ftth-export-top" id="ftth-export-wrap">
                    <button type="button" class="btn" id="ftth-export" aria-haspopup="menu" aria-expanded="false" data-tip="Export CSV">${icon('download', { size: 15 })}<span class="hide-sm">Export</span>${icon('chevronDown', { size: 14 })}</button>
                    <div class="dropdown-panel ftth-add-menu" id="ftth-export-menu" role="menu" hidden></div>
                </div>
                <button type="button" class="btn" id="ftth-reload">${icon('refresh', { size: 15 })}<span class="hide-sm">Reload</span></button>
            </div>
            <div class="ftth-body">
                <aside class="ftth-sidebar" id="ftth-sidebar">
                    <div class="ftth-olt-card" id="ftth-olt-card"></div>
                    <div class="dropdown ftth-export-side" id="ftth-export-side-wrap">
                        <button type="button" class="btn btn-sm" id="ftth-export-side" aria-haspopup="menu" aria-expanded="false">${icon('download', { size: 14 })}Export CSV${icon('chevronDown', { size: 14 })}</button>
                        <div class="dropdown-panel ftth-add-menu" id="ftth-export-side-menu" role="menu" hidden></div>
                    </div>
                    <div class="ftth-search">${searchInputHtml({ id: 'ftth-search', placeholder: 'Search ODP, ODC, OTB, client…' })}</div>
                    <div class="ftth-tabs" role="tablist">
                        <button type="button" role="tab" data-tab="network" class="is-active">Network</button>
                        <button type="button" role="tab" data-tab="customers">Clients</button>
                        <button type="button" role="tab" data-tab="services" ${byOlt ? '' : 'hidden'}>Services</button>
                        <button type="button" role="tab" data-tab="layers">Layers</button>
                    </div>
                    <div class="ftth-tab-body" id="ftth-tab-body"></div>
                </aside>
                <div class="ftth-map-wrap" id="ftth-map-wrap">
                    <div class="ftth-map" id="ftth-map"></div>
                    <div class="ftth-banner" id="ftth-banner" hidden></div>
                    <div class="ftth-edit-bar" id="ftth-edit-bar" hidden></div>
                    <div class="route-bar" id="ftth-route-bar" hidden></div>
                    <div class="ftth-empty" id="ftth-empty" hidden></div>
                    <aside class="ftth-detail" id="ftth-detail" hidden></aside>
                </div>
            </div>
        </div>`;

    const $ = (sel) => appView.querySelector(sel);
    const page = $('#ftth-page');

    /* ------------------------------------------------------------ OLT picker */
    let pickerSig = '';
    function renderOltPicker() {
        const sel = $('#ftth-olt');
        if (!sel) return;
        const olts = store.olts || [];
        // The store notifies on every WebSocket message; redraw only on change.
        const sig = `${olts.map(o => `${o.id}:${o.name}`).join('|')}`;
        if (sig === pickerSig) return;
        pickerSig = sig;
        const known = !oltId || olts.some(o => o.id === oltId);
        const opts = olts.map(o => `<option value="${esc(o.id)}"${o.id === oltId ? ' selected' : ''}>${esc(o.name)}</option>`);
        if (!known) opts.unshift(`<option value="${esc(oltId)}" selected>${esc(oltId)}</option>`);
        opts.unshift(`<option value=""${oltId ? '' : ' selected'}>All OLTs</option>`);
        sel.innerHTML = opts.join('');
    }
    $('#ftth-olt').addEventListener('change', (e) => {
        window.location.hash = e.target.value ? `#/olt/${encodeURIComponent(e.target.value)}/map` : '#/map';
    });
    // The POP areas on the map: only when there are several.
    const NO_POP = '-';
    let popSig = '';
    function renderPopPicker() {
        const areas = state.mapData?.areas ?? [];
        const names = [...new Set(areas.map(a => a.pop).filter(Boolean))].sort((a, b) => a.localeCompare(b));
        const list = [...names.map(n => [n, n]), ...(areas.some(a => !a.pop) ? [[NO_POP, 'No POP area yet']] : [])];
        if (state.pop && !list.some(([v]) => v === state.pop)) state.pop = '';
        const sig = JSON.stringify([list, state.pop]);
        if (sig === popSig) return;
        popSig = sig;
        $('#ftth-pop-wrap').hidden = list.length < 2;
        $('#ftth-pop').innerHTML = `<option value="">All POP areas</option>${list.map(([v, l]) => `<option value="${esc(v)}"${v === state.pop ? ' selected' : ''}>${esc(l)}</option>`).join('')}`;
    }
    $('#ftth-pop').addEventListener('change', (e) => {
        state.pop = e.target.value;
        localStorage.setItem(POP_KEY, state.pop);
        rebuild();
        fitToNetwork();
    });
    /** The map of one POP area. */
    function onlyPop(d) {
        if (!state.pop) return d;
        const want = state.pop === NO_POP ? null : state.pop;
        const areas = d.areas.filter(a => (a.pop ?? null) === want), ids = new Set(areas.map(a => a.id));
        const byOlt = new Map((d.olts ?? []).map(o => [o.id, o.area || null]));
        const box = (x) => (x.areaId != null && d.areas.some(a => a.id === x.areaId && a.pop) ? ids.has(x.areaId) : x.oltId != null ? (byOlt.get(x.oltId) ?? null) === want : ids.has(x.areaId) || (want === null && x.areaId == null));
        const odps = d.odps.filter(o => ids.has(o.areaId)), odpIds = new Set(odps.map(o => o.id));
        return {
            ...d, areas, odps, links: d.links.filter(l => odpIds.has(l.odpId)),
            customers: d.customers.filter(c => (c.odpId == null ? (byOlt.get(c.oltId) ?? null) === want : odpIds.has(c.odpId))),
            odcs: d.odcs.filter(box), otbs: d.otbs.filter(box), points: d.points.filter(box),
            cables: d.cables.filter(c => (want === null ? !c.pops?.length : c.pops?.includes(want)))
        };
    }

    const onStore = () => renderOltPicker();
    store.subscribe(onStore);

    /* ------------------------------------------------------------ data */
    async function loadMapData() {
        if (!oltId) { state.mapData = await getJson('/api/ftth/map'); return; }
        const { olt, ...one } = await getJson(`/api/ftth/olts/${encodeURIComponent(oltId)}/map`);
        for (const key of ['links', 'customers']) one[key] = (one[key] ?? []).map(r => ({ oltId, ...r }));
        state.mapData = { ...one, olts: [olt] };
    }
    async function loadLive() {
        state.live = oltId ? { olts: [{ oltId, ...await getJson(`/api/ftth/olts/${encodeURIComponent(oltId)}/live`) }] } : await getJson('/api/ftth/live');
    }
    function rebuild() {
        if (!state.mapData) return;
        renderPopPicker();
        const shown = onlyPop(state.mapData);
        state.model = buildNetworkModel(shown, state.live);
        state.assets = buildAssetModel(shown);
        renderAll();
    }
    async function reloadAll({ fit = false } = {}) {
        try {
            await Promise.all([loadMapData(), loadLive()]);
            state.feeds.clear();
            state.loadError = null;
        } catch (err) {
            state.loadError = err;
        }
        if (state.destroyed) return;
        if (state.loadError && !state.mapData) {
            renderFatal(state.loadError);
            return;
        }
        rebuild();
        if (fit) fitToNetwork();
    }
    async function refreshLive() {
        if (document.hidden || state.destroyed) return;
        try { await loadLive(); } catch { /* keep the last snapshot; banner shows its age */ }
        if (!state.destroyed) rebuild();
    }

    function renderFatal(err) {
        const msg = err.status === 403 ? 'You do not have access to this OLT.'
            : err.status === 404 ? 'This OLT does not exist.' : err.message;
        $('#ftth-tab-body').innerHTML = `<div class="ftth-note is-danger">${icon('alertCircle', { size: 15 })}<span>${esc(msg)}</span></div>`;
        $('#ftth-olt-card').innerHTML = '';
    }

    /* ------------------------------------------------------------ rendering */
    function renderAll() {
        renderOltPicker();
        renderAddMenu();
        renderExportMenu();
        renderLinkStatus();
        renderOltCard();
        renderTab();
        renderMarkers();
        renderBanner();
        renderEmpty();
        renderDetail();
    }

    function renderLinkStatus() {
        const m = state.model;
        const el = $('#ftth-link');
        if (!m?.olts.length) { el.innerHTML = ''; return; }
        const [tone, label] = !m.fresh ? ['neutral', 'Status unknown'] : m.stale.length ? ['warning', 'Partly live'] : ['success', 'Live'];
        el.innerHTML = `<span class="badge badge-${tone} badge-sm"><span class="dot"></span>${label}</span>`;
    }

    function renderOltCard() {
        const m = state.model;
        if (!m) return;
        const olt = oltId ? m.olts[0] : null;
        $('#ftth-olt-card').hidden = !byOlt;
        $('#ftth-olt-card').innerHTML = olt ? `
            <div class="ftth-olt-name">${icon('olt', { size: 16 })}<strong>${esc(olt.name ?? oltId)}</strong></div>
            <div class="ftth-olt-meta">
                ${olt.area ? `<span>POP area: ${esc(olt.area)}</span>` : ''}
                <a href="#/map">Show all OLTs</a>
            </div>` : `
            <div class="ftth-olt-name">${icon('olt', { size: 16 })}<strong>All OLTs</strong></div>
            <div class="ftth-olt-meta">${m.olts.length} OLT${m.olts.length === 1 ? '' : 's'}</div>`;
    }

    function statTile(label, value, sub = '', tone = '') {
        return `<div class="ftth-stat${tone ? ` is-${tone}` : ''}"><div class="ftth-stat-value">${value}</div><div class="ftth-stat-label">${esc(label)}</div>${sub ? `<div class="ftth-stat-sub">${sub}</div>` : ''}</div>`;
    }

    function statsHtml(s, fresh) {
        const onu = s.onu;
        const q = (n) => (fresh ? n : '—');
        return `
            <div class="ftth-stats">
                ${statTile('ODPs', s.odpTotal, `${s.odpWithCoords} on map · ${s.odpMissingCoords + s.odpInvalidCoords} no location`)}
                ${statTile('ONUs', onu.total, `${s.onuLinked} linked to an ODP`)}
                ${statTile('Online', q(onu.online), '', fresh ? 'success' : '')}
                ${statTile('Down', q(onu.down), 'LOS / offline / dying gasp', fresh && onu.down ? 'danger' : '')}
                ${statTile('Warning', q(onu.warning), 'weak RX / transitional', fresh && onu.warning ? 'warning' : '')}
                ${statTile('Unknown', onu.unknown, fresh ? '' : 'poll data not current', onu.unknown ? 'neutral' : '')}
                ${statTile('Port use', pctText(s.portsUtilization), s.portsCapacity ? `${s.portsUsed} / ${s.portsCapacity} ports` : 'no splitter size recorded', utilizationTone(s.portsUtilization))}
                ${statTile('ODPs full', s.odpFull, `${s.odpEmpty} without ONUs`, s.odpFull ? 'warning' : '')}
            </div>
            ${s.odpNoCapacity ? `<div class="ftth-hint">${s.odpNoCapacity} ODP(s) have no splitter size recorded and are left out of port use.</div>` : ''}
            ${s.linkedNotInPoll ? `<div class="ftth-hint">${s.linkedNotInPoll} linked ONU(s) are not in the latest poll.</div>` : ''}`;
    }

    function odpRowHtml(odp) {
        const sel = state.selected?.kind === 'odp' && state.selected.id === odp.id;
        const cap = odp.splitterPorts ? `${odp.used}/${odp.splitterPorts}` : `${odp.used}/—`;
        const util = odp.utilization;
        const chips = [];
        if (odp.coordState === 'missing') chips.push('<span class="ftth-chip">No location</span>');
        if (odp.coordState === 'invalid') chips.push('<span class="ftth-chip is-danger">Invalid location</span>');
        if (odp.counts.down) chips.push(`<span class="ftth-chip is-danger">${odp.counts.down} down</span>`);
        if (odp.counts.warning) chips.push(`<span class="ftth-chip is-warning">${odp.counts.warning} warning</span>`);
        return `
            <button type="button" class="ftth-row${sel ? ' is-selected' : ''}" data-odp="${odp.id}">
                <span class="ftth-row-icon is-${odp.derived}">${icon('pin', { size: 14 })}</span>
                <span class="ftth-row-main">
                    <span class="ftth-row-title">${esc(odp.name)}</span>
                    <span class="ftth-row-sub">${esc(odp.description || odp.areaName || '')}</span>
                    ${chips.length ? `<span class="ftth-row-chips">${chips.join('')}</span>` : ''}
                </span>
                <span class="ftth-row-end">
                    <span class="ftth-row-cap">${cap}</span>
                    <span class="ftth-row-pct is-${utilizationTone(util)}">${pctText(util)}</span>
                </span>
            </button>`;
    }

    function groupHtml(key, title, count, bodyHtml, { defaultOpen = true, tools = '' } = {}) {
        const open = state.openGroups.has(key) || (defaultOpen && !state.openGroups.has(`!${key}`));
        return `
            <section class="ftth-group${open ? ' is-open' : ''}" data-group="${esc(key)}">
                ${tools}
                <button type="button" class="ftth-group-head" data-toggle-group="${esc(key)}">
                    ${icon('chevronRight', { size: 14 })}<span>${esc(title)}</span><span class="ftth-count">${count}</span>
                </button>
                <div class="ftth-group-body">${open ? bodyHtml() : ''}</div>
            </section>`;
    }

    function networkTabHtml() {
        const m = state.model;
        const filters = [['all', 'All'], ['down', 'With down ONUs'], ['full', 'Full'], ['nocoords', 'No location'], ...(m.odps.some(o => !o.oltIds.length) ? [['noolt', 'No OLT yet']] : [])];
        // Every area, also one without an ODP (unless a filter is on).
        const can = canEditHere();
        const popOf = new Map(m.areas.map(a => [a.id, a.pop ?? null]));
        const byArea = new Map(state.filter === 'all' ? m.areas.map(a => [a.id, { name: a.name, list: [] }]) : []);
        for (const odp of m.odps) {
            if (!matchesFilter(odp, state.filter)) continue;
            if (!byArea.has(odp.areaId)) byArea.set(odp.areaId, { name: odp.areaName, list: [] });
            byArea.get(odp.areaId).list.push(odp);
        }
        // Under the name of their POP area, when there are several.
        const heads = new Set(m.areas.map(a => a.pop ?? null)).size > 1;
        const popName = (id) => popOf.get(id) ?? '\uffff';
        let head;
        const groups = [...byArea.entries()].sort((a, b) => (heads ? popName(a[0]).localeCompare(popName(b[0])) : 0) || String(a[1].name).localeCompare(String(b[1].name), undefined, { numeric: true })).map(([id, { name, list }]) => {
            const pop = popOf.get(id) ?? null;
            const title = heads && pop !== head ? `<div class="ftth-pop-head">${pop ? `POP area ${esc(pop)}` : 'No POP area yet'}</div>` : '';
            head = pop;
            return title + groupHtml(`area:${id}`, name || 'No area', list.length, () => list.map(odpRowHtml).join('') || '<div class="ftth-empty-list">No ODP in this area yet.</div>', {
                tools: can && id != null ? `<button type="button" class="btn btn-icon btn-ghost btn-sm ftth-area-edit" data-area="${id}" title="Edit area" aria-label="Edit area ${esc(name)}">${icon('edit', { size: 13 })}</button>` : ''
            });
        }).join('');
        return `
            ${statsHtml(m.summary, m.fresh)}
            <div class="ftth-filters">${filters.map(([k, l]) => `<button type="button" class="ftth-filter${state.filter === k ? ' is-active' : ''}" data-filter="${k}">${l}</button>`).join('')}</div>
            <div class="ftth-section-title">ODP <span class="ftth-count">${m.odps.length}</span>${can ? ` <button type="button" class="btn btn-sm btn-ghost ftth-section-add" data-add="odp">${icon('plus', { size: 12 })}Add</button>` : ''}</div>
            ${groups || `<div class="ftth-empty-list">${m.odps.length ? 'No ODP matches this filter.' : 'No ODP has been created yet.'}</div>`}
            ${assetSectionsHtml()}`;
    }

    /* ------------------------------------------------------------ 2B-2: OTB / ODC / customers */
    const statusBadge = (meta, fallback) => `<span class="badge badge-${meta?.tone ?? 'neutral'} badge-sm"><span class="dot"></span>${esc(meta?.label ?? fallback ?? '—')}</span>`;

    function assetRowHtml(kind, x) {
        const sel = state.selected?.kind === kind && state.selected.id === x.id;
        if (kind === 'customer') {
            return `
                <button type="button" class="ftth-row${sel ? ' is-selected' : ''}" data-asset="customer:${x.id}">
                    <span class="ftth-row-icon is-empty ftth-ico-customer tone-${esc(x.serviceStatus)}">${icon('user', { size: 14 })}</span>
                    <span class="ftth-row-main">
                        <span class="ftth-row-title">${esc(x.customerCode)} · ${esc(x.name)}</span>
                        <span class="ftth-row-sub">${x.odpName ? `ODP ${esc(x.odpName)}${x.odpPort ? `:${esc(x.odpPort)}` : ''}` : 'No ODP'} · ${x.onuIndex ? `ONU ${esc(x.onuIndex)}` : 'No ONU'}${x.hasCoords ? '' : ' · no location'}</span>
                    </span>
                    <span class="ftth-row-end">${statusBadge(SERVICE_STATUS[x.serviceStatus], x.serviceStatus)}<span class="ftth-row-sub">${esc(INSTALLATION_STATUS[x.installationStatus]?.label ?? '')}</span></span>
                </button>`;
        }
        const sub = kind === 'otb'
            ? `${esc(x.name)} · ${x.odcCount ?? 0} ODC${x.coreCapacity ? ` · ${x.coresUsed ?? '?'}/${x.coreCapacity} cores` : ''}`
            : `${esc(x.name)}${x.otbCode ? ` · ${esc(x.otbCode)}` : ''}`;
        if (kind === 'point' || kind === 'cable') {
            const text = kind === 'point' ? [pointLabel(x), x.areaName] : [x.cableType, formatDistance(x.lengthM)];
            return `
                <button type="button" class="ftth-row${sel ? ' is-selected' : ''}" data-asset="${kind}:${x.id}">
                    <span class="ftth-row-icon is-empty">${icon(kind === 'cable' ? 'link' : 'mapPin', { size: 14 })}</span>
                    <span class="ftth-row-main"><span class="ftth-row-title">${esc(x.name)}</span><span class="ftth-row-sub">${esc(text.filter(Boolean).join(' · '))}</span></span>
                </button>`;
        }
        const end = kind === 'odc'
            ? `<span class="ftth-row-cap">${x.capacityPorts ? `${x.stats.odpCount}/${x.capacityPorts}` : `${x.stats.odpCount}/—`}</span><span class="ftth-row-sub">ODPs</span>`
            : statusBadge(ASSET_STATUS[x.status], x.status);
        return `
            <button type="button" class="ftth-row${sel ? ' is-selected' : ''}" data-asset="${kind}:${x.id}">
                <span class="ftth-row-icon is-empty ftth-ico-${kind}">${icon(kind === 'otb' ? 'server' : 'archive', { size: 14 })}</span>
                <span class="ftth-row-main">
                    <span class="ftth-row-title">${esc(x.code)}</span>
                    <span class="ftth-row-sub">${sub}${x.hasCoords ? '' : ' · no location'}</span>
                </span>
                <span class="ftth-row-end">${end}</span>
            </button>`;
    }

    function assetSectionsHtml() {
        const a = state.assets;
        if (!a.installed) {
            return `
                <div class="ftth-section-title is-muted">OTB · ODC · Clients</div>
                <div class="ftth-empty-list">Not enabled on this server yet (FTTH database tables not installed).</div>`;
        }
        const addBtn = (kind, label) => (canEditHere() ? ` <button type="button" class="btn btn-sm btn-ghost ftth-section-add" data-add="${kind}">${icon('plus', { size: 12 })}${label}</button>` : '');
        return `
            <div class="ftth-section-title">ODC <span class="ftth-count">${a.odcs.length}</span>${addBtn('odc', 'Add')}</div>
            ${a.odcs.length ? a.odcs.map(x => assetRowHtml('odc', x)).join('') : '<div class="ftth-empty-list">No ODC recorded yet.</div>'}
            <div class="ftth-section-title">OTB · ODPD <span class="ftth-count">${a.otbs.length}</span>${addBtn('otb', 'Add')}</div>
            ${a.otbs.length ? a.otbs.map(x => assetRowHtml('otb', x)).join('') : '<div class="ftth-empty-list">No OTB recorded yet.</div>'}
            <div class="ftth-section-title">Closures · Poles · Cables${addBtn('point', 'Add')}</div>
            ${[...Object.entries(POINT_KINDS).map(([kind, m]) => ['point', m.many, a.points.filter(p => p.kind === kind)]), ['cable', 'Cables', a.cables]]
                .filter(([, , list]) => list.length)
                .map(([kind, title, list]) => groupHtml(`items:${title}`, title, list.length, () => list.map(x => assetRowHtml(kind, x)).join(''), { defaultOpen: false })).join('')
                || '<div class="ftth-empty-list">None recorded yet.</div>'}`;
    }

    function customersTabHtml() {
        const a = state.assets;
        if (!a.installed) return '<div class="ftth-empty-list">Client records are not enabled on this server yet (FTTH database tables not installed).</div>';
        const s = a.summary;
        const filters = [['all', 'All'], ['noodp', 'No ODP'], ['noonu', 'No ONU'], ['nocoords', 'No location'], ['active', 'Service active'], ['suspended', 'Suspended']];
        const match = (c) => {
            switch (state.custFilter) {
                case 'noodp': return c.odpId == null;
                case 'noonu': return !c.onuIndex;
                case 'nocoords': return !c.hasCoords;
                case 'active': return c.serviceStatus === 'active';
                case 'suspended': return c.serviceStatus === 'suspended';
                default: return true;
            }
        };
        const list = a.customers.filter(match);
        const shown = list.slice(0, CUSTOMER_LIST_MAX);
        return `
            <div class="ftth-stats is-3">
                ${statTile('Clients', s.customers, `${s.customersOnMap} on map`)}
                ${statTile('No ODP', s.customersWithoutOdp, 'ODP not chosen yet', s.customersWithoutOdp ? 'warning' : '')}
                ${statTile('No ONU', s.customersWithoutOnu, 'not bound to an ONU', '')}
            </div>
            ${canEditClients() ? `<button type="button" class="btn btn-primary btn-block ftth-add-customer" data-add="customer">${icon('plus', { size: 15 })}Add client</button>` : ''}
            <div class="ftth-filters">${filters.map(([k, l]) => `<button type="button" class="ftth-filter${state.custFilter === k ? ' is-active' : ''}" data-cfilter="${k}">${l}</button>`).join('')}</div>
            ${shown.length ? shown.map(c => assetRowHtml('customer', c)).join('') : `<div class="ftth-empty-list">${a.customers.length ? 'No client matches this filter.' : 'No client recorded yet.'}</div>`}
            ${list.length > shown.length ? `<div class="ftth-hint">Showing ${shown.length} of ${list.length}. Use the search box to find a client.</div>` : ''}`;
    }

    function onuRowHtml(onu, odp) {
        const sel = state.selected?.kind === 'onu' && state.selected.key === onu.key;
        const fresh = onu.fresh;
        const statusHtml = fresh && onu.inPoll
            ? onuStatusBadge(onu.status, { small: true })
            : `<span class="badge badge-neutral badge-sm"><span class="dot"></span>Unknown</span>`;
        return `
            <button type="button" class="ftth-row${sel ? ' is-selected' : ''}" data-onu="${esc(onu.key)}" data-onu-odp="${odp ? odp.id : ''}">
                ${HEALTH_DOT(onu.health)}
                <span class="ftth-row-main">
                    <span class="ftth-row-title">${esc(onu.name || onuLabel(onu))}</span>
                    <span class="ftth-row-sub">${esc(onuLabel(onu))}${onu.serial ? ` · ${esc(onu.serial)}` : ''}${!onu.inPoll ? ' · not in latest poll' : ''}</span>
                </span>
                <span class="ftth-row-end">
                    ${statusHtml}
                    <span class="ftth-row-sub">${fresh ? esc(formatDbm(onu.rxPowerDbm)) : ''}</span>
                </span>
            </button>`;
    }

    function servicesTabHtml() {
        const m = state.model;
        const total = m.odps.reduce((s, o) => s + o.onus.length, 0) + m.unlinkedOnus.length;
        const big = total > BIG_GROUP;
        const groups = m.odps.filter(o => o.onus.length).map(odp =>
            groupHtml(`svc:${odp.id}`, `ODP ${odp.name}`, odp.onus.length, () => odp.onus.map(u => onuRowHtml(u, odp)).join(''), { defaultOpen: !big }));
        if (m.unlinkedOnus.length) {
            groups.push(groupHtml('svc:none', 'Not linked to an ODP', m.unlinkedOnus.length,
                () => m.unlinkedOnus.map(u => onuRowHtml(u, null)).join(''), { defaultOpen: false }));
        }
        return `
            <div class="ftth-note">${icon('info', { size: 15 })}<span>The devices (ONUs) the OLT knows, by ODP. Names come from the OLT. A device follows its client: put the client on an ODP and its device goes there too.</span></div>
            ${groups.join('') || '<div class="ftth-empty-list">No ONU data from the OLT yet.</div>'}`;
    }

    function layersTabHtml() {
        const L = state.layers;
        const row = (key, label, desc, { disabled = false, checked = false } = {}) => `
            <label class="ftth-layer${disabled ? ' is-disabled' : ''}">
                <input type="checkbox" ${disabled ? 'disabled' : `data-layer="${key}"`} ${checked ? 'checked' : ''}>
                <span><span class="ftth-layer-name">${label}</span>${desc ? `<span class="ftth-layer-desc">${desc}</span>` : ''}</span>
            </label>`;
        return `
            <div class="ftth-section-title">Devices</div>
            ${row('odp', 'ODP', 'Drawn when a location is set', { checked: L.odp })}
            ${row('odpEmpty', 'ODPs without ONUs', '', { checked: L.odpEmpty })}
            ${row('', 'OLT', 'OLT location is not recorded yet', { disabled: true })}
            ${row('', 'ONU', 'ONUs have no coordinates; they are listed under their ODP', { disabled: true })}
            ${state.assets.installed ? row('otb', 'OTB', 'Drawn when a location is set', { checked: L.otb }) : row('', 'OTB', 'Not enabled on this server', { disabled: true })}
            ${state.assets.installed ? row('odc', 'ODC', 'Drawn when a location is set', { checked: L.odc }) : row('', 'ODC', 'Not enabled on this server', { disabled: true })}
            ${state.assets.installed ? row('customer', 'Clients', 'Drawn when a location is set; colour = service status', { checked: L.customer }) : row('', 'Clients', 'Not enabled on this server', { disabled: true })}
            ${state.assets.installed ? Object.entries(POINT_KINDS).map(([k, m]) => row(k, m.many, SMALL_POINTS.has(k) ? 'Shown when you zoom in' : '', { checked: L[k] })).join('') + row('cable', 'Cables', 'The recorded route; thicker = more cores', { checked: L.cable }) : ''}
            <div class="ftth-section-title">Display</div>
            ${row('labels', 'Labels', `Names at zoom ${LABEL_MIN_ZOOM} and closer`, { checked: L.labels })}
            ${row('cluster', 'Group nearby markers', 'Clusters ODPs when zoomed out', { checked: L.cluster })}
            <div class="ftth-section-title">Basemap</div>
            ${(state.config?.basemaps || []).map(b => `
            <label class="ftth-layer">
                <input type="radio" name="ftth-basemap" data-basemap="${esc(b.id)}" ${b.id === state.basemap?.id ? 'checked' : ''}>
                <span><span class="ftth-layer-name">${esc(b.label)}</span></span>
            </label>`).join('')}
            <div class="ftth-section-title">Legend</div>
            <div class="ftth-legend">
                <div>${HEALTH_DOT('online')}Online</div>
                <div>${HEALTH_DOT('down')}Down (LOS, offline, dying gasp)</div>
                <div>${HEALTH_DOT('warning')}Warning (weak RX below −27 dBm, logging in, syncing, auth failed)</div>
                <div>${HEALTH_DOT('unknown')}Unknown (not polled, or poll data out of date)</div>
                <div class="ftth-hint">An ODP is passive. The badge on its marker is the worst state of the ONUs linked to it, not a state of the ODP.</div>
                ${state.assets.installed ? `
                <div class="ftth-legend-shapes">
                    <div><span class="ftth-legend-shape is-odp"></span>ODP</div>
                    <div><span class="ftth-legend-shape is-odc"></span>ODC</div>
                    <div><span class="ftth-legend-shape is-otb"></span>OTB</div>
                    <div><span class="ftth-legend-shape is-closure"></span>Closure</div>
                    <div><span class="ftth-legend-shape is-pop"></span>Server (POP)</div>
                    <div><span class="ftth-legend-shape is-pole"></span>Pole or cable slack</div>
                    <div><span class="ftth-legend-line is-cable"></span>Cable</div>
                    <div><span class="ftth-legend-shape is-customer"></span>Client (colour = service status)</div>
                    <div><span class="ftth-legend-line"></span>Nearest-ODP search: straight-line distance, not a cable</div>
                </div>` : ''}
            </div>`;
    }

    function searchResultsHtml() {
        const hits = [...searchAssets(state.assets, state.query), ...search(state.model, state.query)];
        if (!hits.length) return `<div class="ftth-empty-list">No match for “${esc(state.query)}”.</div>`;
        return `<div class="ftth-section-title">Results <span class="ftth-count">${hits.length}</span></div>` + hits.map(h =>
            ASSET_KINDS.has(h.kind) ? assetRowHtml(h.kind, h.item) : h.kind === 'odp' ? odpRowHtml(h.odp) : onuRowHtml(h.onu, h.odp)).join('');
    }

    function renderTab() {
        if (!state.model) return;
        const body = $('#ftth-tab-body');
        const scroll = body.scrollTop;
        appView.querySelectorAll('.ftth-tabs [data-tab]').forEach(b => b.classList.toggle('is-active', !state.query && b.dataset.tab === state.tab));
        body.innerHTML = state.query ? searchResultsHtml()
            : state.tab === 'network' ? networkTabHtml()
            : state.tab === 'customers' ? customersTabHtml()
            : state.tab === 'services' ? servicesTabHtml()
            : layersTabHtml();
        body.scrollTop = scroll;
    }

    /* ------------------------------------------------------------ map */
    function renderMarkers() {
        const { L, map } = state;
        if (!L || !map || !state.model) return;
        // Never rebuild while a marker is being dragged (the live refresh
        // would drop the drag); finishEdit() redraws afterwards.
        if (state.edit?.mode === 'move') return;
        // While the way of a cable is edited only its two ends are shown.
        const only = state.route?.keep ?? null;
        const kept = (kind) => (x) => x.hasCoords && only.has(`${kind}:${x.id}`);
        if (state.markerLayer) map.removeLayer(state.markerLayer);
        state.markers.clear();

        const layer = state.layers.cluster && !only
            ? L.markerClusterGroup({
                chunkedLoading: true,
                showCoverageOnHover: false,
                disableClusteringAtZoom: 18,
                maxClusterRadius: 50,
                iconCreateFunction: (cluster) => {
                    const order = [...HEALTH_ORDER, 'empty'];
                    let worst = 'empty';
                    for (const m of cluster.getAllChildMarkers()) {
                        if (order.indexOf(m.options.ftthTone) < order.indexOf(worst)) worst = m.options.ftthTone;
                    }
                    return L.divIcon({ html: clusterHtml(cluster.getChildCount(), worst), className: 'ftth-cluster-wrap', iconSize: [36, 36] });
                }
            })
            : L.layerGroup();

        for (const odp of only ? state.model.odps.filter(kept('odp')) : visibleOdps(state.model, state.layers, 'all')) {
            const selected = state.selected?.kind === 'odp' && state.selected.id === odp.id;
            const marker = L.marker([odp.latitude, odp.longitude], {
                icon: L.divIcon({ html: odpMarkerHtml(odp, { selected }), className: 'ftth-marker-wrap', iconSize: [30, 30], iconAnchor: [15, 15] }),
                ftthTone: odp.derived,
                keyboard: true,
                title: odp.name,
                zIndexOffset: selected ? 1000 : 0
            });
            marker.bindTooltip(
                `<strong>${esc(odp.name)}</strong><br>${odp.splitterPorts ? `${odp.used}/${odp.splitterPorts} ports` : `${odp.used} port(s) in use`}${odp.counts.down ? ` · ${odp.counts.down} down` : ''}`,
                { direction: 'top', offset: [0, -14] }
            );
            marker.on('click', () => { if (!state.pick && !state.route) selectOdp(odp.id, { fly: false }); });
            state.markers.set(odp.id, marker);
            layer.addLayer(marker);
        }

        // Phase 2B-2: OTB, ODC and customers (their colour is the record's
        // status; they never take part in the derived ONU badge).
        state.assetMarkers = new Map();
        const a = state.assets;
        const va = only ? { odcs: a.odcs.filter(kept('odc')), otbs: a.otbs.filter(kept('otb')), customers: a.customers.filter(kept('customer')), points: a.points.filter(p => p.kind !== 'pole' && kept('point')(p)), cables: [] }
            : visibleAssets(state.assets, state.layers);
        const addAsset = (kind, x, html, title, tip, size) => {
            const selected = state.selected?.kind === kind && state.selected.id === x.id;
            const m = L.marker([x.latitude, x.longitude], {
                icon: L.divIcon({ html: html(x, { selected }), className: 'ftth-marker-wrap', iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
                ftthTone: 'empty', keyboard: true, title, zIndexOffset: selected ? 1000 : (kind === 'customer' ? -100 : 0)
            });
            m.bindTooltip(tip, { direction: 'top', offset: [0, -12] });
            m.on('click', () => { if (!state.pick && !state.route) selectAsset(kind, x.id, { fly: false }); });
            state.assetMarkers.set(`${kind}:${x.id}`, m);
            layer.addLayer(m);
        };
        for (const x of va.odcs) addAsset('odc', x, odcMarkerHtml, x.code, `<strong>ODC ${esc(x.code)}</strong><br>${esc(x.name)} · ${x.capacityPorts ? `${x.stats.odpCount}/${x.capacityPorts} outputs` : `${x.stats.odpCount} ODP(s)`}`, 28);
        for (const x of va.otbs) addAsset('otb', x, otbMarkerHtml, x.code, `<strong>${otbLabel(x)} ${esc(x.code)}</strong><br>${esc(x.name)}`, 28);
        for (const x of va.customers) {
            addAsset('customer', x, customerMarkerHtml, x.customerCode,
                `<strong>${esc(x.customerCode)}</strong> · ${esc(x.name)}<br>${x.odpName ? `ODP ${esc(x.odpName)}${x.odpPort ? `:${esc(x.odpPort)}` : ''}` : 'No ODP yet'} · ${esc(SERVICE_STATUS[x.serviceStatus]?.label ?? x.serviceStatus)}`, 22);
        }
        for (const x of va.points) if (!SMALL_POINTS.has(x.kind)) addAsset('point', x, pointMarkerHtml, x.name, `<strong>${esc(x.name)}</strong><br>${esc(pointLabel(x))}`, 24);
        layer.addTo(map);
        state.markerLayer = layer;
        renderCables(va.cables);
        state.smallPoints = va.points.filter(p => SMALL_POINTS.has(p.kind));
        renderSmall();
        updateLabelClass();
    }

    const isSelected = (kind, id) => state.selected?.kind === kind && state.selected.id === id;

    function renderCables(cables) {
        const { L, map } = state;
        if (state.cableLayer) map.removeLayer(state.cableLayer);
        state.cableLayer = L.layerGroup();
        for (const c of cables) {
            const selected = isSelected('cable', c.id);
            const line = L.polyline(c.path, { className: `ftth-cable${selected ? ' is-selected' : ''}`, weight: (c.coreCount >= 24 ? 4.5 : c.coreCount >= 12 ? 3.5 : 2.5) + (selected ? 2 : 0) });
            line.bindTooltip(`<strong>${esc(c.name)}</strong><br>${esc([c.cableType, formatDistance(c.lengthM)].filter(Boolean).join(' · '))}`, { sticky: true });
            line.on('click', () => { if (!state.pick) selectAsset('cable', c.id, { fly: false }); });
            state.cableLayer.addLayer(line);
        }
        state.cableLayer.addTo(map);
    }

    // Poles and slack: many and small. Only those in view, and only close by.
    function renderSmall() {
        const { L, map } = state;
        if (!L || !map) return;
        if (state.smallLayer) map.removeLayer(state.smallLayer);
        state.smallLayer = null;
        const near = map.getZoom() >= SMALL_MIN_ZOOM;
        const view = near ? map.getBounds().pad(0.3) : null;
        const list = (state.smallPoints ?? []).filter(p => isSelected('point', p.id) || view?.contains([p.latitude, p.longitude]));
        if (!list.length) return;
        state.smallLayer = L.layerGroup(list.map(p => L.marker([p.latitude, p.longitude], {
            icon: L.divIcon({ html: pointMarkerHtml(p, { selected: isSelected('point', p.id) }), className: 'ftth-marker-wrap', iconSize: [16, 16], iconAnchor: [8, 8] }),
            title: p.name, zIndexOffset: -200
        }).bindTooltip(`<strong>${esc(p.name)}</strong><br>${esc(pointLabel(p))}`, { direction: 'top', offset: [0, -8] })
            .on('click', () => { if (!state.pick) selectAsset('point', p.id, { fly: false }); }))).addTo(map);
    }

    function updateLabelClass() {
        if (!state.map) return;
        $('#ftth-map').classList.toggle('ftth-show-labels', !!state.layers.labels && state.map.getZoom() >= LABEL_MIN_ZOOM);
    }

    function fitToNetwork() {
        const { L, map, model } = state;
        if (!L || !map || !model) return;
        const a = state.assets;
        const pts = [...model.odps, ...a.otbs, ...a.odcs, ...a.customers, ...a.points].filter(o => o.hasCoords).map(o => [o.latitude, o.longitude]);
        if (!pts.length) { map.setView(WORLD_VIEW.center, WORLD_VIEW.zoom); return; }
        if (pts.length === 1) { map.setView(pts[0], 17); return; }
        map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 17 });
    }

    function renderBanner() {
        const el = $('#ftth-banner');
        const m = state.model;
        if (!m) { el.hidden = true; return; }
        if (state.loadError) {
            el.hidden = false;
            el.className = 'ftth-banner is-danger';
            el.innerHTML = `${icon('alertCircle', { size: 15 })}<span>Could not refresh: ${esc(state.loadError.message)}. Showing the last data received.</span>`;
            return;
        }
        if (!m.fresh) {
            el.hidden = false;
            el.className = 'ftth-banner is-warning';
            const age = m.stale[0]?.lastSeen ? ` Last successful poll ${fmtRelative(m.stale[0].lastSeen)}.` : '';
            el.innerHTML = `${icon('alert', { size: 15 })}<span><strong>Device status unknown.</strong> ${esc(m.stale[0]?.reason || '')}${esc(age)} Markers are grey; reported values are shown only as “last known”.</span>`;
            return;
        }
        if (m.stale.length) {
            el.hidden = false;
            el.className = 'ftth-banner is-warning';
            el.innerHTML = `${icon('alert', { size: 15 })}<span>${byOlt ? `<strong>Not polled now:</strong> ${esc(m.stale.map(s => s.name).join(', '))}. ` : ''}The state of some devices is not known.</span>`;
            return;
        }
        el.hidden = true;
    }

    function renderEmpty() {
        const el = $('#ftth-empty');
        const s = state.model?.summary;
        const assetsOnMap = [...state.assets.otbs, ...state.assets.odcs, ...state.assets.customers, ...state.assets.points].some(x => x.hasCoords);
        if (!s || s.odpWithCoords > 0 || assetsOnMap) { el.hidden = true; return; }
        el.hidden = false;
        el.innerHTML = `
            <div class="ftth-empty-card">
                ${icon('mapPin', { size: 20 })}
                <strong>No ODP on the map yet</strong>
                <span>${s.odpTotal ? `${s.odpTotal} ODP(s) exist but none has a location.${userCanEdit && state.model.canEdit ? ' Select one in the list and use “Set location”.' : ''}` : 'No ODP has been created yet.'}</span>
            </div>`;
    }

    /* ------------------------------------------------------------ detail panel */
    function findOdp(id) { return state.model?.odps.find(o => o.id === id) ?? null; }
    function findOnu(key) {
        for (const odp of state.model?.odps ?? []) {
            const u = odp.onus.find(x => x.key === key);
            if (u) return { onu: u, odp };
        }
        const u = state.model?.unlinkedOnus.find(x => x.key === key);
        return u ? { onu: u, odp: null } : null;
    }

    function canEditHere() {
        // Both the server's answer and the local role must agree; the server
        // checks again on PATCH in any case.
        return editAllowed(store.currentUser, state.model?.canEdit);
    }

    const canEditClients = () => customerEditAllowed(store.currentUser, state.mapData?.canEditCustomers);

    /** A row with a button at its end to take it off the ODP. */
    const withRemove = (row, what, label) => `<div class="ftth-row-wrap">${row}<button type="button" class="btn btn-icon btn-ghost btn-sm" data-remove="${esc(what)}" title="Take off this ODP" aria-label="Take ${esc(label)} off this ODP">${icon('x', { size: 14 })}</button></div>`;

    // Devices that use a port here and have no client record.
    function devicesHtml(odp) {
        const known = new Set(state.assets.customers.filter(c => c.onuIndex).map(c => onuKey(c.oltId, c.onuIndex)));
        const list = odp.onus.filter(u => !known.has(u.key));
        if (!list.length) return '';
        return `
            <div class="ftth-section-title">Devices without a client <span class="ftth-count">${list.length}</span></div>
            <div class="ftth-detail-list">${list.map(u => (canEditHere() ? withRemove(onuRowHtml(u, odp), `onu:${u.key}`, u.name || onuLabel(u)) : onuRowHtml(u, odp))).join('')}</div>`;
    }

    function odpDetailHtml(odp) {
        const fresh = odp.fresh;
        const util = odp.utilization;
        const c = odp.counts;
        const editing = state.edit && state.edit.odpId === odp.id;
        const actions = canEditHere() ? `
            <div class="ftth-detail-actions">
                ${odp.hasCoords
                    ? `<button type="button" class="btn btn-sm" data-act="move" ${editing ? 'disabled' : ''}>${icon('pin', { size: 14 })}Move marker</button>`
                    : `<button type="button" class="btn btn-sm btn-primary" data-act="place" ${editing ? 'disabled' : ''}>${icon('pin', { size: 14 })}Set location</button>`}
                <button type="button" class="btn btn-sm" data-act="edit-odp" ${editing ? 'disabled' : ''}>${icon('edit', { size: 14 })}Edit ODP</button>
                <button type="button" class="btn btn-sm btn-danger-outline" data-act="delete-odp" ${editing ? 'disabled' : ''}>${icon('trash', { size: 14 })}Delete</button>
                ${odp.oltIds.length ? `<a class="btn btn-sm" href="#/olt/${encodeURIComponent(odp.oltIds[0])}/topology">${icon('topology', { size: 14 })}Open in Topology</a>` : ''}
            </div>` : '';
        const loc = odp.coordState === 'ok'
            ? `${fmtCoord(odp.latitude)}, ${fmtCoord(odp.longitude)}`
            : odp.coordState === 'invalid' ? '<span class="text-danger">Invalid value stored</span>' : '<span class="text-muted">Not set</span>';
        return `
            <div class="ftth-detail-head">
                <span class="ftth-row-icon is-${odp.derived}">${icon('pin', { size: 16 })}</span>
                <div class="ftth-detail-title"><strong>${esc(odp.name)}</strong><span>ODP · ${esc(odp.areaName || '')}</span></div>
                <button type="button" class="btn btn-icon btn-ghost" data-act="close" aria-label="Close">${icon('x', { size: 16 })}</button>
            </div>
            ${odp.description ? `<p class="ftth-detail-desc">${esc(odp.description)}</p>` : ''}
            <dl class="ftth-kv">
                ${byOlt ? `<dt>OLT</dt><dd>${odp.oltIds.length ? esc(odp.oltIds.map(oltName).join(', ')) : '<span class="text-muted">None yet. The first client on it decides.</span>'}</dd>` : ''}
                <dt>Location</dt><dd>${loc}</dd>
                <dt>Splitter</dt><dd>${odp.splitterPorts ? `1:${odp.splitterPorts}` : '<span class="text-muted">Not recorded</span>'}</dd>
                ${state.assets.installed ? feedHtml(odp) : ''}
                <dt>Ports used</dt><dd>${odp.splitterPorts ? `${odp.used} / ${odp.splitterPorts} <span class="ftth-row-pct is-${utilizationTone(util)}">${pctText(util)}</span>` : `${odp.used} (capacity unknown: splitter size not recorded)`}</dd>
            </dl>
            ${odp.splitterPorts ? `<div class="ftth-bar"><span class="is-${utilizationTone(util)}" style="width:${Math.min(100, util ?? 0)}%"></span></div>` : ''}
            <div class="ftth-derived">
                <span class="ftth-derived-title">State of the devices</span>
                <span>${HEALTH_DOT('online')}${fresh ? c.online : '—'}</span>
                <span>${HEALTH_DOT('down')}${fresh ? c.down : '—'}</span>
                <span>${HEALTH_DOT('warning')}${fresh ? c.warning : '—'}</span>
                <span>${HEALTH_DOT('unknown')}${c.unknown}</span>
            </div>
            ${!fresh ? `<div class="ftth-note is-warning">${icon('alert', { size: 14 })}<span>Status unknown: ${esc(odp.link.reason || 'poll data not current')}</span></div>` : ''}
            ${actions}
            ${customersOfOdpHtml(odp)}
            ${behindHtml(odp)}
            ${devicesHtml(odp)}`;
    }

    const oltName = (id) => state.model?.olts.find(o => o.id === id)?.name ?? (id == null ? null : 'other OLT');
    function boxName(kind, id) {
        if (kind === 'odp') return findOdp(id)?.name ?? 'ODP';
        const x = { otb: state.assets.otbById, odc: state.assets.odcById, point: state.assets.pointById, customer: state.assets.customerById }[kind]?.get(id);
        if (kind === 'customer') return x?.name ?? 'Client';
        return x?.code ?? x?.name ?? 'Unknown';
    }

    function odcLink(odcId) {
        if (odcId == null) return '<span class="text-muted">Not linked</span>';
        const odc = state.assets.odcById.get(odcId);
        return odc ? `<a href="#" data-goto-asset="odc:${odc.id}">${esc(odc.code)}</a> <span class="text-muted">${esc(odc.name)}</span>` : `#${esc(odcId)}`;
    }

    /** Where an ODP gets its signal from: box and port, then cable and core. */
    function feedHtml(odp) {
        const port = odp.feedPort ? ` · port ${odp.feedPort}` : '';
        const parent = odp.parentOdpId != null ? findOdp(odp.parentOdpId) : null;
        const from = odp.parentOdpId != null
            ? `${parent ? `<a href="#" data-goto-odp="${parent.id}">${esc(boxLabel('odp', parent.name))}</a>` : `#${odp.parentOdpId}`}${port}`
            : `${odcLink(odp.odcId)}${odp.odcId != null ? port || ' · <span class="text-muted">port not set</span>' : ''}`;
        if (!state.feeds.has(odp.id)) {
            state.feeds.set(odp.id, null);
            getJson(`/api/ftth/odps/${odp.id}/feed`).then(r => { state.feeds.set(odp.id, r.feed); }, () => { state.feeds.set(odp.id, { failed: true }); })
                .then(() => { if (!state.destroyed && state.selected?.kind === 'odp' && state.selected.id === odp.id) renderDetail(); });
        }
        const feed = state.feeds.get(odp.id), core = feed?.core;
        return `<dt>${odp.parentOdpId != null ? 'Signal from' : 'ODC'}</dt><dd>${from}</dd>
            <dt>Cable</dt><dd>${!feed ? '<span class="text-muted">Loading…</span>' : core
                ? `<a href="#" data-goto-asset="cable:${core.cableId}">${esc(core.cable)}</a>${core.coreCount > 1 ? `<br>${coreDot(core.color)} ${esc(coreLabel(core))}` : ''}` : '<span class="text-muted">Not set</span>'}</dd>`;
    }

    function behindHtml(odp) {
        const list = state.model.odps.filter(o => o.parentOdpId === odp.id);
        return list.length ? `<div class="ftth-section-title">ODPs behind this one <span class="ftth-count">${list.length}</span></div><div class="ftth-detail-list">${list.map(odpRowHtml).join('')}</div>` : '';
    }

    function customersOfOdpHtml(odp) {
        if (!state.assets.installed) return '';
        const list = state.assets.customers.filter(c => c.odpId === odp.id)
            .sort((a, b) => (a.odpPort ?? 999) - (b.odpPort ?? 999) || a.customerCode.localeCompare(b.customerCode));
        const can = canEditClients();
        return `
            <div class="ftth-section-title">Clients <span class="ftth-count">${list.length}</span></div>
            ${can ? `<div class="ftth-detail-actions">
                <button type="button" class="btn btn-sm btn-primary" data-act="put-clients">${icon('plus', { size: 14 })}Add client</button>
                <button type="button" class="btn btn-sm" data-act="new-client">${icon('user', { size: 14 })}New client</button>
            </div>` : ''}
            <div class="ftth-detail-list">${list.length ? list.map(c => (can ? withRemove(assetRowHtml('customer', c), `client:${c.id}`, c.name) : assetRowHtml('customer', c))).join('') : '<div class="ftth-empty-list">No client on this ODP.</div>'}</div>`;
    }

    function onuDetailHtml(onu, odp) {
        const fresh = onu.fresh;
        const statusLine = !onu.inPoll
            ? '<span class="text-muted">Not in the latest poll</span>'
            : fresh ? onuStatusBadge(onu.status, { small: true })
                : `<span class="badge badge-neutral badge-sm"><span class="dot"></span>Unknown</span> <span class="text-muted">last known: ${esc(onu.status)}</span>`;
        return `
            <div class="ftth-detail-head">
                ${HEALTH_DOT(onu.health)}
                <div class="ftth-detail-title"><strong>${esc(onu.name || onuLabel(onu))}</strong><span>ONU · ${esc(onuLabel(onu))}</span></div>
                <button type="button" class="btn btn-icon btn-ghost" data-act="close" aria-label="Close">${icon('x', { size: 16 })}</button>
            </div>
            <dl class="ftth-kv">
                <dt>Status</dt><dd>${statusLine}</dd>
                <dt>${fresh ? 'RX power' : 'RX (last known)'}</dt><dd>${esc(formatDbm(onu.rxPowerDbm))}</dd>
                <dt>Serial</dt><dd>${esc(onu.serial || '—')}</dd>
                <dt>PON</dt><dd>${esc(onu.ponLabel || '—')}</dd>
                ${onu.description ? `<dt>Description</dt><dd>${esc(onu.description)}</dd>` : ''}
                <dt>ODP</dt><dd>${odp ? `<a href="#" data-goto-odp="${odp.id}">${esc(odp.name)}</a>` : '<span class="text-muted">Not linked</span>'}</dd>
            </dl>
            <div class="ftth-note">${icon('info', { size: 14 })}<span>ONUs have no coordinates. ${odp ? (odp.hasCoords ? 'The map shows its ODP.' : 'Its ODP has no location yet.') : 'Put its client on an ODP to see it on the map.'}</span></div>
            ${byOlt ? `<div class="ftth-detail-actions">
                <a class="btn btn-sm" href="#/olt/${encodeURIComponent(onu.oltId)}/onu/${encodeURIComponent(onu.index)}">${icon('arrowUpRight', { size: 14 })}ONU details</a>
            </div>` : ''}`;
    }

    function renderDetail() {
        const el = $('#ftth-detail');
        // OTB / ODC / customer details and every form belong to the asset panel.
        if (assetPanel?.isOpen()) return;
        const sel = state.selected;
        if (!sel || !state.model) { el.hidden = true; el.innerHTML = ''; return; }
        if (sel.kind === 'odp') {
            const odp = findOdp(sel.id);
            if (!odp) { state.selected = null; el.hidden = true; return; }
            el.innerHTML = odpDetailHtml(odp);
        } else {
            const hit = findOnu(sel.key);
            if (!hit) { state.selected = null; el.hidden = true; return; }
            el.innerHTML = onuDetailHtml(hit.onu, hit.odp);
        }
        el.hidden = false;
    }

    function selectAsset(kind, id, { fly = true } = {}) {
        state.selected = { kind, id };
        const x = state.assets[`${kind}ById`].get(id);
        renderTab();
        renderMarkers();
        assetPanel.showDetail(kind, id);
        if (fly && x?.hasCoords && state.map) {
            state.map.flyTo([x.latitude, x.longitude], Math.max(state.map.getZoom(), 18), { duration: 0.6 });
        } else if (fly && x?.path && state.map) state.map.fitBounds(x.path, { padding: [60, 60], maxZoom: 18 });
        if (window.matchMedia('(max-width: 899px)').matches) page.classList.add('sidebar-collapsed');
    }

    function leavePanel() {
        if (assetPanel?.isOpen()) assetPanel.close();
    }

    function selectOdp(id, { fly = true } = {}) {
        leavePanel();
        state.selected = { kind: 'odp', id };
        const odp = findOdp(id);
        renderTab();
        renderMarkers();
        renderDetail();
        if (fly && odp?.hasCoords && state.map) {
            state.map.flyTo([odp.latitude, odp.longitude], Math.max(state.map.getZoom(), 18), { duration: 0.6 });
        }
        if (window.matchMedia('(max-width: 899px)').matches) page.classList.add('sidebar-collapsed');
    }

    function selectOnu(key) {
        leavePanel();
        state.selected = { kind: 'onu', key };
        const hit = findOnu(key);
        renderTab();
        renderMarkers();
        renderDetail();
        if (hit?.odp?.hasCoords && state.map) {
            state.map.flyTo([hit.odp.latitude, hit.odp.longitude], Math.max(state.map.getZoom(), 18), { duration: 0.6 });
        }
    }

    /* ------------------------------------------------------------ editing (existing API) */
    function showEditBar(html) {
        const bar = $('#ftth-edit-bar');
        bar.innerHTML = html;
        bar.hidden = !html;
    }

    async function saveLocation(odp, to, from) {
        const lat = Number(to.lat.toFixed(7));
        const lng = Number(to.lng.toFixed(7));
        if (coordState(lat, lng) !== 'ok') {
            toast({ title: 'Location not saved', message: 'That point is not a valid coordinate.', tone: 'danger' });
            return false;
        }
        const moved = from ? `${Math.round(distanceMeters(from, { lat, lng }))} m from the current position` : 'first location for this ODP';
        const ok = await confirmDialog({
            title: from ? 'Save new ODP location?' : 'Set ODP location?',
            message: `<strong>${esc(odp.name)}</strong>`,
            impacts: [
                from ? `From ${fmtCoord(from.lat)}, ${fmtCoord(from.lng)}` : 'Currently: no location',
                `To ${fmtCoord(lat)}, ${fmtCoord(lng)} (${moved})`,
                'Only the ODP record in this NMS changes. Nothing is sent to the OLT.'
            ],
            confirmLabel: 'Save location'
        });
        if (!ok) return false;
        try {
            await getJson(`/api/topology/odps/${encodeURIComponent(odp.id)}`, { method: 'PATCH', body: JSON.stringify({ latitude: lat, longitude: lng }) });
            toast({ title: 'Location saved', message: odp.name, tone: 'success' });
            return true;
        } catch (err) {
            toast({ title: 'Location not saved', message: err.message, tone: 'danger' });
            return false;
        }
    }

    function startMove(odp) {
        const marker = state.markers.get(odp.id);
        if (!marker) return;
        // Clustering hides markers; leave it out while dragging.
        if (state.layers.cluster) {
            state.layers.cluster = false;
            state.restoreCluster = true;
            renderMarkers();
        }
        state.edit = { mode: 'move', odpId: odp.id };
        const m = state.markers.get(odp.id);
        const from = { lat: odp.latitude, lng: odp.longitude };
        m.dragging.enable();
        m.once('dragend', async () => {
            const to = m.getLatLng();
            const saved = await saveLocation(odp, to, from);
            if (!saved) m.setLatLng([from.lat, from.lng]);
            finishEdit(saved);
        });
        showEditBar(`${icon('pin', { size: 14 })}<span>Drag <strong>${esc(odp.name)}</strong> to its new position.</span><button type="button" class="btn btn-sm" data-act="cancel-edit">Cancel</button>`);
        renderDetail();
    }

    function startPlace(odp) {
        state.edit = { mode: 'place', odpId: odp.id };
        $('#ftth-map').classList.add('is-picking');
        showEditBar(`${icon('pin', { size: 14 })}<span>Click the map where <strong>${esc(odp.name)}</strong> is.</span><button type="button" class="btn btn-sm" data-act="cancel-edit">Cancel</button>`);
        renderDetail();
    }

    async function finishEdit(saved) {
        if (state.restoreCluster) { state.layers.cluster = true; state.restoreCluster = false; }
        state.edit = null;
        $('#ftth-map').classList.remove('is-picking');
        showEditBar('');
        if (saved) await reloadAll();
        else { renderMarkers(); renderDetail(); }
    }

    /* ------------------------------------------------------------ 2B-2: add menu, location picking, nearest-ODP overlay */
    let addSig = '';
    function renderAddMenu() {
        const wrap = $('#ftth-add-wrap');
        const can = canEditHere(), clients = canEditClients();
        wrap.hidden = !can && !clients;
        const sig = `${can}:${clients}:${state.assets.installed}`;
        if (sig === addSig) return;
        addSig = sig;
        const item = (kind, iconName, label, desc) => `
            <button type="button" class="menu-item" role="menuitem" data-add="${kind}">${icon(iconName, { size: 16 })}<span class="ftth-menu-text"><span>${label}</span><span class="ftth-menu-desc">${desc}</span></span></button>`;
        $('#ftth-add-menu').innerHTML = !can ? item('customer', 'user', 'Add client', 'With Find nearest ODP') + item('import', 'upload', 'Import CSV', 'Many clients at once, with preview')
            : state.assets.installed
            ? item('customer', 'user', 'Add client', 'With Find nearest ODP')
              + item('odp', 'pin', 'Add ODP', 'Splitter box of the clients')
              + item('area', 'layers', 'Add area', 'A group of ODPs')
              + item('odc', 'archive', 'Add ODC', 'Distribution cabinet')
              + item('otb', 'server', 'Add OTB or ODPD', 'Between the OLT and the ODCs')
              + item('point', 'mapPin', 'Add closure, pole, server…', 'Other things on the map')
              + item('cable', 'link', 'Add cable', 'Between two boxes, along the poles')
              + '<div class="menu-sep"></div>'
              + item('mapfile', 'upload', 'Import map file (KMZ)', 'From Google Earth: ODP, ODC, poles, cables')
              + item('import', 'upload', 'Import CSV', 'Many records at once, with preview')
            : item('odp', 'pin', 'Add ODP', 'Splitter box of the clients') + item('area', 'layers', 'Add area', 'A group of ODPs')
              + '<div class="menu-sep"></div><div class="ftth-menu-desc ftth-menu-note">OTB, ODC and clients are not enabled on this server yet.</div>';
    }

    /** The OLT something is added to: asked only when there are several. */
    async function chooseOlt(title) {
        const olts = state.model?.olts ?? [];
        if (olts.length < 2) return olts[0] ?? null;
        return new Promise((resolve) => {
            const dlg = openDialog({
                title, width: 380,
                body: `<label class="input-label" for="ftth-which">Network (OLT)</label><select id="ftth-which" class="input-field w-fill">${olts.map(o => `<option value="${esc(o.id)}">${esc(o.name ?? o.id)}</option>`).join('')}</select>`,
                footer: '<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">Continue</button>',
                onClose: (r) => resolve(r || null)
            });
            dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close();
            dlg.footer.querySelector('[data-role="ok"]').onclick = () => dlg.close(olts.find(o => o.id === dlg.body.querySelector('select').value));
        });
    }

    async function openAdd(kind) {
        addDropdown?.close();
        const own = kind === 'customer' || kind === 'import';
        if (!canEditHere() && !(own && canEditClients())) return;
        if (kind === 'mapfile') {
            openMapFileDialog({ pops: state.pops, mustChoose: !isSuperAdmin(store.currentUser), onImported: () => { if (!state.destroyed) reloadAll({ fit: true }); } });
            return;
        }
        if (kind === 'area') { openArea(); return; }
        // Only a client (and a CSV file) needs an OLT; the boxes follow the clients.
        const olt = own ? await chooseOlt(kind === 'import' ? 'Import CSV' : 'Add client') : null;
        if ((own && !olt) || state.destroyed) return;
        if (kind === 'import') {
            openImportDialog({
                oltId: olt.id, oltName: olt.name ?? 'this network', ...(canEditHere() ? {} : { kinds: ['customer'] }),
                onImported: () => { if (!state.destroyed) reloadAll({ fit: true }); },
            });
            return;
        }
        state.selected = null;
        renderTab();
        renderMarkers();
        if (kind === 'otb') assetPanel.openOtb();
        else if (kind === 'odc') assetPanel.openOdc();
        else if (kind === 'odp') assetPanel.openOdp();
        else if (kind === 'point') assetPanel.openPoint();
        else if (kind === 'cable') assetPanel.openCable();
        else if (kind === 'customer') assetPanel.openCustomer(null, olt.id);
        if (window.matchMedia('(max-width: 899px)').matches) page.classList.add('sidebar-collapsed');
    }

    /* ------------------------------------------------------------ areas, and what is on an ODP */
    /** Runs a change and loads the map again. A refusal with details gets its own window. */
    async function change(run, done) {
        try {
            await run();
            if (done) toast({ ...done, tone: 'success' });
        } catch (err) {
            if (isConflict(err.body)) await showConflictNotice(err.body);
            else toast({ title: 'Not changed', message: err.message, tone: 'danger' });
            return false;
        }
        if (!state.destroyed) await reloadAll();
        return true;
    }

    function openArea(area = null) {
        // The OLT of an area decides its POP area; else somebody chooses it.
        const choose = !area?.oltId && (isSuperAdmin(store.currentUser) ? state.pops.length : state.pops.length > 1);
        const dlg = openDialog({
            title: area ? 'Edit area' : 'Add area', width: 420,
            body: `<div class="input-group"><label for="area-name">Name</label><input class="input-field" id="area-name" maxlength="128" value="${esc(area?.name ?? '')}"></div>
                <div class="input-group mt-2"><label for="area-text">Description (optional)</label><input class="input-field" id="area-text" maxlength="1000" value="${esc(area?.description ?? '')}"></div>
                ${choose ? `<div class="input-group mt-2"><label for="area-pop">POP area</label><select class="input-field" id="area-pop"><option value="">${isSuperAdmin(store.currentUser) ? 'Not yet (only SA(HAL) sees it)' : 'Choose…'}</option>${state.pops.map(p => `<option value="${p.id}"${p.id === area?.popAreaId ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select><span class="field-hint">Only users of this POP area see what is in it.</span></div>`
                    : area?.pop ? `<div class="field-hint mt-2">POP area: ${esc(area.pop)}</div>` : ''}
                <div class="form-error" role="alert"></div>`,
            footer: `${area ? '<button type="button" class="btn btn-danger-outline" data-role="delete" style="margin-right:auto">Delete</button>' : ''}<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">Save</button>`
        });
        const role = (r) => dlg.footer.querySelector(`[data-role="${r}"]`);
        role('cancel').onclick = () => dlg.close();
        role('ok').onclick = async () => {
            const name = dlg.body.querySelector('#area-name').value.trim();
            const error = dlg.body.querySelector('.form-error');
            if (!name) { error.textContent = 'Enter a name.'; return; }
            role('ok').disabled = true;
            try {
                await getJson(`/api/topology/areas${area ? `/${area.id}` : ''}`, { method: area ? 'PATCH' : 'POST', body: JSON.stringify({ name, description: dlg.body.querySelector('#area-text').value.trim() || null, ...(choose ? { popAreaId: Number(dlg.body.querySelector('#area-pop').value) || null } : {}) }) });
            } catch (err) { error.textContent = err.message; role('ok').disabled = false; return; }
            dlg.close();
            if (!state.destroyed) reloadAll();
        };
        if (area) role('delete').onclick = async () => {
            const odps = state.model.odps.filter(o => o.areaId === area.id).length;
            if (!await confirmDialog({
                title: 'Delete area?', message: `<strong>${esc(area.name)}</strong>`, tone: 'danger', confirmLabel: 'Delete area',
                impacts: [odps ? `Its ${odps} ODP(s) are deleted too.` : 'It has no ODP.', 'If a client is still on one of them, nothing is deleted.', 'Devices are not deleted.']
            })) return;
            if (await change(() => getJson(`/api/topology/areas/${area.id}`, { method: 'DELETE' }), { title: 'Area deleted', message: area.name })) dlg.close();
        };
    }

    async function deleteOdp(odp) {
        if (!await confirmDialog({
            title: 'Delete ODP?', message: `<strong>${esc(odp.name)}</strong>`, tone: 'danger', confirmLabel: 'Delete ODP',
            impacts: ['If a client is still on it, nothing is deleted.', 'Devices are not deleted; they only lose this ODP.']
        })) return;
        change(() => getJson(`/api/topology/odps/${odp.id}`, { method: 'DELETE' }), { title: 'ODP deleted', message: odp.name });
    }

    async function takeOff(what) {
        const [kind, ...rest] = what.split(':');
        const id = rest.join(':');
        const row = kind === 'client' ? state.assets.customerById.get(Number(id)) : findOnu(id)?.onu;
        if (!row) return;
        if (!await confirmDialog({
            title: 'Take off this ODP?', message: `<strong>${esc(row.name || onuLabel(row))}</strong>`, tone: 'warning', confirmLabel: 'Take off',
            impacts: ['Its port becomes free.', kind === 'client' ? 'The client stays, without an ODP. The device keeps working.' : 'The device keeps working.']
        })) return;
        change(() => (kind === 'client' ? saveOdp([row.id], null)
            : getJson(`/api/topology/olts/${encodeURIComponent(row.oltId)}/onus/bulk-assign`, { method: 'POST', body: JSON.stringify({ onuIndexes: [row.index], odpId: null }) })));
    }

    /** A new client on this ODP. Its OLT is that of the ODP, when there is one only. */
    async function newClientOn(odp) {
        const olt = odp.oltIds.length === 1 ? { id: odp.oltIds[0] } : await chooseOlt('New client');
        if (!olt || state.destroyed) return;
        state.selected = null;
        assetPanel.openCustomer(null, olt.id, odp.id);
    }

    /* ------------------------------------------------------------ the way of a cable */
    // o: as createRouteEditor, with keep: ['odc:5', 'odp:7'] (shown besides the
    // poles) and save(path), which may throw. Resolves true when it was saved.
    function startRoute({ keep, save, ...o }) {
        if (!state.map) { toast({ title: 'The map is not loaded', tone: 'danger' }); return Promise.resolve(false); }
        cancelPick();
        clearCandidates();
        clearTrace();
        return new Promise((resolve) => {
            const bar = $('#ftth-route-bar');
            const done = (saved) => {
                if (!state.route) return;
                state.route.editor?.destroy();
                state.route = null;
                bar.hidden = true;
                page.classList.remove('is-routing');
                if (!state.destroyed) renderMarkers();
                resolve(saved);
            };
            const leave = async () => {
                if (state.route?.editor.dirty() && !await confirmDialog({ title: 'Leave without saving?', message: 'Your changes of the route are lost.', confirmLabel: 'Leave', cancelLabel: 'Back', tone: 'warning' })) return;
                done(false);
            };
            state.route = { keep: new Set(keep), editor: null, leave, done };
            page.classList.add('is-routing');
            bar.hidden = false;
            renderMarkers();
            const first = o.current ?? o.routes[0].path;
            // Above the bar, which covers the lower part of the map.
            state.map.fitBounds(first.map(p => [p[0], p[1]]), { paddingTopLeft: [40, 40], paddingBottomRight: [40, 230], maxZoom: 18, animate: false });
            state.route.editor = createRouteEditor({ L: state.L, map: state.map, bar, ...o, addPole: createPole, onCancel: leave, onSave: async (path) => { await save(path); done(true); } });
        });
    }

    function startPick(label, cb) {
        if (state.edit) finishEdit(false);
        state.pick = { cb };
        $('#ftth-map').classList.add('is-picking');
        showEditBar(`${icon('pin', { size: 14 })}<span>${esc(label)}</span><button type="button" class="btn btn-sm" data-act="cancel-pick">Cancel</button>`);
    }

    function cancelPick() {
        if (!state.pick) return;
        state.pick = null;
        $('#ftth-map').classList.remove('is-picking');
        showEditBar('');
    }

    function clearCandidates() {
        if (state.candidates?.layer && state.map) state.map.removeLayer(state.candidates.layer);
        state.candidates = null;
    }

    // Nearest-ODP results on the map: the search circle, the customer point,
    // a numbered ring on each candidate ODP and a dashed line to it. The line
    // is the straight-line (geographic) distance, not a cable.
    function showCandidates(result, { chosenId = null, onPick } = {}) {
        clearCandidates();
        const { L, map } = state;
        if (!L || !map || !result) return;
        const group = L.layerGroup();
        const center = [result.center.lat, result.center.lng];
        L.circle(center, { radius: result.radius, className: 'ftth-radius-circle', interactive: false }).addTo(group);
        L.marker(center, {
            icon: L.divIcon({ html: '<div class="ftth-target" aria-hidden="true"></div>', className: 'ftth-marker-wrap', iconSize: [20, 20], iconAnchor: [10, 10] }),
            interactive: false, keyboard: false, zIndexOffset: 2500
        }).addTo(group);
        const markers = new Map();
        for (const c of result.candidates) {
            const line = L.polyline([center, [c.latitude, c.longitude]], { className: `ftth-cand-line is-${c.capacity}`, dashArray: '6 7', weight: 2.5, interactive: false });
            group.addLayer(line);
            const m = L.marker([c.latitude, c.longitude], {
                icon: L.divIcon({ html: candidateMarkerHtml(c, { chosen: String(c.id) === String(chosenId) }), className: 'ftth-marker-wrap', iconSize: [40, 40], iconAnchor: [20, 20] }),
                zIndexOffset: 2000, keyboard: true, title: c.name
            });
            m.bindTooltip(`<strong>${c.rank}. ${esc(c.name)}</strong><br>${esc(formatDistance(c.distanceMeters))} straight line · ${c.capacity === 'full' ? 'full' : c.capacity === 'unknown' ? 'capacity unknown' : `${c.freePorts} free`}`, { direction: 'top', offset: [0, -16] });
            m.on('click', () => onPick?.(c.id));
            markers.set(String(c.id), { m, c });
            group.addLayer(m);
        }
        group.addTo(map);
        state.candidates = { layer: group, markers, chosenId };
        map.fitBounds(L.latLng(center).toBounds(result.radius * 2.1), { padding: [24, 24], maxZoom: 18 });
    }

    function chooseCandidateOnMap(id) {
        if (!state.candidates || !state.L) return;
        state.candidates.chosenId = id;
        for (const [key, { m, c }] of state.candidates.markers) {
            m.setIcon(state.L.divIcon({ html: candidateMarkerHtml(c, { chosen: key === String(id) }), className: 'ftth-marker-wrap', iconSize: [40, 40], iconAnchor: [20, 20] }));
        }
    }

    function focusCandidateOnMap(id) {
        const hit = state.candidates?.markers.get(String(id));
        if (!hit || !state.map) return;
        state.map.panTo(hit.m.getLatLng());
        hit.m.openTooltip();
    }

    /* ------------------------------------------------------------ 2B-3a: trace overlay */
    function clearTrace() {
        if (state.trace?.layer && state.map) state.map.removeLayer(state.trace.layer);
        state.trace = null;
    }

    // Numbered rings on the located hops and dashed straight lines between
    // them (traceSegments decides which pairs may be joined). Logical links
    // only: the line is not a cable route.
    function showTrace(trace) {
        clearTrace();
        const { L, map } = state;
        if (!L || !map || !trace) return;
        const group = L.layerGroup();
        for (const seg of traceSegments(trace)) {
            L.polyline(seg.latlngs, { className: 'ftth-trace-line', dashArray: '8 8', weight: 3, interactive: false }).addTo(group);
        }
        const markers = new Map();
        const pts = [];
        for (const { h, i } of locatedHops(trace)) {
            const m = L.marker([h.latitude, h.longitude], {
                icon: L.divIcon({ html: `<div class="ftth-trace-hop is-${h.kind}"><span>${i + 1}</span></div>`, className: 'ftth-marker-wrap', iconSize: [30, 30], iconAnchor: [15, 15] }),
                zIndexOffset: 2200, keyboard: false, interactive: true, title: `${HOP_LABEL[h.kind]} ${hopTitle(h)}`
            });
            m.bindTooltip(`<strong>${i + 1}. ${esc(HOP_LABEL[h.kind])}</strong> ${esc(hopTitle(h))}`, { direction: 'top', offset: [0, -14] });
            markers.set(i, m);
            pts.push([h.latitude, h.longitude]);
            group.addLayer(m);
        }
        group.addTo(map);
        state.trace = { layer: group, markers };
        if (!pts.length) return;
        // Keep the chain clear of the detail panel that floats over the map.
        const pad = tracePadding();
        if (pts.length === 1) map.flyTo(pts[0], Math.max(map.getZoom(), 17), { duration: 0.6 });
        else map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: pad.topLeft, paddingBottomRight: pad.bottomRight, maxZoom: 18 });
    }

    // Space covered by the floating detail panel: on wide screens it sits on
    // the left of the map, on narrow screens at the bottom.
    function tracePadding() {
        const mapBox = $('#ftth-map').getBoundingClientRect();
        const panel = $('#ftth-detail');
        const box = panel && !panel.hidden ? panel.getBoundingClientRect() : null;
        if (!box || !box.width) return { topLeft: [40, 40], bottomRight: [40, 40] };
        if (box.width < mapBox.width * 0.7) return { topLeft: [Math.max(40, box.right - mapBox.left + 32), 40], bottomRight: [56, 40] };
        return { topLeft: [32, 40], bottomRight: [32, Math.max(40, mapBox.bottom - box.top + 24)] };
    }

    function focusTraceHop(i) {
        const m = state.trace?.markers.get(i);
        if (!m || !state.map) return;
        const map = state.map;
        const zoom = Math.max(map.getZoom(), 18);
        const pad = tracePadding();
        // Centre the hop in the part of the map that the panel leaves free.
        const shift = [(pad.topLeft[0] - pad.bottomRight[0]) / 2, (pad.topLeft[1] - pad.bottomRight[1]) / 2];
        const target = map.unproject(map.project(m.getLatLng(), zoom).subtract(shift), zoom);
        map.flyTo(target, zoom, { duration: 0.5 });
        map.once('moveend', () => m.openTooltip());
        m.openTooltip();
    }

    /* ------------------------------------------------------------ 2B-3a: CSV export */
    let exportSig = '';
    function renderExportMenu() {
        // canEdit comes from the server (same rule it applies to the export).
        const opts = { installed: !!state.assets.installed, canEdit: !!state.mapData?.canEditCustomers };
        const hide = !opts.canEdit;
        $('#ftth-export-wrap').hidden = hide;
        $('#ftth-export-side-wrap').hidden = hide;
        const sig = `${opts.installed}:${opts.canEdit}`;
        if (sig === exportSig) return;
        exportSig = sig;
        const html = EXPORT_KINDS.map(k => {
            const st = exportItemState(k, opts);
            return `<button type="button" class="menu-item" role="menuitem" data-export="${k.kind}"${st.disabled ? ' disabled' : ''}>${icon('fileText', { size: 16 })}<span class="ftth-menu-text"><span>${k.label}</span><span class="ftth-menu-desc">${esc(st.note)}</span></span></button>`;
        }).join('') + '<div class="menu-sep"></div><div class="ftth-menu-desc ftth-menu-note">One OLT at a time. Each export is recorded in the activity log.</div>';
        // Toolbar menu on wide screens, sidebar menu on phones (CSS decides).
        $('#ftth-export-menu').innerHTML = html;
        $('#ftth-export-side-menu').innerHTML = html;
    }

    let exporting = false;
    async function runExport(kind) {
        exportDropdown?.close();
        exportSideDropdown?.close();
        if (exporting) return;
        const olt = await chooseOlt('Export CSV');
        if (!olt) return;
        if (/\bNmsAndroid\//.test(navigator.userAgent)) {
            // Inside the Android app: its download manager saves the file.
            window.location.href = exportUrl(olt.id, kind);
            return;
        }
        exporting = true;
        const label = EXPORT_KINDS.find(k => k.kind === kind)?.label ?? kind;
        try {
            const { blob, headers } = await getFile(exportUrl(olt.id, kind));
            const name = downloadName(headers.get('Content-Disposition'), `ftth-${kind}s.csv`);
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            const n = headers.get('X-Export-Rows');
            toast({ title: `${label} exported`, message: `${n ?? '?'} row(s) · ${name}`, tone: 'success' });
        } catch (err) {
            toast({ title: 'Export failed', message: err.status ? err.message : 'The server could not be reached.', tone: 'danger' });
        } finally {
            exporting = false;
        }
    }

    function liveOnu(oltId, index) {
        const row = (state.live?.olts.find(l => l.oltId === oltId)?.onus ?? []).find(o => String(o.index) === String(index));
        return row ? { ...row, inPoll: true } : null;
    }

    assetPanel = createAssetPanel({
        panel: $('#ftth-detail'),
        canEdit: (kind) => kind === 'customer' ? canEditClients() : canEditHere(),
        data: (id) => ({
            assets: state.assets, odps: state.model?.odps ?? [], areas: state.mapData?.areas ?? [], olts: state.model?.olts ?? [],
            liveOnu: (index) => liveOnu(id, index),
        }),
        oltName, boxName, pops: () => state.pops,
        map: {
            route: startRoute,
            pick: startPick,
            cancelPick,
            showCandidates,
            chooseCandidate: chooseCandidateOnMap,
            focusCandidate: focusCandidateOnMap,
            clearCandidates,
            showTrace,
            clearTrace,
            focusTraceHop,
        },
        onSaved: async ({ deleted }) => {
            if (deleted) state.selected = null;
            await reloadAll();
        },
        onClose: () => {
            if (state.destroyed) return;
            if (state.selected && ASSET_KINDS.has(state.selected.kind)) state.selected = null;
            renderTab();
            renderMarkers();
            renderDetail();
        },
        selectOdp: (id) => selectOdp(id),
        selectAsset: (kind, id) => selectAsset(kind, id),
    });

    const addDropdown = bindDropdown($('#ftth-add'), $('#ftth-add-menu'));
    const exportDropdown = bindDropdown($('#ftth-export'), $('#ftth-export-menu'));
    const exportSideDropdown = bindDropdown($('#ftth-export-side'), $('#ftth-export-side-menu'));

    /* ------------------------------------------------------------ events */
    // Listeners live on the page element (replaced on navigation), not on the
    // shared #app-view, so nothing of this page keeps running elsewhere.
    page.addEventListener('click', async (e) => {
        const t = e.target;
        // Clicks inside an open asset panel are handled by the panel.
        if (assetPanel.isOpen() && t.closest('#ftth-detail')) return;
        const add = t.closest('[data-add]');
        if (add) { openAdd(add.dataset.add); return; }
        const exp = t.closest('[data-export]');
        if (exp) { if (!exp.disabled) runExport(exp.dataset.export); return; }
        if (t.closest('[data-act="cancel-pick"]')) { cancelPick(); return; }
        const area = t.closest('[data-area]');
        if (area) { const a = state.model.areas.find(x => String(x.id) === area.dataset.area); if (a && canEditHere()) openArea(a); return; }
        const remove = t.closest('[data-remove]');
        if (remove) { takeOff(remove.dataset.remove); return; }
        const assetRow = t.closest('[data-asset]');
        if (assetRow) { const [k, id] = assetRow.dataset.asset.split(':'); selectAsset(k, Number(id)); return; }
        const gotoAsset = t.closest('[data-goto-asset]');
        if (gotoAsset) { e.preventDefault(); const [k, id] = gotoAsset.dataset.gotoAsset.split(':'); selectAsset(k, Number(id)); return; }
        const cf = t.closest('[data-cfilter]');
        if (cf) { state.custFilter = cf.dataset.cfilter; renderTab(); return; }
        const tab = t.closest('[data-tab]');
        if (tab) {
            state.tab = tab.dataset.tab;
            if (state.query) { state.query = ''; const i = $('#ftth-search'); i.value = ''; i.dispatchEvent(new Event('input')); }
            renderTab();
            return;
        }
        const grp = t.closest('[data-toggle-group]');
        if (grp) {
            const key = grp.dataset.toggleGroup;
            const isOpen = grp.parentElement.classList.contains('is-open');
            state.openGroups.delete(key); state.openGroups.delete(`!${key}`);
            state.openGroups.add(isOpen ? `!${key}` : key);
            renderTab();
            return;
        }
        const filt = t.closest('[data-filter]');
        if (filt) { state.filter = filt.dataset.filter; renderTab(); return; }
        const odpRow = t.closest('[data-odp]');
        if (odpRow && odpRow.classList.contains('ftth-row')) { selectOdp(Number(odpRow.dataset.odp)); return; }
        const onuRow = t.closest('[data-onu]');
        if (onuRow) { selectOnu(onuRow.dataset.onu); return; }
        const goto = t.closest('[data-goto-odp]');
        if (goto) { e.preventDefault(); selectOdp(Number(goto.dataset.gotoOdp)); return; }
        const act = t.closest('[data-act]')?.dataset.act;
        if (act === 'close') { state.selected = null; renderDetail(); renderMarkers(); renderTab(); return; }
        if (act === 'cancel-edit') { finishEdit(false); return; }
        if (act === 'edit-odp' && state.selected?.kind === 'odp' && canEditHere() && !state.edit) {
            const odp = findOdp(state.selected.id);
            if (odp) assetPanel.openOdp(odp);
            return;
        }
        if (['put-clients', 'new-client', 'delete-odp'].includes(act) && state.selected?.kind === 'odp' && !state.edit) {
            const odp = findOdp(state.selected.id);
            if (!odp) return;
            if (act === 'delete-odp') deleteOdp(odp);
            else if (act === 'new-client') newClientOn(odp);
            else if (await openAssignClients(odp) && !state.destroyed) reloadAll();
            return;
        }
        if ((act === 'move' || act === 'place') && state.selected?.kind === 'odp' && canEditHere() && !state.edit) {
            const odp = findOdp(state.selected.id);
            if (odp) (act === 'move' ? startMove : startPlace)(odp);
        }
    });

    page.addEventListener('change', (e) => {
        if (e.target.dataset?.basemap) { setBasemap(e.target.dataset.basemap); return; }
        const key = e.target.dataset?.layer;
        if (!key) return;
        state.layers[key] = e.target.checked;
        localStorage.setItem(LAYERS_KEY, JSON.stringify(state.layers));
        if (key === 'labels') updateLabelClass(); else renderMarkers();
    });

    let searchTimer = null;
    bindSearchInput($('.ftth-search .search-input'), (value) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { state.query = value.trim(); renderTab(); }, 250);
    });

    $('#ftth-toggle-sidebar').addEventListener('click', () => {
        page.classList.toggle('sidebar-collapsed');
        localStorage.setItem(SIDEBAR_KEY, page.classList.contains('sidebar-collapsed') ? '1' : '0');
        setTimeout(() => state.map?.invalidateSize(), 220);
    });
    $('#ftth-reload').addEventListener('click', () => reloadAll());

    const onKey = (e) => {
        if (e.key !== 'Escape') return;
        if (document.querySelector('.modal-overlay')) return;
        if (state.route) state.route.leave();
        else if (state.pick) cancelPick();
        else if (state.edit) finishEdit(false);
    };
    const onVisible = () => { if (!document.hidden) refreshLive(); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVisible);

    /* ------------------------------------------------------------ map setup */
    function setBasemap(id) {
        const { L, map, config } = state;
        const base = config.basemaps.find(b => b.id === id) ?? config.basemaps[0];
        if (state.basemap?.id === base.id) return;
        if (state.baseLayer) map.removeLayer(state.baseLayer);
        state.baseLayer = baseLayer(L, base).addTo(map);
        map.setMaxZoom(base.maxZoom);
        state.basemap = base;
        localStorage.setItem(BASEMAP_KEY, base.id);
        renderTab();
    }

    // The button on the map: next basemap (map <-> satellite).
    function nextBasemap() {
        const list = state.config.basemaps;
        setBasemap(list[(list.findIndex(b => b.id === state.basemap?.id) + 1) % list.length].id);
    }

    // The blue dot of the user; the position is not sent anywhere.
    function showMe(center) {
        state.me?.stop();
        state.me = followMe(state.L, state.map, {
            onError: (message) => toast({ title: 'Your position is not shown', message, tone: 'warning' }),
            onFirst: () => { if (center) state.me.center(); }
        });
    }

    function addControls(L, map) {
        L.control.zoom({ position: 'topright' }).addTo(map);
        const Tools = L.Control.extend({
            options: { position: 'topright' },
            onAdd() {
                const box = L.DomUtil.create('div', 'leaflet-bar ftth-tools');
                box.innerHTML = `
                    ${state.config.basemaps.length > 1 ? `<a href="#" role="button" data-tool="base" title="Map / satellite" aria-label="Switch between map and satellite">${icon('globe', { size: 16 })}</a>` : ''}
                    <a href="#" role="button" data-tool="fit" title="Show whole network" aria-label="Show whole network">${icon('layers', { size: 16 })}</a>
                    <a href="#" role="button" data-tool="full" title="Fullscreen" aria-label="Fullscreen">${icon('monitor', { size: 16 })}</a>
                    <a href="#" role="button" data-tool="me" title="My location" aria-label="My location">${icon('signal', { size: 16 })}</a>`;
                L.DomEvent.disableClickPropagation(box);
                box.addEventListener('click', (e) => {
                    const tool = e.target.closest('[data-tool]')?.dataset.tool;
                    if (!tool) return;
                    e.preventDefault();
                    if (tool === 'base') nextBasemap();
                    if (tool === 'fit') fitToNetwork();
                    if (tool === 'full') {
                        const wrap = $('#ftth-map-wrap');
                        if (document.fullscreenElement) document.exitFullscreen?.();
                        else wrap.requestFullscreen?.().catch(() => toast({ title: 'Fullscreen is not available', tone: 'warning' }));
                    }
                    if (tool === 'me') {
                        if (!state.me?.center()) showMe(true);
                    }
                });
                return box;
            }
        });
        new Tools().addTo(map);
    }

    const onFullscreen = () => setTimeout(() => state.map?.invalidateSize(), 100);
    document.addEventListener('fullscreenchange', onFullscreen);
    const onResize = () => state.map?.invalidateSize();
    window.addEventListener('resize', onResize);

    (async () => {
        try {
            const [L, config] = await Promise.all([loadLeaflet(), getJson('/api/ftth/map-config')]);
            if (state.destroyed) return;
            state.L = L;
            state.config = config;
            const base = config.basemaps[0];
            const map = L.map($('#ftth-map'), { zoomControl: false, worldCopyJump: true, maxZoom: base.maxZoom })
                .setView(WORLD_VIEW.center, WORLD_VIEW.zoom);
            addControls(L, map);
            map.on('zoomend', updateLabelClass);
            map.on('moveend', renderSmall);
            map.on('click', async (e) => {
                if (state.pick) {
                    const { cb } = state.pick;
                    cancelPick();
                    if (coordState(e.latlng.lat, e.latlng.lng) === 'ok') cb(e.latlng);
                    return;
                }
                if (state.edit?.mode !== 'place') return;
                const odp = findOdp(state.edit.odpId);
                if (!odp) return finishEdit(false);
                const saved = await saveLocation(odp, e.latlng, null);
                finishEdit(saved);
            });
            state.map = map;
            setBasemap(localStorage.getItem(BASEMAP_KEY));
        } catch (err) {
            state.loadError = err;
            toast({ title: 'Map could not be loaded', message: err.message, tone: 'danger' });
        }
        if (canEditTopology(store.currentUser)) getJson('/api/areas').then(r => { state.pops = r.list ?? []; }, () => {});
        const wanted = Number(params?.get('client')) || null, wantedOdp = Number(params?.get('odp')) || null;
        await reloadAll({ fit: true });
        if (state.destroyed) return;
        if (state.map && worksOutside(store.currentUser)) showMe(false);
        if (wanted && state.assets.customerById.has(wanted)) selectAsset('customer', wanted);
        else if (wantedOdp && findOdp(wantedOdp)) selectOdp(wantedOdp);
        const every = state.config?.liveRefreshMs || 30000;
        state.timer = setInterval(refreshLive, every);
    })();

    renderOltPicker();
    renderExportMenu();
    $('#ftth-tab-body').innerHTML = '<div class="ftth-empty-list">Loading…</div>';

    return () => {
        state.destroyed = true;
        state.route?.done(false);
        assetPanel?.close();
        clearInterval(state.timer);
        state.me?.stop();
        clearTimeout(searchTimer);
        store.unsubscribe(onStore);
        document.removeEventListener('keydown', onKey);
        document.removeEventListener('visibilitychange', onVisible);
        document.removeEventListener('fullscreenchange', onFullscreen);
        window.removeEventListener('resize', onResize);
        state.map?.remove();
        appView.classList.remove('is-fullbleed');
    };
}
