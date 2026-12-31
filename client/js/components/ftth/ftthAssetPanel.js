// FTTH phase 2B-2: the side panel of the FTTH Map for OTB, ODC, ODP and
// customer records: details, add/edit forms, delete, and "Find nearest ODP".
//
// Every write of the map page goes through this module:
//   /api/ftth/...                    OTB, ODC, customers (FTTH log)
//   /api/topology/areas/:id/odps     add ODP (existing Topology route)
//   /api/topology/odps/:id           edit ODP / its ODC link (existing route)
// The server checks permissions, capacity and conflicts again; refusals are
// shown with the server's own sentence (conflictNotice).
//
// Nothing here links a customer to an ODP by distance. The nearest-ODP list
// only proposes; the operator presses "Choose" and then "Save".
//
// Phase 2B-3a: "Trace" on a customer shows Customer -> ONU -> ODP -> ODC ->
// OTB -> OLT from GET /api/ftth/customers/:id/trace (read-only). Links that
// are not recorded are shown as "Not linked"; nothing is guessed.
import { store } from '../../core/store.js';
import { hasOltAccess } from '../../utils/roles.js';
import { icon, esc, toast, confirmDialog, fmtDateTime, onuStatusBadge } from '../../utils/ui.js';
import { assignClientOdp, saveOdp } from '../odpPicker.js';
import { showConflictNotice, isConflict } from '../conflictNotice.js';
import {
    SEARCH_RADII, DEFAULT_RADIUS, OTB_TYPES, ASSET_STATUS, INSTALLATION_STATUS, SERVICE_STATUS,
    formatDistance, radiusLabel, capacityText, capacityTone, splitCandidates, formPayload, changedOnly,
    portOptions, onuOdpWarning, OTB_FIELDS, ODC_FIELDS, ODP_FIELDS, CUSTOMER_FIELDS,
    otbLabel, POINT_KINDS, pointLabel, POINT_FIELDS, CABLE_FIELDS
} from './ftthAssetModel.js';
import { coordState, utilizationTone } from './ftthModel.js';
import { HOP_LABEL, HOP_ICON, hopTitle, hopSub, traceSummary, locatedHops } from './ftthTraceModel.js';

const SPLITTERS = [2, 4, 8, 16, 32, 64];
const enc = encodeURIComponent;

async function api(method, url, body) {
    let res;
    try {
        res = await fetch(url, {
            method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
    } catch {
        return { ok: false, status: 0, body: { error: 'The server could not be reached. Check the connection and try again. Nothing was saved.', code: 'OFFLINE' } };
    }
    const json = res.status === 204 ? null : await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: json };
}

const badge = (meta, fallback) => `<span class="badge badge-${meta?.tone ?? 'neutral'} badge-sm"><span class="dot"></span>${esc(meta?.label ?? fallback ?? '—')}</span>`;
const dash = '<span class="text-muted">—</span>';
const val = (v) => (v === null || v === undefined || v === '' ? dash : esc(v));
const fmtCoord = (v) => Number(v).toFixed(6);
const locText = (x) => (x.latitude != null ? `${fmtCoord(x.latitude)}, ${fmtCoord(x.longitude)}` : '<span class="text-muted">Not set</span>');

/* ------------------------------------------------------------------ form building */
function control(name, { type = 'text', value = '', placeholder = '', max, step, required = false, options, rows } = {}) {
    const v = value ?? '';
    const req = required ? ' required aria-required="true"' : '';
    if (options) {
        return `<select class="input-field" name="${name}" id="f-${name}"${req}>${options.map(o => {
            const [ov, label, extra = {}] = o;
            return `<option value="${esc(ov)}"${String(ov) === String(v) ? ' selected' : ''}${extra.disabled ? ' disabled' : ''}>${esc(label)}</option>`;
        }).join('')}</select>`;
    }
    if (type === 'textarea') return `<textarea class="input-field" name="${name}" id="f-${name}" rows="${rows ?? 3}"${max ? ` maxlength="${max}"` : ''} placeholder="${esc(placeholder)}">${esc(v)}</textarea>`;
    return `<input class="input-field" type="${type}" name="${name}" id="f-${name}" value="${esc(v)}"${max ? ` maxlength="${max}"` : ''}${step ? ` step="${step}"` : ''} placeholder="${esc(placeholder)}" autocomplete="off"${req}>`;
}

function field(name, label, ctl, { span2 = false, hint = '', required = false } = {}) {
    return `
        <div class="input-group${span2 ? ' span-2' : ''}" data-field="${name}">
            <label for="f-${name}">${esc(label)}${required ? ' <span class="text-danger">*</span>' : ''}</label>
            ${ctl}
            ${hint ? `<span class="field-hint">${hint}</span>` : ''}
            <span class="field-error" data-error-for="${name}" hidden></span>
        </div>`;
}

function locationFields(item, what) {
    return `
        ${field('latitude', 'Latitude', control('latitude', { type: 'number', step: 'any', value: item?.latitude ?? '', placeholder: '-7.123456' }))}
        ${field('longitude', 'Longitude', control('longitude', { type: 'number', step: 'any', value: item?.longitude ?? '', placeholder: '112.123456' }))}
        <div class="span-2 ftth-form-inline">
            <button type="button" class="btn btn-sm" data-act="pick">${icon('pin', { size: 14 })}Pick on map</button>
            <button type="button" class="btn btn-sm btn-ghost" data-act="clear-loc">Clear location</button>
            <span class="field-hint">Leave both empty if the ${what} location is not known.</span>
        </div>`;
}

/** What the user calls it. */
const KIND_NAME = { otb: 'OTB', odc: 'ODC', odp: 'ODP', customer: 'client', point: 'point', cable: 'cable' };
const nameOf = (kind, item) => (kind === 'otb' ? otbLabel(item) : KIND_NAME[kind]);
const capital = (s) => s[0].toUpperCase() + s.slice(1);

const statusOptions = (map) => Object.entries(map).map(([k, m]) => [k, m.label]);

/* ------------------------------------------------------------------ the panel */
// ctx: {
//   panel, canEdit(kind),
//   data(oltId): { assets, odps, areas, olts, liveOnu(index) }: everything the user sees; liveOnu of that OLT,
//   map: { pick(label, cb), cancelPick(), showCandidates(result, { chosenId, onPick }), chooseCandidate(id), clearCandidates(), centre() },
//   onSaved({ kind, id, deleted }), onClose(), selectOdp(id), selectAsset(kind, id)
// }
export function createAssetPanel(ctx) {
    const panel = ctx.panel;
    let view = null;            // { kind, mode: 'detail'|'form', id?, item? }
    let busy = false;
    let token = 0;              // bumped on every view change: drops answers meant for an older view
    let portSeq = 0;            // latest port-list request
    let olt = null;             // the OLT of the record shown or being added
    const byOlt = hasOltAccess(store.currentUser);
    let nearestSeq = 0;         // latest nearest-ODP search

    function show(html) {
        panel.innerHTML = html;
        panel.hidden = false;
    }

    function close() {
        token++;
        ctx.map.cancelPick();
        ctx.map.clearCandidates();
        ctx.map.clearTrace?.();
        view = null;
        panel.hidden = true;
        panel.innerHTML = '';
        ctx.onClose?.();
    }

    function head(iconName, title, sub) {
        return `
            <div class="ftth-detail-head">
                <span class="ftth-row-icon is-empty">${icon(iconName, { size: 16 })}</span>
                <div class="ftth-detail-title"><strong>${esc(title)}</strong><span>${sub}</span></div>
                <button type="button" class="btn btn-icon btn-ghost" data-act="close" aria-label="Close">${icon('x', { size: 16 })}</button>
            </div>`;
    }

    const loadingHtml = (title) => `${head('refresh', title, 'Loading…')}<div class="ftth-empty-list">Loading…</div>`;
    const errorHtml = (title, msg) => `${head('alertCircle', title, '')}<div class="ftth-note is-danger">${icon('alertCircle', { size: 14 })}<span>${esc(msg)}</span></div>`;

    /* -------------------------------------------------------------- details */
    async function showDetail(kind, id) {
        const my = ++token;
        view = { kind, mode: 'detail', id };
        ctx.map.cancelPick();
        ctx.map.clearCandidates();
        ctx.map.clearTrace?.();
        // The map has all there is to know about these.
        if (kind === 'point' || kind === 'cable') {
            const { assets } = ctx.data(null);
            const item = (kind === 'point' ? assets.pointById : assets.cableById).get(id);
            view.item = item;
            show(!item ? errorHtml('Map', 'This item no longer exists.') : kind === 'point' ? pointDetail(item) : cableDetail(item));
            return;
        }
        const title = kind === 'otb' ? 'OTB' : kind === 'odc' ? 'ODC' : 'Client';
        show(loadingHtml(title));
        const r = await api('GET', `/api/ftth/${kind === 'customer' ? 'customers' : `${kind}s`}/${enc(id)}`);
        if (my !== token) return;
        if (!r.ok) { show(errorHtml(title, r.status === 404 ? `This ${title} no longer exists.` : r.body?.error || 'Could not load the record.')); return; }
        const item = r.body[kind];
        view.item = item;
        olt = item.oltId;
        show(kind === 'otb' ? otbDetail(item) : kind === 'odc' ? odcDetail(item) : customerDetail(item));
    }

    function editActions(kind) {
        if (!ctx.canEdit(kind)) return '';
        return `
            <div class="ftth-detail-actions">
                <button type="button" class="btn btn-sm btn-primary" data-act="edit">${icon('edit', { size: 14 })}Edit</button>
                <button type="button" class="btn btn-sm btn-danger-outline" data-act="delete">${icon('trash', { size: 14 })}Delete ${nameOf(kind, view.item)}</button>
            </div>`;
    }

    // Which OLTs a box serves; its clients decide that.
    const oltLine = (x) => (!byOlt ? '' : `<dt>OLT</dt><dd>${x.oltIds?.length ? esc(x.oltIds.map(ctx.oltName).join(', ')) : '<span class="text-muted">None yet. The first client on it decides.</span>'}</dd>`);
    const areaLine = (x) => (x.areaName ? `<dt>Area</dt><dd>${esc(x.areaName)}</dd>` : '');

    function pointDetail(p) {
        const cables = ctx.data(null).assets.cables.filter(c => (c.fromKind === 'point' && c.fromId === p.id) || (c.toKind === 'point' && c.toId === p.id));
        return `
            ${head('mapPin', p.name, esc(pointLabel(p)))}
            <dl class="ftth-kv">
                <dt>Location</dt><dd>${locText(p)}</dd>
                ${areaLine(p)}
                ${p.notes ? `<dt>Notes</dt><dd class="ftth-pre">${esc(p.notes)}</dd>` : ''}
                <dt>Updated</dt><dd>${esc(fmtDateTime(p.updatedAt))}</dd>
            </dl>
            ${editActions('point')}
            ${cablesHtml(cables)}`;
    }

    function cablesHtml(cables) {
        if (!cables.length) return '';
        return `<div class="ftth-section-title">Cables <span class="ftth-count">${cables.length}</span></div>
            <div class="ftth-detail-list">${cables.map(c => `
                <button type="button" class="ftth-row" data-goto-asset="cable:${c.id}">
                    <span class="ftth-row-icon is-empty">${icon('link', { size: 14 })}</span>
                    <span class="ftth-row-main"><span class="ftth-row-title">${esc(c.name)}</span><span class="ftth-row-sub">${esc([c.cableType, formatDistance(c.lengthM)].filter(Boolean).join(' · '))}</span></span>
                </button>`).join('')}</div>`;
    }
    const cablesOf = (kind, id) => cablesHtml(ctx.data(null).assets.cables.filter(c => (c.fromKind === kind && c.fromId === id) || (c.toKind === kind && c.toId === id)));

    const endLink = (kind, id) => {
        if (!kind) return '<span class="text-muted">Not known</span>';
        const label = ctx.boxName(kind, id);
        return kind === 'odp' ? `<a href="#" data-goto-odp="${id}">${esc(label)}</a>` : `<a href="#" data-goto-asset="${kind}:${id}">${esc(label)}</a>`;
    };

    function cableDetail(c) {
        return `
            ${head('link', c.name, 'Cable')}
            <dl class="ftth-kv">
                <dt>Type</dt><dd>${val(c.cableType)}</dd>
                <dt>Cores</dt><dd>${val(c.coreCount)}</dd>
                <dt>Length</dt><dd>${esc(formatDistance(c.lengthM))} <span class="text-muted">along the line on the map</span></dd>
                <dt>From</dt><dd>${endLink(c.fromKind, c.fromId)}</dd>
                <dt>To</dt><dd>${endLink(c.toKind, c.toId)}</dd>
                ${c.notes ? `<dt>Notes</dt><dd class="ftth-pre">${esc(c.notes)}</dd>` : ''}
                <dt>Updated</dt><dd>${esc(fmtDateTime(c.updatedAt))}</dd>
            </dl>
            ${editActions('cable')}`;
    }

    function otbDetail(t) {
        const util = t.coreUtilization;
        return `
            ${head('server', t.code, `${otbLabel(t)} · ${esc(t.name)}`)}
            <div class="ftth-badges">${badge(ASSET_STATUS[t.status], t.status)}${t.otbType ? `<span class="ftth-chip">${esc(OTB_TYPES[t.otbType] ?? t.otbType)}</span>` : ''}</div>
            <dl class="ftth-kv">
                ${oltLine(t)}
                ${areaLine(t)}
                <dt>Location</dt><dd>${locText(t)}</dd>
                <dt>Address</dt><dd>${val(t.address)}</dd>
                <dt>Cores</dt><dd>${t.coreCapacity ? `${t.coresUsed ?? '?'} / ${t.coreCapacity} used${util != null ? ` <span class="ftth-row-pct is-${utilizationTone(util)}">${util}%</span>` : ''}` : '<span class="text-muted">Capacity not recorded</span>'}</dd>
                <dt>ODCs</dt><dd>${t.odcs.length}</dd>
                ${t.description ? `<dt>Description</dt><dd>${esc(t.description)}</dd>` : ''}
                ${t.notes ? `<dt>Notes</dt><dd class="ftth-pre">${esc(t.notes)}</dd>` : ''}
                <dt>Updated</dt><dd>${esc(fmtDateTime(t.updatedAt))}</dd>
            </dl>
            ${t.coreCapacity && util != null ? `<div class="ftth-bar"><span class="is-${utilizationTone(util)}" style="width:${Math.min(100, util)}%"></span></div>` : ''}
            ${editActions('otb')}
            <div class="ftth-section-title">ODCs fed by this ${otbLabel(t)} <span class="ftth-count">${t.odcs.length}</span></div>
            <div class="ftth-detail-list">${t.odcs.length ? t.odcs.map(d => `
                <button type="button" class="ftth-row" data-goto-asset="odc:${d.id}">
                    <span class="ftth-row-icon is-empty">${icon('archive', { size: 14 })}</span>
                    <span class="ftth-row-main"><span class="ftth-row-title">${esc(d.code)}</span><span class="ftth-row-sub">${esc(d.name)}</span></span>
                </button>`).join('') : '<div class="ftth-empty-list">No ODC is linked to it.</div>'}</div>
            ${cablesOf('otb', t.id)}`;
    }

    function odcDetail(d) {
        const s = d.stats;
        return `
            ${head('archive', d.code, `ODC · ${esc(d.name)}`)}
            <div class="ftth-badges">${badge(ASSET_STATUS[d.status], d.status)}</div>
            <dl class="ftth-kv">
                ${oltLine(d)}
                ${areaLine(d)}
                <dt>Location</dt><dd>${locText(d)}</dd>
                <dt>Address</dt><dd>${val(d.address)}</dd>
                <dt>OTB / ODPD</dt><dd>${d.otbId ? `<a href="#" data-goto-asset="otb:${d.otbId}">${esc(d.otbCode)}</a> <span class="text-muted">${esc(d.otbName ?? '')}</span>` : '<span class="text-muted">Not linked</span>'}</dd>
                <dt>Splitter</dt><dd>${val(d.splitterConfig)}</dd>
                <dt>Output ports</dt><dd>${d.capacityPorts ? `${s.odpCount} / ${d.capacityPorts} used by ODPs <span class="ftth-row-pct is-${utilizationTone(s.outputUtilization)}">${s.outputUtilization}%</span>` : `${s.odpCount} ODP(s) <span class="text-muted">(capacity not recorded)</span>`}</dd>
                <dt>ODP ports</dt><dd>${s.odpPortsTotal ? `${s.odpPortsUsed} / ${s.odpPortsTotal} in use${s.odpPortUtilization != null ? ` <span class="ftth-row-pct is-${utilizationTone(s.odpPortUtilization)}">${s.odpPortUtilization}%</span>` : ''}` : dash}${s.odpUnknownCapacity ? `<div class="field-hint">${s.odpUnknownCapacity} ODP(s) without splitter size are left out (${s.odpPortsUsedAll - s.odpPortsUsed} in use there).</div>` : ''}</dd>
                ${d.description ? `<dt>Description</dt><dd>${esc(d.description)}</dd>` : ''}
                ${d.notes ? `<dt>Notes</dt><dd class="ftth-pre">${esc(d.notes)}</dd>` : ''}
            </dl>
            ${d.capacityPorts ? `<div class="ftth-bar"><span class="is-${utilizationTone(s.outputUtilization)}" style="width:${Math.min(100, s.outputUtilization ?? 0)}%"></span></div>` : ''}
            ${editActions('odc')}
            <div class="ftth-section-title">ODPs under this ODC <span class="ftth-count">${d.odps.length}</span></div>
            <div class="ftth-detail-list">${d.odps.length ? d.odps.map(o => `
                <button type="button" class="ftth-row" data-goto-odp="${o.id}">
                    <span class="ftth-row-icon is-empty">${icon('pin', { size: 14 })}</span>
                    <span class="ftth-row-main"><span class="ftth-row-title">${esc(o.name)}</span><span class="ftth-row-sub">${esc(o.areaName)}${o.latitude == null ? ' · no location' : ''}</span></span>
                    <span class="ftth-row-end"><span class="ftth-row-cap">${o.splitterPorts ? `${o.usedPorts}/${o.splitterPorts}` : `${o.usedPorts}/—`}</span></span>
                </button>`).join('') : '<div class="ftth-empty-list">No ODP is linked to this ODC yet. Link one from the ODP panel (“Edit ODP”).</div>'}</div>
            ${cablesOf('odc', d.id)}`;
    }

    function customerDetail(c) {
        const live = c.onuIndex ? ctx.data(olt).liveOnu(c.onuIndex) : null;
        const onuLine = c.onuIndex
            ? `${esc(c.onuIndex)}${live?.name ? ` · ${esc(live.name)}` : ''} ${live?.inPoll ? `${onuStatusBadge(live.status, { small: true })} ${typeof live.rxPowerDbm === 'number' ? `${live.rxPowerDbm.toFixed(2)} dBm` : ''}` : '<span class="text-muted">(no current status)</span>'}`
            : '<span class="text-muted">No ONU yet</span>';
        return `
            ${head('user', c.customerCode, `Client · ${esc(c.name)}`)}
            <div class="ftth-badges">
                <span class="ftth-badge-label">Installation</span>${badge(INSTALLATION_STATUS[c.installationStatus], c.installationStatus)}
                <span class="ftth-badge-label">Service</span>${badge(SERVICE_STATUS[c.serviceStatus], c.serviceStatus)}
            </div>
            <dl class="ftth-kv">
                <dt>Phone</dt><dd>${val(c.phone)}</dd>
                <dt>Address</dt><dd>${val(c.address)}</dd>
                <dt>Location</dt><dd>${locText(c)}</dd>
                <dt>ODP</dt><dd>${c.odpId ? `<a href="#" data-goto-odp="${c.odpId}">${esc(c.odpName)}</a>${c.odpPort ? ` · port ${esc(c.odpPort)}` : ' · <span class="text-muted">no port yet</span>'}` : '<span class="text-muted">Not chosen yet</span>'}</dd>
                <dt>ONU</dt><dd>${onuLine}</dd>
                ${c.onuSerialSnapshot ? `<dt>ONU serial</dt><dd>${esc(c.onuSerialSnapshot)} <span class="text-muted">(when bound${c.onuBoundAt ? `, ${esc(fmtDateTime(c.onuBoundAt))}` : ''})</span></dd>` : ''}
                <dt>Installed on</dt><dd>${val(c.installedOn)}</dd>
                ${c.technicianNotes ? `<dt>Technician notes</dt><dd class="ftth-pre">${esc(c.technicianNotes)}</dd>` : ''}
                <dt>Updated</dt><dd>${esc(fmtDateTime(c.updatedAt))}</dd>
            </dl>
            ${ctx.canEdit('customer') ? `<div class="ftth-detail-actions">
                <button type="button" class="btn btn-sm btn-primary" data-act="odp">${icon('pin', { size: 14 })}${c.odpId ? 'Change ODP' : 'Assign to ODP'}</button>
                ${c.odpId ? '<button type="button" class="btn btn-sm" data-act="no-odp">Take off the ODP</button>' : ''}
            </div>` : ''}
            ${editActions('customer')}
            <div class="ftth-detail-actions">
                <button type="button" class="btn btn-sm" data-act="trace">${icon('topology', { size: 14 })}Trace</button>
                <a class="btn btn-sm" href="#/client?id=${c.id}">${icon('user', { size: 14 })}Client page</a>
                ${c.latitude != null ? `<a class="btn btn-sm" href="https://www.google.com/maps/dir/?api=1&destination=${c.latitude},${c.longitude}" target="_blank" rel="noopener noreferrer">${icon('external', { size: 14 })}Directions</a>` : ''}
                ${c.onuIndex && byOlt ? `<a class="btn btn-sm" href="#/olt/${enc(olt)}/onu/${enc(c.onuIndex)}">${icon('arrowUpRight', { size: 14 })}ONU details</a>` : ''}
            </div>`;
    }

    /* -------------------------------------------------------------- trace (2B-3a) */
    async function showTrace(id) {
        const my = ++token;
        const item = view?.kind === 'customer' ? view.item : null;
        view = { kind: 'customer', mode: 'trace', id, item };
        ctx.map.cancelPick();
        ctx.map.clearCandidates();
        ctx.map.clearTrace?.();
        show(loadingHtml('Trace'));
        const r = await api('GET', `/api/ftth/customers/${enc(id)}/trace`);
        if (my !== token) return;
        if (!r.ok) {
            show(`${errorHtml('Trace', r.status === 404 ? 'This client no longer exists.' : r.body?.error || 'Could not build the trace.')}
                <div class="ftth-detail-actions"><button type="button" class="btn btn-sm" data-act="trace-back">${icon('arrowLeft', { size: 14 })}Back</button>
                <button type="button" class="btn btn-sm" data-act="trace">${icon('refresh', { size: 14 })}Try again</button></div>`);
            return;
        }
        view.trace = r.body.trace;
        show(traceHtml(view.trace));
        ctx.map.showTrace?.(view.trace);
    }

    function hopLink(h) {
        if (h.state !== 'linked') return '';
        if (h.kind === 'odp') return `<a href="#" class="ftth-hop-open" data-goto-odp="${h.id}">Open</a>`;
        if (h.kind === 'odc' || h.kind === 'otb') return `<a href="#" class="ftth-hop-open" data-goto-asset="${h.kind}:${h.id}">Open</a>`;
        if (h.kind === 'onu') return !byOlt ? '' : `<a class="ftth-hop-open" href="#/olt/${enc(olt)}/onu/${enc(h.onuIndex)}">Open</a>`;
        return '';
    }

    function hopState(h) {
        if (h.state !== 'linked') return '<span class="badge badge-neutral badge-sm ftth-hop-missing">Not linked</span>';
        if (h.kind === 'onu') {
            if (!h.inPoll) return '<span class="badge badge-neutral badge-sm">No current status</span>';
            return `${onuStatusBadge(h.status, { small: true })}${h.statusFresh ? '' : '<span class="ftth-hop-stale">last known</span>'}`;
        }
        if (h.kind === 'olt') {
            const tone = h.link.fresh ? 'success' : 'neutral';
            return `<span class="badge badge-${tone} badge-sm"><span class="dot"></span>${esc(h.link.fresh ? 'Polling' : h.link.status)}</span>`;
        }
        if (h.kind === 'customer') return badge(SERVICE_STATUS[h.serviceStatus], h.serviceStatus);
        if (h.kind === 'odc' || h.kind === 'otb') return badge(ASSET_STATUS[h.status], h.status);
        return '';
    }

    function traceHtml(t) {
        const customer = t.hops[0];
        const located = locatedHops(t).length;
        const rows = t.hops.map((h, i) => {
            const clickable = h.state === 'linked' && h.hasLocation;
            const tag = clickable ? 'button type="button"' : 'div';
            const end = clickable ? 'button' : 'div';
            return `
            <li class="ftth-hop is-${h.state === 'linked' ? 'linked' : 'missing'}${h.kind === 'onu' && h.serialCheck === 'changed' ? ' is-warning' : ''}">
                <span class="ftth-hop-num" aria-hidden="true">${i + 1}</span>
                <${tag} class="ftth-hop-main"${clickable ? ` data-hop="${i}" title="Show on map"` : ''}>
                    <span class="ftth-hop-kind">${icon(HOP_ICON[h.kind], { size: 13 })}${esc(HOP_LABEL[h.kind])}${h.state === 'linked' && !h.hasLocation && h.kind !== 'onu' && h.kind !== 'olt' ? '<span class="ftth-hop-noloc">no location</span>' : ''}</span>
                    <span class="ftth-hop-title">${esc(hopTitle(h))}</span>
                    <span class="ftth-hop-sub">${esc(hopSub(h))}</span>
                </${end}>
                <span class="ftth-hop-end">${hopState(h)}${hopLink(h)}</span>
            </li>`;
        }).join('');
        const warn = t.warnings.map(w => `<div class="ftth-note is-warning" data-warning="${esc(w.code)}">${icon('alert', { size: 14 })}<span><strong>ONU replaced?</strong> ${esc(w.message)}</span></div>`).join('');
        const notes = t.notes.map(n => `<div class="ftth-note">${icon('info', { size: 14 })}<span>${esc(n.message)}</span></div>`).join('');
        return `
            ${head('topology', 'Trace', `${esc(customer.code)} · ${esc(customer.name)}`)}
            <div class="ftth-trace-summary ${t.complete ? 'is-complete' : 'is-partial'}">${icon(t.complete ? 'checkCircle' : 'alertCircle', { size: 14 })}<span>${esc(traceSummary(t))}</span></div>
            ${warn}
            <ol class="ftth-hops" aria-label="Trace from client to OLT">${rows}</ol>
            ${notes}
            <p class="ftth-trace-foot">${located > 1
                ? 'Dashed lines on the map join recorded records in a straight line. They are not cable routes.'
                : 'Fewer than two records in this chain have a location, so nothing is drawn on the map.'}
                ONU status, serial and PON come from the last poll held by the NMS; nothing is sent to the OLT.</p>
            <div class="ftth-detail-actions">
                <button type="button" class="btn btn-sm" data-act="trace-back">${icon('arrowLeft', { size: 14 })}Back to client</button>
                <button type="button" class="btn btn-sm btn-ghost" data-act="trace">${icon('refresh', { size: 14 })}Refresh</button>
            </div>`;
    }

    /* -------------------------------------------------------------- forms */
    function formShell(title, sub, iconName, body, submitLabel) {
        return `
            ${head(iconName, title, sub)}
            <form class="ftth-form" novalidate>
                <div class="ftth-form-error" hidden></div>
                ${body}
                <div class="ftth-form-footer">
                    <button type="button" class="btn" data-act="cancel">Cancel</button>
                    <button type="submit" class="btn btn-primary" data-role="submit">${esc(submitLabel)}</button>
                </div>
            </form>`;
    }

    const section = (title, inner) => `<fieldset class="ftth-fieldset"><legend>${esc(title)}</legend><div class="form-grid">${inner}</div></fieldset>`;

    const areaOptions = (areas) => [['', 'No area'], ...areas.map(a => [a.id, a.oltId ? `${a.name} — ${ctx.oltName(a.oltId)}` : a.name])];
    // A box normally follows its clients; an OLT can also be written down.
    const ownerFields = (x) => {
        const { areas, olts } = ctx.data(null);
        return `
            ${field('areaId', 'Area', control('areaId', { value: x.areaId ?? '', options: areaOptions(areas) }))}
            ${field('oltId', 'OLT', control('oltId', { value: x.oltId ?? '', options: [['', 'Follows the clients'], ...olts.map(o => [o.id, o.name ?? o.id])] }), { hint: 'The clients on its ODPs decide the OLT. Choose one only to fix it.' })}`;
    };

    function openPoint(item = null) {
        token++;
        view = { kind: 'point', mode: 'form', item };
        const p = item || {};
        show(formShell(item ? `Edit ${p.name}` : 'Add to the map', 'Closure, pole, server, …', 'mapPin', `
            ${section('Details', `
                ${field('kind', 'Type', control('kind', { value: p.kind ?? 'closure', options: Object.entries(POINT_KINDS).map(([k, m]) => [k, m.label]) }))}
                ${field('name', 'Name', control('name', { value: p.name, max: 128, required: true }), { required: true })}
                ${field('typeLabel', 'Type name', control('typeLabel', { value: p.typeLabel, max: 64, placeholder: 'only for “Other”' }))}
                ${field('areaId', 'Area', control('areaId', { value: p.areaId ?? '', options: areaOptions(ctx.data(null).areas) }))}`)}
            ${section('Location', locationFields(p, 'point').replace(/<span class="field-hint">.*?<\/span>/, ''))}
            ${section('Notes', field('notes', 'Notes', control('notes', { type: 'textarea', value: p.notes, max: 4000 }), { span2: true }))}
        `, item ? 'Save' : 'Add'));
    }

    function openCable(item) {
        token++;
        view = { kind: 'cable', mode: 'form', item };
        const { assets, odps } = ctx.data(null);
        const group = (label, kind, rows, name) => (rows.length ? `<optgroup label="${label}">${rows.map(r => `<option value="${kind}:${r.id}">${esc(name(r))}</option>`).join('')}</optgroup>` : '');
        const boxes = `<option value="">Not known</option>${group('OTB / ODPD', 'otb', assets.otbs, r => r.code)}${group('ODC', 'odc', assets.odcs, r => r.code)}${group('ODP', 'odp', odps, r => r.name)}${group('Closures, servers and others', 'point', assets.points.filter(p => p.kind !== 'pole'), r => r.name)}${group('Poles', 'point', assets.points.filter(p => p.kind === 'pole'), r => r.name)}`;
        const end = (name) => `<select class="input-field" name="${name}" id="f-${name}">${boxes}</select>`;
        show(formShell(`Edit ${item.name}`, 'Cable', 'link', `
            ${section('Cable', `
                ${field('name', 'Name', control('name', { value: item.name, max: 128, required: true }), { span2: true, required: true })}
                ${field('cableType', 'Type', control('cableType', { value: item.cableType, max: 64, placeholder: 'e.g. ADSS 24C' }))}
                ${field('coreCount', 'Cores', control('coreCount', { type: 'number', value: item.coreCount ?? '' }))}
                ${field('from', 'From', end('from'), { span2: true })}
                ${field('to', 'To', end('to'), { span2: true })}
                ${field('notes', 'Notes', control('notes', { type: 'textarea', value: item.notes, max: 4000 }), { span2: true })}`)}
            <div class="ftth-hint">This does not change to which ODC an ODP belongs. That is in “Edit ODP”.</div>
        `, 'Save cable'));
        for (const side of ['from', 'to']) if (item[`${side}Kind`]) panel.querySelector(`#f-${side}`).value = `${item[`${side}Kind`]}:${item[`${side}Id`]}`;
    }

    function openOtb(item = null) {
        token++;
        view = { kind: 'otb', mode: 'form', item };
        const t = item || {};
        show(formShell(item ? `Edit ${t.code}` : 'Add OTB or ODPD', 'Between the OLT and the ODCs', 'server', `
            ${section(otbLabel(t), `
                ${field('code', 'Code', control('code', { value: t.code, max: 64, required: true, placeholder: 'OTB-01' }), { required: true })}
                ${field('name', 'Name', control('name', { value: t.name, max: 128, required: true }), { required: true })}
                ${ownerFields(t)}
                ${field('otbType', 'Type', control('otbType', { value: t.otbType ?? '', options: [['', 'Not specified'], ...Object.entries(OTB_TYPES)] }))}
                ${field('status', 'Status', control('status', { value: t.status ?? 'active', options: statusOptions(ASSET_STATUS) }))}
                ${field('coreCapacity', 'Core capacity', control('coreCapacity', { type: 'number', value: t.coreCapacity ?? '', placeholder: 'e.g. 48' }), { hint: 'Leave empty if not known.' })}
                ${field('coresUsed', 'Cores used', control('coresUsed', { type: 'number', value: t.coresUsed ?? '' }), { hint: 'Utilisation is shown only when both are known.' })}`)}
            ${section('Location', `
                ${field('address', 'Address', control('address', { value: t.address, max: 500 }), { span2: true })}
                ${locationFields(t, 'OTB')}`)}
            ${section('Notes', `
                ${field('description', 'Description', control('description', { value: t.description, max: 1000 }), { span2: true })}
                ${field('notes', 'Notes', control('notes', { type: 'textarea', value: t.notes, max: 4000 }), { span2: true })}`)}
        `, item ? 'Save' : 'Add'));
    }

    function openOdc(item = null) {
        token++;
        view = { kind: 'odc', mode: 'form', item };
        const d = item || {};
        const { otbs } = ctx.data(null).assets;
        show(formShell(item ? `Edit ${d.code}` : 'Add ODC', 'Optical distribution cabinet', 'archive', `
            ${section('ODC', `
                ${field('code', 'Code', control('code', { value: d.code, max: 64, required: true, placeholder: 'ODC-01' }), { required: true })}
                ${field('name', 'Name', control('name', { value: d.name, max: 128, required: true }), { required: true })}
                ${ownerFields(d)}
                ${field('otbId', 'OTB / ODPD (optional)', control('otbId', { value: d.otbId ?? '', options: [['', 'Not linked'], ...otbs.map(o => [o.id, `${o.code} — ${o.name}`])] }), { span2: true, hint: otbs.length ? '' : 'No OTB or ODPD recorded yet.' })}
                ${field('capacityPorts', 'Output ports', control('capacityPorts', { type: 'number', value: d.capacityPorts ?? '', placeholder: 'e.g. 24' }), { hint: 'Ports toward ODPs. Empty = not known.' })}
                ${field('splitterConfig', 'Splitter configuration', control('splitterConfig', { value: d.splitterConfig, max: 64, placeholder: 'e.g. 3 × 1:8' }))}
                ${field('status', 'Status', control('status', { value: d.status ?? 'active', options: statusOptions(ASSET_STATUS) }))}`)}
            ${section('Location', `
                ${field('address', 'Address', control('address', { value: d.address, max: 500 }), { span2: true })}
                ${locationFields(d, 'ODC')}`)}
            ${section('Notes', `
                ${field('description', 'Description', control('description', { value: d.description, max: 1000 }), { span2: true })}
                ${field('notes', 'Notes', control('notes', { type: 'textarea', value: d.notes, max: 4000 }), { span2: true })}`)}
        `, item ? 'Save ODC' : 'Add ODC'));
    }

    // The same ODPs as on the Topology page (Topology API).
    function openOdp(item = null) {
        token++;
        view = { kind: 'odp', mode: 'form', item };
        const { areas, assets } = ctx.data(null);
        const o = item || {};
        show(formShell(item ? `Edit ${o.name}` : 'Add ODP', 'Splitter box', 'pin', `
            ${section('ODP', `
                ${item ? '' : `${field('areaId', 'Area', control('areaId', { value: areas[0]?.id ?? 'new', options: [...areaOptions(areas).slice(1), ['new', 'New area…']] }), { required: true })}
                ${field('newArea', 'Name of the new area', control('newArea', { max: 128 }))}`}
                ${field('name', 'Name', control('name', { value: o.name, max: 128, required: true }), { required: true })}
                ${field('splitterPorts', 'Splitter', control('splitterPorts', { value: item ? o.splitterPorts ?? '' : 4, options: [['', 'Not recorded (capacity unknown)'], ...SPLITTERS.map(n => [n, `1:${n}`])] }), { hint: 'Ports in use count customers and ONUs.' })}
                ${assets.installed ? field('odcId', 'ODC (optional)', control('odcId', { value: o.odcId ?? '', options: [['', 'Not linked'], ...assets.odcs.map(d => [d.id, `${d.code} — ${d.capacityPorts ? `${d.stats.outputsFree} of ${d.capacityPorts} outputs free` : 'outputs not recorded'}`, { disabled: d.capacityPorts && d.stats.outputsFree === 0 && String(d.id) !== String(o.odcId) }])] }), { span2: true }) : ''}
                ${field('description', 'Description', control('description', { value: o.description, max: 1000 }), { span2: true })}`)}
            ${section('Location', locationFields(o, 'ODP'))}
        `, item ? 'Save ODP' : 'Add ODP'));
        toggleNewArea();
    }

    function toggleNewArea() {
        const box = panel.querySelector('[data-field="newArea"]');
        if (box) box.hidden = panel.querySelector('#f-areaId').value !== 'new';
    }

    async function openCustomer(item = null, oltId = item?.oltId, odpId = null) {
        const my = ++token;
        olt = oltId;
        view = { kind: 'customer', mode: 'form', item, onus: null, ports: null, nearest: null, radius: DEFAULT_RADIUS, chosenId: item?.odpId ?? odpId };
        const c = item || { odpId };
        const { odps } = ctx.data(olt);
        // ODPs of this OLT and those without one first, then those of other OLTs.
        const byArea = new Map();
        const mine = (o) => !o.oltIds.length || o.oltIds.includes(olt);
        for (const o of [...odps].sort((a, b) => mine(b) - mine(a))) {
            const label = mine(o) ? o.areaName : `${o.areaName} — ${ctx.oltName(o.oltIds[0]) ?? 'other network'}`;
            if (!byArea.has(label)) byArea.set(label, []);
            byArea.get(label).push(o);
        }
        const odpOptions = `<option value="">No ODP yet</option>` + [...byArea.entries()].map(([area, list]) =>
            `<optgroup label="${esc(area || 'No area')}">${list.map(o => `<option value="${o.id}"${String(o.id) === String(c.odpId ?? '') ? ' selected' : ''}>${esc(o.name)} — ${o.splitterPorts ? `${o.used}/${o.splitterPorts}` : `${o.used}/? (capacity unknown)`}</option>`).join('')}</optgroup>`).join('');
        show(formShell(item ? `Edit ${c.customerCode}` : 'Add client', 'Client record', 'user', `
            ${section('Client', `
                ${field('customerCode', 'Client number', control('customerCode', { value: c.customerCode, max: 64 }), { hint: item ? '' : 'Empty = the next number.' })}
                ${field('name', 'Name', control('name', { value: c.name, max: 128, required: true }), { required: true })}
                ${field('phone', 'Phone (optional)', control('phone', { type: 'tel', value: c.phone, max: 32, placeholder: '+62 812 3456 7890' }), { span2: true, hint: 'Plan, next payment and more: on the Clients page.' })}`)}
            ${section('Location', `
                ${field('address', 'Address', control('address', { value: c.address, max: 500 }), { span2: true })}
                ${locationFields(c, 'customer')}`)}
            <fieldset class="ftth-fieldset"><legend>Network</legend>
                <div class="ftth-nearest-cta">
                    <button type="button" class="btn btn-primary" data-act="nearest">${icon('search', { size: 15 })}Find nearest ODP</button>
                    <div class="ftth-radius" role="group" aria-label="Search radius">${SEARCH_RADII.map(r => `<button type="button" class="ftth-filter${r === DEFAULT_RADIUS ? ' is-active' : ''}" data-radius="${r}">${radiusLabel(r)}</button>`).join('')}</div>
                </div>
                <div class="ftth-nearest" id="ftth-nearest" hidden></div>
                <div class="form-grid">
                    <div class="input-group span-2" data-field="odpId">
                        <label for="f-odpId">ODP</label>
                        <select class="input-field" name="odpId" id="f-odpId">${odpOptions}</select>
                        <span class="field-hint">Chosen by you. Distance on the map never links a customer to an ODP.</span>
                        <span class="field-error" data-error-for="odpId" hidden></span>
                    </div>
                    ${field('odpPort', 'Port', `<select class="input-field" name="odpPort" id="f-odpPort"><option value="">No port yet</option></select>`, { hint: '<span id="ftth-port-note"></span>' })}
                    ${field('onuIndex', 'ONU (optional)', `<select class="input-field" name="onuIndex" id="f-onuIndex"><option value="">Loading ONUs…</option></select>`)}
                    <div class="span-2 ftth-onu-warn" id="ftth-onu-warn" hidden></div>
                </div>
            </fieldset>
            ${section('Status', `
                ${field('installationStatus', 'Installation status', control('installationStatus', { value: c.installationStatus ?? 'survey', options: statusOptions(INSTALLATION_STATUS) }))}
                ${field('serviceStatus', 'Service status', control('serviceStatus', { value: c.serviceStatus ?? 'not_started', options: statusOptions(SERVICE_STATUS) }))}
                ${field('installedOn', 'Installation date', control('installedOn', { type: 'date', value: c.installedOn ?? '' }))}`)}
            ${section('Technician notes', field('technicianNotes', 'Notes', control('technicianNotes', { type: 'textarea', value: c.technicianNotes, max: 4000 }), { span2: true }))}
        `, item ? 'Save client' : 'Add client'));

        loadPorts(c.odpId ?? null, c.odpPort ?? null);
        const r = await api('GET', `/api/ftth/olts/${enc(olt)}/onu-options`);
        if (my !== token || view?.kind !== 'customer') return;
        const sel = panel.querySelector('#f-onuIndex');
        if (!r.ok) { sel.innerHTML = '<option value="">ONU list unavailable</option>'; return; }
        view.onus = r.body.onus;
        sel.innerHTML = `<option value="">No ONU yet</option>` + r.body.onus.map(o => {
            const other = o.customerId != null && String(o.customerId) !== String(c.id ?? '');
            const label = [o.onuIndex, o.name, o.serial].filter(Boolean).join(' · ') + (other ? ` — bound to ${o.customerCode}` : '') + (o.odpName ? ` — ODP ${o.odpName}` : '');
            return `<option value="${esc(o.onuIndex)}"${o.onuIndex === c.onuIndex ? ' selected' : ''}${other ? ' disabled' : ''}>${esc(label)}</option>`;
        }).join('');
        updateOnuWarning();
    }

    async function loadPorts(odpId, keepPort = null) {
        const sel = panel.querySelector('#f-odpPort');
        const note = panel.querySelector('#ftth-port-note');
        if (!sel) return;
        if (!odpId) { sel.innerHTML = '<option value="">No port yet</option>'; sel.disabled = true; note.textContent = 'Choose an ODP first.'; view.ports = null; return; }
        sel.disabled = true;
        note.textContent = 'Loading ports…';
        const my = token;
        const seq = ++portSeq;
        const r = await api('GET', `/api/ftth/odps/${enc(odpId)}/ports`);
        if (my !== token || seq !== portSeq || view?.kind !== 'customer') return;
        if (!r.ok) { note.textContent = r.body?.error || 'Ports could not be loaded.'; return; }
        view.ports = r.body;
        const opts = portOptions(r.body, { currentPort: view.item?.odpPort ?? null, currentOdpId: view.item?.odpId ?? null });
        sel.innerHTML = '<option value="">No port yet</option>' + opts.numbers.map(p => `<option value="${p}"${String(p) === String(keepPort ?? '') ? ' selected' : ''}>Port ${p}</option>`).join('');
        sel.disabled = false;
        note.textContent = opts.note;
        note.className = opts.capacity === 'full' ? 'text-danger' : '';
    }

    function updateOnuWarning() {
        const el = panel.querySelector('#ftth-onu-warn');
        if (!el || !view?.onus) return;
        const idx = panel.querySelector('#f-onuIndex')?.value;
        const odpId = panel.querySelector('#f-odpId')?.value || null;
        const msg = onuOdpWarning(view.onus.find(o => o.onuIndex === idx), odpId);
        el.hidden = !msg;
        el.innerHTML = msg ? `<div class="ftth-note is-warning">${icon('alert', { size: 14 })}<span>${esc(msg)}</span></div>` : '';
    }

    /* -------------------------------------------------------------- nearest ODP */
    function formCoords() {
        const lat = panel.querySelector('#f-latitude')?.value;
        const lng = panel.querySelector('#f-longitude')?.value;
        return coordState(lat, lng) === 'ok' ? { lat: Number(lat), lng: Number(lng) } : null;
    }

    async function findNearest() {
        const box = panel.querySelector('#ftth-nearest');
        box.hidden = false;
        const at = formCoords();
        if (!at) {
            box.innerHTML = `<div class="ftth-note is-warning">${icon('alert', { size: 14 })}<span>Set the customer location first: enter latitude and longitude, or use <strong>Pick on map</strong>.</span></div>`;
            ctx.map.clearCandidates();
            return;
        }
        const my = token;
        const seq = ++nearestSeq;
        box.innerHTML = `<div class="ftth-empty-list">Searching ODPs within ${radiusLabel(view.radius)}…</div>`;
        const qs = `lat=${at.lat}&lng=${at.lng}&radius=${view.radius}${view.item?.id ? `&customerId=${enc(view.item.id)}` : ''}`;
        const r = await api('GET', `/api/ftth/olts/${enc(olt)}/nearest-odps?${qs}`);
        if (my !== token || seq !== nearestSeq || view?.kind !== 'customer') return;
        if (!r.ok) { box.innerHTML = `<div class="ftth-note is-danger">${icon('alertCircle', { size: 14 })}<span>${esc(r.body?.error || 'The search failed.')}</span></div>`; return; }
        view.nearest = r.body;
        r.body.candidates.forEach((c, i) => { c.rank = i + 1; });
        renderNearest();
        ctx.map.showCandidates(r.body, { chosenId: view.chosenId, onPick: (id) => focusCandidate(id) });
    }

    function renderNearest() {
        const box = panel.querySelector('#ftth-nearest');
        const res = view.nearest;
        if (!box || !res) return;
        const { offered, full } = splitCandidates(res);
        const card = (c) => `
            <div class="ftth-cand${c.selectable ? '' : ' is-full'}${String(c.id) === String(view.chosenId) ? ' is-chosen' : ''}" data-cand="${c.id}">
                <span class="ftth-cand-rank is-${capacityTone(c.capacity)}">${c.rank}</span>
                <span class="ftth-row-main">
                    <span class="ftth-row-title">${esc(c.name)}${c.current ? ' <span class="ftth-chip">current</span>' : ''}</span>
                    <span class="ftth-row-sub">${esc(formatDistance(c.distanceMeters))} · ${esc(c.areaName)}${c.odc ? ` · ODC ${esc(c.odc.code)}` : ''}</span>
                    <span class="ftth-cand-cap is-${capacityTone(c.capacity)}">${esc(capacityText(c))}</span>
                </span>
                ${c.selectable ? `<button type="button" class="btn btn-sm${String(c.id) === String(view.chosenId) ? ' btn-primary' : ''}" data-choose="${c.id}">${String(c.id) === String(view.chosenId) ? 'Chosen' : 'Choose'}</button>` : '<span class="ftth-chip is-danger">Full</span>'}
            </div>`;
        const bigger = SEARCH_RADII.filter(x => x > res.radius);
        box.innerHTML = `
            <div class="ftth-nearest-head">
                <strong>${res.counts.total ? `${res.counts.total} ODP(s) within ${radiusLabel(res.radius)}` : `No ODP within ${radiusLabel(res.radius)}`}</strong>
                <button type="button" class="btn btn-icon btn-ghost btn-sm" data-act="nearest-close" aria-label="Close search">${icon('x', { size: 14 })}</button>
            </div>
            <div class="ftth-hint">Straight-line distance on the map, not cable length. Dashed lines on the map show the same. Nothing is linked until you choose an ODP and save.</div>
            ${offered.map(card).join('')}
            ${!offered.length && res.counts.total ? `<div class="ftth-note is-warning">${icon('alert', { size: 14 })}<span>Every ODP in this radius is full. Try a larger radius.</span></div>` : ''}
            ${full.length ? `<details class="ftth-cand-full"><summary>Full, not offered (${full.length})</summary>${full.map(card).join('')}</details>` : ''}
            ${!res.counts.total && bigger.length ? `<div class="ftth-detail-actions">${bigger.map(x => `<button type="button" class="btn btn-sm" data-radius="${x}">Search ${radiusLabel(x)}</button>`).join('')}</div>` : ''}
            ${!res.counts.total && !bigger.length ? '<div class="ftth-hint">No ODP of this OLT has a location within 1 km. You can still choose an ODP from the list below.</div>' : ''}`;
    }

    function focusCandidate(id) {
        const el = panel.querySelector(`[data-cand="${CSS.escape(String(id))}"]`);
        if (!el) return;
        el.closest('details')?.setAttribute('open', '');
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        el.classList.add('is-flash');
        setTimeout(() => el.classList.remove('is-flash'), 900);
    }

    function chooseCandidate(id) {
        const c = view.nearest?.candidates.find(x => String(x.id) === String(id));
        if (!c || !c.selectable) return;
        view.chosenId = c.id;
        const sel = panel.querySelector('#f-odpId');
        sel.value = String(c.id);
        loadPorts(c.id, String(view.item?.odpId) === String(c.id) ? view.item.odpPort : null);
        updateOnuWarning();
        renderNearest();
        ctx.map.chooseCandidate(c.id);
    }

    /* -------------------------------------------------------------- submit */
    function clearErrors() {
        panel.querySelectorAll('.field-error').forEach(e => { e.hidden = true; e.textContent = ''; });
        panel.querySelectorAll('.is-invalid').forEach(e => e.classList.remove('is-invalid'));
        const fe = panel.querySelector('.ftth-form-error');
        if (fe) { fe.hidden = true; fe.innerHTML = ''; }
    }

    function fieldError(name, msg) {
        const el = panel.querySelector(`[data-error-for="${name}"]`);
        const input = panel.querySelector(`#f-${name}`);
        if (el) { el.textContent = msg; el.hidden = false; input?.classList.add('is-invalid'); input?.focus(); return; }
        formError(msg);
    }

    function formError(msg) {
        const fe = panel.querySelector('.ftth-form-error');
        if (!fe) return;
        fe.innerHTML = `<div class="ftth-note is-danger">${icon('alertCircle', { size: 14 })}<span>${esc(msg)}</span></div>`;
        fe.hidden = false;
        fe.scrollIntoView({ block: 'nearest' });
    }

    const FIELD_ALIASES = { installation_status: 'installationStatus', service_status: 'serviceStatus' };

    async function submit() {
        if (busy || !view || view.mode !== 'form') return;
        clearErrors();
        const form = panel.querySelector('form.ftth-form');
        const values = Object.fromEntries(new FormData(form).entries());
        const kind = view.kind;
        const item = view.item;
        // Required fields, checked again by the server.
        const required = { otb: ['code', 'name'], odc: ['code', 'name'], odp: ['name'], customer: ['name'], point: ['name', 'latitude'], cable: ['name'] }[kind];
        for (const k of required) if (!String(values[k] ?? '').trim()) return fieldError(k, 'This field is required.');
        const latS = String(values.latitude ?? '').trim();
        const lngS = String(values.longitude ?? '').trim();
        if ((latS === '') !== (lngS === '')) return fieldError(latS === '' ? 'latitude' : 'longitude', 'Enter both latitude and longitude, or leave both empty.');
        if (latS !== '' && coordState(latS, lngS) !== 'ok') return fieldError('latitude', 'Not a valid location (0, 0 is not accepted).');

        let method, url, body;
        if (kind !== 'customer' && kind !== 'odp') {
            const p = formPayload(values, { otb: OTB_FIELDS, odc: ODC_FIELDS, point: POINT_FIELDS, cable: CABLE_FIELDS }[kind]);
            const end = (side) => (item?.[`${side}Kind`] ? `${item[`${side}Kind`]}:${item[`${side}Id`]}` : null);
            body = item ? changedOnly(p, kind === 'cable' ? { ...item, from: end('from'), to: end('to') } : item) : p;
            method = item ? 'PATCH' : 'POST';
            url = `/api/ftth/${kind}s${item ? `/${enc(item.id)}` : ''}`;
        } else if (kind === 'customer') {
            const p = formPayload(values, CUSTOMER_FIELDS);
            body = item ? changedOnly(p, item) : p;
            method = item ? 'PATCH' : 'POST';
            url = item ? `/api/ftth/customers/${enc(item.id)}` : `/api/ftth/olts/${enc(olt)}/customers`;
        } else {
            const p = formPayload(values, ODP_FIELDS);
            if (!ctx.data(olt).assets.installed) delete p.odcId;
            body = item ? changedOnly(p, { ...item, odcId: item.odcId ?? null }) : p;
            method = item ? 'PATCH' : 'POST';
            if (!item && values.areaId === 'new') {
                if (!values.newArea.trim()) return fieldError('newArea', 'This field is required.');
                const a = await api('POST', '/api/topology/areas', { name: values.newArea.trim() });
                if (!a.ok) return fieldError('newArea', a.body?.error || 'The area could not be created.');
                // Kept when the ODP itself is refused and sent again.
                values.areaId = a.body.area.id;
                panel.querySelector('#f-areaId').add(new Option(a.body.area.name, a.body.area.id, true, true));
                toggleNewArea();
            }
            url = item ? `/api/topology/odps/${enc(item.id)}` : `/api/topology/areas/${enc(values.areaId)}/odps`;
        }
        if (item && !Object.keys(body).length) { toast({ title: 'Nothing changed', tone: 'info' }); return showAfterSave(kind, item.id); }

        busy = true;
        const btn = panel.querySelector('[data-role="submit"]');
        btn.disabled = true;
        btn.classList.add('is-loading');
        const r = await api(method, url, body);
        busy = false;
        if (btn.isConnected) { btn.disabled = false; btn.classList.remove('is-loading'); }
        if (r.ok) {
            const saved = r.body[kind] ?? r.body.odp;
            const label = saved.customerCode ?? saved.code ?? saved.name;
            toast({ title: `${capital(nameOf(kind, saved))} ${item ? 'saved' : 'added'}`, message: label, tone: 'success' });
            ctx.map.cancelPick();
            ctx.map.clearCandidates();
            await ctx.onSaved({ kind, id: saved.id });
            showAfterSave(kind, saved.id);
            return;
        }
        if (r.status === 400 && r.body?.details?.field) return fieldError(FIELD_ALIASES[r.body.details.field] ?? r.body.details.field, r.body.error);
        if (isConflict(r.body)) { await showConflictNotice(r.body, { onRetry: r.body.retryable ? submit : undefined }); return; }
        if (r.status === 403) return formError(r.body?.error || 'You do not have permission to change this.');
        formError(r.body?.error || 'The change could not be saved. Nothing was saved.');
    }

    function showAfterSave(kind, id) {
        if (kind === 'odp') { close(); ctx.selectOdp(id); return; }
        ctx.selectAsset(kind, id);
    }

    async function remove() {
        const { kind, item } = view || {};
        if (!item || busy) return;
        const code = item.customerCode ?? item.code;
        const label = code && code !== item.name ? `${code} (${item.name})` : item.name;
        const impacts = kind === 'point' || kind === 'cable'
            ? ['Only this item on the map is deleted. Boxes and clients are not changed.', 'Recorded in the activity log.']
            : kind === 'otb'
            ? ['Refused while ODCs are linked to it. ODCs are never unlinked or deleted automatically.', 'Recorded in the activity log.']
            : kind === 'odc'
                ? ['Refused while ODPs are linked to it. ODPs are never unlinked or deleted automatically.', 'Recorded in the activity log.']
                : ['Frees the ODP port and the ONU binding of this customer.', 'The ONU, the ODP and Topology are not changed.', 'Recorded in the activity log (with the last ONU serial).'];
        const ok = await confirmDialog({
            title: `Delete ${nameOf(kind, item)}?`,
            message: `<strong>${esc(label)}</strong>`,
            impacts: impacts.map(esc),
            confirmLabel: 'Delete',
            tone: 'danger'
        });
        if (!ok) return;
        busy = true;
        const r = await api('DELETE', `/api/ftth/${kind === 'customer' ? 'customers' : `${kind}s`}/${enc(item.id)}`);
        busy = false;
        if (r.ok) {
            toast({ title: `${capital(nameOf(kind, item))} deleted`, message: label, tone: 'success' });
            close();
            await ctx.onSaved({ kind, id: item.id, deleted: true });
            return;
        }
        if (isConflict(r.body)) { await showConflictNotice(r.body, { onRetry: r.body.retryable ? remove : undefined }); return; }
        toast({ title: 'Not deleted', message: r.body?.error || 'The record could not be deleted.', tone: 'danger' });
    }

    async function changeOdp(choose) {
        const c = view.item, my = token;
        if (choose) { if (!await assignClientOdp(c)) return; }
        else {
            if (!await confirmDialog({ title: 'Take off the ODP?', message: `<strong>${esc(c.name)}</strong>`, impacts: ['Its port becomes free. The device keeps working.'], confirmLabel: 'Take off', tone: 'warning' })) return;
            try { await saveOdp([c.id], null); } catch (err) { toast({ title: 'Not changed', message: err.message, tone: 'danger' }); return; }
        }
        await ctx.onSaved({ kind: 'customer', id: c.id });
        if (my === token) ctx.selectAsset('customer', c.id);
    }

    /* -------------------------------------------------------------- events */
    // The same element shows the page's own ODP/ONU details when no asset
    // view is open; those clicks are not ours.
    panel.addEventListener('click', (e) => {
        if (!view) return;
        const t = e.target;
        const act = t.closest('[data-act]')?.dataset.act;
        if (act === 'close') { e.preventDefault(); close(); return; }
        if (act === 'cancel') {
            const back = view?.item && view.kind !== 'odp' ? [view.kind, view.item.id] : null;
            ctx.map.cancelPick();
            ctx.map.clearCandidates();
            if (back) ctx.selectAsset(...back); else if (view?.kind === 'odp' && view.item) { close(); ctx.selectOdp(view.item.id); } else close();
            return;
        }
        if (act === 'edit' && view?.item) {
            if (view.kind === 'otb') openOtb(view.item);
            else if (view.kind === 'odc') openOdc(view.item);
            else if (view.kind === 'point') openPoint(view.item);
            else if (view.kind === 'cable') openCable(view.item);
            else if (view.kind === 'customer') openCustomer(view.item);
            return;
        }
        if (act === 'delete') { remove(); return; }
        if (act === 'odp' || act === 'no-odp') { changeOdp(act === 'odp'); return; }
        if (act === 'trace' && view?.kind === 'customer') { showTrace(view.id ?? view.item?.id); return; }
        if (act === 'trace-back' && view?.kind === 'customer') { showDetail('customer', view.id ?? view.item?.id); return; }
        const hop = t.closest('[data-hop]');
        if (hop && view?.mode === 'trace') { ctx.map.focusTraceHop?.(Number(hop.dataset.hop)); return; }
        if (act === 'pick') {
            const what = view?.kind === 'customer' ? 'the customer' : view?.kind === 'point' ? 'it' : `the ${view?.kind?.toUpperCase()}`;
            ctx.map.pick(`Click the map where ${what} is.`, (ll) => {
                const lat = panel.querySelector('#f-latitude');
                const lng = panel.querySelector('#f-longitude');
                if (!lat) return;
                lat.value = ll.lat.toFixed(7);
                lng.value = ll.lng.toFixed(7);
                if (view?.kind === 'customer' && view.nearest) findNearest();
            });
            return;
        }
        if (act === 'clear-loc') {
            panel.querySelector('#f-latitude').value = '';
            panel.querySelector('#f-longitude').value = '';
            return;
        }
        if (act === 'nearest') { findNearest(); return; }
        if (act === 'nearest-close') {
            view.nearest = null;
            panel.querySelector('#ftth-nearest').hidden = true;
            ctx.map.clearCandidates();
            return;
        }
        const radius = t.closest('[data-radius]');
        if (radius && view?.kind === 'customer') {
            view.radius = Number(radius.dataset.radius);
            panel.querySelectorAll('.ftth-radius [data-radius]').forEach(b => b.classList.toggle('is-active', Number(b.dataset.radius) === view.radius));
            findNearest();
            return;
        }
        const choose = t.closest('[data-choose]');
        if (choose) { chooseCandidate(choose.dataset.choose); return; }
        const cand = t.closest('[data-cand]');
        if (cand) { ctx.map.focusCandidate?.(cand.dataset.cand); return; }
        const goto = t.closest('[data-goto-asset]');
        if (goto) { e.preventDefault(); const [k, id] = goto.dataset.gotoAsset.split(':'); ctx.selectAsset(k, Number(id)); return; }
        const gotoOdp = t.closest('[data-goto-odp]');
        if (gotoOdp) { e.preventDefault(); close(); ctx.selectOdp(Number(gotoOdp.dataset.gotoOdp)); }
    });

    panel.addEventListener('change', (e) => {
        if (!view) return;
        if (e.target.id === 'f-odpId') {
            view.chosenId = e.target.value ? Number(e.target.value) : null;
            loadPorts(e.target.value || null);
            updateOnuWarning();
            if (view.nearest) { renderNearest(); ctx.map.chooseCandidate(view.chosenId); }
        }
        if (e.target.id === 'f-areaId') toggleNewArea();
        if (e.target.id === 'f-onuIndex') updateOnuWarning();
    });

    panel.addEventListener('submit', (e) => { e.preventDefault(); submit(); });

    return {
        showDetail,
        showTrace,
        openOtb, openOdc, openOdp, openCustomer, openPoint,
        close,
        isOpen: () => !!view,
        isForm: () => view?.mode === 'form',
        current: () => view,
    };
}
