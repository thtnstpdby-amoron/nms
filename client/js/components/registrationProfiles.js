// Registration profiles, SA(HAL) only: how a ZTE OLT registers the ONU of a
// client with a given plan. The names offered are read from a ZTE OLT.

import { store } from '../core/store.js';
import { api } from '../utils/api.js';
import { oltSsh } from '../utils/oltSsh.js';
import { esc, icon, emptyState, confirmDialog, openDialog, toast, fmtNumber } from '../utils/ui.js';

const URL = '/api/billing/registration-profiles';
const zteOlts = () => (store.olts ?? []).filter(o => o.vendorProfile === 'zte300');

export function mountRegistrationProfiles(el, { onChange }) {
    let profiles = null, alive = true;
    el.innerHTML = `<section class="card"><div class="card-header"><div class="card-header-title">${icon('sliders')}<h3>Registration profiles</h3></div>
        <div class="card-header-actions"><button type="button" class="btn btn-sm btn-primary" data-act="add">${icon('plus', { size: 14 })}Add profile</button></div></div>
        <div class="card-body"><p class="text-sm text-muted">Only for ZTE OLTs. A plan uses one of these, so that a technician can register the ONU of a new client with one button.</p></div>
        <div class="table-scroll"><table class="data-table"><thead><tr><th>Profile</th><th>Upload / download profile</th><th>VLAN</th><th>VLAN profile</th><th class="align-right">Plans</th><th class="align-right">Actions</th></tr></thead><tbody></tbody></table></div></section>`;
    const body = el.querySelector('tbody');

    async function load() {
        try { ({ profiles } = await api(URL)); } catch (err) {
            if (alive) body.innerHTML = `<tr class="empty-state"><td colspan="6">${emptyState({ iconName: 'alertCircle', title: 'Could not load', desc: esc(err.message) })}</td></tr>`;
            return;
        }
        if (!alive) return;
        onChange(profiles);
        body.innerHTML = profiles.length ? profiles.map(p => `<tr class="data-row" data-id="${p.id}"><td><strong>${esc(p.name)}</strong><div class="text-xs text-muted">ONU type ${esc(p.onuType)}</div></td>
            <td class="text-mono">${esc(p.tcontProfile)} / ${esc(p.downProfile)}</td><td>${p.vlan}</td><td class="text-mono">${esc(p.vlanProfile ?? '—')}</td><td class="align-right td-num">${fmtNumber(p.planCount)}</td>
            <td class="align-right"><div class="table-actions"><button type="button" class="btn btn-sm" data-act="edit">Edit</button><button type="button" class="btn btn-sm btn-danger-outline" data-act="delete">Delete</button></div></td></tr>`).join('')
            : `<tr class="empty-state"><td colspan="6">${emptyState({ iconName: 'sliders', title: 'No registration profiles yet', desc: 'Add one, then choose it in a plan.' })}</td></tr>`;
    }

    function form(p = null) {
        const olts = zteOlts();
        const field = (name, label, value, hint = '') => `<div class="input-group"><label for="rp-${name}">${label}</label><input class="input-field" id="rp-${name}" data-f="${name}" maxlength="64" value="${esc(value ?? '')}" list="rp-${name}-list" autocomplete="off"><datalist id="rp-${name}-list"></datalist>${hint ? `<span class="field-hint">${hint}</span>` : ''}</div>`;
        const dlg = openDialog({
            title: p ? `Edit ${esc(p.name)}` : 'Add registration profile', width: 640,
            body: `<div class="form-stack stack">
                <div class="flex-row gap-2">${olts.length > 1 ? `<select class="input-field" data-role="olt" aria-label="OLT">${olts.map(o => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join('')}</select>` : ''}<span class="text-sm text-muted grow" data-role="read" role="status"></span></div>
                ${field('name', 'Name', p?.name, 'For example: Home 20 Mbps')}
                <div class="form-grid">
                    ${field('tcontProfile', 'Upload profile (T-CONT)', p?.tcontProfile ?? 'NO-LIMIT-UP')}
                    ${field('downProfile', 'Download profile (traffic)', p?.downProfile)}
                    ${field('vlan', 'VLAN', p?.vlan ?? 255)}
                    ${field('vlanProfile', 'VLAN profile', p?.vlanProfile, 'For ZTE ONUs. They get the PPPoE login from the OLT.')}
                    ${field('onuType', 'ONU type', p?.onuType ?? 'ALL')}
                    <div class="input-group"><label for="rp-lanPort">LAN port</label><select class="input-field" id="rp-lanPort" data-f="lanPort">${[['veip_1', 'veip_1 (usual)'], ['eth_0/1', 'eth_0/1'], ['none', 'none']].map(([v, l]) => `<option value="${v}" ${v === (p?.lanPort ?? 'veip_1') ? 'selected' : ''}>${l}</option>`).join('')}</select><span class="field-hint">For ONUs of other makes, like Huawei and FiberHome.</span></div>
                </div><div class="form-error" role="alert"></div></div>`,
            footer: '<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">Save</button>'
        });
        const f = (name) => dlg.body.querySelector(`[data-f="${name}"]`);
        const said = dlg.body.querySelector('[data-role="read"]'), pick = dlg.body.querySelector('[data-role="olt"]');
        async function readOlt() {
            const olt = pick ? olts.find(o => String(o.id) === pick.value) : olts[0];
            if (!olt) { said.textContent = 'There is no ZTE OLT to read the names from. Type them exactly as on the OLT.'; return; }
            said.textContent = `Reading the names from ${olt.name}…`;
            try {
                const d = await oltSsh('olt-get-profiles', { oltId: olt.id });
                const names = { tcontProfile: d.tconts, downProfile: d.traffic, vlanProfile: d.vlanProfiles, onuType: d.onuTypes, vlan: (d.vlans ?? []).map(v => ({ name: v })) };
                for (const [k, list] of Object.entries(names)) { const out = dlg.body.querySelector(`#rp-${k}-list`); if (out) out.innerHTML = (list ?? []).map(x => `<option value="${esc(x.name)}"></option>`).join(''); }
                said.textContent = `The fields offer the names of ${olt.name}.`;
            } catch (err) { said.textContent = `Could not read the names (${err.message}). Type them exactly as on the OLT.`; }
        }
        if (pick) pick.onchange = readOlt;
        readOlt();
        const ok = dlg.footer.querySelector('[data-role="ok"]');
        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close();
        ok.onclick = async () => {
            ok.disabled = true;
            try {
                await api(p ? `${URL}/${p.id}` : URL, { method: p ? 'PATCH' : 'POST', body: Object.fromEntries([...dlg.body.querySelectorAll('[data-f]')].map(e => [e.dataset.f, e.value.trim()])) });
                dlg.close();
                load();
            } catch (err) { dlg.body.querySelector('.form-error').textContent = err.message; ok.disabled = false; }
        };
    }

    el.addEventListener('click', async (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        const p = profiles?.find(x => String(x.id) === e.target.closest('tr')?.dataset.id);
        if (act === 'add') form();
        else if (act === 'edit' && p) form(p);
        else if (act === 'delete' && p) {
            if (!await confirmDialog({ title: 'Delete registration profile?', message: `<strong>${esc(p.name)}</strong> is deleted. This works only when no plan uses it. ONUs that are registered already stay as they are.`, tone: 'danger', confirmLabel: 'Delete profile' })) return;
            try { await api(`${URL}/${p.id}`, { method: 'DELETE' }); } catch (err) { toast({ title: 'Not deleted', message: err.message, tone: 'danger' }); }
            load();
        }
    });
    load();
    return () => { alive = false; };
}
