// Customer isolation ("isolir") from the ONU list's Lock / Unlock button.
//
// METHOD: the subscriber's PPPoE secret on the MikroTik router linked to this
// ONU is disabled (and its live session removed); re-activation enables it
// again. These are the existing, hardware-proven router actions
// (disable-pppoe / kick-pppoe / enable-pppoe): admin-only on the server and
// written to the activity log with their full payload, including the reason,
// note and ONU identity sent along here.
//
// Nothing is changed on the OLT: the ONU's PPPoE/WAN/VLAN/T-CONT/GEM/profile
// configuration stays exactly as it is, so the action is fully reversible.
// OLT-side isolation is NOT offered: there is no backend function for it and
// no ZTE C300 V2.1.0 command has been verified for it.
//
// STATE comes from the router's actual secret, never from the ONU being
// offline/LOS:
//   active    secret enabled          isolated  secret disabled
//   pending   operation in progress   failed    not verified after the operation
//   unknown   no linked account, router not loaded/connected, or no access

import { store } from '../core/store.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { icon, esc, toast, openDialog, onuStatusBadge } from '../utils/ui.js';
import { onuIdentity } from './onuActions.js';

export const ISO_META = {
    active:   { label: 'Active',   tone: 'success', tip: 'Isolate ONU' },
    isolated: { label: 'Isolated', tone: 'danger',  tip: 'Re-activate ONU' },
    pending:  { label: 'Pending',  tone: 'info',    tip: 'Operation in progress…' },
    failed:   { label: 'Failed',   tone: 'warning', tip: 'Last operation could not be verified' },
    unknown:  { label: 'Unknown',  tone: 'neutral', tip: 'Isolation status unknown' }
};

export const ISOLATION_REASONS = [
    ['payment', 'Payment overdue'],
    ['customer', 'Customer request'],
    ['technical', 'Fault or technical investigation'],
    ['other', 'Other reason']
];

const VERIFY_TIMEOUT_MS = 15000;

const pending = new Map();     // key -> 'isolate' | 'activate'
const failed = new Map();      // key -> { op, message, at }
const keyOf = (oltId, idx) => `${oltId}|${idx}`;

const routerOf = (id) => (store.routers || []).find(r => r.id === id) ?? null;
const accountOf = (onu) => (store.pppoeList?.[onu?.pppoeRouterId] || []).find(a => a.name === onu?.pppoeUsername) ?? null;
const sessionOf = (onu, account) => account ? (store.pppActive?.[onu.pppoeRouterId] || []).find(a => a.name === account.name) ?? null : null;

// Current isolation state of one ONU, with the reason when it is unknown.
export function isolationState(oltId, onu) {
    if (!onu) return { state: 'unknown', why: 'ONU not found.' };
    const k = keyOf(oltId, onu.index);
    if (pending.has(k)) return { state: 'pending', why: pending.get(k) === 'isolate' ? 'Isolating…' : 'Re-activating…' };

    const admin = hasAdminPrivileges(store.currentUser);
    if (!onu.pppoeRouterId || !onu.pppoeUsername) {
        return { state: 'unknown', noLink: true, why: 'No PPPoE account is linked to this ONU, so it cannot be isolated here.' };
    }
    if (!admin) return { state: 'unknown', why: 'Isolation status is read from the router, which only administrators can access.' };

    const router = routerOf(onu.pppoeRouterId);
    const list = store.pppoeList?.[onu.pppoeRouterId];
    if (!list) return { state: 'unknown', router, why: router?.status === 'connected' ? 'Loading the PPPoE accounts from the router…' : `Router ${router?.name ?? onu.pppoeRouterId} is not connected.` };
    const account = accountOf(onu);
    if (!account) return { state: 'unknown', router, why: `PPPoE account "${onu.pppoeUsername}" was not found on router ${router?.name ?? onu.pppoeRouterId}.` };

    const isolated = account.disabled === 'true';
    const f = failed.get(k);
    if (f) return { state: 'failed', router, account, isolated, why: f.message };
    return { state: isolated ? 'isolated' : 'active', router, account, isolated, session: sessionOf(onu, account) };
}

// Admins: make sure the PPPoE accounts / sessions of every router linked to
// these ONUs are loaded (router reads, once per router per minute).
const requested = new Map();
export function ensureIsolationData(onus) {
    if (!hasAdminPrivileges(store.currentUser)) return;
    const ids = new Set((onus || []).map(o => o.pppoeRouterId).filter(Boolean));
    const now = Date.now();
    for (const id of ids) {
        if (now - (requested.get(id) ?? 0) < 60000) continue;
        if (routerOf(id)?.status !== 'connected') continue;
        requested.set(id, now);
        store.getPppoe(id);
        store.getPppActive(id);
    }
}

// The Lock / Unlock button for a row (or the detail page).
export function lockButtonHtml(oltId, onu, { cls = 'icon-btn row-lock' } = {}) {
    const s = isolationState(oltId, onu);
    const admin = hasAdminPrivileges(store.currentUser);
    const isIso = s.state === 'isolated' || (s.state === 'failed' && s.isolated);
    const iconName = s.state === 'pending' ? 'refresh' : isIso ? 'unlock' : 'lock';
    const canAct = admin && (s.state === 'active' || s.state === 'isolated' || (s.state === 'failed' && s.account));
    const tip = s.state === 'pending' ? s.why
        : s.state === 'active' ? (admin ? 'Isolate ONU' : 'Active')
        : s.state === 'isolated' ? (admin ? 'Re-activate ONU (currently isolated)' : 'Isolated')
        : s.state === 'failed' ? `Failed: ${s.why}${canAct ? ' Click to retry.' : ''}`
        : `Isolation status unknown: ${s.why}`;
    return `<button type="button" class="${cls} iso-${s.state}" data-iso="${s.state}" aria-label="${esc(tip)}" data-tip="${esc(tip)}" ${canAct ? '' : 'aria-disabled="true"'} ${s.state === 'pending' ? 'disabled' : ''}>${icon(iconName, { size: 17, cls: s.state === 'pending' ? 'spin' : '' })}</button>`;
}

export function isolationBadge(oltId, onu) {
    const s = isolationState(oltId, onu);
    const m = ISO_META[s.state];
    return `<span class="badge badge-${m.tone} badge-sm" ${s.why ? `data-tip="${esc(s.why)}"` : ''}><span class="dot"></span>${m.label}</span>`;
}

function identityRows(id, onu, s) {
    return `<dl class="kv kv-tight mb-3">
        <dt>ONU</dt><dd><strong>${esc(id.label)}</strong></dd>
        <dt>Interface</dt><dd class="text-mono">${esc(id.ifName)}</dd>
        <dt>Serial</dt><dd class="text-mono">${esc(id.serial ?? '—')}</dd>
        <dt>OLT</dt><dd>${esc(id.olt?.name ?? '—')}</dd>
        <dt>ONU status</dt><dd>${onuStatusBadge(onu.status, { small: true })}</dd>
        <dt>PPPoE account</dt><dd><span class="text-mono">${esc(onu.pppoeUsername)}</span> on ${esc(s.router?.name ?? onu.pppoeRouterId)}</dd>
        <dt>Session</dt><dd>${s.session ? `online${s.session.address ? ` · <span class="text-mono">${esc(s.session.address)}</span>` : ''}` : 'no active session'}</dd>
    </dl>`;
}

function preflight(onu, s, op) {
    const errors = [];
    const warnings = [];
    if (!hasAdminPrivileges(store.currentUser)) errors.push('Only administrators can isolate or re-activate an ONU.');
    if (store.ws?.readyState !== 1) errors.push('Not connected to the server.');
    if (s.router?.status !== 'connected') errors.push(`Router ${s.router?.name ?? onu.pppoeRouterId} is not connected.`);
    if (!s.account) errors.push('The linked PPPoE account was not found on the router.');
    if (op === 'isolate' && s.isolated) errors.push('This account is already disabled on the router.');
    if (op === 'activate' && s.account && !s.isolated) errors.push('This account is already enabled on the router.');
    if (op === 'isolate' && onu.status !== 'online') warnings.push(`The ONU is ${onu.status}. Isolation still applies to the PPPoE account and takes effect when the ONU comes back.`);
    return { errors, warnings };
}

function previewBlock(lines) {
    return `<div class="code-head"><span>${icon('terminal', { size: 14 })}Commands sent to the router (MikroTik API)</span><span class="text-tertiary">${lines.length} line${lines.length === 1 ? '' : 's'}</span></div>
        <pre class="code-block">${lines.map(esc).join('\n')}</pre>
        <p class="text-xs text-tertiary mt-2">Nothing is sent to the OLT. The ONU configuration (PPPoE, WAN, VLAN, T-CONT, GEM ports, profiles) is not changed.</p>`;
}

const listAlert = (tone, title, items) => items.length ? `<div class="alert alert-${tone} mb-3">${icon(tone === 'danger' ? 'xCircle' : 'alert', { size: 18 })}<div class="alert-body"><div class="alert-title">${esc(title)}</div><ul class="alert-list">${items.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div></div>` : '';

// Waits until the router reports the expected state, re-reading it twice.
function verify(onu, wantDisabled) {
    return new Promise((resolve) => {
        const check = () => accountOf(onu)?.disabled === (wantDisabled ? 'true' : 'false') ||
            (!wantDisabled && accountOf(onu) && accountOf(onu).disabled !== 'true');
        if (check()) return resolve(true);
        const timers = [1500, 5000, 10000].map(ms => setTimeout(() => { store.getPppoe(onu.pppoeRouterId); store.getPppActive(onu.pppoeRouterId); }, ms));
        const listener = () => { if (check()) done(true); };
        const timeout = setTimeout(() => done(false), VERIFY_TIMEOUT_MS);
        function done(ok) { clearTimeout(timeout); timers.forEach(clearTimeout); store.unsubscribe(listener); resolve(ok); }
        store.subscribe(listener);
    });
}

function resultDialog(title, tone, text, extra = '') {
    const dlg = openDialog({
        title: esc(title), width: 560,
        body: `<div class="alert alert-${tone}">${icon(tone === 'success' ? 'checkCircle' : tone === 'danger' ? 'xCircle' : 'alert', { size: 18 })}<div class="alert-body"><div class="alert-text">${text}</div></div></div>${extra}`,
        footer: '<button type="button" class="btn" data-role="close">Close</button>'
    });
    dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close();
}

// Last isolation recorded by this tool for the ONU, from the activity log.
async function lastIsolationRecord(onu) {
    try {
        const r = await fetch(`/api/activity-log?targetId=${encodeURIComponent(onu.pppoeRouterId)}&limit=200`, { credentials: 'same-origin' });
        if (!r.ok) return null;
        const { logs = [] } = await r.json();
        return logs.find(l => l.action === 'disable-pppoe' && l.detail?.isolation?.onuIndex === String(onu.index)) ?? null;
    } catch {
        return null;
    }
}

// Changes whenever an isolation starts or ends (for pages that skip needless renders).
export const isolationPendingKey = () => [...pending].join();

function run(oltId, onuIndex, op) {
    const k = keyOf(oltId, onuIndex);
    if (pending.has(k)) { toast({ title: 'Please wait', message: 'An isolation change for this ONU is already running.' }); return null; }
    const id = onuIdentity(oltId, onuIndex);
    const onu = id.onu;
    if (!onu) { toast({ title: 'ONU not found', tone: 'danger' }); return null; }
    return { k, id, onu };
}

export async function isolateOnu(oltId, onuIndex) {
    const ctx = run(oltId, onuIndex, 'isolate');
    if (!ctx) return;
    const { k, id, onu } = ctx;
    const s = isolationState(oltId, onu);
    const pf = preflight(onu, s, 'isolate');
    const lines = [`/ppp/secret/disable  =.id=${s.account?.['.id'] ?? '?'}   (${onu.pppoeUsername})`];
    if (s.session) lines.push(`/ppp/active/remove  =.id=${s.session['.id']}   (drop the live session)`);

    pending.set(k, 'isolate'); store.notify?.();
    const values = await new Promise((resolve) => {
        const dlg = openDialog({
            title: 'Isolate this ONU?',
            description: 'The customer loses internet access until the ONU is re-activated.',
            iconName: 'lock', tone: 'warning', width: 640,
            body: `${identityRows(id, onu, s)}
                ${listAlert('danger', 'Blocked by preflight checks', pf.errors)}
                ${listAlert('warning', 'Warnings', pf.warnings)}
                <div class="form-stack mb-3">
                    <div class="input-group"><label class="field-label" for="iso-reason">Reason</label>
                        <select class="input-field" id="iso-reason">${ISOLATION_REASONS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select></div>
                    <div class="input-group"><label class="field-label" for="iso-note">Note <span class="text-tertiary">(optional)</span></label>
                        <textarea class="input-field" id="iso-note" rows="2" maxlength="300" placeholder="e.g. invoice number, ticket"></textarea></div>
                </div>
                ${previewBlock(lines)}`,
            footer: `<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-danger" data-role="ok" ${pf.errors.length ? 'disabled' : ''}>${icon('lock', { size: 15 })}Isolate ONU</button>`,
            onClose: (r) => resolve(r || null)
        });
        dlg.el.querySelector('[data-role="cancel"]').onclick = () => dlg.close(null);
        dlg.el.querySelector('[data-role="ok"]').onclick = () => {
            const reason = dlg.el.querySelector('#iso-reason').value;
            dlg.close({ reason, reasonLabel: ISOLATION_REASONS.find(r => r[0] === reason)?.[1], note: dlg.el.querySelector('#iso-note').value.trim() });
        };
    });
    if (!values) { pending.delete(k); store.notify?.(); return; }

    const isolation = {
        op: 'isolate', reason: values.reason, reasonLabel: values.reasonLabel, note: values.note || null,
        oltId, oltName: id.olt?.name ?? null, onuIndex: String(onu.index), onuName: id.label, ifName: id.ifName, serial: id.serial
    };
    failed.delete(k);
    store.send('disable-pppoe', { routerId: onu.pppoeRouterId, id: s.account['.id'], isolation });
    if (s.session) store.send('kick-pppoe', { routerId: onu.pppoeRouterId, id: s.session['.id'], isolation });
    toast({ title: 'Isolating…', message: `${id.label}: waiting for the router to confirm.`, timeout: 4000 });

    const ok = await verify(onu, true);
    pending.delete(k);
    if (ok) {
        resultDialog('ONU isolated', 'success', `<strong>${esc(id.label)}</strong> is isolated: the router reports PPPoE account <span class="text-mono">${esc(onu.pppoeUsername)}</span> as disabled${s.session ? ' and the live session was removed' : ''}.`,
            `<dl class="kv kv-tight mt-3"><dt>Reason</dt><dd>${esc(values.reasonLabel)}</dd>${values.note ? `<dt>Note</dt><dd>${esc(values.note)}</dd>` : ''}<dt>Recorded</dt><dd>Activity log (operator, time, reason, note, ONU)</dd></dl>`);
        toast({ title: 'ONU isolated', message: id.label, tone: 'success' });
    } else {
        failed.set(k, { op: 'isolate', message: 'The router did not report the account as disabled within 15 s.', at: Date.now() });
        resultDialog('Isolation not verified', 'danger', `The command was sent, but within 15 s the router did not report <span class="text-mono">${esc(onu.pppoeUsername)}</span> as disabled. The router may have rejected it or be unreachable. Check the account on the PPPoE page before retrying.`);
    }
    store.notify?.();
}

export async function activateOnu(oltId, onuIndex) {
    const ctx = run(oltId, onuIndex, 'activate');
    if (!ctx) return;
    const { k, id, onu } = ctx;
    const s = isolationState(oltId, onu);
    const pf = preflight(onu, s, 'activate');
    pending.set(k, 'activate'); store.notify?.();

    const rec = await lastIsolationRecord(onu);
    const prev = rec ? `<dl class="kv kv-tight mb-3">
            <dt>Isolated</dt><dd>${esc(new Date(rec.created_at).toLocaleString())} by ${esc(rec.actor_username ?? '—')}</dd>
            <dt>Reason</dt><dd>${esc(rec.detail.isolation.reasonLabel ?? rec.detail.isolation.reason ?? '—')}</dd>
            ${rec.detail.isolation.note ? `<dt>Note</dt><dd>${esc(rec.detail.isolation.note)}</dd>` : ''}
        </dl>` : '<p class="text-sm text-muted mb-3">No isolation by this tool is recorded for this ONU. The account may have been disabled on the router directly.</p>';

    const ok1 = await new Promise((resolve) => {
        const dlg = openDialog({
            title: 'Re-activate this ONU?',
            description: 'The customer\'s internet service is enabled again.',
            iconName: 'unlock', width: 640,
            body: `${identityRows(id, onu, s)}<div class="code-head"><span>${icon('history', { size: 14 })}Previous isolation</span></div>${prev}
                ${listAlert('danger', 'Blocked by preflight checks', pf.errors)}
                ${previewBlock([`/ppp/secret/enable  =.id=${s.account?.['.id'] ?? '?'}   (${onu.pppoeUsername})`])}`,
            footer: `<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok" ${pf.errors.length ? 'disabled' : ''}>${icon('unlock', { size: 15 })}Re-activate ONU</button>`,
            onClose: (r) => resolve(r === true)
        });
        dlg.el.querySelector('[data-role="cancel"]').onclick = () => dlg.close(false);
        dlg.el.querySelector('[data-role="ok"]').onclick = () => dlg.close(true);
    });
    if (!ok1) { pending.delete(k); store.notify?.(); return; }

    failed.delete(k);
    store.send('enable-pppoe', { routerId: onu.pppoeRouterId, id: s.account['.id'], isolation: { op: 'activate', oltId, oltName: id.olt?.name ?? null, onuIndex: String(onu.index), onuName: id.label, ifName: id.ifName, serial: id.serial } });
    toast({ title: 'Re-activating…', message: `${id.label}: waiting for the router to confirm.`, timeout: 4000 });

    const ok = await verify(onu, false);
    pending.delete(k);
    if (ok) {
        resultDialog('ONU re-activated', 'success', `<strong>${esc(id.label)}</strong> is active again: the router reports PPPoE account <span class="text-mono">${esc(onu.pppoeUsername)}</span> as enabled. The customer's router reconnects on its own, usually within a minute.`);
        toast({ title: 'ONU re-activated', message: id.label, tone: 'success' });
    } else {
        failed.set(k, { op: 'activate', message: 'The router did not report the account as enabled within 15 s.', at: Date.now() });
        resultDialog('Re-activation not verified', 'danger', `The command was sent, but within 15 s the router did not report <span class="text-mono">${esc(onu.pppoeUsername)}</span> as enabled. Check the account on the PPPoE page before retrying.`);
    }
    store.notify?.();
}

// Entry point for the button: decides by the current verified state.
export function toggleIsolation(oltId, onuIndex) {
    const onu = onuIdentity(oltId, onuIndex).onu;
    const s = isolationState(oltId, onu);
    if (!hasAdminPrivileges(store.currentUser)) return;
    if (s.state === 'active' || (s.state === 'failed' && s.account && !s.isolated)) return isolateOnu(oltId, onuIndex);
    if (s.state === 'isolated' || (s.state === 'failed' && s.isolated)) return activateOnu(oltId, onuIndex);
    if (s.state === 'unknown') toast({ title: 'Isolation not available', message: s.why, tone: 'warning' });
}
