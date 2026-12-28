// Preview → confirm → apply logic of the simplified Register ONU page, without
// any DOM so it can be tested on its own. The page renders; this decides what
// is sent. Command lines are never built here: the backend renders them from
// the template (src/olt/ssh/onuRegisterTemplates.js) and returns them masked.

export const ACTION = 'olt-register-onu-template';

// Fields every template needs, and the extra ones of a template with PPPoE.
export const BASE_FIELDS = ['slot', 'pon', 'onuId', 'serial', 'template', 'onuType', 'name', 'description', 'downProfile', 'vlan', 'tcontProfile'];
export const PPPOE_FIELDS = ['pppoeUsername', 'pppoePassword', 'vlanProfile'];
// Manual (bridge) templates: which LAN port gets `vlan port <port> mode tag vlan <vlan>`.
export const LAN_FIELDS = ['lanPort'];

export function hasPppoe(templates, templateId) {
    return !!templates.find(t => t.id === templateId)?.capabilities?.pppoe;
}

export function hasLanVlan(templates, templateId) {
    return !!templates.find(t => t.id === templateId)?.capabilities?.lanVlan;
}

// Template for a serial's vendor id (ZTEG / HWTC / FHTT), or '' when unknown.
export function templateForSerial(templates, serial) {
    const prefix = String(serial ?? '').slice(0, 4).toUpperCase();
    return (prefix.length === 4 && templates.find(t => t.serialPrefix && t.serialPrefix === prefix)?.id) || '';
}

export function visibleFields(templates, templateId) {
    return [
        ...BASE_FIELDS,
        ...(hasPppoe(templates, templateId) ? PPPOE_FIELDS : []),
        ...(hasLanVlan(templates, templateId) ? LAN_FIELDS : [])
    ];
}

// Only the fields of the chosen template are sent: PPPoE values typed for one
// template are never carried over to a template without PPPoE.
export function valuesToSend(templates, values) {
    const out = {};
    for (const f of visibleFields(templates, values.template)) out[f] = values[f] ?? '';
    return out;
}

// state: 'form' | 'preview' | 'applying' | 'result'
export function createRegisterFlow({ oltId, templates, oltSsh, confirmDialog }) {
    let pending = null;     // { values, res } of the last successful preview
    let state = 'form';

    return {
        get state() { return state; },
        get pending() { return pending; },

        // Any edit after a preview makes it stale: apply needs a new preview.
        invalidate() { pending = null; if (state === 'preview') state = 'form'; },
        backToForm() { state = 'form'; },

        // Dry run only. Returns the backend reply; nothing is applied.
        async preview(values) {
            const form = valuesToSend(templates, values);
            const res = await oltSsh(ACTION, { oltId, form, dryRun: true }, { timeoutMs: 120000 });
            if (!res.ok && res.validation) { pending = null; return res; }
            pending = { values: form, res };
            state = 'preview';
            return res;
        },

        canApply() {
            return !!pending && pending.res.ok && !!pending.res.planToken && !(pending.res.preflight?.errors?.length);
        },

        // Asks for explicit confirmation, then sends the previewed values with
        // the preview's token. Returns null when nothing was sent.
        async apply() {
            if (!this.canApply() || state === 'applying') return null;
            const { values, res } = pending;
            const ok = await confirmDialog({
                title: 'Apply registration to the OLT?',
                message: `${res.preview?.length ?? 0} reviewed commands will be sent to ${res.target?.oltName ?? 'the OLT'} for ${res.target?.ifName ?? ''} (${res.target?.serial ?? ''}).`,
                confirmLabel: 'Apply now',
                tone: 'warning'
            });
            if (!ok) return null;

            state = 'applying';
            try {
                const out = await oltSsh(ACTION, { oltId, form: values, planToken: res.planToken }, { timeoutMs: 180000 });
                state = 'result';
                pending = null;          // a token is used once
                return out;
            } catch (err) {
                state = 'result';
                pending = null;
                throw err;
            }
        }
    };
}
