// Template-based ONU registration for the ZTE C300 (simplified Register ONU form).
//
// The browser sends only *values*. Every command line is rendered here, from
// one shared renderer, out of validated fields and the explicit capabilities
// of the chosen template. Nothing in this module talks to an OLT: the result is
// a plan in the same shape as zteConfig.buildRegisterPlan, executed by the
// existing oltSshManager.executePlan (same SSH session, same rollback, same
// config-job audit log).
//
// The command structure of the three templates comes from the system owner's
// specification (2026-12-22). The administrator confirmed on 2026-12-22 that
// `gemport 1 name HSI tcont 1`, `security-mgmt 3 mode forward state enable
// ingress-type wan protocol web https` and `end` are valid on the ZTE C300.
// The templates never run `write`: Save to Flash stays a separate action.
//
// 2026-12-25 (system owner): ZTE ONUs get the PPPoE pushed by OMCI (wan-ip +
// veip hybrid + security-mgmt); Huawei / FiberHome / "PPPoE manual" ONUs are
// registered as a plain HSI service with `vlan port veip_1 mode tag vlan <vlan>`
// (or `vlan port eth_0/1 ...`, or no such line, chosen per registration for
// firmware that refuses one of them) and never get wan-ip / security-mgmt: the
// PPPoE login is set on the ONU itself. ONU type defaults to `ALL`; VLAN and
// the upstream T-CONT profile are fields with the former fixed values as
// defaults. The template is picked from the serial's vendor id when the form
// does not name one (ZTEG / HWTC / FHTT).

const crypto = require('crypto');
const cli = require('./zteCli.js');
const { PlanError, check, mask } = require('./zteConfig.js');

// HSI service names (fixed) and the defaults of the editable VLAN / upstream
// T-CONT profile / ONU type (owner specification).
const SERVICE = Object.freeze({
    tcontName: 'HSI',
    tcontProfile: 'NO-LIMIT-UP',
    gemportName: 'HSI',
    serviceName: 'HSI',
    vlan: 255,
    onuType: 'ALL'
});

// LAN-side VLAN line of the manual (bridge) templates:
//   veip_1  -> vlan port veip_1 mode tag vlan <vlan>   (default)
//   eth_0/1 -> vlan port eth_0/1 mode tag vlan <vlan>  (firmware that refuses veip_1)
//   none    -> no vlan port line
const LAN_PORTS = Object.freeze({ 'veip_1': 'veip_1', 'eth_0/1': 'eth_0/1', none: null });
const DEFAULT_LAN_PORT = 'veip_1';

// Vendor capabilities are explicit: a template only renders what it declares.
const TEMPLATES = Object.freeze({
    'zte-pppoe': Object.freeze({
        id: 'zte-pppoe',
        vendor: 'ZTE',
        label: 'ZTE — PPPoE on the ONU',
        serialPrefix: 'ZTEG',
        capabilities: Object.freeze({ pppoe: true, veip: true, webManagement: true, lanVlan: false })
    }),
    huawei: Object.freeze({
        id: 'huawei',
        vendor: 'Huawei',
        label: 'Huawei — PPPoE manual on the ONU',
        serialPrefix: 'HWTC',
        capabilities: Object.freeze({ pppoe: false, veip: false, webManagement: false, lanVlan: true })
    }),
    fiberhome: Object.freeze({
        id: 'fiberhome',
        vendor: 'FiberHome',
        label: 'FiberHome — PPPoE manual on the ONU',
        serialPrefix: 'FHTT',
        capabilities: Object.freeze({ pppoe: false, veip: false, webManagement: false, lanVlan: true })
    }),
    'pppoe-manual': Object.freeze({
        id: 'pppoe-manual',
        vendor: 'Any vendor',
        label: 'PPPoE manual (any vendor) — no OMCI push',
        serialPrefix: null,
        capabilities: Object.freeze({ pppoe: false, veip: false, webManagement: false, lanVlan: true })
    })
});

// Serial vendor id -> template, used when the form does not choose one.
function templateForSerial(serial) {
    const prefix = String(serial ?? '').slice(0, 4).toUpperCase();
    const t = Object.values(TEMPLATES).find(x => x.serialPrefix && x.serialPrefix === prefix);
    return t ? t.id : null;
}

// Words that identify a vendor in an ONU type name or its description on the
// OLT (`show onu-type gpon`). Used for a compatibility warning only.
const VENDOR_HINTS = Object.freeze({
    'zte-pppoe': /\bZTE|^F\d{3}|ZXHN/i,
    huawei: /HUAWEI|^HG\d|^HS\d|^EG\d|^HW/i,
    fiberhome: /FIBERHOME|^FH|^AN5506|^HG6/i
});

// GPON serial: 4-letter vendor id + 8 hex digits (e.g. ZTEGC1234567).
const SERIAL_RE = /^[A-Za-z]{4}[0-9A-Fa-f]{8}$/;

function templateOf(id) {
    const t = Object.prototype.hasOwnProperty.call(TEMPLATES, id) ? TEMPLATES[id] : null;
    if (!t) throw new PlanError('Template: choose ZTE, Huawei, FiberHome or PPPoE manual', 'template');
    return t;
}

const str = (v) => (v === undefined || v === null ? '' : String(v));

// Rejects anything that is not a plain single-line value before the regex
// rules run, so the reason given to the operator is precise.
function singleLine(value, field) {
    if (/[\r\n\u0000-\u001f\u007f]/.test(value)) {
        throw new PlanError('Line breaks and control characters are not allowed', field);
    }
    return value;
}

function int(value, min, max, field, label) {
    const s = str(value).trim();
    if (!/^\d+$/.test(s)) throw new PlanError(`${label} must be a whole number`, field);
    const n = Number(s);
    if (n < min || n > max) throw new PlanError(`${label} must be ${min}-${max}`, field);
    return n;
}

// Validated, normalised input. Throws PlanError (with .field) on the first problem.
function normalizeTemplateInput(input = {}) {
    // No template chosen: take it from the serial's vendor id (ZTEG / HWTC / FHTT).
    const chosen = str(input.template).trim() || templateForSerial(str(input.serial).trim()) || '';
    if (!chosen) {
        throw new PlanError('Template: the serial has no known vendor id (ZTEG / HWTC / FHTT). Choose a template, e.g. PPPoE manual.', 'template');
    }
    const template = templateOf(chosen);
    const caps = template.capabilities;

    const slot = int(input.slot, 1, cli.MAX_SLOT, 'slot', 'Slot');
    const pon = int(input.pon, 1, cli.MAX_PON, 'pon', 'PON port');
    const onuId = int(input.onuId, 1, 128, 'onuId', 'ONU ID');

    const serial = singleLine(str(input.serial).trim(), 'serial');
    if (!SERIAL_RE.test(serial)) {
        throw new PlanError('Serial: 4 letters followed by 8 hex digits, e.g. ZTEGC1234567', 'serial');
    }

    const onuType = check('onuType', singleLine(str(input.onuType).trim() || SERVICE.onuType, 'onuType'), 'onuType');
    const name = check('name', singleLine(str(input.name).trim(), 'name'), 'name');

    const description = singleLine(str(input.description).trim(), 'description');
    if (!description) throw new PlanError('Description is required', 'description');
    check('description', description, 'description');

    const downProfile = check('profile', singleLine(str(input.downProfile).trim(), 'downProfile'), 'downProfile');
    const tcontProfile = check('profile', singleLine(str(input.tcontProfile).trim() || SERVICE.tcontProfile, 'tcontProfile'), 'tcontProfile');
    const vlanText = str(input.vlan).trim();
    const vlan = vlanText ? int(vlanText, 1, 4094, 'vlan', 'VLAN') : SERVICE.vlan;

    let lanPort = null;
    const lanText = str(input.lanPort).trim();
    if (caps.lanVlan) {
        const key = lanText || DEFAULT_LAN_PORT;
        if (!Object.prototype.hasOwnProperty.call(LAN_PORTS, key)) {
            throw new PlanError('LAN VLAN port: choose veip_1, eth_0/1 or none', 'lanPort');
        }
        lanPort = LAN_PORTS[key];
    } else if (lanText) {
        throw new PlanError(`The ${template.vendor} template has no LAN VLAN line: leave lanPort empty`, 'lanPort');
    }

    let pppoe = null;
    if (caps.pppoe) {
        const username = str(input.pppoeUsername).trim();
        const password = str(input.pppoePassword);
        const vlanProfile = str(input.vlanProfile).trim();
        if (!username) throw new PlanError('PPPoE username is required for the ZTE PPPoE template', 'pppoeUsername');
        if (!password) throw new PlanError('PPPoE password is required for the ZTE PPPoE template', 'pppoePassword');
        if (!vlanProfile) throw new PlanError('VLAN profile is required for the ZTE PPPoE template', 'vlanProfile');
        pppoe = {
            username: check('pppoeUser', singleLine(username, 'pppoeUsername'), 'pppoeUsername'),
            password: check('pppoePass', singleLine(password, 'pppoePassword'), 'pppoePassword'),
            vlanProfile: check('profile', singleLine(vlanProfile, 'vlanProfile'), 'vlanProfile')
        };
    } else {
        // Never silently drop or reuse PPPoE values for a template without PPPoE.
        for (const f of ['pppoeUsername', 'pppoePassword', 'vlanProfile']) {
            if (str(input[f]).trim()) {
                throw new PlanError(`The ${template.vendor} template has no PPPoE: leave ${f} empty`, f);
            }
        }
    }

    return {
        template, slot, pon, onuId,
        serial: serial.toUpperCase(),
        onuType, name, description, downProfile, tcontProfile, vlan, lanPort, pppoe
    };
}

const step = (command, mode) => ({ command, mode });

// The one renderer for every template. Capabilities decide the optional lines.
function renderSteps(p) {
    const caps = p.template.capabilities;
    const oltIf = cli.oltIfName(p.slot, p.pon);
    const onuIf = cli.onuIfName(p.slot, p.pon, p.onuId);
    const s = [];

    s.push(step('configure terminal', 'config'));

    s.push(step(`interface ${oltIf}`, 'olt-if'));
    s.push(step(`onu ${p.onuId} type ${p.onuType} sn ${p.serial}`, 'olt-if'));
    s.push(step('exit', 'olt-if'));

    s.push(step(`interface ${onuIf}`, 'onu-if'));
    s.push(step(`name ${p.name}`, 'onu-if'));
    s.push(step(`description ${p.description}`, 'onu-if'));
    s.push(step(`tcont 1 name ${SERVICE.tcontName} profile ${p.tcontProfile}`, 'onu-if'));
    s.push(step(`gemport 1 name ${SERVICE.gemportName} tcont 1`, 'onu-if'));
    s.push(step(`gemport 1 traffic-limit downstream ${p.downProfile}`, 'onu-if'));
    s.push(step(`service-port 1 vport 1 user-vlan ${p.vlan} vlan ${p.vlan}`, 'onu-if'));
    s.push(step('exit', 'onu-if'));

    s.push(step(`pon-onu-mng ${onuIf}`, 'mng'));
    s.push(step(`service ${SERVICE.serviceName} gemport 1 vlan ${p.vlan}`, 'mng'));
    if (caps.pppoe) {
        s.push(step(`wan-ip 1 mode pppoe username ${p.pppoe.username} password ${p.pppoe.password} vlan-profile ${p.pppoe.vlanProfile} host 1`, 'mng'));
    }
    if (caps.veip) s.push(step('vlan port veip_1 mode hybrid', 'mng'));
    if (caps.webManagement) s.push(step('security-mgmt 3 mode forward state enable ingress-type wan protocol web https', 'mng'));
    if (caps.lanVlan && p.lanPort) s.push(step(`vlan port ${p.lanPort} mode tag vlan ${p.vlan}`, 'mng'));
    s.push(step('exit', 'mng'));

    s.push(step('end', 'config'));

    for (const st of s) cli.assertSingleLine(st.command);
    return { steps: s, oltIf, onuIf };
}

// Per-process key: a preview token proves that the commands about to be sent
// are exactly the ones the operator reviewed. It is an HMAC, so the browser
// learns nothing about the (masked) password from it. A restart invalidates
// every open preview; the operator simply previews again.
const TOKEN_KEY = crypto.randomBytes(32);

function planToken(oltId, steps) {
    return crypto.createHmac('sha256', TOKEN_KEY)
        .update(JSON.stringify({ oltId: String(oltId), commands: steps.map(st => st.command) }))
        .digest('hex');
}

function tokensEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]{64}$/.test(a)) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

const REGISTER_FAILURE_OUTPUT = /Invalid input|\bONU\b[^\n]*\bexists?\b|already exist/i;

function buildTemplatePlan(input, { oltId = null } = {}) {
    const p = normalizeTemplateInput(input);
    const { steps, oltIf, onuIf } = renderSteps(p);

    const rollback = [
        step('configure terminal', 'config'),
        step(`interface ${oltIf}`, 'olt-if'),
        step(`no onu ${p.onuId}`, 'olt-if'),
        step('exit', 'olt-if'),
        step('exit', 'config')
    ];

    return {
        kind: 'register',              // executePlan: rollback = remove the half-registered ONU
        template: p.template.id,
        vendor: p.template.vendor,
        slot: p.slot, pon: p.pon, onuId: p.onuId,
        onuIndex: cli.onuIndexOf(p.slot, p.pon, p.onuId),
        oltIf, onuIf,
        serial: p.serial,
        onuType: p.onuType,
        pppoeUsername: p.pppoe?.username ?? null,
        lanPort: p.lanPort,
        // Output that means the line failed even without %Error / %Code
        // (oltSshManager.runSteps): the operator must never see "success"
        // for a registration the OLT refused.
        failureOutput: REGISTER_FAILURE_OUTPUT,
        // what the OLT must already have (checked read-only before applying)
        references: {
            onuType: p.onuType,
            tcontProfile: p.tcontProfile,
            trafficProfile: p.downProfile,
            vlan: p.vlan,
            vlanProfile: p.pppoe?.vlanProfile ?? null
        },
        steps,
        rollback,
        createdAfterStep: steps.findIndex(st => st.command.startsWith('onu ')),
        preview: steps.map(st => mask(st.command)),
        rollbackPreview: rollback.map(st => st.command),
        token: planToken(oltId, steps)
    };
}

// Read-only checks of the references against what the OLT reported
// (oltSshManager.getRegistrationProfiles). Missing => error, never substituted.
function checkReferences(plan, profiles) {
    const errors = [];
    const warnings = [];
    const r = plan.references;
    const names = (list) => new Set((list ?? []).map(x => x.name));

    if (!names(profiles.onuTypes).has(r.onuType)) {
        errors.push(`ONU type ${r.onuType} is not defined on this OLT (show onu-type gpon)`);
    }
    if (!names(profiles.tconts).has(r.tcontProfile)) {
        errors.push(`T-CONT profile ${r.tcontProfile} is not defined on this OLT`);
    }
    if (!names(profiles.traffic).has(r.trafficProfile)) {
        errors.push(`Traffic profile ${r.trafficProfile} is not defined on this OLT`);
    }
    if (!(profiles.vlans ?? []).includes(r.vlan)) {
        errors.push(`VLAN ${r.vlan} is not defined on this OLT`);
    }
    if (r.vlanProfile && !names(profiles.vlanProfiles).has(r.vlanProfile)) {
        errors.push(`VLAN profile ${r.vlanProfile} is not defined on this OLT`);
    }

    const prefix = TEMPLATES[plan.template]?.serialPrefix;
    if (prefix && !plan.serial.startsWith(prefix)) {
        warnings.push(`Serial ${plan.serial} does not start with ${prefix}, the usual ${plan.vendor} vendor id. Check the template.`);
    }
    // Compatibility of the selected ONU type with the template's vendor. The OLT
    // does not report ONU capabilities (PPPoE / VEIP) in `show onu-type gpon`,
    // so this can only warn; it never changes the type.
    const type = (profiles.onuTypes ?? []).find(x => x.name === r.onuType);
    const hint = VENDOR_HINTS[plan.template];
    // `ALL` is the generic type of the owner's templates: no vendor to compare.
    if (type && hint && type.name !== SERVICE.onuType && !hint.test(type.name) && !hint.test(type.description ?? '')) {
        warnings.push(`ONU type ${type.name}${type.description ? ` (${type.description})` : ''} does not look like a ${plan.vendor} type. Check that it matches the ONU and the template.`);
    }
    return { errors, warnings };
}

// For the browser: what each template needs and renders.
function describeTemplates() {
    return Object.values(TEMPLATES).map(t => ({
        id: t.id, vendor: t.vendor, label: t.label, serialPrefix: t.serialPrefix,
        capabilities: { ...t.capabilities },
        defaults: { onuType: SERVICE.onuType, vlan: SERVICE.vlan, tcontProfile: SERVICE.tcontProfile, lanPort: t.capabilities.lanVlan ? DEFAULT_LAN_PORT : null },
        lanPorts: t.capabilities.lanVlan ? Object.keys(LAN_PORTS) : []
    }));
}

module.exports = {
    TEMPLATES, SERVICE, VENDOR_HINTS, LAN_PORTS,
    normalizeTemplateInput, buildTemplatePlan, checkReferences, describeTemplates, templateForSerial,
    planToken, tokensEqual
};
