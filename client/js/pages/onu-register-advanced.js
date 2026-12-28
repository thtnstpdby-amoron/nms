import { store } from '../core/store.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { oltSsh, escapeHtml } from '../utils/oltSsh.js';
import { createOnuConfigForm } from '../components/onuConfigForm.js';
import { mountOnuConfigLog } from '../components/configLog.js';
import { stepperHtml, previewHtml, previewBlocked, resultHtml, isApplied } from '../components/changeFlow.js';
import { oltTabsHtml, oltContextLine } from '../core/shell.js';
import { icon, esc, pageHeader, emptyState, toast, confirmDialog } from '../utils/ui.js';

const DEFAULTS_KEY = (oltId) => `oltRegisterDefaults:${oltId}`;

// Values worth remembering between registrations on the same OLT.
const REMEMBERED = ['onuType', 'tcontName', 'tcontProfile', 'downProfile', 'vlan', 'vlanProfile', 'style', 'securityMgmt'];
const FALLBACK = { style: 'service', securityMgmt: true, tcontName: 'HSI' };

function loadDefaults(oltId) {
    try {
        return { ...FALLBACK, ...JSON.parse(localStorage.getItem(DEFAULTS_KEY(oltId)) || '{}') };
    } catch {
        return { ...FALLBACK };
    }
}

function saveDefaults(oltId, form) {
    try {
        const pick = {};
        REMEMBERED.forEach(k => { pick[k] = form[k]; });
        localStorage.setItem(DEFAULTS_KEY(oltId), JSON.stringify(pick));
    } catch { /* storage unavailable */ }
}

const STEPS = ['Configure', 'Preview', 'Apply', 'Result'];

export function renderOnuRegisterAdvancedPage({ appView, routerId: oltId, params }) {
    if (!oltId || !hasAdminPrivileges(store.currentUser)) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'Register ONU' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available', desc: 'Registering ONUs requires administrator privileges.' })}</div></div>`;
        return () => {};
    }

    const backHash = `#/olt/${encodeURIComponent(oltId)}/discovery`;

    appView.innerHTML = `
        <div class="page reg-page">
            ${pageHeader({
                title: 'Register ONU — advanced form',
                subtitle: 'Full form (flow style, any VLAN / T-CONT profile). For everyday registrations use the simplified template form. Fill in the form, review the exact commands, then apply. Nothing is sent to the OLT until you confirm.',
                backId: 'btn-back',
                backLabel: 'Back to discovery',
                meta: oltContextLine(oltId)
            })}
            ${oltTabsHtml(oltId, 'register')}

            <div id="reg-stepper"></div>

            <div id="reg-step-form">
                <div id="reg-form"></div>
                <div class="form-actions sticky-actions">
                    <div id="reg-status" class="text-sm" role="alert"></div>
                    <span class="grow"></span>
                    <button id="btn-cancel" type="button" class="btn">Cancel</button>
                    <button id="btn-save" type="button" class="btn btn-primary">${icon('eye')}Preview commands</button>
                </div>
            </div>

            <section class="card" id="reg-step-preview" hidden>
                <div class="card-header">
                    <div class="card-header-title">${icon('terminal')}<h3>Review before applying</h3></div>
                    <span class="card-header-desc" id="reg-preview-target"></span>
                </div>
                <div class="card-body" id="reg-preview"></div>
                <div class="card-footer">
                    <button id="btn-edit-again" type="button" class="btn">${icon('arrowLeft')}Back to form</button>
                    <span class="grow"></span>
                    <button id="btn-apply" type="button" class="btn btn-primary">${icon('play')}Apply to OLT</button>
                </div>
            </section>

            <section class="card" id="reg-step-result" hidden>
                <div class="card-header"><div class="card-header-title">${icon('checkCircle')}<h3>Result</h3></div></div>
                <div class="card-body" id="reg-result"></div>
                <div class="card-footer">
                    <button id="btn-register-another" type="button" class="btn">${icon('plus')}Register another</button>
                    <span class="grow"></span>
                    <a id="btn-open-onu" class="btn" hidden>${icon('external')}Open ONU</a>
                    <button id="btn-done" type="button" class="btn btn-primary">Back to discovery</button>
                </div>
            </section>

            <div id="reg-log"></div>
        </div>
    `;

    const $ = (id) => document.getElementById(id);
    const form = createOnuConfigForm($('reg-form'), { mode: 'register' });
    let alive = true;
    let busy = false;
    let log = null;
    let pending = null;     // { values, preview }

    const defaults = loadDefaults(oltId);
    form.write({
        slot: params.get('slot') ?? '', pon: params.get('pon') ?? '', serial: params.get('serial') ?? '',
        onuType: defaults.onuType, tcontName: defaults.tcontName, tcontProfile: defaults.tcontProfile, downProfile: defaults.downProfile,
        vlan: defaults.vlan, vlanProfile: defaults.vlanProfile, style: defaults.style, securityMgmt: defaults.securityMgmt !== false
    });

    function setStep(i, { error = false } = {}) {
        $('reg-stepper').innerHTML = stepperHtml(STEPS, i, { errorIndex: error ? i : -1 });
        $('reg-step-form').hidden = i !== 0;
        $('reg-step-preview').hidden = i !== 1 && i !== 2;
        $('reg-step-result').hidden = i !== 3;
    }

    function setStatus(message, tone = '') {
        $('reg-status').textContent = message;
        $('reg-status').className = `text-sm ${tone ? `text-${tone}` : ''}`;
    }

    async function pickNextId() {
        const { slot, pon } = form.read();
        if (!slot || !pon) return;

        form.setIdHint('Reading the port…');
        try {
            const data = await oltSsh('olt-get-pon-onus', { oltId, slot, pon });
            if (!alive) return;
            if (data.nextFreeId) form.write({ onuId: data.nextFreeId });
            form.setIdHint(data.usedIds.length ? `Used on this port: ${data.usedIds.join(', ')}` : 'No ONUs on this port yet.');
        } catch (err) {
            if (alive) form.setIdHint(`Could not read the port: ${err.message}`);
        }
    }

    async function loadProfiles() {
        try {
            const profiles = await oltSsh('olt-get-profiles', { oltId });
            if (!alive) return;
            form.populateProfiles(profiles);
            // Re-apply defaults so dropdowns select remembered profiles
            form.write({
                onuType: defaults.onuType,
                tcontProfile: defaults.tcontProfile,
                downProfile: defaults.downProfile,
                vlan: defaults.vlan,
                vlanProfile: defaults.vlanProfile
            });
        } catch (err) {
            if (alive) setStatus(`Warning: failed to load OLT profiles: ${err.message}`, 'warning');
        }
    }

    // Step 1 → 2: dry run. The backend validates, runs its read-only preflight
    // checks and returns the masked command list. Nothing is applied.
    async function preview() {
        if (busy) return;
        busy = true;
        const btn = $('btn-save');
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner"></span>Checking…';
        setStatus('');
        try {
            const values = form.read();
            const res = await oltSsh('olt-register-onu', { oltId, form: values, dryRun: true }, { timeoutMs: 120000 });
            if (!alive) return;
            if (!res.ok && res.validation) {
                setStatus(`Not valid: ${res.validation.message}`, 'danger');
                return;
            }
            pending = { values, preview: res };
            $('reg-preview-target').textContent = `gpon-onu 1/${values.slot}/${values.pon}:${values.onuId} · ${values.serial}`;
            $('reg-preview').innerHTML = previewHtml(res, {
                impacts: [
                    `Registers serial <strong class="text-mono">${esc(values.serial)}</strong> as ONU <strong class="text-mono">${esc(values.onuId)}</strong> on slot ${esc(values.slot)} / PON ${esc(values.pon)}.`,
                    'If any command fails, the steps already applied are rolled back automatically.',
                    'The change is not written to flash until you use “Save to Flash”.'
                ]
            });
            const blocked = previewBlocked(res);
            $('btn-apply').disabled = blocked;
            $('btn-apply').title = blocked ? 'Fix the preflight errors first' : '';
            setStep(1);
        } catch (err) {
            if (alive) setStatus(err.message, 'danger');
        } finally {
            busy = false;
            btn.disabled = false;
            btn.innerHTML = `${icon('eye')}Preview commands`;
        }
    }

    // Step 2 → 3 → 4: apply exactly the previewed form values.
    async function apply() {
        if (busy || !pending) return;
        const ok = await confirmDialog({
            title: 'Apply registration to the OLT?',
            message: `${pending.preview.preview?.length ?? 0} commands will be sent to the OLT over SSH.`,
            confirmLabel: 'Apply now',
            tone: 'warning'
        });
        if (!ok || !alive) return;

        busy = true;
        setStep(2);
        const btn = $('btn-apply');
        btn.disabled = true;
        $('btn-edit-again').disabled = true;
        btn.innerHTML = '<span class="spinner"></span>Applying…';

        try {
            const values = pending.values;
            const res = await oltSsh('olt-register-onu', { oltId, form: values }, { timeoutMs: 180000 });
            if (!alive) return;

            if (res.onuIndex) {
                if (log) log.setOnuIndex(res.onuIndex);
                else log = mountOnuConfigLog($('reg-log'), { oltId, onuIndex: res.onuIndex });
            }

            $('reg-result').innerHTML = resultHtml(res);
            const applied = isApplied(res);
            setStep(3, { error: !applied });

            if (applied) {
                saveDefaults(oltId, values);
                toast({ title: 'ONU registered', message: values.name || values.serial, tone: 'success' });
                if (res.onuIndex) {
                    $('btn-open-onu').hidden = false;
                    $('btn-open-onu').href = `#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(res.onuIndex)}`;
                }
            }
        } catch (err) {
            if (!alive) return;
            $('reg-result').innerHTML = `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">Request failed</div><div class="alert-text">${esc(err.message)}. The outcome is unknown: check Config History before retrying.</div></div></div>`;
            setStep(3, { error: true });
        } finally {
            busy = false;
            btn.disabled = false;
            $('btn-edit-again').disabled = false;
            btn.innerHTML = `${icon('play')}Apply to OLT`;
        }
    }

    form.field('slot').addEventListener('change', pickNextId);
    form.field('pon').addEventListener('change', pickNextId);
    form.nextIdButton().onclick = pickNextId;
    // Editing the form after a preview invalidates it.
    form.onChange(() => { if (pending) { pending = null; } });
    $('btn-save').onclick = preview;
    $('btn-apply').onclick = apply;
    $('btn-edit-again').onclick = () => setStep(0);
    $('btn-register-another').onclick = () => {
        pending = null;
        form.write({ serial: '', name: '', description: '', pppoeUsername: '', pppoePassword: '', onuId: '' });
        $('btn-open-onu').hidden = true;
        setStatus('');
        setStep(0);
        pickNextId();
    };
    $('btn-cancel').onclick = $('btn-back').onclick = $('btn-done').onclick = () => {
        window.location.hash = backHash;
    };

    store.init();
    setStep(0);
    pickNextId();
    loadProfiles();

    return () => { alive = false; log?.destroy(); };
}
