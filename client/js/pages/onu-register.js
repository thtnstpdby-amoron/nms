import { store } from '../core/store.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { oltSsh } from '../utils/oltSsh.js';
import { mountOnuConfigLog } from '../components/configLog.js';
import { stepperHtml, previewHtml, resultHtml, isApplied } from '../components/changeFlow.js';
import { createRegisterFlow, hasPppoe, hasLanVlan, templateForSerial } from '../components/onuRegisterFlow.js';
import { oltTabsHtml, oltContextLine } from '../core/shell.js';
import { icon, esc, pageHeader, emptyState, toast, confirmDialog } from '../utils/ui.js';

// Simplified, template-based Register ONU page (ZTE PPPoE / Huawei / FiberHome /
// PPPoE manual). ZTE gets PPPoE pushed by OMCI; the others are registered as a
// plain HSI service and the PPPoE login is set on the ONU itself.
// The backend renders the commands from the template and returns them masked;
// the page never builds a command line. The previous full form stays available
// at #/olt/<id>/register-advanced.

const STEPS = ['Configure', 'Preview', 'Apply', 'Result'];
const DEFAULTS_KEY = (oltId) => `oltRegisterTemplateDefaults:${oltId}`;
const REMEMBERED = ['template', 'onuType', 'downProfile', 'vlanProfile', 'vlan', 'tcontProfile', 'lanPort'];

function loadDefaults(oltId) {
    try { return JSON.parse(localStorage.getItem(DEFAULTS_KEY(oltId)) || '{}'); } catch { return {}; }
}
function saveDefaults(oltId, values) {
    try {
        const pick = {};
        REMEMBERED.forEach(k => { if (values[k]) pick[k] = values[k]; });
        localStorage.setItem(DEFAULTS_KEY(oltId), JSON.stringify(pick));
    } catch { /* storage unavailable */ }
}

const row = (name, label, input, hint = '') => `
    <div class="input-group" data-row="${name}">
        <label class="input-label" for="rf-${name}">${label}</label>
        ${input}
        ${hint ? `<span class="input-hint">${hint}</span>` : ''}
    </div>`;
const text = (name, extra = '') => `<input id="rf-${name}" data-field="${name}" class="input-field" ${extra}>`;
const num = (name, extra = '') => `<input id="rf-${name}" data-field="${name}" type="number" class="input-field" ${extra}>`;
const select = (name, placeholder) => `<select id="rf-${name}" data-field="${name}" class="input-field"><option value="">${placeholder}</option></select>`;

export function renderOnuRegisterPage({ appView, routerId: oltId, params }) {
    if (!oltId || !hasAdminPrivileges(store.currentUser)) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'Register ONU' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available', desc: 'Registering ONUs requires administrator privileges.' })}</div></div>`;
        return () => {};
    }

    const backHash = `#/olt/${encodeURIComponent(oltId)}/discovery`;
    const advancedHash = `#/olt/${encodeURIComponent(oltId)}/register-advanced?${params.toString()}`;

    appView.innerHTML = `
        <div class="page reg-page">
            ${pageHeader({
                title: 'Register ONU',
                subtitle: 'Choose a template, fill in the ONU, review the exact commands, then apply. Nothing is sent to the OLT until you confirm.',
                backId: 'btn-back',
                backLabel: 'Back to discovery',
                meta: oltContextLine(oltId)
            })}
            ${oltTabsHtml(oltId, 'register')}

            <div id="reg-stepper"></div>

            <div id="reg-step-form">
                <div class="grid grid-2 cfg-form">
                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('hash')}<h3>ONU</h3></div><span class="card-header-desc">where and what</span></div>
                        <div class="card-body form-stack">
                            <div class="form-grid cols-2">${row('slot', 'Slot', num('slot', 'min="1" max="30"'))}${row('pon', 'PON port', num('pon', 'min="1" max="32"'))}</div>
                            ${row('onuId', 'ONU ID', `
                                <div class="input-affix">${num('onuId', 'min="1" max="128"')}<button type="button" data-role="next-id" class="btn btn-sm">Next free</button></div>
                                <span data-role="id-hint" class="input-hint"></span>`)}
                            ${row('serial', 'Serial number', text('serial', 'autocomplete="off" spellcheck="false" placeholder="e.g. ZTEGC1234567"'), '4 letters + 8 hex digits')}
                            ${row('template', 'Vendor / template', select('template', 'Loading templates…'), 'Chosen from the serial (ZTEG / HWTC / FHTT); choose PPPoE manual for any other ONU')}
                            ${row('onuType', 'ONU type', select('onuType', 'Loading ONU types…'), 'Default ALL · types defined on this OLT')}
                        </div>
                    </section>
                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('sliders')}<h3>Customer and service</h3></div><span class="card-header-desc">HSI service</span></div>
                        <div class="card-body form-stack">
                            ${row('name', 'Customer name', text('name', 'placeholder="No spaces, e.g. Budi_Santoso"'), 'Letters, digits and _ . - @ # (max 32)')}
                            ${row('description', 'Description', text('description', 'maxlength="64"'))}
                            <div class="form-grid cols-2">${row('vlan', 'VLAN', num('vlan', 'min="1" max="4094" placeholder="255"'), 'Default 255')}${row('tcontProfile', 'Upstream T-CONT profile', select('tcontProfile', 'Loading T-CONT profiles…'), 'Default NO-LIMIT-UP')}</div>
                            ${row('downProfile', 'Downstream traffic profile', select('downProfile', 'Loading traffic profiles…'))}
                            <div data-role="lan" hidden>
                                ${row('lanPort', 'LAN VLAN line', `<select id="rf-lanPort" data-field="lanPort" class="input-field">
                                    <option value="veip_1" selected>vlan port veip_1 mode tag vlan &lt;VLAN&gt; (default)</option>
                                    <option value="eth_0/1">vlan port eth_0/1 mode tag vlan &lt;VLAN&gt;</option>
                                    <option value="none">No vlan port line</option></select>`, 'Change it only if this OLT firmware refuses the veip_1 line. PPPoE is set on the ONU itself: no wan-ip, no security-mgmt.')}
                            </div>
                            <div data-role="pppoe" hidden>
                                ${row('pppoeUsername', 'PPPoE username', text('pppoeUsername', 'autocomplete="off"'))}
                                ${row('pppoePassword', 'PPPoE password', `<input id="rf-pppoePassword" data-field="pppoePassword" type="password" class="input-field" autocomplete="new-password">`, 'Masked in the preview and in the logs')}
                                ${row('vlanProfile', 'VLAN profile', select('vlanProfile', 'Loading VLAN profiles…'))}
                            </div>
                        </div>
                    </section>
                </div>
                <div class="form-actions sticky-actions">
                    <div id="reg-status" class="text-sm" role="alert"></div>
                    <span class="grow"></span>
                    <a class="btn btn-ghost btn-sm" href="${esc(advancedHash)}">Advanced form</a>
                    <button id="btn-cancel" type="button" class="btn">Cancel</button>
                    <button id="btn-save" type="button" class="btn btn-primary">${icon('eye')}Preview commands</button>
                </div>
            </div>

            <section class="card" id="reg-step-preview" hidden>
                <div class="card-header">
                    <div class="card-header-title">${icon('terminal')}<h3>Review before applying</h3></div>
                    <span class="card-header-desc" id="reg-preview-target"></span>
                </div>
                <div class="card-body">
                    <dl class="kv kv-compact mb-3" id="reg-identity"></dl>
                    <div id="reg-preview"></div>
                    <details class="mt-3"><summary class="text-sm">Commands sent only if a step fails (rollback)</summary><pre class="code-block" id="reg-rollback"></pre></details>
                </div>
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
    const field = (name) => appView.querySelector(`[data-field="${name}"]`);
    let alive = true;
    let busy = false;
    let log = null;
    let templates = [];
    let flow = null;
    const defaults = loadDefaults(oltId);

    const num0 = (el) => (el.value === '' ? '' : Number(el.value));
    function read() {
        return {
            slot: num0(field('slot')), pon: num0(field('pon')), onuId: num0(field('onuId')),
            serial: field('serial').value.trim(), template: field('template').value,
            onuType: field('onuType').value, name: field('name').value.trim(),
            description: field('description').value.trim(), downProfile: field('downProfile').value,
            vlan: field('vlan').value.trim(), tcontProfile: field('tcontProfile').value, lanPort: field('lanPort').value,
            pppoeUsername: field('pppoeUsername').value.trim(), pppoePassword: field('pppoePassword').value,
            vlanProfile: field('vlanProfile').value
        };
    }
    function setValue(name, value) {
        const el = field(name);
        if (!el || value === undefined || value === null) return;
        const v = String(value);
        if (el.tagName === 'SELECT' && v && ![...el.options].some(o => o.value === v)) {
            el.insertAdjacentHTML('beforeend', `<option value="${esc(v)}">${esc(v)} (not found on this OLT)</option>`);
        }
        el.value = v;
    }
    function fillSelect(name, items, placeholder, label = (x) => x.name) {
        const el = field(name);
        const cur = el.value;
        el.innerHTML = `<option value="">${placeholder}</option>` + items.map(x => `<option value="${esc(x.name)}">${esc(label(x))}</option>`).join('');
        if (cur) setValue(name, cur);
    }

    // PPPoE fields exist only for a template that declares PPPoE (ZTE, OMCI
    // push); the LAN VLAN line only for the manual templates.
    function syncTemplate() {
        const pppoe = hasPppoe(templates, field('template').value);
        appView.querySelector('[data-role="pppoe"]').hidden = !pppoe;
        appView.querySelector('[data-role="lan"]').hidden = !hasLanVlan(templates, field('template').value);
        if (!pppoe) {
            field('pppoeUsername').value = '';
            field('pppoePassword').value = '';
            field('vlanProfile').value = '';
        }
    }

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
    const setIdHint = (t) => { appView.querySelector('[data-role="id-hint"]').textContent = t; };

    async function pickNextId() {
        const { slot, pon } = read();
        if (!slot || !pon) return;
        setIdHint('Reading the port…');
        try {
            const data = await oltSsh('olt-get-pon-onus', { oltId, slot, pon });
            if (!alive) return;
            if (data.nextFreeId) field('onuId').value = data.nextFreeId;
            setIdHint(data.usedIds.length ? `Used on this port: ${data.usedIds.join(', ')}` : 'No ONUs on this port yet.');
            flow?.invalidate();
        } catch (err) {
            if (alive) setIdHint(`Could not read the port: ${err.message}`);
        }
    }

    // The serial's vendor id picks the template (ZTEG / HWTC / FHTT) unless the
    // operator chose one by hand; PPPoE manual is never replaced automatically.
    let templateChosenByHand = false;
    function templateFromSerial() {
        if (templateChosenByHand || field('template').value === 'pppoe-manual') return;
        const id = templateForSerial(templates, field('serial').value.trim());
        if (id && field('template').value !== id) {
            field('template').value = id;
            syncTemplate();
            flow?.invalidate();
        }
    }

    async function loadTemplates() {
        templates = await oltSsh('olt-get-register-templates', { oltId });
        if (!alive) return;
        flow = createRegisterFlow({ oltId, templates, oltSsh, confirmDialog });
        fillSelect('template', templates.map(t => ({ name: t.id, label: t.label })), 'Choose a template…', (t) => t.label);
        setValue('template', defaults.template ?? '');
        templateFromSerial();
        syncTemplate();
    }

    async function loadProfiles() {
        try {
            const p = await oltSsh('olt-get-profiles', { oltId });
            if (!alive) return;
            fillSelect('onuType', p.onuTypes ?? [], 'Choose an ONU type…', (t) => t.description ? `${t.name} (${t.description})` : t.name);
            fillSelect('downProfile', p.traffic ?? [], 'Choose a traffic profile…');
            fillSelect('tcontProfile', p.tconts ?? [], 'Default (NO-LIMIT-UP)');
            fillSelect('vlanProfile', p.vlanProfiles ?? [], 'Choose a VLAN profile…', (v) => v.cvlan ? `${v.name} (CVLAN ${v.cvlan})` : v.name);
            setValue('onuType', defaults.onuType || ((p.onuTypes ?? []).some(t => t.name === 'ALL') ? 'ALL' : ''));
            setValue('downProfile', defaults.downProfile);
            setValue('tcontProfile', defaults.tcontProfile || ((p.tconts ?? []).some(t => t.name === 'NO-LIMIT-UP') ? 'NO-LIMIT-UP' : ''));
            setValue('vlanProfile', defaults.vlanProfile);
            syncTemplate();
        } catch (err) {
            if (alive) setStatus(`Could not load the OLT profiles: ${err.message}`, 'warning');
        }
    }

    async function preview() {
        if (busy || !flow) return;
        busy = true;
        const btn = $('btn-save');
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner"></span>Checking…';
        setStatus('');
        try {
            const res = await flow.preview(read());
            if (!alive) return;
            if (!res.ok && res.validation) {
                setStatus(`Not valid: ${res.validation.message}`, 'danger');
                field(res.validation.field)?.focus?.();
                return;
            }
            const t = res.target ?? {};
            $('reg-preview-target').textContent = `${t.ifName ?? ''} · ${t.serial ?? ''}`;
            $('reg-identity').innerHTML = [
                ['OLT', t.oltName], ['Interface', t.ifName], ['Serial', t.serial], ['ONU type', t.onuType], ['Template', res.vendor]
            ].map(([k, v]) => `<dt>${esc(k)}</dt><dd class="text-mono">${esc(v ?? '')}</dd>`).join('');
            $('reg-preview').innerHTML = previewHtml(res, {
                impacts: [
                    `Registers serial <strong class="text-mono">${esc(t.serial)}</strong> as ONU <strong class="text-mono">${esc(t.onuId)}</strong> on slot ${esc(t.slot)} / PON ${esc(t.pon)}.`,
                    'If a command fails after the ONU was created, it is removed again automatically (rollback below).',
                    'The change is not written to flash until you use “Save to Flash”.'
                ]
            });
            $('reg-rollback').textContent = (res.rollbackPreview ?? []).join('\n');
            const can = flow.canApply();
            $('btn-apply').disabled = !can;
            $('btn-apply').title = can ? '' : 'Fix the preflight errors first';
            setStep(1);
        } catch (err) {
            if (alive) setStatus(err.message, 'danger');
        } finally {
            busy = false;
            btn.disabled = false;
            btn.innerHTML = `${icon('eye')}Preview commands`;
        }
    }

    async function apply() {
        if (busy || !flow?.canApply()) return;
        const values = flow.pending.values;
        busy = true;
        const btn = $('btn-apply');
        try {
            btn.disabled = true;
            $('btn-edit-again').disabled = true;
            btn.innerHTML = '<span class="spinner"></span>Applying…';
            setStep(2);
            const res = await flow.apply();
            if (!alive) return;
            if (res === null) { setStep(1); return; }      // cancelled: nothing was sent

            if (res.onuIndex && res.applied) {
                if (log) log.setOnuIndex(res.onuIndex);
                else log = mountOnuConfigLog($('reg-log'), { oltId, onuIndex: res.onuIndex });
            }
            $('reg-result').innerHTML = resultHtml(res);
            const applied = isApplied(res);
            setStep(3, { error: !applied });
            if (applied) {
                saveDefaults(oltId, values);
                toast({ title: 'ONU registered', message: values.name || values.serial, tone: 'success' });
                $('btn-open-onu').hidden = false;
                $('btn-open-onu').href = `#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(res.onuIndex)}`;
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

    appView.querySelectorAll('#reg-step-form input, #reg-step-form select').forEach(el => {
        el.addEventListener('input', () => flow?.invalidate());
        el.addEventListener('change', () => flow?.invalidate());
    });
    field('template').addEventListener('change', () => { templateChosenByHand = true; syncTemplate(); });
    field('serial').addEventListener('input', templateFromSerial);
    if (defaults.vlan) field('vlan').value = defaults.vlan;
    if (defaults.lanPort) field('lanPort').value = defaults.lanPort;
    field('slot').addEventListener('change', pickNextId);
    field('pon').addEventListener('change', pickNextId);
    appView.querySelector('[data-role="next-id"]').onclick = pickNextId;
    $('btn-save').onclick = preview;
    $('btn-apply').onclick = apply;
    $('btn-edit-again').onclick = () => { flow?.backToForm(); setStep(0); };
    $('btn-register-another').onclick = () => {
        flow?.invalidate();
        ['serial', 'name', 'description', 'pppoeUsername', 'pppoePassword', 'onuId'].forEach(f => { field(f).value = ''; });
        $('btn-open-onu').hidden = true;
        setStatus('');
        setStep(0);
        pickNextId();
    };
    $('btn-cancel').onclick = $('btn-back').onclick = $('btn-done').onclick = () => { window.location.hash = backHash; };

    field('slot').value = params.get('slot') ?? '';
    field('pon').value = params.get('pon') ?? '';
    field('serial').value = params.get('serial') ?? '';

    store.init();
    setStep(0);
    loadTemplates().then(loadProfiles).catch(err => { if (alive) setStatus(`Could not load the templates: ${err.message}`, 'danger'); });
    pickNextId();

    return () => { alive = false; log?.destroy(); };
}
