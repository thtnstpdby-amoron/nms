// FTTH phase 2B-2: the side panel of the FTTH Map for OTB, ODC, ODP and
// customer records: details, add/edit forms, delete, and "Find nearest ODP".
//
// Every write of the map page goes through this module:
//   /api/ftth/...                    OTB, ODC, customers (FTTH log)
//   /api/topology/areas/:id/odps     add ODP (existing Topology route)
//   /api/topology/odps/:id           edit ODP (existing route)
//   /api/ftth/odps/:id/feed          where an ODP gets its signal from: box, port, core
//   /api/ftth/cables, /cores, /routes   cables, their cores and their way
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
    otbLabel, POINT_KINDS, pointLabel, POINT_FIELDS, CABLE_FIELDS, CORE_COLORS, colorName, coreDot, coreEnd, coreLabel, boxLabel, tubeOf, freeFeedPorts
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
const KIND_NAME = { otb: 'OTB', odc: 'ODC', odp: 'ODP', customer: 'client', point: 'point', cable: 'cable', core: 'core' };
const nameOf = (kind, item) => (kind === 'otb' ? otbLabel(item) : KIND_NAME[kind]);
const capital = (s) => s[0].toUpperCase() + s.slice(1);

const statusOptions = (map) => Object.entries(map).map(([k, m]) => [k, m.label]);

/* ------------------------------------------------------------------ the panel */
// ctx: {
//   panel, canEdit(kind),
//   data(oltId): { assets, odps, areas, olts, liveOnu(index) }: everything the user sees; liveOnu of that OLT,
//   pops: [{ id, name }]: the POP areas this user can choose,
//   map: { route(options): the route editor, resolves true when saved; pick(label, cb), cancelPick(), showCandidates(result, { chosenId, onPick }), chooseCandidate(id), clearCandidates(), centre() },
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
            if (!item || kind !== 'cable') return;
            const r = await api('GET', `/api/ftth/cables/${enc(id)}`);
            if (my !== token) return;
            if (r.ok) { view.more = r.body; show(cableDetail(item, r.body)); }
            else panel.querySelector('[data-role="cores"]').innerHTML = `<div class="ftth-note is-danger">${icon('alertCircle', { size: 14 })}<span>${esc(r.body?.error || 'The cores could not be loaded.')}</span></div>`;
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
    const isDrop = (c) => c.toKind === 'customer';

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
        if (kind === 'customer' && !ctx.data(null).assets.customerById.has(id)) return 'A client';
        return kind === 'odp' ? `<a href="#" data-goto-odp="${id}">${esc(label)}</a>` : `<a href="#" data-goto-asset="${kind}:${id}">${esc(label)}</a>`;
    };

    // more: the answer of GET /cables/:id, with the cores.
    function cableDetail(c, more = null) {
        const can = ctx.canEdit('cable');
        return `
            ${head('link', c.name, isDrop(c) ? 'Drop core of a client' : 'Cable')}
            <dl class="ftth-kv">
                <dt>Type</dt><dd>${val(c.cableType)}</dd>
                <dt>Cores</dt><dd>${val(c.coreCount)}</dd>
                <dt>Length</dt><dd>${esc(formatDistance(c.lengthM))} <span class="text-muted">along the line on the map</span></dd>
                <dt>From</dt><dd>${endLink(c.fromKind, c.fromId)}</dd>
                <dt>To</dt><dd>${endLink(c.toKind, c.toId)}</dd>
                ${c.notes ? `<dt>Notes</dt><dd class="ftth-pre">${esc(c.notes)}</dd>` : ''}
                <dt>Updated</dt><dd>${esc(fmtDateTime(c.updatedAt))}</dd>
            </dl>
            ${can ? `<div class="ftth-detail-actions"><button type="button" class="btn btn-sm btn-primary" data-act="route">${icon('topology', { size: 14 })}Change the route</button></div>` : ''}
            ${editActions('cable')}
            <div data-role="cores">${!c.coreCount ? `<div class="ftth-section-title">Cores</div><div class="ftth-empty-list">The number of cores is not written down.${can ? ' Enter it in “Edit”.' : ''}</div>`
                : more ? coresHtml(more.cores, can && !isDrop(c)) : '<div class="ftth-empty-list">Loading the cores…</div>'}</div>`;
    }

    function coresHtml(cores, can) {
        const used = cores.filter(k => !k.free).length;
        let tube = null;
        return `<div class="ftth-section-title">Cores <span class="ftth-count">${used} of ${cores.length} in use</span></div>
            <div class="core-list">${cores.map(k => {
                const title = k.tube !== tube && k.tube ? `<div class="core-tube">Tube ${k.tube}</div>` : '';
                tube = k.tube;
                const body = `<strong>${coreDot(k.color)}${k.number}</strong><span class="core-way">${k.from || k.to ? `${esc(coreEnd(k.from))} → ${k.to ? esc(coreEnd(k.to)) : 'free'}` : 'Free'}${k.notes ? `<br>${esc(k.notes)}` : ''}</span>`;
                const label = `${esc(coreLabel(k))}${can ? ': edit' : ''}`;
                return `${title}${can ? `<button type="button" class="core-row${k.free ? ' is-free' : ''}" data-core="${k.id}" title="${label}">${body}</button>` : `<div class="core-row${k.free ? ' is-free' : ''}" title="${label}">${body}</div>`}`;
            }).join('')}</div>`;
    }

    /* -------------------------------------------------------------- the way of a cable */
    const spotOf = (kind, id) => {
        const { assets, odps } = ctx.data(null);
        const x = kind === 'odp' ? odps.find(o => o.id === id) : { otb: assets.otbById, odc: assets.odcById, point: assets.pointById, customer: assets.customerById }[kind]?.get(id);
        return x?.hasCoords ? [x.latitude, x.longitude] : null;
    };
    const ref = (text) => { const [kind, id] = String(text).split(':'); return { kind, id: Number(id) }; };
    const note = (title, r) => toast({ title, message: r.body?.error || 'Try again.', tone: 'danger' });

    /** A new cable: the possible ways, then the editor. Resolves with the cable, or null. */
    async function drawCable({ from, to, ...cable }) {
        const r = await api('POST', '/api/ftth/routes', { from, to });
        if (!r.ok) { note('The cable is not drawn', r); return null; }
        let made = null;
        await ctx.map.route({
            title: cable.name || `${cable.coreCount === 1 ? 'Drop core' : 'Cable'} ${r.body.from.name} – ${r.body.to.name}`, ...r.body, keep: [from, to],
            save: async (path) => {
                const s = await api('POST', '/api/ftth/cables', { from, to, path, ...cable });
                if (!s.ok) throw new Error(s.body?.error || 'The cable could not be saved.');
                made = s.body.cable;
            }
        });
        if (made) toast({ title: 'Cable saved', message: made.name, tone: 'success' });
        return made;
    }

    async function editRoute(c) {
        const { assets } = ctx.data(null);
        const end = (side) => { const kind = c[`${side}Kind`], id = c[`${side}Id`]; return kind && spotOf(kind, id) ? { name: ctx.boxName(kind, id), at: spotOf(kind, id) } : null; };
        const keep = ['from', 'to'].filter(s => c[`${s}Kind`]).map(s => `${c[`${s}Kind`]}:${c[`${s}Id`]}`);
        // Other ways can be proposed only between two known boxes.
        const r = keep.length < 2 ? null : isDrop(c) ? await api('GET', `/api/customers/${c.toId}/drop`) : await api('POST', '/api/ftth/routes', { from: keep[0], to: keep[1] });
        const saved = await ctx.map.route({
            title: c.name, routes: r?.ok ? r.body.routes : [], current: c.path, span: r?.ok ? r.body.span : undefined, from: end('from'), to: end('to'), keep,
            poles: assets.points.filter(p => p.kind === 'pole' && p.hasCoords).map(p => ({ id: p.id, at: [p.latitude, p.longitude] })), cables: assets.cables.filter(x => x.id !== c.id && x.path?.length > 1).map(x => x.path),
            save: async (path) => { const s = await api('PUT', `/api/ftth/cables/${c.id}/path`, { path }); if (!s.ok) throw new Error(s.body?.error || 'The route could not be saved.'); }
        });
        if (saved) { toast({ title: 'Route saved', message: c.name, tone: 'success' }); await ctx.onSaved({ kind: 'cable', id: c.id }); }
        ctx.selectAsset('cable', c.id);
    }

    /** The drop core of a client: proposed by the server, confirmed here. */
    async function dropRoute(id, name) {
        const r = await api('GET', `/api/customers/${enc(id)}/drop`);
        if (!r.ok) { note('No drop core yet', r); return; }
        const saved = await ctx.map.route({
            title: `Drop core of ${name}`, ...r.body, keep: [`customer:${id}`, `odp:${r.body.from.id}`],
            save: async (path) => { const s = await api('PUT', `/api/customers/${enc(id)}/drop`, { path }); if (!s.ok) throw new Error(s.body?.error || 'The drop core could not be saved.'); }
        });
        if (saved) { toast({ title: 'Drop core saved', message: name, tone: 'success' }); await ctx.onSaved({ kind: 'customer', id }); }
        ctx.selectAsset('customer', id);
    }
    const canDraw = (c) => ctx.canEdit('cable') && c && spotOf('customer', c.id) && c.odpId && spotOf('odp', c.odpId);
    const dropOf = (id) => ctx.data(null).assets.cables.find(c => isDrop(c) && c.toId === id) ?? null;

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
                <dt>Output ports</dt><dd>${d.capacityPorts ? `${s.odpCount} / ${d.capacityPorts} used by ODPs <span class="ftth-row-pct is-${utilizationTone(s.outputUtilization)}">${s.outputUtilization}%</span>` : `${s.odpCount} ODP(s) <span class="text-muted">(number of ports not recorded)</span>`}</dd>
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
                <dt>Drop core</dt><dd>${dropOf(c.id) ? `<a href="#" data-goto-asset="cable:${dropOf(c.id).id}">${esc(formatDistance(dropOf(c.id).lengthM))}</a>` : '<span class="text-muted">Not drawn yet</span>'}</dd>
                <dt>ONU</dt><dd>${onuLine}</dd>
                ${c.onuSerialSnapshot ? `<dt>ONU serial</dt><dd>${esc(c.onuSerialSnapshot)} <span class="text-muted">(when bound${c.onuBoundAt ? `, ${esc(fmtDateTime(c.onuBoundAt))}` : ''})</span></dd>` : ''}
                <dt>Installed on</dt><dd>${val(c.installedOn)}</dd>
                ${c.technicianNotes ? `<dt>Technician notes</dt><dd class="ftth-pre">${esc(c.technicianNotes)}</dd>` : ''}
                <dt>Updated</dt><dd>${esc(fmtDateTime(c.updatedAt))}</dd>
            </dl>
            ${ctx.canEdit('customer') ? `<div class="ftth-detail-actions">
                <button type="button" class="btn btn-sm btn-primary" data-act="odp">${icon('pin', { size: 14 })}${c.odpId ? 'Change ODP' : 'Assign to ODP'}</button>
                ${c.odpId ? '<button type="button" class="btn btn-sm" data-act="no-odp">Take off the ODP</button>' : ''}
                ${canDraw(c) ? `<button type="button" class="btn btn-sm" data-act="drop-route">${icon('topology', { size: 14 })}${dropOf(c.id) ? 'Drop core route' : 'Draw the drop core'}</button>` : ''}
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

    const areaOptions = (areas) => [['', 'Area of the nearest ODP or ODC'], ...areas.map(a => [a.id, a.oltId ? `${a.name} — ${ctx.oltName(a.oltId)}` : a.name])];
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

    function openCable(item = null) {
        token++;
        const c = item ?? {};
        view = { kind: 'cable', mode: 'form', item };
        const { assets, odps } = ctx.data(null);
        const group = (label, kind, rows, name) => (rows.length ? `<optgroup label="${label}">${rows.map(r => `<option value="${kind}:${r.id}">${esc(name(r))}</option>`).join('')}</optgroup>` : '');
        const boxes = `<option value="">Not known</option>${group('OTB / ODPD', 'otb', assets.otbs, r => r.code)}${group('ODC', 'odc', assets.odcs, r => r.code)}${group('ODP', 'odp', odps, r => r.name)}${group('Closures, servers and others', 'point', assets.points.filter(p => p.kind !== 'pole'), r => r.name)}${group('Poles', 'point', assets.points.filter(p => p.kind === 'pole'), r => r.name)}`;
        const end = (name) => `<select class="input-field" name="${name}" id="f-${name}">${boxes}</select>`;
        const fixed = item && isDrop(item);
        show(formShell(item ? `Edit ${item.name}` : 'Add cable', 'Cable', 'link', `
            ${section('Cable', `
                ${field('name', 'Name', control('name', { value: c.name, max: 128, required: !!item }), { span2: true, required: !!item, hint: item ? '' : 'Empty = the names of its two ends.' })}
                ${field('cableType', 'Type', control('cableType', { value: c.cableType, max: 64, placeholder: 'e.g. ADSS 24C' }), { span2: !!fixed })}
                ${fixed ? '' : `${field('coreCount', 'Cores', control('coreCount', { type: 'number', value: item ? c.coreCount ?? '' : 12, required: !item }), { required: !item })}
                ${field('from', 'From', end('from'), { span2: true, required: !item })}
                ${field('to', 'To', end('to'), { span2: true, required: !item })}`}
                ${field('notes', 'Notes', control('notes', { type: 'textarea', value: c.notes, max: 4000 }), { span2: true })}`)}
            <div class="ftth-hint">${fixed ? 'This is the drop core of a client: one core from the ODP to the house.' : item ? 'This does not change to which ODC an ODP belongs. That is in “Edit ODP”.' : 'Next you choose the way it goes on the map.'}</div>
        `, item ? 'Save cable' : 'Next: the route'));
        if (item && !fixed) for (const side of ['from', 'to']) if (item[`${side}Kind`]) panel.querySelector(`#f-${side}`).value = `${item[`${side}Kind`]}:${item[`${side}Id`]}`;
    }

    // One core: number, colour, where from and where to. joints: cores of
    // other cables that meet this one in a box.
    function openCore(core, cable, { boxes = [], joints = [] } = {}) {
        token++;
        view = { kind: 'core', mode: 'form', item: core, cable };
        const box = (b) => [`${b.kind}:${b.id}`, boxLabel(b.kind, b.name)];
        const opt = ([v, l], now, off = false) => `<option value="${esc(v)}"${v === now ? ' selected' : ''}${off ? ' disabled' : ''}>${esc(l)}</option>`;
        const list = (now, own) => { const rows = boxes.map(box); if (own && !rows.some(r => r[0] === now)) rows.push(own); return rows.map(r => opt(r, now)).join(''); };
        const from = core.from?.core ? `core:${core.from.core.id}` : core.from ? `${core.from.kind}:${core.from.id}` : '';
        const to = core.to?.kind ? `${core.to.kind}:${core.to.id}` : '';
        const goesOn = core.to?.core;
        show(formShell(coreLabel(core), esc(cable.name), 'link', `
            ${section('Core', `
                ${field('number', 'Number', control('number', { type: 'number', value: core.number, required: true }), { required: true })}
                ${field('tube', 'Tube', control('tube', { type: 'number', value: core.tube ?? '' }), { hint: 'Empty = the cable has no tubes.' })}
                <div class="input-group span-2" data-field="color"><span class="input-label">Colour</span>
                    <div class="core-pick">${Object.keys(CORE_COLORS).map(k => `<button type="button" data-color="${k}" class="${k === core.color ? 'is-chosen' : ''}" aria-pressed="${k === core.color}">${coreDot(k)}${colorName(k)}</button>`).join('')}</div>
                    <input type="hidden" name="color" id="f-color" value="${esc(core.color)}"><span class="field-error" data-error-for="color" hidden></span></div>`)}
            ${section('Connection', `
                ${field('from', 'Comes from', `<select class="input-field" name="from" id="f-from">${opt(['', 'Not written down'], from)}
                    ${list(from, core.from && !core.from.core ? [from, coreEnd({ ...core.from, port: null })] : null)}
                    ${joints.map(j => `<optgroup label="${esc(`Joined in ${j.at.name}: ${j.cable}`)}">${j.cores.map(k => opt([`core:${k.id}`, `${coreLabel(k)}${k.free || `core:${k.id}` === from ? '' : ' (in use)'}`], from, !k.free && `core:${k.id}` !== from)).join('')}</optgroup>`).join('')}
                    </select>`, { span2: true, hint: 'A core of another cable is shown when both cables pass the same closure or box.' })}
                ${field('port', 'Port there', control('port', { type: 'number', value: core.from?.port ?? '' }), { hint: 'Empty = not known.' })}
                ${goesOn ? `<div class="span-2 ftth-hint">Goes on as ${esc(coreEnd(core.to))}. To end this joint, open that core and change where it comes from.</div>`
                    : field('to', 'Goes to', `<select class="input-field" name="to" id="f-to">${opt(['', 'Free'], to)}${list(to, core.to ? [to, coreEnd(core.to)] : null)}</select>`, { span2: true })}
                ${field('notes', 'Notes', control('notes', { value: core.notes, max: 500 }), { span2: true })}`)}
        `, 'Save core'));
        togglePort();
    }
    // A joint has no port, and a closure neither.
    function togglePort() {
        const box = panel.querySelector('[data-field="port"]');
        if (box) box.hidden = !/^(otb|odc|odp):/.test(panel.querySelector('#f-from').value);
    }

    async function submitCore(values) {
        const { item: core, cable } = view;
        const was = core.from?.core ? `core:${core.from.core.id}` : core.from ? `${core.from.kind}:${core.from.id}` : '';
        const body = {};
        const num = (v) => (String(v ?? '').trim() === '' ? null : Number(v));
        if (num(values.number) !== core.number) body.number = num(values.number);
        if (num(values.tube) !== core.tube) body.tube = num(values.tube);
        if (values.color !== core.color) body.color = values.color;
        if ((values.notes.trim() || null) !== core.notes) body.notes = values.notes.trim() || null;
        if (values.from !== was) { if (values.from.startsWith('core:')) body.fromCoreId = ref(values.from).id; else body.from = values.from || null; }
        const port = panel.querySelector('[data-field="port"]').hidden ? null : num(values.port);
        if (port !== (core.from?.port ?? null) && !body.fromCoreId && values.from) body.port = port;
        if (values.to !== undefined && values.to !== (core.to?.kind ? `${core.to.kind}:${core.to.id}` : '')) body.to = values.to || null;
        if (Object.keys(body).length) {
            const r = await send('PATCH', `/api/ftth/cores/${core.id}`, body);
            if (!r) return;
            toast({ title: 'Core saved', message: `${cable.name}, core ${body.number ?? core.number}`, tone: 'success' });
            await ctx.onSaved({ kind: 'cable', id: cable.id });
        }
        ctx.selectAsset('cable', cable.id);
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
                ${field('newArea', 'Name of the new area', control('newArea', { max: 128 }))}
                ${ctx.pops().length > 1 ? field('newPop', 'POP area of the new area', control('newPop', { options: [['', 'Choose…'], ...ctx.pops().map(p => [p.id, p.name])] })) : ''}`}
                ${field('name', 'Name', control('name', { value: o.name, max: 128, required: true }), { required: true })}
                ${field('splitterPorts', 'Splitter', control('splitterPorts', { value: item ? o.splitterPorts ?? '' : 4, options: [['', 'Not recorded (capacity unknown)'], ...SPLITTERS.map(n => [n, `1:${n}`])] }), { hint: 'Ports in use count customers and ONUs.' })}
                ${field('description', 'Description', control('description', { value: o.description, max: 1000 }), { span2: true })}`)}
            ${section('Location', locationFields(o, 'ODP'))}
            ${assets.installed ? `<fieldset class="ftth-fieldset"><legend>Gets its signal from</legend><div data-role="feed"></div></fieldset>` : ''}
        `, item ? 'Save ODP' : 'Add ODP'));
        toggleNewArea();
        if (assets.installed) startFeed(item);
    }

    /* -------------------------------------------------------------- where an ODP gets its signal from */
    // view.feed: { now: as saved, source: 'odc:5'|'', port, pick: ''|'drop'|'new'|cable id, coreId, options }
    async function startFeed(item) {
        const my = token;
        const f = view.feed = { now: { source: '', port: null, core: null }, source: '', port: null, pick: '', coreId: null, number: 1, count: 12, name: '', options: null };
        if (item) {
            const r = await api('GET', `/api/ftth/odps/${enc(item.id)}/feed`);
            if (my !== token) return;
            if (!r.ok) { panel.querySelector('[data-role="feed"]').innerHTML = `<div class="ftth-note is-danger"><span>${esc(r.body?.error || 'Could not be loaded.')}</span></div>`; view.feed = null; return; }
            const s = r.body.feed;
            f.now = { source: s.odcId ? `odc:${s.odcId}` : s.parentOdpId ? `odp:${s.parentOdpId}` : '', port: s.port, core: s.core };
            Object.assign(f, { source: f.now.source, port: s.port, pick: s.core?.cableId ?? '', coreId: s.core?.id ?? null });
        }
        drawFeed();
        loadFeed();
    }

    async function loadFeed() {
        const f = view?.feed;
        if (!f?.source) { if (f) { f.options = null; drawFeed(); } return; }
        const my = token, seq = ++portSeq, at = formCoords();
        const r = await api('GET', `/api/ftth/feed-options?source=${f.source}${view.item ? `&odp=${view.item.id}` : ''}${at ? `&lat=${at.lat}&lng=${at.lng}` : ''}`);
        if (my !== token || seq !== portSeq) return;
        f.options = r.ok ? r.body : { error: r.body?.error || 'The ports could not be loaded.' };
        // What does not exist for this source is not chosen any more.
        if (r.ok && typeof f.pick === 'number' && !r.body.cables.some(c => c.id === f.pick) && f.pick !== f.now.core?.cableId) { f.pick = ''; f.coreId = null; }
        drawFeed();
    }

    function drawFeed() {
        const f = view.feed, box = panel.querySelector('[data-role="feed"]');
        if (!box) return;
        const had = box.contains(document.activeElement) ? document.activeElement : null;
        const { assets, odps } = ctx.data(null);
        const opt = (v, l, off) => `<option value="${esc(v)}"${String(v) === String(f.source) ? ' selected' : ''}${off ? ' disabled' : ''}>${esc(l)}</option>`;
        const ports = f.options?.ports, free = freeFeedPorts(ports, view.item?.id);
        if (f.port && ports && !free.includes(f.port)) f.port = null;
        const src = f.source && ref(f.source);
        const both = src && formCoords() && spotOf(src.kind, src.id);
        // The cable of now stays in the list, also when it is not near.
        const cables = [...f.options?.cables ?? []];
        const own = f.now.core;
        if (own && !cables.some(c => c.id === own.cableId)) cables.unshift({ id: own.cableId, name: own.cable, coreCount: own.coreCount, cores: [own], far: true });
        const chosen = cables.find(c => c.id === f.pick);
        const usable = (k) => k.free || k.id === own?.id;
        const row = (v, title, sub, off) => `<label><input type="radio" name="feedCable" value="${v}" ${String(f.pick) === String(v) ? 'checked' : ''} ${off ? 'disabled' : ''}><span>${esc(title)}<small>${esc(sub)}</small></span></label>`;
        box.innerHTML = `
            <div class="form-grid">
                ${field('source', 'ODC or ODP', `<select class="input-field" name="source" id="f-source"><option value="">Not written down</option>
                    <optgroup label="ODC">${assets.odcs.map(d => opt(`odc:${d.id}`, `${d.code} — ${d.capacityPorts ? `${d.stats.outputsFree} of ${d.capacityPorts} ports free` : 'number of ports not recorded'}`, d.capacityPorts && d.stats.outputsFree === 0 && f.now.source !== `odc:${d.id}`)).join('')}</optgroup>
                    <optgroup label="Behind another ODP">${odps.filter(x => x.id !== view.item?.id).map(x => opt(`odp:${x.id}`, `${x.name}${x.areaName ? ` — ${x.areaName}` : ''}`)).join('')}</optgroup></select>`, { span2: true, hint: 'Choose an ODP only when the fibre goes through its splitter. When a cable just passes that ODP, choose the ODC and the cable.' })}
                ${!f.source ? '' : f.options?.error ? `<div class="span-2 ftth-note is-danger"><span>${esc(f.options.error)}</span></div>` : !ports ? '<div class="span-2 ftth-empty-list">Loading ports and cables…</div>' : `
                ${field('feedPort', 'Splitter port', `<select class="input-field" name="feedPort" id="f-feedPort"><option value="">Not known</option>${free.map(p => `<option value="${p}"${p === f.port ? ' selected' : ''}>Port ${p}</option>`).join('')}</select>`, { span2: true, hint: ports.size ? `${free.length} of ${ports.size} free.` : 'The number of ports of this box is not recorded.' })}
                <div class="input-group span-2" data-field="core"><span class="input-label">Cable</span>
                    <div class="cable-pick">
                        ${row('', 'Not written down', 'You can add it later.')}
                        ${cables.map(c => row(c.id, c.name, [c.coreCount ? `${c.coreCount} core${c.coreCount === 1 ? '' : 's'}, ${c.cores.filter(usable).length} free` : 'number of cores not recorded', c.far ? null : `${c.distanceM} m from this ODP`, c.reaches ? 'passes the source too' : null].filter(Boolean).join(' · '), !c.cores?.some(usable))).join('')}
                        ${row('drop', 'New drop core (one core)', both ? 'You choose its route after saving.' : 'Set the location of both boxes first.', !both)}
                        ${row('new', 'New cable with several cores', both ? 'You choose its route after saving.' : 'Set the location of both boxes first.', !both)}
                    </div>
                    ${!f.options.hasLocation ? '<span class="field-hint">Set the location to see the cables that pass here.</span>' : !cables.length ? '<span class="field-hint">No cable passes within 30 m.</span>' : ''}
                    <span class="field-error" data-error-for="core" hidden></span></div>
                ${f.pick === 'new' ? `${field('newCount', 'Cores', `<input class="input-field" type="number" id="f-newCount" min="2" max="1000" value="${f.count}">`)}${field('newName', 'Name (optional)', `<input class="input-field" id="f-newName" maxlength="128" value="${esc(f.name)}">`)}` : ''}
                ${f.pick === 'new' || (chosen && chosen.coreCount > 1) ? `<div class="input-group span-2"><span class="input-label">Colour of the core this ODP uses</span><div class="core-pick" data-role="core-pick">${(f.pick === 'new'
                    ? Array.from({ length: Math.max(0, Math.min(1000, f.count)) }, (_, i) => ({ id: i + 1, number: i + 1, color: Object.keys(CORE_COLORS)[i % 12], tube: f.count > 12 ? tubeOf(i + 1) : null, free: true })) : chosen.cores)
                    .map(k => `<button type="button" data-feed-core="${k.id}" class="${(f.pick === 'new' ? f.number : f.coreId) === k.id ? 'is-chosen' : ''}" ${usable(k) ? '' : 'disabled'} title="${esc(coreLabel(k))}${usable(k) ? '' : ', in use'}">${coreDot(k.color)}${k.tube ? `${k.tube}/` : ''}${k.number}</button>`).join('')}</div>
                    <span class="field-hint">${chosen?.coreCount > 12 || (f.pick === 'new' && f.count > 12) ? 'Tube / core number.' : ''}</span></div>` : ''}`}
            </div>`;
        // The keyboard stays where it was.
        const again = had && (had.id ? `#${had.id}` : had.name === 'feedCable' ? `[name="feedCable"][value="${had.value}"]` : had.dataset.feedCore ? `[data-feed-core="${had.dataset.feedCore}"]` : null);
        if (again) box.querySelector(again)?.focus();
    }

    function pickCable(value) {
        const f = view.feed;
        f.pick = ['', 'drop', 'new'].includes(value) ? value : Number(value);
        const c = f.options.cables.find(x => x.id === f.pick);
        const own = f.now.core;
        f.coreId = own && own.cableId === f.pick ? own.id : c?.coreCount === 1 ? c.cores[0].id : null;
        drawFeed();
    }

    /** What is wrong with the choice, before anything is saved: [field, text] or null. */
    function feedProblem() {
        const f = view.feed;
        if (!f?.source) return null;
        if (!f.options || f.options.error) return ['source', f.options?.error || 'Wait until the ports are loaded.'];
        if (typeof f.pick === 'number' && !f.coreId) return ['core', 'Choose the colour of the core.'];
        if (['drop', 'new'].includes(f.pick) && !formCoords()) return ['core', 'Set the location of the ODP first.'];
        if (f.pick === 'new' && !(Number.isInteger(f.count) && f.count >= 2 && f.count <= 1000 && f.number <= f.count)) return ['core', 'A cable has 2 to 1000 cores. Choose one of them for this ODP.'];
        return null;
    }

    /** Saves source, port and core of an ODP. Resolves false when refused (shown). */
    async function saveFeed(odp) {
        const f = view.feed;
        if (!f) return { ok: true };
        const source = f.source || null, moved = f.source !== f.now.source, fresh = ['drop', 'new'].includes(f.pick);
        const coreId = !source ? null : fresh ? (moved ? null : undefined) : f.coreId;
        const port = source ? f.port : null;
        let leftover = null;
        if (moved || port !== f.now.port || (coreId !== undefined && coreId !== (f.now.core?.id ?? null))) {
            const r = await send('PUT', `/api/ftth/odps/${odp.id}/feed`, { source, port, ...(coreId === undefined ? {} : { coreId }) });
            if (!r) return { ok: false };
            leftover = r.leftover;
        }
        const old = f.now.core;
        if (fresh && !leftover && old?.coreCount === 1) leftover = { id: old.cableId, name: old.cable, ifDrawn: true };
        return { ok: true, leftover, cable: fresh && source ? { from: source, to: `odp:${odp.id}`, ...(f.pick === 'drop' ? { coreCount: 1 } : { coreCount: f.count, coreNumber: f.number, ...(f.name.trim() ? { name: f.name.trim() } : {}) }) } : null };
    }

    async function offerDelete(cable) {
        if (!await confirmDialog({ title: 'Delete the old drop core too?', message: `<strong>${esc(cable.name)}</strong> is not used any more.`, confirmLabel: 'Delete it', cancelLabel: 'Keep it', tone: 'warning' })) return;
        const r = await api('DELETE', `/api/ftth/cables/${cable.id}`);
        if (!r.ok) note('Not deleted', r);
    }

    function toggleNewArea() {
        const box = panel.querySelector('[data-field="newArea"]');
        const fresh = panel.querySelector('#f-areaId')?.value === 'new';
        if (box) box.hidden = !fresh;
        const pop = panel.querySelector('[data-field="newPop"]');
        if (pop) pop.hidden = !fresh;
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

    const FIELD_ALIASES = { installation_status: 'installationStatus', service_status: 'serviceStatus', popAreaId: 'newPop' };

    /** Sends a change of the open form. Returns the answer, or null when refused (shown in the form). */
    async function send(method, url, body) {
        busy = true;
        const btn = panel.querySelector('[data-role="submit"]');
        btn.disabled = true;
        btn.classList.add('is-loading');
        const r = await api(method, url, body);
        busy = false;
        if (btn.isConnected) { btn.disabled = false; btn.classList.remove('is-loading'); }
        if (r.ok) return r.body ?? {};
        const named = r.body?.details?.field;
        const at = named && [FIELD_ALIASES[named] ?? named, ...(named === 'port' ? ['feedPort'] : [])].find(n => panel.querySelector(`[data-error-for="${CSS.escape(n)}"]`));
        if (at && (r.status === 400 || !isConflict(r.body))) fieldError(at, r.body.error);
        else if (isConflict(r.body)) await showConflictNotice(r.body, { onRetry: r.body.retryable ? submit : undefined });
        else formError(r.body?.error || (r.status === 403 ? 'You do not have permission to change this.' : 'The change could not be saved. Nothing was saved.'));
        return null;
    }

    async function submit() {
        if (busy || !view || view.mode !== 'form') return;
        clearErrors();
        const form = panel.querySelector('form.ftth-form');
        const values = Object.fromEntries(new FormData(form).entries());
        const kind = view.kind;
        const item = view.item;
        // Required fields, checked again by the server.
        const required = { otb: ['code', 'name'], odc: ['code', 'name'], odp: ['name'], customer: ['name'], point: ['name', 'latitude'], cable: item ? ['name'] : ['coreCount', 'from', 'to'], core: ['number'] }[kind];
        for (const k of required) if (!String(values[k] ?? '').trim()) return fieldError(k, 'This field is required.');
        if (kind === 'core') return submitCore(values);
        if (kind === 'cable' && !item) {
            const { from, to, ...rest } = formPayload(values, CABLE_FIELDS);
            if (from === to) return fieldError('to', 'A cable goes from one box to another.');
            for (const [side, v] of [['from', from], ['to', to]]) if (!spotOf(ref(v).kind, ref(v).id)) return fieldError(side, 'This box has no location yet. Set it first.');
            const made = await drawCable({ from, to, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null)) });
            if (made) { await ctx.onSaved({ kind: 'cable', id: made.id }); ctx.selectAsset('cable', made.id); }
            return;
        }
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
            const wrong = feedProblem();
            if (wrong) return fieldError(...wrong);
            body = item ? changedOnly(p, item) : p;
            method = item ? 'PATCH' : 'POST';
            if (!item && values.areaId === 'new') {
                if (!values.newArea.trim()) return fieldError('newArea', 'This field is required.');
                const a = await api('POST', '/api/topology/areas', { name: values.newArea.trim(), ...(values.newPop ? { popAreaId: Number(values.newPop) } : {}) });
                if (!a.ok) return fieldError(a.body?.details?.field === 'popAreaId' && ctx.pops().length > 1 ? 'newPop' : 'newArea', a.body?.error || 'The area could not be created.');
                // Kept when the ODP itself is refused and sent again.
                values.areaId = a.body.area.id;
                panel.querySelector('#f-areaId').add(new Option(a.body.area.name, a.body.area.id, true, true));
                toggleNewArea();
            }
            url = item ? `/api/topology/odps/${enc(item.id)}` : `/api/topology/areas/${enc(values.areaId)}/odps`;
        }
        if (kind === 'odp') return submitOdp(method, url, body);
        if (item && !Object.keys(body).length) { toast({ title: 'Nothing changed', tone: 'info' }); return showAfterSave(kind, item.id); }

        const r = await send(method, url, body);
        if (!r) return;
        const saved = r[kind];
        const label = saved.customerCode ?? saved.code ?? saved.name;
        toast({ title: `${capital(nameOf(kind, saved))} ${item ? 'saved' : 'added'}`, message: label, tone: 'success' });
        ctx.map.cancelPick();
        ctx.map.clearCandidates();
        await ctx.onSaved({ kind, id: saved.id });
        // On a new ODP: the way of its drop core comes next.
        if (kind === 'customer' && body.odpId && canDraw(ctx.data(null).assets.customerById.get(saved.id))) return dropRoute(saved.id, saved.name);
        showAfterSave(kind, saved.id);
    }

    // First the ODP itself, then its source, then the way of a new cable.
    async function submitOdp(method, url, body) {
        const fresh = !view.item;
        let odp = view.item;
        if (fresh || Object.keys(body).length) {
            const r = await send(method, url, body);
            if (!r) return;
            odp = { ...view.item, ...body, id: r.odp.id, name: r.odp.name };
            // When the source is refused, the next try changes this ODP.
            view.item = odp;
        }
        const s = await saveFeed(odp);
        if (!s.ok) { if (fresh) await ctx.onSaved({ kind: 'odp', id: odp.id }); return; }
        toast({ title: fresh ? 'ODP added' : 'ODP saved', message: odp.name, tone: 'success' });
        ctx.map.cancelPick();
        await ctx.onSaved({ kind: 'odp', id: odp.id });
        const made = s.cable ? await drawCable(s.cable) : null;
        if (s.cable && !made) toast({ title: 'The ODP is saved, its cable is not', message: 'Open “Edit ODP” to draw the cable.', tone: 'warning' });
        if (s.leftover && (made || !s.leftover.ifDrawn)) await offerDelete(s.leftover);
        if (made || s.leftover) await ctx.onSaved({ kind: 'odp', id: odp.id });
        showAfterSave('odp', odp.id);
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
            ? [kind === 'cable' ? 'The cable and the list of its cores are deleted. Boxes and clients are not changed.' : 'Only this item on the map is deleted. Boxes and clients are not changed.', 'Recorded in the activity log.']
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
        if (my !== token) return;
        if (choose && canDraw(ctx.data(null).assets.customerById.get(c.id))) dropRoute(c.id, c.name);
        else ctx.selectAsset('customer', c.id);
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
            const back = view?.cable ? ['cable', view.cable.id] : view?.item && view.kind !== 'odp' ? [view.kind, view.item.id] : null;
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
        if (act === 'route' && view?.kind === 'cable') { editRoute(view.item); return; }
        if (act === 'drop-route' && view?.item) { dropRoute(view.item.id, view.item.name); return; }
        const core = t.closest('[data-core]');
        if (core && view?.more) { openCore(view.more.cores.find(k => String(k.id) === core.dataset.core), view.item, view.more); return; }
        const color = t.closest('[data-color]');
        if (color) {
            panel.querySelector('#f-color').value = color.dataset.color;
            panel.querySelectorAll('[data-color]').forEach(b => { b.classList.toggle('is-chosen', b === color); b.setAttribute('aria-pressed', b === color); });
            return;
        }
        const feedCore = t.closest('[data-feed-core]');
        if (feedCore && view?.feed) { view.feed[view.feed.pick === 'new' ? 'number' : 'coreId'] = Number(feedCore.dataset.feedCore); drawFeed(); return; }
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
                if (view?.feed) loadFeed();
            });
            return;
        }
        if (act === 'clear-loc') {
            panel.querySelector('#f-latitude').value = '';
            panel.querySelector('#f-longitude').value = '';
            if (view?.feed) loadFeed();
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
        if (e.target.id === 'f-from') togglePort();
        if (view.feed) {
            const f = view.feed, v = e.target.value;
            if (e.target.id === 'f-source') { Object.assign(f, { source: v, port: v === f.now.source ? f.now.port : null, options: null, ...(v === f.now.source ? { pick: f.now.core?.cableId ?? '', coreId: f.now.core?.id ?? null } : { pick: '', coreId: null }) }); drawFeed(); loadFeed(); }
            if (e.target.id === 'f-feedPort') f.port = Number(v) || null;
            if (e.target.name === 'feedCable') pickCable(v);
            if (e.target.id === 'f-newCount') { f.count = Number(v); if (f.number > f.count) f.number = 1; drawFeed(); }
            if (e.target.id === 'f-newName') f.name = v;
            if (['f-latitude', 'f-longitude'].includes(e.target.id)) loadFeed();
        }
        if (e.target.id === 'f-areaId') toggleNewArea();
        if (e.target.id === 'f-onuIndex') updateOnuWarning();
    });

    panel.addEventListener('submit', (e) => { e.preventDefault(); submit(); });

    return {
        showDetail,
        showTrace,
        openOtb, openOdc, openOdp, openCustomer, openPoint, openCable,
        close,
        isOpen: () => !!view,
        isForm: () => view?.mode === 'form',
        current: () => view,
    };
}
