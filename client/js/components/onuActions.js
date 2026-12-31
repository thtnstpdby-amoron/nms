// One implementation of every per-ONU action, shared by the ONU list's row
// menu, the ONU detail page's action bar and the ONU configuration page.
//
// Data sources (nothing here invents values):
//   - live SNMP state:      store.oltDetails[oltId].onus (server cache)
//   - CLI reads / writes:   oltSsh() -> existing olt-* WebSocket actions
//                           (admin-only on the server; writes are always
//                           dry-run previewed, then confirmed, then applied)
//   - RX / status history:  GET /api/topology/olts/:oltId/onus/:onuIndex/history
//                           (read-only, from the metrics the poller stores)
//   - traffic:              GET /api/topology/olts/:oltId/onus/:onuIndex/traffic
//                           (read-only, PPPoE session counters of the linked account)

import { store } from '../core/store.js';
import { oltSsh } from '../utils/oltSsh.js';
import { isSuperAdmin, hasRouterAccess } from '../utils/roles.js';
import { previewHtml, previewBlocked, resultHtml, isApplied } from './changeFlow.js';
import {
    icon, esc, toast, confirmDialog, openDialog, onuStatusBadge, onuStatusMeta, emptyState,
    fmtDateTime, fmtRelative, RX_WEAK_DBM, RX_WARN_DBM
} from '../utils/ui.js';

/* ------------------------------------------------------------ identity */

const IFINDEX_BASE = 285278208;

// Same ifIndex scheme as the backend (zteCli.parseOnuIndex): "<base + slot*256 + pon>.<onuId>".
export function decodeOnuIndex(index) {
    const [a, b] = String(index ?? '').split('.');
    const n = Number(a) - IFINDEX_BASE;
    const onuId = Number(b);
    const slot = Math.floor(n / 256);
    const pon = n % 256;
    if (!Number.isInteger(onuId) || !Number.isInteger(n) || slot < 1 || pon < 1 || onuId < 1) return null;
    return { slot, pon, onuId };
}

export function findOnu(oltId, onuIndex) {
    return store.oltDetails?.[oltId]?.onus?.find(o => String(o.index) === String(onuIndex)) ?? null;
}

// Display identity of an ONU. `label` is what a typed delete confirmation asks for.
export function onuIdentity(oltId, onuIndex) {
    const olt = (store.olts || []).find(o => o.id === oltId) ?? null;
    const onu = findOnu(oltId, onuIndex);
    const loc = decodeOnuIndex(onuIndex);
    const isZte = olt?.vendorProfile === 'zte300';
    return {
        olt, onu, loc, isZte,
        label: onu?.name || onu?.displaySerial || String(onuIndex),
        ifName: isZte && loc ? `gpon-onu_1/${loc.slot}/${loc.pon}:${loc.onuId}` : (onu?.ponLabel ? `PON ${onu.ponLabel} · ONU ${onu.onuId ?? '?'}` : String(onuIndex)),
        serial: onu?.displaySerial ?? onu?.serial ?? null
    };
}

// What the current user may do. CLI actions are admin-only on the server
// (ADMIN_ONLY_ACTIONS); the UI hides them instead of offering a dead button.
export function onuCaps(oltId) {
    const { isZte } = onuIdentity(oltId, '');
    const admin = isSuperAdmin(store.currentUser);
    return { cli: admin && isZte, admin, isZte };
}

const href = {
    detail: (oltId, idx) => `#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(idx)}`,
    config: (oltId, idx) => `#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(idx)}/config`,
    list: (oltId) => `#/olt-details?id=${encodeURIComponent(oltId)}`
};
export const onuHref = href;

/* ------------------------------------------------------- busy guarding */

// One write at a time per ONU, and no duplicate read of the same kind while
// one is in flight: double clicks never send a command twice.
const running = new Set();
function guard(key, label = 'Another operation on this ONU is still running.') {
    if (running.has(key)) { toast({ title: 'Please wait', message: label }); return false; }
    running.add(key);
    return true;
}
const release = (key) => running.delete(key);
export const isOnuBusy = (oltId, onuIndex) => running.has(`${oltId}|${onuIndex}|write`);

const failBox = (title, msg) => `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">${esc(title)}</div><div class="alert-text">${esc(msg)}</div></div></div>`;

function resultDialog(title, html, { width = 620 } = {}) {
    const dlg = openDialog({ title: esc(title), width, body: html, footer: '<button type="button" class="btn" data-role="close">Close</button>' });
    dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close();
    return dlg;
}

/* ------------------------------------------------------------- copy SN */

export async function copyText(text, what = 'Copied') {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
        } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            if (!ok) throw new Error('copy refused');
        }
        toast({ title: what, message: text.length > 60 ? `${text.slice(0, 60)}…` : text, tone: 'success', timeout: 2500 });
    } catch {
        toast({ title: 'Could not copy', message: 'Your browser blocked clipboard access.', tone: 'danger' });
    }
}

// The web page of the ONU, through the server. The tab opens at once (a later one
// would be blocked as a pop-up) and gets no access to this page.
export async function openOnuWeb(oltId, onuIndex) {
    const tab = window.open('', '_blank');
    if (tab) { tab.opener = null; tab.document.write('Connecting to the ONU…'); }
    try {
        const res = await fetch(`/api/topology/olts/${encodeURIComponent(oltId)}/onus/${encodeURIComponent(onuIndex)}/web`, { method: 'POST', credentials: 'same-origin' });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || 'The server refused the request.');
        if (tab) tab.location.replace(body.url); else window.location.href = body.url;
    } catch (err) {
        tab?.close();
        toast({ title: 'Cannot open the ONU web page', message: err.message, tone: 'danger' });
    }
}

export function copySerial(oltId, onuIndex) {
    const { serial } = onuIdentity(oltId, onuIndex);
    if (!serial) { toast({ title: 'No serial number', message: 'The OLT has not reported a serial for this ONU.', tone: 'warning' }); return; }
    copyText(serial, 'Serial number copied');
}

/* ---------------------------------------------------- Get status (CLI) */

export async function getStatusCli(oltId, onuIndex) {
    const id = onuIdentity(oltId, onuIndex);
    if (!id.loc) return;
    const key = `${oltId}|${onuIndex}|status`;
    if (!guard(key, 'A status read for this ONU is already running.')) return;

    const command = `show gpon onu state gpon-olt_1/${id.loc.slot}/${id.loc.pon}`;
    const dlg = openDialog({
        title: 'ONU status from the OLT (CLI)',
        description: `${esc(id.label)} · <span class="text-mono">${esc(id.ifName)}</span>`,
        width: 620,
        body: `<div class="code-head"><span>${icon('terminal', { size: 14 })}Command</span><span class="text-tertiary">read-only</span></div>
               <pre class="code-block">${esc(command)}</pre>
               <div data-role="out" class="mt-3"><div class="loading-inline">${icon('refresh', { size: 14, cls: 'spin' })}Reading from the OLT…</div></div>`,
        footer: '<button type="button" class="btn" data-role="close">Close</button>'
    });
    dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close();
    const out = dlg.el.querySelector('[data-role="out"]');

    const started = new Date();
    const t0 = performance.now();
    try {
        const data = await oltSsh('olt-get-pon-onus', { oltId, slot: id.loc.slot, pon: id.loc.pon }, { timeoutMs: 60000 });
        const ms = Math.round(performance.now() - t0);
        const row = (data.onus || []).find(o => Number(o.onuId) === id.loc.onuId);
        const phaseOk = row && String(row.phase || '').toLowerCase() === 'working';
        out.innerHTML = `
            <div class="alert alert-${row ? (phaseOk ? 'success' : 'warning') : 'warning'}">${icon(row ? (phaseOk ? 'checkCircle' : 'alert') : 'alert', { size: 18 })}
                <div class="alert-body"><div class="alert-title">${row ? 'Read successfully' : 'ONU not listed on this port'}</div>
                <div class="alert-text">Ran ${esc(fmtDateTime(started))} · took ${ms} ms${row ? '' : '. The OLT answered, but this ONU ID was not in the output. It may have been removed.'}</div></div></div>
            ${row ? `<dl class="kv kv-tight mt-3">
                <dt>Admin state</dt><dd>${esc(row.admin ?? '—')}</dd>
                <dt>OMCC state</dt><dd>${esc(row.omcc ?? '—')}</dd>
                <dt>Phase</dt><dd>${esc(row.phase ?? '—')}</dd>
                ${row.channel != null ? `<dt>Channel</dt><dd>${esc(row.channel)}</dd>` : ''}
            </dl>` : ''}
            ${data.raw ? `<div class="code-head mt-3"><span>Raw output</span></div><pre class="code-block">${esc(data.raw)}</pre>` : ''}`;
    } catch (err) {
        out.innerHTML = failBox('Read failed', `${err.message} (after ${Math.round(performance.now() - t0)} ms)`);
    } finally {
        release(key);
    }
}

/* ---------------------------------------------------------- Show config */

// The backend already redacts secrets in `sections` (zteCli.redactSecrets);
// this second pass is only a safety net.
const scrub = (line) => String(line).replace(/(password\s+)\S+/gi, '$1******');

const SECTION_TITLES = { registration: 'PON interface (registration)', onuInterface: 'ONU interface', ponOnuMng: 'ONU management (pon-onu-mng)' };

export async function showConfig(oltId, onuIndex) {
    const id = onuIdentity(oltId, onuIndex);
    const key = `${oltId}|${onuIndex}|config`;
    if (!guard(key, 'The configuration is already being read.')) return;

    const dlg = openDialog({
        title: 'Running configuration',
        description: `${esc(id.label)} · <span class="text-mono">${esc(id.ifName)}</span>`,
        width: 760,
        body: `<div data-role="out"><div class="loading-inline">${icon('refresh', { size: 14, cls: 'spin' })}Reading from the OLT…</div></div>`,
        footer: `<span class="text-xs text-tertiary grow">Passwords are masked by the server.</span>
                 <button type="button" class="btn" data-role="copy" disabled>${icon('copy')}Copy</button>
                 <button type="button" class="btn" data-role="close">Close</button>`
    });
    dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close();
    const out = dlg.el.querySelector('[data-role="out"]');
    const copyBtn = dlg.el.querySelector('[data-role="copy"]');

    try {
        const data = await oltSsh('olt-get-onu-config', { oltId, onuIndex }, { timeoutMs: 90000 });
        if (!data.exists) {
            out.innerHTML = emptyState({ iconName: 'fileText', title: 'No configuration on the OLT', desc: 'The OLT returned no configuration for this ONU.' });
            return;
        }
        const blocks = Object.entries(data.sections || {}).filter(([, lines]) => lines?.length);
        const text = blocks.map(([k, lines]) => `! ${SECTION_TITLES[k] ?? k}\n${lines.map(scrub).join('\n')}`).join('\n!\n');
        out.innerHTML = `
            ${(data.warnings || []).length ? `<div class="alert alert-warning mb-3">${icon('alert', { size: 18 })}<div class="alert-body"><div class="alert-text">${data.warnings.map(esc).join('<br>')}</div></div></div>` : ''}
            <pre class="code-block code-block-tall">${esc(text)}</pre>`;
        copyBtn.disabled = false;
        copyBtn.onclick = () => copyText(text, 'Configuration copied');
    } catch (err) {
        out.innerHTML = failBox('Could not read the configuration', err.message);
    } finally {
        release(key);
    }
}

/* ----------------------------------------------------------------- Edit */

// Quick edit of name and description. The backend compares the WHOLE form
// with the ONU's current config, so the current form is read first and only
// name/description are replaced; anything that would re-provision the ONU is
// refused here (use the Configuration page for structural changes).
export async function editOnu(oltId, onuIndex, { onApplied } = {}) {
    const id = onuIdentity(oltId, onuIndex);
    const key = `${oltId}|${onuIndex}|write`;
    if (!guard(key)) return;

    let base;
    try {
        toast({ title: 'Reading current configuration…', message: id.label, timeout: 2000 });
        const cfg = await oltSsh('olt-get-onu-config', { oltId, onuIndex }, { timeoutMs: 90000 });
        if (!cfg.exists || !cfg.form) throw new Error('The OLT returned no configuration for this ONU.');
        base = cfg.form;
    } catch (err) {
        release(key);
        toast({ title: 'Cannot edit', message: err.message, tone: 'danger' });
        return;
    }

    const values = await new Promise((resolve) => {
        const dlg = openDialog({
            title: 'Edit ONU',
            description: `${esc(id.label)} · <span class="text-mono">${esc(id.ifName)}</span>`,
            width: 520,
            body: `
                <div class="form-stack">
                    <div class="input-group"><label class="field-label" for="qe-name">Name</label>
                        <input class="input-field" id="qe-name" data-f="name" maxlength="64" autocomplete="off" value="${esc(base.name ?? '')}" autofocus></div>
                    <div class="input-group"><label class="field-label" for="qe-desc">Description</label>
                        <input class="input-field" id="qe-desc" data-f="description" maxlength="120" autocomplete="off" value="${esc(base.description ?? '')}"></div>
                </div>
                <p class="text-xs text-tertiary mt-2">The exact commands are shown for confirmation before anything is sent. VLAN, profiles and PPPoE are changed on the Configuration page.</p>`,
            footer: '<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">Preview changes</button>',
            onClose: (r) => resolve(r || null)
        });
        const read = () => ({ name: dlg.el.querySelector('[data-f="name"]').value.trim(), description: dlg.el.querySelector('[data-f="description"]').value.trim() });
        dlg.el.querySelector('[data-role="cancel"]').onclick = () => dlg.close(null);
        dlg.el.querySelector('[data-role="ok"]').onclick = () => dlg.close(read());
        dlg.el.querySelectorAll('input').forEach(i => i.addEventListener('keydown', (e) => { if (e.key === 'Enter') dlg.close(read()); }));
    });
    if (!values) { release(key); return; }

    const form = { ...base, name: values.name, description: values.description };
    delete form.pppoePasswordSet;

    try {
        const dry = await oltSsh('olt-edit-onu', { oltId, onuIndex, form, dryRun: true }, { timeoutMs: 120000 });
        if (!dry.ok) { toast({ title: dry.validation?.message === 'Nothing to change' ? 'Nothing changed' : 'Not valid', message: dry.validation?.message ?? 'Invalid change.', tone: dry.validation?.message === 'Nothing to change' ? 'info' : 'danger' }); return; }
        if (dry.reprovision) {
            resultDialog('Edit not possible here', `<div class="alert alert-warning">${icon('alert', { size: 18 })}<div class="alert-body"><div class="alert-title">This change would re-provision the ONU</div><div class="alert-text">Only name and description are edited here. Use the Configuration page for this ONU.</div></div></div>`);
            return;
        }
        const ok = await confirmDialog({
            title: 'Apply these changes?',
            message: `ONU <strong>${esc(id.label)}</strong> on ${esc(id.olt?.name ?? 'this OLT')}`,
            bodyHtml: previewHtml(dry),
            width: 640,
            confirmLabel: 'Apply changes',
            confirmDisabled: previewBlocked(dry)
        });
        if (!ok) return;
        const res = await oltSsh('olt-edit-onu', { oltId, onuIndex, form }, { timeoutMs: 180000 });
        resultDialog('Edit ONU', resultHtml(res));
        if (isApplied(res)) {
            toast({ title: 'ONU updated', message: values.name || id.label, tone: 'success' });
            store.getOltDetail(oltId);
            onApplied?.(res);
        }
    } catch (err) {
        resultDialog('Edit ONU', failBox('Request failed', err.message));
    } finally {
        release(key);
    }
}

/* --------------------------------------------------------------- Reboot */

// `pon-onu-mng <if>` + `reboot` + "yes" to the OLT's confirmation question,
// run interactively on the backend (oltSshManager.rebootOnu / onuReboot.js).
// UI: a short confirmation, then toasts (top-right) for progress and result.
// The full execution log (commands + OLT output) is recorded by the backend
// in the Configuration History job; it is not shown here. "Reboot berhasil"
// means the OLT accepted the command. Whether the ONU is back online is left
// to the normal ONU status polling.

const REBOOT_TOAST_MS = { success: 6000, danger: 9000, warning: 15000 };
const HISTORY_HINT = 'Detail tersedia di Configuration History.';

function rebootToast(tone, title, message) {
    return toast({
        title, message, tone, position: 'top-right', timeout: REBOOT_TOAST_MS[tone] ?? 6000,
        iconHtml: tone === 'danger' ? icon('xCircle', { size: 18 }) : ''
    });
}

// Plain-language reason for a FAILED reboot. The backend's technical message
// (with the OLT output) stays in the Configuration History job.
function rebootFailureText(message = '') {
    const rules = [
        [/Could not open the SSH session/i, 'Tidak dapat terhubung ke OLT.'],
        [/connection was lost.*not executed/i, 'Koneksi ke OLT terputus sebelum konfirmasi. ONU tidak di-reboot.'],
        [/configuration mode/i, 'Tidak dapat masuk ke mode konfigurasi OLT.'],
        [/ONU management context/i, 'ONU tidak dapat diakses di OLT.'],
        [/rejected the reboot command/i, 'OLT menolak perintah reboot.'],
        [/not (a )?recognisable|not answered/i, 'OLT menampilkan pertanyaan yang tidak dikenali, jadi tidak dijawab. ONU tidak di-reboot.'],
        [/did not accept the reboot/i, 'OLT tidak menerima perintah reboot.']
    ];
    const hit = rules.find(([re]) => re.test(message));
    return `${hit ? hit[1] : 'Perintah reboot tidak berhasil.'} ${HISTORY_HINT}`;
}

// Refused before anything was sent (per-ONU lock / cooldown / validation).
function rebootRefusedText(message = '') {
    if (/already running/i.test(message)) return 'Reboot ONU ini masih berjalan.';
    const wait = /Wait (\d+) s/i.exec(message);
    if (wait) return `ONU ini baru saja di-reboot. Tunggu ${wait[1]} detik sebelum mencoba lagi.`;
    return message || 'Permintaan reboot ditolak.';
}

const UNKNOWN_TEXT = 'Koneksi ke OLT terputus atau proses timeout. Periksa status ONU sebelum mencoba kembali.';

// `showResult` is accepted for compatibility with existing callers but no
// longer used: results are shown as toasts only.
export async function rebootOnu(oltId, onuIndex, { onBusy } = {}) {
    const key = `${oltId}|${onuIndex}|write`;
    if (!guard(key, 'Reboot atau perubahan lain pada ONU ini masih berjalan.')) return;
    const id = onuIdentity(oltId, onuIndex);

    // Dry run: validates the target on the backend, sends nothing to the OLT.
    onBusy?.(true, 'Preparing…');
    let dry;
    try {
        dry = await oltSsh('olt-reboot-onu', { oltId, onuIndex, dryRun: true }, { timeoutMs: 60000 });
    } catch (err) {
        rebootToast('danger', 'Reboot gagal', err.message);
        onBusy?.(false); release(key);
        return;
    }
    onBusy?.(false);

    const ok = await confirmDialog({
        title: 'Reboot ONU',
        bodyHtml: `
            <dl class="kv kv-compact mb-3">
                <dt>Nama ONU</dt><dd>${esc(id.label)}</dd>
                <dt>Interface</dt><dd class="text-mono">${esc(dry.ifName ?? id.ifName)}</dd>
                <dt>OLT</dt><dd>${esc(id.olt?.name ?? '—')}</dd>
                <dt>Serial Number</dt><dd class="text-mono">${esc(id.serial ?? '—')}</dd>
            </dl>
            <div class="alert alert-warning">${icon('alert', { size: 18 })}<div class="alert-body">
                <div class="alert-text">Layanan pelanggan akan terputus sementara selama ONU restart (biasanya 1–2 menit).</div></div></div>`,
        width: 480,
        tone: 'warning',
        cancelLabel: 'Batal',
        confirmLabel: 'Reboot ONU',
        confirmDisabled: previewBlocked(dry)
    });
    if (!ok) { release(key); return; }

    onBusy?.(true, 'Rebooting…');
    const closeLoading = toast({
        title: 'Memproses reboot',
        message: `Mengirim perintah reboot ke OLT (${id.label}).`,
        tone: 'info', position: 'top-right', timeout: 0,
        iconHtml: '<span class="spinner" aria-hidden="true"></span>'
    });
    try {
        const res = await oltSsh('olt-reboot-onu', { oltId, onuIndex }, { timeoutMs: 200000 });
        closeLoading();
        if (!res.applied) {
            rebootToast('warning', 'Reboot tidak dikirim', rebootRefusedText(res.validation?.message));
            return;
        }
        const r = res.result;
        if (r.state === 'SUCCESS') {
            rebootToast('success', 'Reboot berhasil', `${id.label} sedang melakukan restart.`);
        } else if (r.state === 'UNKNOWN' || r.state === 'TIMEOUT') {
            rebootToast('warning', 'Status reboot belum diketahui', UNKNOWN_TEXT);
        } else {
            rebootToast('danger', 'Reboot gagal', rebootFailureText(r.message));
        }
        store.getOltDetail(oltId);      // one data refresh; no page reload
    } catch (err) {
        // No final answer from the server: the reboot may or may not have been sent.
        closeLoading();
        rebootToast('warning', 'Status reboot belum diketahui', UNKNOWN_TEXT);
    } finally {
        onBusy?.(false);
        release(key);
    }
}

/* --------------------------------------------------------------- Remove */

export async function removeOnu(oltId, onuIndex, { onBusy, showResult, onDeleted } = {}) {
    const key = `${oltId}|${onuIndex}|write`;
    if (!guard(key)) return;
    const id = onuIdentity(oltId, onuIndex);
    const show = showResult ?? ((title, html) => resultDialog(title, html));

    onBusy?.(true, 'Preparing…');
    let dry;
    try {
        dry = await oltSsh('olt-remove-onu', { oltId, onuIndex, dryRun: true }, { timeoutMs: 60000 });
    } catch (err) {
        toast({ title: 'Could not prepare delete', message: err.message, tone: 'danger' });
        onBusy?.(false); release(key);
        return;
    }
    onBusy?.(false);

    const label = String(id.label);
    const ok = await confirmDialog({
        title: 'Delete this ONU from the OLT?',
        message: `This removes <strong>${esc(label)}</strong> and all of its configuration from the OLT.`,
        bodyHtml: `<dl class="kv kv-tight mb-3">
                <dt>Interface</dt><dd class="text-mono">${esc(id.ifName)}</dd>
                <dt>Serial</dt><dd class="text-mono">${esc(id.serial ?? '—')}</dd>
                <dt>OLT</dt><dd>${esc(id.olt?.name ?? oltId)}</dd>
            </dl>${previewHtml(dry)}`,
        impacts: [
            'The subscriber loses service immediately.',
            'The ONU will appear again under Discovery as unconfigured and must be registered again.',
            'Its PPPoE record in this system is removed as well.'
        ],
        width: 620,
        tone: 'danger',
        confirmLabel: 'Delete ONU',
        typeToConfirm: label
    });
    if (!ok) { release(key); return; }

    onBusy?.(true, 'Deleting…');
    try {
        const res = await oltSsh('olt-remove-onu', { oltId, onuIndex }, { timeoutMs: 120000 });
        if (isApplied(res)) {
            toast({ title: 'ONU deleted', message: res.notice ?? label, tone: res.notice ? 'warning' : 'success' });
            store.getOltDetail(oltId);
            if (onDeleted) onDeleted(res);
            else window.location.hash = href.list(oltId);
            return;
        }
        show('Delete ONU', resultHtml(res));
    } catch (err) {
        show('Delete ONU', failBox('Request failed', err.message));
    } finally {
        onBusy?.(false);
        release(key);
    }
}

/* -------------------------------------------------------- Remove WAN IP */

// `pon-onu-mng <if>` + `no wan-ip 1` + exit + end (oltSshManager.removeWanIp).
// Preview first (the backend reads the ONU config with show commands only and
// returns the exact commands plus a token), then a typed confirmation, then
// apply with that token. Never writes to flash: the change shows up in the
// OLT's unsaved changes like every other ONU change.
export const WAN_IP_IMPACTS = [
    'The PPPoE WAN (wan-ip 1) is removed from the ONU: the subscriber loses internet until a WAN is configured again.',
    'The change is in the OLT running config only. Use “Save to Flash” on the OLT page to make it permanent.',
    'The PPPoE username stored for this ONU in this system is cleared as well.'
];

export async function removeWanIp(oltId, onuIndex, { onDone } = {}) {
    const key = `${oltId}|${onuIndex}|write`;
    if (!guard(key)) return;
    const id = onuIdentity(oltId, onuIndex);

    let dry;
    try {
        toast({ title: 'Reading current configuration…', message: id.label, timeout: 2000 });
        dry = await oltSsh('olt-remove-wan-ip', { oltId, onuIndex, dryRun: true }, { timeoutMs: 90000 });
    } catch (err) {
        release(key);
        toast({ title: 'Could not prepare Remove WAN IP', message: err.message, tone: 'danger' });
        return;
    }
    if (!dry.ok || !dry.planToken) {
        release(key);
        resultDialog('Remove WAN IP', previewHtml(dry));
        return;
    }

    // Short confirmation (same style as Reboot ONU), owner's choice 2026-12-25:
    // target, one warning, the exact commands (always visible), the current
    // WAN line folded away. No typed name for one ONU; bulk still asks.
    const label = String(id.label);
    const cmds = dry.preview ?? [];
    const current = dry.current ?? [];
    const ok = await confirmDialog({
        title: 'Remove WAN IP',
        bodyHtml: `
            <dl class="kv kv-compact mb-3">
                <dt>ONU</dt><dd>${esc(label)}</dd>
                <dt>Interface</dt><dd class="text-mono">${esc(dry.target?.ifName ?? id.ifName)}</dd>
                <dt>OLT</dt><dd>${esc(id.olt?.name ?? oltId)}</dd>
            </dl>
            <div class="alert alert-warning mb-3">${icon('alert', { size: 18 })}<div class="alert-body">
                <div class="alert-text">Internet pelanggan putus sampai PPPoE diatur lagi. Perubahan belum disimpan ke flash.</div></div></div>
            <div class="text-sm text-muted mb-1">Perintah ke OLT</div>
            <pre class="code-block">${cmds.map(c => esc(c)).join('\n')}</pre>
            ${current.length ? `<details class="mt-2"><summary class="text-sm">Baris WAN saat ini</summary><pre class="code-block">${current.map(c => esc(c)).join('\n')}</pre></details>` : ''}`,
        width: 520,
        tone: 'danger',
        cancelLabel: 'Batal',
        confirmLabel: 'Remove WAN IP',
        confirmDisabled: previewBlocked(dry)
    });
    if (!ok) { release(key); return; }

    try {
        const res = await oltSsh('olt-remove-wan-ip', { oltId, onuIndex, planToken: dry.planToken }, { timeoutMs: 120000 });
        if (isApplied(res)) {
            // Success: a toast only; the full log is in Configuration History.
            toast({ title: 'WAN IP dihapus', message: `${label} · jangan lupa Save to Flash.`, tone: 'success' });
            store.getOltDetail(oltId);
            onDone?.(res);
        } else {
            // Not applied / failed / rolled back: show which line failed.
            resultDialog('Remove WAN IP', resultHtml(res));
        }
    } catch (err) {
        // No final answer: the command may or may not have been sent.
        resultDialog('Remove WAN IP', failBox('Result unknown', `${err.message} Check Configuration History and the ONU configuration before trying again.`));
    } finally {
        release(key);
    }
}

/* -------------------------------------------------------------- History */

export async function fetchOnuHistory(oltId, onuIndex, range) {
    const res = await fetch(`/api/topology/olts/${encodeURIComponent(oltId)}/onus/${encodeURIComponent(onuIndex)}/history?range=${encodeURIComponent(range)}`, { credentials: 'same-origin' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status}).`);
    return body;
}

const RX_RANGES = [['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days']];
const STATUS_RANGES = [['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours']];

function segmented(ranges, active) {
    return `<div class="segmented" role="tablist">${ranges.map(([k, l]) => `<button type="button" class="seg-btn${k === active ? ' is-active' : ''}" data-range="${k}" role="tab" aria-selected="${k === active}">${l}</button>`).join('')}</div>`;
}

const fmtDbm = (v) => (v == null || Number.isNaN(v) ? '—' : `${v.toFixed(2)} dBm`);
const rxTone = (v) => (v == null ? 'na' : v < RX_WEAK_DBM ? 'bad' : v < RX_WARN_DBM ? 'warn' : 'good');

// Small dependency-free SVG line chart: average line, optional min/max band,
// dashed threshold lines. Hover shows the nearest point.
function rxChartSvg(points, { hasMinMax }) {
    const W = 680, H = 240, L = 46, R = 12, T = 12, B = 28;
    const ts = points.map(p => Date.parse(p.t));
    const vals = points.flatMap(p => [p.avg, p.min, p.max]).filter(v => v != null);
    let lo = Math.min(...vals, RX_WEAK_DBM), hi = Math.max(...vals, RX_WARN_DBM);
    lo = Math.floor(lo - 1); hi = Math.ceil(hi + 1);
    const t0 = Math.min(...ts), t1 = Math.max(...ts) || t0 + 1;
    const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
    const y = (v) => T + ((hi - v) / Math.max(1, hi - lo)) * (H - T - B);

    // break the line where samples are missing (offline, or not polled)
    const step = ts.length > 1 ? Math.min(...ts.slice(1).map((t, i) => t - ts[i])) : 0;
    const segs = [];
    let cur = [];
    points.forEach((p, i) => {
        if (i && step && ts[i] - ts[i - 1] > step * 1.5) { segs.push(cur); cur = []; }
        cur.push(i);
    });
    segs.push(cur);

    const line = segs.map(s => s.map((i, k) => `${k ? 'L' : 'M'}${x(ts[i]).toFixed(1)},${y(points[i].avg).toFixed(1)}`).join('')).join('');
    const band = hasMinMax ? segs.map(s => s.length ? `M${s.map(i => `${x(ts[i]).toFixed(1)},${y(points[i].max).toFixed(1)}`).join('L')}L${s.slice().reverse().map(i => `${x(ts[i]).toFixed(1)},${y(points[i].min).toFixed(1)}`).join('L')}Z` : '').join('') : '';
    const dots = points.length < 40 ? points.map((p, i) => `<circle cx="${x(ts[i]).toFixed(1)}" cy="${y(p.avg).toFixed(1)}" r="2.5" class="rx-dot"/>`).join('') : '';

    const ticksY = [];
    for (let v = Math.ceil(hi); v >= lo; v -= Math.max(1, Math.round((hi - lo) / 5))) ticksY.push(v);
    const span = t1 - t0;
    const fmtX = (t) => { const d = new Date(t); return span > 36 * 3600e3 ? d.toLocaleDateString([], { day: '2-digit', month: 'short' }) : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };
    const ticksX = [0, 0.25, 0.5, 0.75, 1].map(f => t0 + f * span);

    return `<svg class="rx-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="RX power over time">
        ${ticksY.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" class="axis" text-anchor="end">${v}</text>`).join('')}
        ${ticksX.map((t, i) => `<text x="${x(t)}" y="${H - 8}" class="axis" text-anchor="${i === 0 ? 'start' : i === ticksX.length - 1 ? 'end' : 'middle'}">${fmtX(t)}</text>`).join('')}
        <line x1="${L}" x2="${W - R}" y1="${y(RX_WARN_DBM)}" y2="${y(RX_WARN_DBM)}" class="thr thr-warn"/>
        <line x1="${L}" x2="${W - R}" y1="${y(RX_WEAK_DBM)}" y2="${y(RX_WEAK_DBM)}" class="thr thr-bad"/>
        ${band ? `<path d="${band}" class="rx-band"/>` : ''}
        <path d="${line}" class="rx-line"/>
        ${dots}
        <line class="hover-line" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/>
        <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent" class="hover-catch"/>
    </svg>`;
}

function bindChartHover(wrap, points, { hasMinMax }) {
    const svg = wrap.querySelector('svg');
    const readout = wrap.querySelector('[data-role="readout"]');
    if (!svg || !readout) return;
    const vb = svg.viewBox.baseVal;
    const L = 46, R = 12;
    const ts = points.map(p => Date.parse(p.t));
    const t0 = Math.min(...ts), t1 = Math.max(...ts);
    const hl = svg.querySelector('.hover-line');
    const def = readout.innerHTML;
    svg.querySelector('.hover-catch').addEventListener('mousemove', (e) => {
        const r = svg.getBoundingClientRect();
        const px = ((e.clientX - r.left) / r.width) * vb.width;
        const t = t0 + ((px - L) / (vb.width - L - R)) * (t1 - t0);
        let best = 0;
        ts.forEach((v, i) => { if (Math.abs(v - t) < Math.abs(ts[best] - t)) best = i; });
        const p = points[best];
        const xx = L + ((ts[best] - t0) / Math.max(1, t1 - t0)) * (vb.width - L - R);
        hl.setAttribute('x1', xx); hl.setAttribute('x2', xx); hl.setAttribute('visibility', 'visible');
        readout.innerHTML = `<strong>${esc(fmtDateTime(p.t))}</strong> · avg <span class="pm-rx rx-${rxTone(p.avg)}">${fmtDbm(p.avg)}</span>${hasMinMax ? ` · min ${fmtDbm(p.min)} · max ${fmtDbm(p.max)} · ${p.samples} polls` : ' (hourly average)'}`;
    });
    svg.querySelector('.hover-catch').addEventListener('mouseleave', () => { hl.setAttribute('visibility', 'hidden'); readout.innerHTML = def; });
}

export function rxHistory(oltId, onuIndex, { range = '24h' } = {}) {
    const id = onuIdentity(oltId, onuIndex);
    let current = range;
    let seq = 0;
    const dlg = openDialog({
        title: 'Optical signal history',
        description: `${esc(id.label)} · <span class="text-mono">${esc(id.ifName)}</span>`,
        width: 780,
        body: `<div class="hist-toolbar">${segmented(RX_RANGES, current)}</div><div data-role="out" class="hist-body"></div>`,
        footer: '<button type="button" class="btn" data-role="close">Close</button>'
    });
    dlg.el.classList.add('onu-history-modal');
    dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close();
    const out = dlg.el.querySelector('[data-role="out"]');

    async function load() {
        const my = ++seq;
        dlg.el.querySelectorAll('[data-range]').forEach(b => { b.classList.toggle('is-active', b.dataset.range === current); b.setAttribute('aria-selected', b.dataset.range === current); });
        out.innerHTML = `<div class="loading-inline">${icon('refresh', { size: 14, cls: 'spin' })}Loading history…</div>`;
        try {
            const h = await fetchOnuHistory(oltId, onuIndex, current);
            if (my !== seq) return;
            const pts = h.rx.points;
            const live = findOnu(oltId, onuIndex);
            const now = live?.status === 'online' ? live.rxPowerDbm : null;
            if (!pts.length) {
                out.innerHTML = `${statsRow(now, null)}${emptyState({ iconName: 'signal', title: 'No RX history for this period', desc: h.rx.source === 'raw' ? 'No online readings were stored for this ONU in this period (it may have been offline, or the OLT was not being polled).' : 'No hourly averages are stored for this ONU in this period yet.' })}`;
                return;
            }
            let min, max, avg;
            if (h.rx.hasMinMax) {
                min = Math.min(...pts.map(p => p.min));
                max = Math.max(...pts.map(p => p.max));
                const n = pts.reduce((s, p) => s + p.samples, 0);
                avg = pts.reduce((s, p) => s + p.avg * p.samples, 0) / n;
            } else {
                min = Math.min(...pts.map(p => p.avg));
                max = Math.max(...pts.map(p => p.avg));
                avg = pts.reduce((s, p) => s + p.avg, 0) / pts.length;
            }
            out.innerHTML = `
                ${statsRow(now, { min, max, avg, hourly: !h.rx.hasMinMax })}
                <div class="hist-chart">
                    <div class="hist-legend">
                        <span><i class="lg lg-line"></i>RX at ONU (downstream)${h.rx.hasMinMax ? ', average' : ', hourly average'}</span>
                        ${h.rx.hasMinMax ? '<span><i class="lg lg-band"></i>min–max</span>' : ''}
                        <span><i class="lg lg-warn"></i>${RX_WARN_DBM} dBm</span><span><i class="lg lg-bad"></i>${RX_WEAK_DBM} dBm</span>
                    </div>
                    ${rxChartSvg(pts, { hasMinMax: h.rx.hasMinMax })}
                    <div class="hist-readout text-xs text-muted" data-role="readout">${pts.length} points · ${h.rx.bucketSeconds >= 3600 ? 'hourly' : `${h.rx.bucketSeconds / 60}-minute`} buckets · first ${esc(fmtDateTime(pts[0].t))}, last ${esc(fmtDateTime(pts[pts.length - 1].t))}</div>
                </div>
                <p class="text-xs text-tertiary mt-2">${h.rx.onlineOnly ? 'Only polls where the ONU was online are included.' : 'Hourly averages include every poll in that hour, also while the ONU was offline, so an outage pulls the value down.'}
                RX at the OLT (upstream) is not polled by this system, so it has no history.</p>`;
            bindChartHover(out.querySelector('.hist-chart'), pts, { hasMinMax: h.rx.hasMinMax });
        } catch (err) {
            if (my === seq) out.innerHTML = failBox('Could not load history', err.message);
        }
    }

    function statsRow(now, s) {
        const cell = (label, v, sub = '') => `<div class="hist-stat"><span class="hist-stat-label">${label}</span><span class="hist-stat-value pm-rx rx-${rxTone(v)}">${v == null ? '—' : v.toFixed(2)}<small> dBm</small></span>${sub ? `<span class="hist-stat-sub">${sub}</span>` : ''}</div>`;
        return `<div class="hist-stats">
            ${cell('Current', now, now == null ? 'ONU not online' : 'live SNMP')}
            ${cell('Minimum', s?.min ?? null, s?.hourly ? 'of hourly avg.' : '')}
            ${cell('Maximum', s?.max ?? null, s?.hourly ? 'of hourly avg.' : '')}
            ${cell('Average', s?.avg ?? null)}
        </div>`;
    }

    dlg.el.querySelector('.hist-toolbar').addEventListener('click', (e) => {
        const b = e.target.closest('[data-range]');
        if (b && b.dataset.range !== current) { current = b.dataset.range; load(); }
    });
    load();
    return dlg;
}

function fmtDur(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${s % 60}s`;
    return `${s}s`;
}

export function statusHistory(oltId, onuIndex, { range = '24h' } = {}) {
    const id = onuIdentity(oltId, onuIndex);
    let current = range;
    let seq = 0;
    const dlg = openDialog({
        title: 'Status history',
        description: `${esc(id.label)} · <span class="text-mono">${esc(id.ifName)}</span>`,
        width: 760,
        body: `<div class="hist-toolbar">${segmented(STATUS_RANGES, current)}</div><div data-role="out" class="hist-body"></div>`,
        footer: '<button type="button" class="btn" data-role="close">Close</button>'
    });
    dlg.el.classList.add('onu-history-modal');
    dlg.el.querySelector('[data-role="close"]').onclick = () => dlg.close();
    const out = dlg.el.querySelector('[data-role="out"]');

    async function load() {
        const my = ++seq;
        dlg.el.querySelectorAll('[data-range]').forEach(b => { b.classList.toggle('is-active', b.dataset.range === current); b.setAttribute('aria-selected', b.dataset.range === current); });
        out.innerHTML = `<div class="loading-inline">${icon('refresh', { size: 14, cls: 'spin' })}Loading history…</div>`;
        try {
            const h = await fetchOnuHistory(oltId, onuIndex, current);
            if (my !== seq) return;
            const ev = h.status.events;
            if (!ev.length) {
                out.innerHTML = emptyState({ iconName: 'history', title: 'No status data for this period', desc: 'No polls were stored for this ONU in this period.' });
                return;
            }
            // Newest first. A state lasts until the next stored event, unless
            // that next event starts after a polling gap (then unknown).
            const rows = ev.map((e, i) => {
                const next = ev[i + 1];
                let dur = '';
                if (next && !next.gapBefore) dur = fmtDur(Date.parse(next.at) - Date.parse(e.at));
                else if (next?.gapBefore) dur = `≥ ${fmtDur(Date.parse(next.gapBefore.from) - Date.parse(e.at))}`;
                else if (h.status.lastSample) dur = `${fmtDur(Date.parse(h.status.lastSample.at) - Date.parse(e.at))} · ongoing`;
                const kind = e.first ? 'At start of period' : e.gapBefore ? (e.previous === e.status ? 'Polling resumed' : 'Changed during a polling gap') : 'Changed';
                const gapRow = e.gapBefore ? `<tr class="hist-gap"><td>${esc(fmtDateTime(e.gapBefore.from))}</td><td colspan="3">${icon('alert', { size: 13 })} No data for ${esc(fmtDur(Date.parse(e.gapBefore.to) - Date.parse(e.gapBefore.from)))}: the OLT was not polled, so the ONU state is unknown.</td></tr>` : '';
                return `<tr>
                        <td class="nowrap">${esc(fmtDateTime(e.at))}<div class="text-xs text-tertiary">${esc(fmtRelative(e.at))}</div></td>
                        <td><div class="hist-status">${e.previous && !e.first && e.previous !== e.status ? `${onuStatusBadge(e.previous, { small: true })}${icon('chevronRight', { size: 12 })}` : ''}${onuStatusBadge(e.status, { small: true })}</div><div class="text-xs text-tertiary">${kind}</div></td>
                        <td class="nowrap">${esc(dur)}</td>
                        <td>${esc(e.reason ?? '')}</td>
                    </tr>${gapRow}`;
            }).reverse().join('');
            const offline = ev.filter(e => !e.first && e.status !== 'online' && e.previous === 'online').length;
            out.innerHTML = `
                <div class="hist-summary text-sm">${offline ? `<strong>${offline}</strong> time${offline === 1 ? '' : 's'} went from online to not online` : 'No online → offline changes'} in this period.</div>
                <div class="table-wrap hist-table-wrap"><table class="data-table hist-table">
                    <thead><tr><th>Time</th><th>Status</th><th>Duration</th><th>Reason (from OLT)</th></tr></thead>
                    <tbody>${rows}</tbody></table></div>
                <p class="text-xs text-tertiary mt-2">Built from the status stored at every poll (every ~15 s). Changes shorter than one poll are not visible. Status is kept for ${Math.round(h.retention.rawMs / 3600e3)} hours${h.status.truncated ? '; only the latest 500 changes are shown' : ''}. The reason is the last offline reason the OLT reported.</p>`;
        } catch (err) {
            if (my === seq) out.innerHTML = failBox('Could not load history', err.message);
        }
    }

    dlg.el.querySelector('.hist-toolbar').addEventListener('click', (e) => {
        const b = e.target.closest('[data-range]');
        if (b && b.dataset.range !== current) { current = b.dataset.range; load(); }
    });
    load();
    return dlg;
}

/* -------------------------------------------------------------- Traffic */
//
// Source: GET /api/topology/olts/:oltId/onus/:onuIndex/traffic (read-only).
// The server keeps the byte counters of the MikroTik PPPoE session interface
// (<pppoe-USER>) of the account linked to this ONU, from the router poll it
// already runs every 3 s. Nothing is sent to the OLT or the router. Values are
// sampled, not streamed; the dialog says so.

const TRAFFIC_RANGES = [['1m', '1 min'], ['5m', '5 min'], ['15m', '15 min'], ['1h', '1 hour']];
const TRAFFIC_POLL_MS = 3000;
const TRAFFIC_TIMEOUT_MS = 8000;

export function fmtBps(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    const u = ['bps', 'Kbps', 'Mbps', 'Gbps'];
    let i = 0, n = Math.max(0, v);
    while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
    return `${n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(n >= 10 ? 1 : 2)} ${u[i]}`;
}

export function fmtBytes(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0, n = Math.max(0, v);
    while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
    return `${i === 0 ? n.toFixed(0) : n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)} ${u[i]}`;
}

const splitVal = (s) => { const m = /^(\S+)\s(.+)$/.exec(s); return m ? `${m[1]}<small> ${m[2]}</small>` : s; };

// Who may read router data: everyone except technicians (same rule as the
// server's router access; the server also checks the router's area).
export const canReadTraffic = () => hasRouterAccess(store.currentUser);

async function fetchTraffic(oltId, onuIndex, range) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TRAFFIC_TIMEOUT_MS);
    try {
        const res = await fetch(`/api/topology/olts/${encodeURIComponent(oltId)}/onus/${encodeURIComponent(onuIndex)}/traffic?range=${encodeURIComponent(range)}`, { credentials: 'same-origin', signal: ctl.signal });
        const body = await res.json().catch(() => ({}));
        if (res.status === 429) return { throttled: true };
        if (!res.ok) { const e = new Error(body.error || `Request failed (${res.status}).`); e.status = res.status; e.reason = body.reason; throw e; }
        return body;
    } catch (err) {
        if (err.name === 'AbortError') throw new Error(`The server did not answer within ${TRAFFIC_TIMEOUT_MS / 1000} s.`);
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

function niceMax(v) {
    if (!(v > 0)) return 1000;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
}

function trafficChartSvg(points, { t0, t1 }) {
    const W = 680, H = 230, L = 64, R = 12, T = 12, B = 28;
    const pts = points.map(p => ({ ...p, ts: Date.parse(p.t) }));
    const vals = pts.filter(p => !p.gap).flatMap(p => [p.down, p.up]);
    const hi = niceMax(Math.max(0, ...vals) * 1.1);
    const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
    const y = (v) => T + ((hi - v) / hi) * (H - T - B);

    const path = (key) => {
        let d = '', prev = null;
        for (const p of pts) {
            if (p.gap) { prev = null; continue; }
            const maxGap = Math.max(p.avgSec || 3, prev?.avgSec || 3) * 1000 * 2.5;
            d += `${!prev || p.ts - prev.ts > maxGap ? 'M' : 'L'}${x(p.ts).toFixed(1)},${y(p[key]).toFixed(1)}`;
            prev = p;
        }
        return d;
    };
    const ticksY = [0, 0.25, 0.5, 0.75, 1].map(f => f * hi);
    const fmtX = (t) => new Date(t).toLocaleTimeString([], t1 - t0 <= 300e3 ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
    const ticksX = [0, 0.25, 0.5, 0.75, 1].map(f => t0 + f * (t1 - t0));
    return `<svg class="rx-chart traffic-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Download and upload traffic over time">
        ${ticksY.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" class="axis" text-anchor="end">${fmtBps(v)}</text>`).join('')}
        ${ticksX.map((t, i) => `<text x="${x(t)}" y="${H - 8}" class="axis" text-anchor="${i === 0 ? 'start' : i === ticksX.length - 1 ? 'end' : 'middle'}">${fmtX(t)}</text>`).join('')}
        <path d="${path('down')}" class="tr-line tr-down"/>
        <path d="${path('up')}" class="tr-line tr-up"/>
        <line class="hover-line" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/>
        <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent" class="hover-catch"/>
    </svg>`;
}

function bindTrafficHover(wrap, points, { t0, t1 }) {
    const svg = wrap.querySelector('svg');
    const readout = wrap.querySelector('[data-role="readout"]');
    const real = points.filter(p => !p.gap).map(p => ({ ...p, ts: Date.parse(p.t) }));
    if (!svg || !readout || !real.length) return;
    const L = 64, R = 12, vb = svg.viewBox.baseVal;
    const hl = svg.querySelector('.hover-line');
    const def = readout.innerHTML;
    const catcher = svg.querySelector('.hover-catch');
    catcher.addEventListener('mousemove', (e) => {
        const r = svg.getBoundingClientRect();
        const t = t0 + ((((e.clientX - r.left) / r.width) * vb.width - L) / (vb.width - L - R)) * (t1 - t0);
        let best = real[0];
        for (const p of real) if (Math.abs(p.ts - t) < Math.abs(best.ts - t)) best = p;
        const xx = L + ((best.ts - t0) / Math.max(1, t1 - t0)) * (vb.width - L - R);
        hl.setAttribute('x1', xx); hl.setAttribute('x2', xx); hl.setAttribute('visibility', 'visible');
        readout.innerHTML = `<strong>${esc(fmtDateTime(best.t))}</strong> · <span class="tr-txt-down">↓ ${fmtBps(best.down)}</span> · <span class="tr-txt-up">↑ ${fmtBps(best.up)}</span> · ${best.avgSec >= 60 ? `${Math.round(best.avgSec / 60)}-min average` : `${best.avgSec}-s sample`}`;
    });
    catcher.addEventListener('mouseleave', () => { hl.setAttribute('visibility', 'hidden'); readout.innerHTML = def; });
}

const LINK_SOURCE = {
    manual: 'Linked manually',
    olt_config_username: 'PPPoE username in the ONU\'s OLT config matches this session'
};

export function trafficMonitor(oltId, onuIndex, { range = '5m' } = {}) {
    if (!canReadTraffic()) { toast({ title: 'Not available', message: 'Your role has no access to router data.', tone: 'warning' }); return null; }
    const id0 = onuIdentity(oltId, onuIndex);
    let current = range;
    let paused = false;
    let timer = null;
    let inFlight = false;
    let seq = 0;
    let alive = true;
    let last = null;
    let lastErr = null;

    const dlg = openDialog({
        title: 'Traffic',
        iconName: 'activity',
        description: `${esc(id0.label)} · <span class="text-mono">${esc(id0.ifName)}</span>`,
        width: 820,
        body: `
            <div data-role="info"></div>
            <div class="hist-toolbar traffic-toolbar">
                ${segmented(TRAFFIC_RANGES, current)}
                <span class="grow"></span>
                <span class="text-xs text-muted" data-role="age"></span>
                <button type="button" class="btn btn-ghost btn-sm" data-role="pause" aria-pressed="false"></button>
                <button type="button" class="icon-btn" data-role="refresh" data-tip="Refresh now" aria-label="Refresh now">${icon('refresh')}</button>
            </div>
            <div data-role="out" class="hist-body"><div class="loading-inline">${icon('refresh', { size: 14, cls: 'spin' })}Reading traffic…</div></div>`,
        footer: '<button type="button" class="btn" data-role="close">Close</button>',
        onClose: () => { alive = false; clearTimeout(timer); }
    });
    dlg.el.classList.add('onu-history-modal', 'onu-traffic-modal');
    const $ = (r) => dlg.el.querySelector(`[data-role="${r}"]`);
    $('close').onclick = () => dlg.close();
    const out = $('out');

    const drawPause = () => {
        const b = $('pause');
        b.setAttribute('aria-pressed', String(paused));
        b.innerHTML = `${icon(paused ? 'play' : 'pause', { size: 14 })}<span>${paused ? 'Resume' : 'Pause'}</span>`;
        b.dataset.tip = paused ? 'Resume reading every 3 s' : 'Stop reading (the chart stays as it is)';
    };

    function drawInfo() {
        const id = onuIdentity(oltId, onuIndex);
        const onu = id.onu;
        const link = last?.link;
        const rows = [
            ['ONU', esc(id.label)],
            ['Interface', `<span class="text-mono">${esc(id.ifName)}</span>`],
            ['Serial', `<span class="text-mono">${esc(id.serial ?? '—')}</span>`],
            ['OLT', esc(id.olt?.name ?? '—')],
            ['Status (OLT)', onu ? onuStatusBadge(onu.status, { small: true }) : '—'],
            ['PPPoE account', link ? `<span class="text-mono">${esc(link.username)}</span> <span class="text-tertiary">on ${esc(link.routerName || link.routerId)}</span>` : (onu?.pppoeUsername ? `<span class="text-mono">${esc(onu.pppoeUsername)}</span>` : '—')]
        ];
        const html = `<dl class="kv kv-compact traffic-info">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
        const el = $('info');
        if (el._v !== html) { el._v = html; el.innerHTML = html; }
    }

    function drawAge() {
        const el = $('age');
        if (!el) return;
        if (paused) { el.textContent = 'Paused'; return; }
        if (lastErr) { el.textContent = 'Last read failed, retrying'; return; }
        el.textContent = last?.current?.at ? `Sample ${fmtRelative(last.current.at)}` : '';
    }

    function stateBox(iconName, title, desc, tone = 'neutral') {
        return `<div class="alert alert-${tone}">${icon(iconName, { size: 18 })}<div class="alert-body"><div class="alert-title">${title}</div><div class="alert-text">${desc}</div></div></div>`;
    }

    function render() {
        drawInfo(); drawAge();
        if (lastErr && !last) {
            out.innerHTML = lastErr.status === 403
                ? stateBox('lock', 'No access to router data', esc(lastErr.message), 'warning')
                : failBox('Could not read traffic', lastErr.message);
            return;
        }
        if (!last) return;
        const d = last;
        const onu = findOnu(oltId, onuIndex);
        if (!d.available) {
            const why = d.reason === 'no-link'
                ? 'Traffic per ONU comes from the PPPoE session of the account linked to it, and this ONU has no linked PPPoE account. Link one on the ONU\'s WAN tab (PPPoE section). ONUs without PPPoE (bridge to a non-PPPoE service, static IP, DHCP) cannot be measured here: the OLT counters this would need are not read by this system.'
                : 'The router this ONU\'s PPPoE account is linked to no longer exists in the router list.';
            out.innerHTML = emptyState({ iconName: 'activity', title: 'Traffic per ONU is not available', desc: esc(why) });
            return;
        }
        const warn = [];
        if (d.link.confidence && d.link.confidence !== 'exact' && d.link.source !== 'manual') {
            warn.push(stateBox('alert', 'The ONU-to-account link is inferred', `The link was matched as "${esc(d.link.confidence)}" (${esc(d.link.source || 'unknown source')}), not exactly. The traffic shown belongs to the account; it is this ONU's only if the link is right.`, 'warning'));
        }
        if (!d.routerPolled) {
            out.innerHTML = warn.join('') + stateBox('wifiOff', 'Router is not being polled', 'The router is disconnected from this system, so no session counters are available. Nothing is shown rather than old values.', 'warning');
            return;
        }
        if (d.router?.stale) warn.push(stateBox('clock', 'Router data is stale', `The last router poll was ${esc(fmtRelative(d.router.lastPollAt))}. Current rates are hidden until polling resumes.`, 'warning'));
        if (!d.session) {
            const offline = onu && onu.status !== 'online';
            out.innerHTML = warn.join('') + (d.activeWithoutInterface
                ? stateBox('info', 'Session is up, but its interface was not found', `The router lists an active session for <span class="text-mono">${esc(d.link.username)}</span>, but no interface named <span class="text-mono">&lt;pppoe-${esc(d.link.username)}&gt;</span>. A static PPPoE server binding with a custom name is not supported yet.`)
                : stateBox(offline ? 'wifiOff' : 'info', 'No active PPPoE session', `${offline ? `The OLT reports this ONU as ${esc(onuStatusMeta(onu.status).label.toLowerCase())}. ` : ''}The account <span class="text-mono">${esc(d.link.username)}</span> has no session on ${esc(d.link.routerName || d.link.routerId)}, so there is no traffic to show.`));
            return;
        }
        if (onu && onu.status !== 'online') {
            warn.push(stateBox('alert', 'Check the link', `The OLT reports this ONU as ${esc(onuStatusMeta(onu.status).label.toLowerCase())}, but the PPPoE session of <span class="text-mono">${esc(d.link.username)}</span> is up. The account may be used from another ONU; the traffic below would then not be this ONU's.`, 'warning'));
        }

        const cur = d.current;
        const cell = (label, value, sub, cls = '') => `<div class="hist-stat"><span class="hist-stat-label">${label}</span><span class="hist-stat-value ${cls}">${value}</span><span class="hist-stat-sub">${sub}</span></div>`;
        const now = Date.parse(d.generatedAt);
        const t1 = now, t0 = now - d.rangeMs;
        const pts = d.points || [];
        const real = pts.filter(p => !p.gap);
        const peakTxt = (p) => p ? `${fmtBps(p.bps)} <span class="text-tertiary">at ${esc(new Date(p.t).toLocaleTimeString())}${p.avgSec >= 60 ? ' (1-min avg.)' : ''}</span>` : '—';
        const mixed = real.some(p => p.avgSec >= 60) && real.some(p => p.avgSec < 60);

        out.innerHTML = `${warn.join('')}
            <div class="hist-stats traffic-stats">
                ${cell('Download (RX)', cur ? splitVal(fmtBps(cur.downBps)) : '—', cur ? `${esc(cur.sampleSec)}-s sample` : 'waiting for 2nd poll', 'tr-txt-down')}
                ${cell('Upload (TX)', cur ? splitVal(fmtBps(cur.upBps)) : '—', cur ? `${esc(cur.sampleSec)}-s sample` : 'waiting for 2nd poll', 'tr-txt-up')}
                ${cell('Total RX', splitVal(fmtBytes(d.totals.downBytes)), 'downloaded this session')}
                ${cell('Total TX', splitVal(fmtBytes(d.totals.upBytes)), 'uploaded this session')}
            </div>
            <div class="hist-chart">
                <div class="hist-legend">
                    <span><i class="lg lg-down"></i>Download (RX)</span><span><i class="lg lg-up"></i>Upload (TX)</span>
                    <span class="grow"></span>
                    <span class="text-xs">Peak ↓ ${peakTxt(d.peak?.down)}</span><span class="text-xs">Peak ↑ ${peakTxt(d.peak?.up)}</span>
                </div>
                ${real.length ? trafficChartSvg(pts, { t0, t1 }) : `<div class="empty-inline">${icon('clock', { size: 18 })}<div><strong>Collecting samples</strong><div class="text-sm text-muted">The first rate needs two router polls (about 3 s). Samples are only kept while someone watches this ONU, and per-minute averages for the last hour.</div></div></div>`}
                <div class="hist-readout text-xs text-muted" data-role="readout">${real.length ? `${real.length} points · last ${esc(fmtDateTime(real[real.length - 1].t))}${mixed ? ` · 1-min averages before ${esc(new Date(d.fineSince).toLocaleTimeString())}, 3-s samples after` : ''}` : ''}</div>
            </div>
            <dl class="kv kv-compact mt-3 traffic-meta">
                <dt>Last updated</dt><dd>${cur ? `${esc(fmtDateTime(cur.at))} <span class="text-tertiary">(${esc(fmtRelative(cur.at))})</span>` : '—'}</dd>
                <dt>Session</dt><dd><span class="text-mono">${esc(d.session.interface)}</span>${d.session.address ? ` · <span class="text-mono">${esc(d.session.address)}</span>` : ''}${d.session.uptime ? ` · up ${esc(d.session.uptime)}` : ''}${d.session.callerId ? ` · <span class="text-mono">${esc(d.session.callerId)}</span>` : ''}</dd>
                <dt>Link</dt><dd>${esc(LINK_SOURCE[d.link.source] || d.link.source || 'unknown')}${d.link.confidence ? ` <span class="text-tertiary">(${esc(d.link.confidence)})</span>` : ''}</dd>
            </dl>
            <p class="text-xs text-tertiary mt-2">Sampled from the router's interface counters every 3 s (the router poll this system already runs); this is not a live stream.
            It is the PPPoE session's traffic only: services on other VLANs of the ONU (IPTV, VoIP, management) and traffic that stays on the customer's LAN are not included.
            Totals count from the start of the current PPPoE session. History is kept in server memory: 1-minute averages for the last hour, and 3-s samples for up to 15 minutes from when someone opened this view; it restarts when the service restarts.</p>`;
        if (real.length) bindTrafficHover(out.querySelector('.hist-chart'), pts, { t0, t1 });
    }

    async function load() {
        if (!alive || inFlight) return;
        inFlight = true;
        const my = ++seq;
        try {
            const d = await fetchTraffic(oltId, onuIndex, current);
            if (!alive || my !== seq) return;
            if (!d.throttled) { last = d; lastErr = null; }
        } catch (err) {
            if (!alive || my !== seq) return;
            lastErr = err;
            if (err.status === 403 || err.status === 404) last = null;
        } finally {
            inFlight = false;
        }
        render();
        schedule();
    }

    function schedule() {
        clearTimeout(timer);
        if (!alive || paused) return;
        // back off to 10 s after a failure; skip reads while the tab is hidden
        const wait = lastErr ? 10000 : TRAFFIC_POLL_MS;
        timer = setTimeout(() => { if (document.hidden) schedule(); else load(); }, wait);
    }

    $('pause').addEventListener('click', () => { paused = !paused; drawPause(); drawAge(); if (paused) clearTimeout(timer); else load(); });
    $('refresh').addEventListener('click', () => { seq++; inFlight = false; load(); });
    dlg.el.querySelector('.hist-toolbar').addEventListener('click', (e) => {
        const b = e.target.closest('[data-range]');
        if (!b || b.dataset.range === current) return;
        current = b.dataset.range;
        dlg.el.querySelectorAll('[data-range]').forEach(x => { x.classList.toggle('is-active', x.dataset.range === current); x.setAttribute('aria-selected', x.dataset.range === current); });
        seq++; inFlight = false; load();
    });
    drawPause();
    drawInfo();
    load();
    return dlg;
}

/* ------------------------------------------------------------ the menu */

// Menu items, grouped. `skip` removes items already visible elsewhere.
export function onuMenuItems(oltId, onuIndex, { skip = [] } = {}) {
    const caps = onuCaps(oltId);
    const groups = [
        {
            label: 'Monitoring',
            items: [
                { key: 'view', label: 'View detail', iconName: 'eye', run: () => { window.location.hash = href.detail(oltId, onuIndex); } },
                caps.cli && { key: 'status', label: 'Get status (CLI)', iconName: 'terminal', run: () => getStatusCli(oltId, onuIndex) },
                { key: 'rx', label: 'Signal history', iconName: 'signal', run: () => rxHistory(oltId, onuIndex) },
                { key: 'statushist', label: 'Status history', iconName: 'history', run: () => statusHistory(oltId, onuIndex) },
                canReadTraffic() && { key: 'traffic', label: 'Traffic', iconName: 'activity', run: () => trafficMonitor(oltId, onuIndex) }
            ]
        },
        {
            label: 'Management',
            items: [
                caps.cli && { key: 'config', label: 'Configuration', iconName: 'sliders', run: () => { window.location.hash = href.config(oltId, onuIndex); } },
                caps.cli && { key: 'showconfig', label: 'Show config', iconName: 'fileText', run: () => showConfig(oltId, onuIndex) },
                caps.cli && { key: 'edit', label: 'Edit name / description', iconName: 'edit', run: () => editOnu(oltId, onuIndex) },
                { key: 'copy', label: 'Copy serial number', iconName: 'copy', run: () => copySerial(oltId, onuIndex) }
            ]
        },
        {
            label: 'Danger zone',
            danger: true,
            items: [
                caps.cli && { key: 'reboot', label: 'Reboot ONU', iconName: 'power', warn: true, run: () => rebootOnu(oltId, onuIndex) },
                caps.cli && { key: 'removewan', label: 'Remove WAN IP', iconName: 'unplug', danger: true, run: () => removeWanIp(oltId, onuIndex) },
                caps.cli && { key: 'remove', label: 'Delete ONU', iconName: 'trash', danger: true, run: () => removeOnu(oltId, onuIndex, { onDeleted: () => { if (!location.hash.startsWith('#/olt-details')) window.location.hash = href.list(oltId); } }) }
            ]
        }
    ];
    return groups
        .map(g => ({ ...g, items: g.items.filter(it => it && !skip.includes(it.key)) }))
        .filter(g => g.items.length);
}

let openMenu = null;

export function closeOnuMenu() {
    openMenu?.close();
}

// Opens the grouped action menu next to `anchor`. It flips above / to the
// left when there is no room, closes on outside click, Esc, scroll or resize,
// and never lets its clicks reach the table row underneath.
export function openOnuMenu(anchor, { oltId, onuIndex, skip = [] }) {
    if (openMenu?.anchor === anchor) { openMenu.close(); return; }
    openMenu?.close();

    const id = onuIdentity(oltId, onuIndex);
    const groups = onuMenuItems(oltId, onuIndex, { skip });
    const menu = document.createElement('div');
    menu.className = 'onu-menu';
    menu.setAttribute('role', 'menu');
    menu.innerHTML = `
        <div class="onu-menu-head">
            <strong class="text-truncate" title="${esc(id.label)}">${esc(id.label)}</strong>
            <span class="text-mono">${esc(id.ifName)}</span>
        </div>
        ${groups.map(g => `
            <div class="onu-menu-group${g.danger ? ' is-danger-zone' : ''}">
                <div class="menu-label">${esc(g.label)}</div>
                ${g.items.map(it => `<button type="button" role="menuitem" class="menu-item${it.danger ? ' is-danger' : ''}${it.warn ? ' is-warn' : ''}" data-key="${it.key}">${icon(it.iconName)}<span>${esc(it.label)}</span></button>`).join('')}
            </div>`).join('')}`;
    document.body.appendChild(menu);

    const place = () => {
        const a = anchor.getBoundingClientRect();
        // offset sizes: unaffected by the opening animation's transform
        const m = { width: menu.offsetWidth, height: menu.offsetHeight };
        const pad = 8;
        let left = a.right - m.width;
        if (left < pad) left = Math.min(a.left, window.innerWidth - m.width - pad);
        let top = a.bottom + 4;
        if (top + m.height > window.innerHeight - pad) top = a.top - m.height - 4;
        if (top < pad) top = Math.max(pad, window.innerHeight - m.height - pad);
        menu.style.left = `${Math.max(pad, left)}px`;
        menu.style.top = `${top}px`;
    };
    place();
    anchor.setAttribute('aria-expanded', 'true');

    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    const all = groups.flatMap(g => g.items);

    const close = () => {
        menu.remove();
        anchor.setAttribute('aria-expanded', 'false');
        document.removeEventListener('mousedown', outside, true);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', follow);
        window.removeEventListener('scroll', onScroll, true);
        if (openMenu?.menu === menu) openMenu = null;
    };
    const outside = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) close(); };
    // Follow the button when the page scrolls or resizes; close once the
    // button itself is no longer on screen.
    const follow = () => {
        const a = anchor.getBoundingClientRect();
        if (!anchor.isConnected || a.width === 0 || a.bottom < 0 || a.top > window.innerHeight) close();
        else place();
    };
    const onScroll = (e) => { if (!menu.contains(e.target)) follow(); };
    const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); anchor.focus(); return; }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const i = items.indexOf(document.activeElement);
            const n = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
            items[n]?.focus();
        }
        if (e.key === 'Tab') close();
    };

    menu.addEventListener('click', (e) => {
        e.stopPropagation();
        const b = e.target.closest('[data-key]');
        if (!b) return;
        const it = all.find(x => x.key === b.dataset.key);
        close();
        it?.run();
    });
    menu.addEventListener('mousedown', (e) => e.stopPropagation());

    // The menu opens from a click (after its mousedown), so listening right
    // away cannot catch the opening gesture itself.
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', follow);
    window.addEventListener('scroll', onScroll, true);
    items[0]?.focus({ preventScroll: true });

    openMenu = { anchor, menu, close };
    return openMenu;
}

// Clean up when the route changes.
window.addEventListener('hashchange', () => openMenu?.close());
