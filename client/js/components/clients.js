// Clients: what the client pages, the map and the jobs share.

import { api } from '../utils/api.js';
import { store } from '../core/store.js';
import { isSuperAdmin } from '../utils/roles.js';
import { esc, icon, openDialog, toast, fmtRelative, RX_WEAK_DBM, RX_WARN_DBM } from '../utils/ui.js';
import { INSTALLATION_STATUS, SERVICE_STATUS } from './ftth/ftthAssetModel.js';
import { createLocationPicker } from './locationPicker.js';
import { money, planSpeed } from './servicePlans.js';

/** "ODP Mawar", but not "ODP ODP-01". */
export const odpLabel = (name) => /^odp\b/i.test(name) ? name : `ODP ${name}`;
export const clientHref = (id) => `#/client?id=${id}`;
export const loadClients = () => api('/api/customers');

/** Map: key -> rows, in the order they come. */
export function groupBy(rows, key) {
    const out = new Map();
    for (const r of rows) { const k = key(r); if (!out.has(k)) out.set(k, []); out.get(k).push(r); }
    return out;
}

/** Today as YYYY-MM-DD, `add` days later. */
export function day(add = 0) {
    const d = new Date(Date.now() + add * 86400e3);
    return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
export const fmtDay = (v) => v ? new Date(`${v}T00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—';

const DEVICE = {
    online: ['success', 'Online'], weak: ['warning', 'Weak signal'], los: ['los', 'LOS (no light)'], offline: ['danger', 'Offline'],
    power: ['warning', 'Power off'], unknown: ['neutral', 'Not known'], none: ['neutral', 'No device']
};
export const DEVICE_STATES = Object.fromEntries(Object.entries(DEVICE).map(([k, v]) => [k, v[1]]));

const chip = (tone, label) => `<span class="badge badge-${tone} badge-sm"><span class="dot"></span>${esc(label)}</span>`;
export const deviceBadge = (device) => chip(...(DEVICE[device?.state] ?? DEVICE.unknown));
export const serviceBadge = (status) => chip(SERVICE_STATUS[status]?.tone ?? 'neutral', SERVICE_STATUS[status]?.label ?? status);
export function rxText(dbm) {
    if (dbm == null) return '<span class="text-tertiary">—</span>';
    const tone = dbm < RX_WEAK_DBM ? 'text-danger' : dbm < RX_WARN_DBM ? 'text-warning' : '';
    return `<span class="${tone}">${dbm.toFixed(2)} dBm</span>`;
}
export const deviceSince = (device) => device?.since ? `since ${fmtRelative(device.since)}` : '';

/** 'late' | 'soon' (7 days) | 'ok' | null, for clients that pay. */
export function dueState(c) {
    if (!c.dueOn || c.serviceStatus === 'terminated') return null;
    return c.dueOn < day() ? 'late' : c.dueOn <= day(7) ? 'soon' : 'ok';
}
export function dueHtml(c) {
    const s = dueState(c);
    if (!c.dueOn) return '<span class="text-tertiary">—</span>';
    return `<span class="${s === 'late' ? 'text-danger' : s === 'soon' ? 'text-warning' : ''}">${esc(fmtDay(c.dueOn))}</span>${s === 'late' ? '<div class="text-xs text-danger">Overdue</div>' : ''}`;
}
/** A telephone link, and WhatsApp for the same number. */
export function phoneHtml(phone) {
    if (!phone) return '<span class="text-tertiary">—</span>';
    const digits = phone.replace(/\D/g, '');
    const wa = digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
    return `<a href="tel:${esc(phone.replace(/[^\d+]/g, ''))}">${esc(phone)}</a>${digits.length > 8 ? ` · <a href="https://wa.me/${wa}" target="_blank" rel="noopener noreferrer">WhatsApp</a>` : ''}`;
}
export const directionsHref = (lat, lng) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;

/* ------------------------------------------------------------------ form */
const option = (value, label, on, off = false) => `<option value="${esc(value)}" ${on ? 'selected' : ''} ${off ? 'disabled' : ''}>${esc(label)}</option>`;
const statusOptions = (map, value) => Object.entries(map).map(([k, m]) => option(k, m.label, k === value)).join('');

/** Add (id = null) or change a client. Resolves with the id of the saved client, or null. */
export async function openClientForm(id = null, { canBill = false } = {}) {
    let c, choices, plans, currency;
    try {
        [c, choices, { plans, currency }] = await Promise.all([
            id ? api(`/api/ftth/customers/${id}`).then(r => r.customer) : {},
            api('/api/customers/options'), canBill ? api('/api/billing/plans') : { plans: [] }
        ]);
    } catch (err) { toast({ title: 'Could not open the form', message: err.message, tone: 'danger' }); return null; }
    if (!choices.networks.length) { toast({ title: 'No network yet', message: 'A client belongs to an OLT. There is no OLT in your POP areas.', tone: 'warning' }); return null; }

    return new Promise((resolve) => {
        const field = (name, label, control, cls = '') => `<div class="input-group ${cls}"><label for="cf-${name}">${label}</label>${control}<span class="field-error" data-error="${name}" hidden></span></div>`;
        const input = (name, label, { type = 'text', max = 128, cls = '', ph = '' } = {}) => field(name, label, `<input class="input-field" id="cf-${name}" data-f="${name}" type="${type}" maxlength="${max}" placeholder="${esc(ph)}" value="${esc(c[name] ?? '')}" autocomplete="off">`, cls);
        const select = (name, label, options, cls = '') => field(name, label, `<select class="input-field" id="cf-${name}" data-f="${name}">${options}</select>`, cls);
        const part = (title, html) => `<fieldset class="form-part"><legend>${title}</legend><div class="form-grid">${html}</div></fieldset>`;
        const oneNetwork = choices.networks.length === 1;
        const dlg = openDialog({
            title: id ? `Change ${esc(c.name)}` : 'New client', width: 720,
            body: `<form id="client-form" novalidate>
                <div class="form-error" role="alert"></div>
                ${part('Person', `
                    ${input('name', 'Name')}
                    ${input('customerCode', 'Client number', { max: 64, ph: id ? '' : 'Empty = next number' })}
                    ${input('phone', 'Phone', { type: 'tel', max: 32 })}
                    ${input('phone2', 'Second phone', { type: 'tel', max: 32 })}
                    ${input('email', 'E-mail', { type: 'email', cls: 'span-2' })}
                    ${field('address', 'Address', `<textarea class="input-field" id="cf-address" data-f="address" rows="2" maxlength="500">${esc(c.address ?? '')}</textarea>`, 'span-2')}`)}
                ${canBill ? part('Plan and payment', `
                    ${select('servicePlanId', 'Plan', option('', 'No plan', !c.servicePlanId) + plans.filter(p => p.active || p.id === c.servicePlanId).map(p => option(p.id, [p.name, planSpeed(p), money(p.price, currency)].filter(Boolean).join(' · '), p.id === c.servicePlanId)).join(''))}
                    ${input('dueOn', 'Next payment', { type: 'date' })}
                    ${field('billingNotes', 'Payment notes', `<textarea class="input-field" id="cf-billingNotes" data-f="billingNotes" rows="2" maxlength="1000">${esc(c.billingNotes ?? '')}</textarea>`, 'span-2')}`) : ''}
                ${part('Service', `
                    ${select('serviceStatus', 'Service', statusOptions(SERVICE_STATUS, c.serviceStatus ?? 'not_started'))}
                    ${select('installationStatus', 'Installation', statusOptions(INSTALLATION_STATUS, c.installationStatus ?? 'survey'))}
                    ${input('installedOn', 'Installed on', { type: 'date' })}
                    ${field('technicianNotes', 'Notes for the technician', `<textarea class="input-field" id="cf-technicianNotes" data-f="technicianNotes" rows="2" maxlength="4000">${esc(c.technicianNotes ?? '')}</textarea>`, 'span-2')}`)}
                ${part('Connection', `
                    <div class="span-2" ${oneNetwork ? 'hidden' : ''}>${select('oltId', 'Network (OLT)', choices.networks.map(n => option(n.id, n.name, n.id === c.oltId)).join(''))}</div>
                    ${field('odpId', 'ODP', '<div class="flex-row gap-2"><select class="input-field grow" id="cf-odpId" data-f="odpId"></select><button type="button" class="btn" data-role="odp-map">Map…</button></div>')}
                    ${select('odpPort', 'ODP port', '')}
                    ${select('onuIndex', 'Device', '', 'span-2')}`)}
                ${isSuperAdmin(store.currentUser) ? part('PPPoE login', `
                    ${input('pppoeLogin', 'Username', { max: 64 })}
                    ${field('pppoePassword', 'Password', `<input class="input-field" id="cf-pppoePassword" data-f="pppoePassword" type="password" maxlength="64" placeholder="${c.pppoePasswordSet ? 'Saved. Empty = keep it' : ''}" autocomplete="new-password">`)}
                    <span class="field-hint span-2">Given to a ZTE ONU when it is registered from an installation job. This does not change an ONU that is registered already.</span>`) : ''}
                <fieldset class="form-part"><legend>Place on the map</legend><div data-role="picker"></div><span class="field-error" data-error="latitude" hidden></span></fieldset>
            </form>`,
            footer: '<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">Save</button>',
            onClose: (saved) => { picker.destroy(); resolve(saved || null); }
        });
        const f = (name) => dlg.body.querySelector(`[data-f="${name}"]`);
        const ok = dlg.footer.querySelector('[data-role="ok"]');
        const picker = createLocationPicker({ latitude: c.latitude, longitude: c.longitude });
        dlg.body.querySelector('[data-role="picker"]').appendChild(picker.element);
        if (id) f('oltId').disabled = true;

        function fillPorts(keep = null) {
            const odp = choices.odps.find(o => String(o.id) === f('odpId').value);
            const taken = new Set((odp?.takenPorts ?? []).filter(p => !(odp.id === c.odpId && p === c.odpPort)));
            const ports = odp ? Array.from({ length: odp.splitterPorts ?? 64 }, (_, i) => i + 1).filter(p => !taken.has(p)) : [];
            f('odpPort').innerHTML = option('', odp ? 'Not chosen' : 'Choose an ODP first', !keep) + ports.map(p => option(p, `Port ${p}`, p === keep)).join('');
            f('odpPort').disabled = !odp;
        }
        function fillNetwork() {
            const olt = f('oltId').value;
            const full = (o) => o.splitterPorts != null && o.usedPorts >= o.splitterPorts && o.id !== c.odpId;
            // ODPs of this OLT and those without one yet, then those of the other OLTs.
            const mine = (o) => !o.oltIds.length || o.oltIds.includes(olt);
            const netName = (id) => choices.networks.find(n => n.id === id)?.name ?? 'other network';
            const areas = groupBy([...choices.odps].sort((a, b) => mine(b) - mine(a)), o => (mine(o) ? o.area : `${o.area} — ${netName(o.oltIds[0])}`));
            f('odpId').innerHTML = option('', 'Not chosen', !c.odpId) + [...areas].map(([area, list]) => `<optgroup label="${esc(area)}">${list.map(o => option(o.id, `${o.name} — ${o.usedPorts}/${o.splitterPorts ?? '?'}${full(o) ? ' (full)' : ''}`, o.id === c.odpId, full(o))).join('')}</optgroup>`).join('');
            f('onuIndex').innerHTML = option('', 'No device yet', !c.onuIndex) + (c.onuIndex ? option(c.onuIndex, `${c.onuSerialSnapshot ?? c.onuIndex} (this client's device)`, true) : '')
                + choices.devices.filter(d => d.oltId === olt).map(d => option(d.index, [d.name, d.serial].filter(Boolean).join(' · ') || d.index, false)).join('');
            fillPorts(c.odpPort ?? null);
        }
        f('oltId').onchange = fillNetwork;
        f('odpId').onchange = () => fillPorts();
        fillNetwork();
        dlg.body.querySelector('[data-role="odp-map"]').onclick = async () => {
            const { openOdpPicker } = await import('./odpPicker.js');
            const now = Number(f('odpId').value) || null;
            const r = await openOdpPicker({ client: { name: f('name').value.trim(), ...picker.getValue(), odpId: now, odpPort: Number(f('odpPort').value) || null }, odps: choices.odps.map(o => (o.id === c.odpId ? { ...o, takenPorts: o.takenPorts.filter(p => p !== c.odpPort) } : o)) });
            if (!r) return;
            f('odpId').value = r.odpId;
            fillPorts();
            f('odpPort').value = r.odpPort ?? '';
        };

        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close(null);
        dlg.body.querySelector('form').onsubmit = (e) => { e.preventDefault(); ok.click(); };
        ok.onclick = async () => {
            dlg.body.querySelectorAll('[data-error]').forEach(e => { e.hidden = true; });
            dlg.body.querySelector('.form-error').textContent = '';
            const now = { ...Object.fromEntries([...dlg.body.querySelectorAll('[data-f]')].map(e => [e.dataset.f, e.value.trim() || null])), ...picker.getValue() };
            delete now.oltId;
            for (const k of ['servicePlanId', 'odpId', 'odpPort']) if (now[k]) now[k] = Number(now[k]);
            const changed = Object.fromEntries(Object.entries(now).filter(([k, v]) => id ? String(v ?? '') !== String(c[k] ?? '') : v !== null));
            if ('latitude' in changed || 'longitude' in changed) Object.assign(changed, picker.getValue());
            if (id && !Object.keys(changed).length) return dlg.close(id);
            ok.disabled = true;
            try {
                const r = await api(id ? `/api/ftth/customers/${id}` : `/api/ftth/olts/${encodeURIComponent(f('oltId').value)}/customers`, { method: id ? 'PATCH' : 'POST', body: changed });
                toast({ title: id ? 'Client saved' : 'Client added', message: r.customer.name, tone: 'success' });
                dlg.close(r.customer.id);
            } catch (err) {
                ok.disabled = false;
                const spot = dlg.body.querySelector(`[data-error="${CSS.escape(err.body?.details?.field ?? '')}"]`);
                if (spot) { spot.textContent = err.message; spot.hidden = false; spot.scrollIntoView({ block: 'center' }); }
                else { const e = dlg.body.querySelector('.form-error'); e.textContent = err.message; e.scrollIntoView({ block: 'center' }); }
            }
        };
    });
}

/* ------------------------------------------------------------- bulk changes */
/** action: plan | due | status | paid. Resolves true when saved. */
export async function changeClients(clients, action) {
    const n = clients.length;
    const who = n === 1 ? esc(clients[0].name) : `${n} clients`;
    let plans = [], currency;
    if (action === 'plan') {
        try { ({ plans, currency } = await api('/api/billing/plans')); } catch (err) { toast({ title: 'Could not load the plans', message: err.message, tone: 'danger' }); return false; }
    }
    const same = (get) => clients.every(c => get(c) === get(clients[0])) ? get(clients[0]) : undefined;
    const now = same(c => c.plan?.id ?? 0);
    const parts = {
        plan: ['Plan', 'A plan the client already has is replaced.', () => `<select class="input-field w-fill" data-f="v" aria-label="Plan">${now === undefined ? '<option value="">Choose a plan…</option>' : ''}${option('none', 'No plan', now === 0)}${plans.filter(p => p.active || p.id === now).map(p => option(p.id, [p.name, planSpeed(p), money(p.price, currency)].filter(Boolean).join(' · '), p.id === now)).join('')}</select>`],
        due: ['Next payment', 'The day the client has to pay next.', () => `<input type="date" class="input-field w-fill" data-f="v" aria-label="Next payment" value="${esc(same(c => c.dueOn) ?? '')}">`],
        status: ['Service status', '', () => `<select class="input-field w-fill" data-f="v" aria-label="Service status">${statusOptions(SERVICE_STATUS, same(c => c.serviceStatus))}</select>`],
        paid: ['Payment received', 'The next payment moves one month ahead, and today is saved as the last payment.', () => clients.length === 1 ? `<p>Next payment now: <strong>${esc(fmtDay(clients[0].dueOn))}</strong></p>` : '']
    };
    const [title, hint, control] = parts[action];
    return new Promise((resolve) => {
        const dlg = openDialog({
            title: `${title}: ${who}`, description: hint, iconName: action === 'due' ? 'calendar' : action === 'paid' ? 'checkCircle' : 'tag',
            body: `${control()}<div class="form-error mt-2" role="alert"></div>`,
            footer: `<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">${action === 'paid' ? 'Mark as paid' : 'Save'}</button>`,
            onClose: (r) => resolve(r === true)
        });
        const ok = dlg.footer.querySelector('[data-role="ok"]'), error = dlg.body.querySelector('.form-error');
        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close();
        ok.onclick = async () => {
            const v = dlg.body.querySelector('[data-f="v"]')?.value;
            if (action === 'plan' && !v) { error.textContent = 'Choose a plan.'; return; }
            const value = action === 'plan' ? Number(v) || null : v || null;
            ok.disabled = true;
            try {
                const r = await api('/api/customers/bulk', { method: 'POST', body: { ids: clients.map(c => c.id), action, value } });
                toast({ title: 'Saved', message: `${r.updated} client${r.updated === 1 ? '' : 's'}`, tone: 'success' });
                dlg.close(true);
            } catch (err) { error.textContent = err.message; ok.disabled = false; }
        };
    });
}

/* ------------------------------------------------------------------ picker */
/** A search field to choose one client. Returns { value() }. */
export function mountClientPicker(el, { clients, value = null, locked = false }) {
    let chosen = clients.find(c => c.id === value) ?? null;
    let q = '';
    function draw() {
        if (chosen) {
            el.innerHTML = `<div class="pick-chosen"><span class="grow"><strong>${esc(chosen.name)}</strong><span class="text-xs text-muted"> ${esc(chosen.code)}${chosen.address ? ` · ${esc(chosen.address)}` : ''}</span></span>${deviceBadge(chosen.device)}${locked ? '' : `<button type="button" class="icon-btn" data-act="other" aria-label="Choose another client">${icon('x')}</button>`}</div>`;
            return;
        }
        el.innerHTML = `<input class="input-field w-fill" placeholder="Search name, number, phone, address, ODP…" aria-label="Search client"><div class="pick-list"></div>`;
        const input = el.querySelector('input');
        input.value = q;
        input.oninput = () => { q = input.value; list(); };
        list();
    }
    function list() {
        const words = q.toLowerCase().split(/\s+/).filter(Boolean);
        const hits = clients.filter(c => { const t = clientText(c); return words.every(w => t.includes(w)); }).slice(0, 8);
        el.querySelector('.pick-list').innerHTML = hits.map(c => `<button type="button" class="pick-item" data-id="${c.id}"><span class="grow"><strong>${esc(c.name)}</strong><span class="text-xs text-muted"> ${esc([c.code, c.odp && odpLabel(c.odp), c.address].filter(Boolean).join(' · '))}</span></span>${deviceBadge(c.device)}</button>`).join('')
            || `<div class="text-sm text-muted p-2">${clients.length ? 'No client matches.' : 'There are no clients yet.'}</div>`;
    }
    el.addEventListener('click', (e) => {
        const item = e.target.closest('[data-id]');
        if (item) { chosen = clients.find(c => String(c.id) === item.dataset.id); draw(); }
        else if (e.target.closest('[data-act="other"]')) { chosen = null; q = ''; draw(); el.querySelector('input').focus(); }
    });
    draw();
    return { value: () => chosen };
}
export const clientText = (c) => [c.name, c.code, c.phone, c.phone2, c.email, c.address, c.odp, c.area, c.plan?.name, c.pppoeUsername, c.network?.onuIndex, c.network?.pon].filter(Boolean).join(' ').toLowerCase();
