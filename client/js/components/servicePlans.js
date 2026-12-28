// Service plans: how a plan is written, and the dialog that gives one plan to
// one or many ONUs. Used by the billing page, the ONU list and the ONU page.

import { api } from '../utils/api.js';
import { store } from '../core/store.js';
import { esc, openDialog, toast } from '../utils/ui.js';

export function money(amount, currency = 'IDR') {
    const digits = Number.isInteger(Number(amount)) ? 0 : 2;
    return new Intl.NumberFormat(currency === 'IDR' ? 'id-ID' : undefined, { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
}

export function planSpeed(plan) {
    if (plan.downloadMbps == null && plan.uploadMbps == null) return '';
    return `${plan.downloadMbps ?? '–'} / ${plan.uploadMbps ?? '–'} Mbps`;
}

/** onus: [{ oltId, index }]. Resolves true when something was changed. */
export async function openAssignPlan(onus, { currentId = null } = {}) {
    let data;
    try { data = await api('/api/billing/plans'); } catch (err) { toast({ title: 'Could not load the plans', message: err.message, tone: 'danger' }); return false; }
    const plans = data.plans.filter(p => p.active || p.id === currentId);
    const many = onus.length > 1;

    return new Promise((resolve) => {
        const dlg = openDialog({
            title: many ? `Service plan for ${onus.length} ONUs` : 'Service plan',
            description: many ? 'All selected ONUs get this plan. A plan they already have is replaced.' : '',
            iconName: 'tag',
            body: `
                <label class="input-label" for="plan-choice">Plan</label>
                <select id="plan-choice" class="input-field w-fill">
                    <option value="" ${currentId == null ? 'selected' : ''} ${many ? 'disabled' : ''}>${many ? 'Choose a plan…' : 'No plan'}</option>
                    ${plans.map(p => `<option value="${p.id}" ${p.id === currentId ? 'selected' : ''}>${esc([p.name, planSpeed(p), money(p.price, data.currency)].filter(Boolean).join(' · '))}</option>`).join('')}
                    ${many ? '<option value="none">Remove the plan</option>' : ''}
                </select>
                ${plans.length ? '' : '<p class="text-sm text-muted mt-2">There are no plans yet. Add one under Billing → Service Plans.</p>'}
                <div class="form-error mt-2" role="alert"></div>`,
            footer: '<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">Save</button>',
            onClose: (changed) => resolve(changed === true)
        });
        const ok = dlg.footer.querySelector('[data-role="ok"]');
        const error = dlg.body.querySelector('.form-error');
        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close(false);
        ok.onclick = async () => {
            const v = dlg.body.querySelector('#plan-choice').value;
            if (many && !v) { error.textContent = 'Choose a plan.'; return; }
            ok.disabled = true;
            error.textContent = '';
            try {
                const r = await api('/api/billing/assign', { method: 'POST', body: { planId: Number(v) || null, onus } });
                toast({ title: Number(v) ? 'Plan assigned' : 'Plan removed', message: `${r.updated} ONU${r.updated === 1 ? '' : 's'}`, tone: 'success' });
                new Set(onus.map(o => o.oltId)).forEach(id => store.send('get-olt-detail', { id }));
                dlg.close(true);
            } catch (err) {
                error.textContent = err.message;
                ok.disabled = false;
            }
        };
    });
}
