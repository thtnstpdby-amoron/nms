// The installation part of a job: correct the client's place on the map, and
// register the ONU on a ZTE OLT with one button.

import { api } from '../utils/api.js';
import { createLocationPicker } from './locationPicker.js';
import { esc, icon, emptyState, openDialog, toast, fmtDateTime } from '../utils/ui.js';

const MISSING = {
    plan: 'The client has no service plan.',
    profile: 'The plan of the client has no registration profile (Service Plans).',
    pppoe: 'The client has no PPPoE login. A ZTE ONU needs it.'
};

/** The card on the job page. `job` and `installation` as /api/jobs/:id answers them. */
export function installationHtml({ job: j, installation: i }) {
    if (j.type !== 'installation') return '';
    const line = (tone, name, text) => `<div class="alert alert-${tone}">${icon(name, { size: 18 })}<div class="alert-body"><div class="alert-text">${text}</div></div></div>`;
    let body;
    if (j.onu) body = line('success', 'checkCircle', `ONU <strong class="text-mono">${esc(j.onu.serial)}</strong> was registered by ${esc(j.onu.by ?? '')}, ${esc(fmtDateTime(j.onu.at))}.${i && !i.hasDevice ? ' It is not linked to the client: SA(HAL) has to choose the device in the client form.' : ' The signal is shown a few minutes later.'}`);
    else if (!i) body = '<p class="text-muted">No client.</p>';
    else if (i.hasDevice) body = '<p class="text-muted">This client already has an ONU.</p>';
    else if (i.automatic) body = '<p class="text-muted">The OLT of this client registers an ONU by itself. Connect the ONU and wait until it is online.</p>';
    else if (i.missing.length) body = line('warning', 'alertCircle', `<strong>SA(HAL) still has to prepare this:</strong><br>${i.missing.map(m => esc(MISSING[m] ?? m)).join('<br>')}`);
    else body = '<p class="text-muted">Connect the ONU to the fibre and switch it on. Then register it.</p>';
    // The login is only needed for a ZTE ONU: without it the others still work.
    const can = j.canWork && i && !i.automatic && !i.hasDevice && !j.onu && !i.missing.some(m => m !== 'pppoe');
    return `<section class="card" id="job-installation"><div class="card-header"><div class="card-header-title">${icon('onu')}<h3>Installation</h3></div>
        <div class="card-header-actions">${j.canWork && i ? `<button type="button" class="btn btn-sm" data-act="place">${icon('mapPin', { size: 14 })}Set the place</button>` : ''}${can ? `<button type="button" class="btn btn-sm btn-primary" data-act="onu">${icon('onu', { size: 14 })}Register ONU</button>` : ''}</div></div><div class="card-body">${body}</div></section>`;
}

/** Resolves true when the place was saved. */
export function openPlaceDialog(jobId, client) {
    return new Promise((resolve) => {
        const near = client.way?.odpLatitude != null ? { lat: client.way.odpLatitude, lng: client.way.odpLongitude } : null;
        const picker = createLocationPicker({ latitude: client.latitude, longitude: client.longitude, near, height: 340 });
        const dlg = openDialog({
            title: `Place of ${esc(client.name)}`, width: 640, body: '<div data-role="picker"></div><div class="form-error mt-2" role="alert"></div>',
            footer: '<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">Save</button>',
            onClose: (r) => { picker.destroy(); resolve(r === true); }
        });
        dlg.body.querySelector('[data-role="picker"]').appendChild(picker.element);
        const ok = dlg.footer.querySelector('[data-role="ok"]'), error = dlg.body.querySelector('.form-error');
        dlg.footer.querySelector('[data-role="cancel"]').onclick = () => dlg.close();
        ok.onclick = async () => {
            const at = picker.getValue();
            if (at.latitude == null) { error.textContent = 'Tap the map to choose the place.'; return; }
            ok.disabled = true;
            try { await api(`/api/jobs/${jobId}/location`, { method: 'POST', body: at }); toast({ title: 'Place saved', tone: 'success' }); dlg.close(true); } catch (err) { error.textContent = err.message; ok.disabled = false; }
        };
    });
}

/** Search, choose by serial number, register. Resolves true when it was registered. */
export function openRegisterDialog(jobId, clientName) {
    return new Promise((resolve) => {
        let done = false, busy = false, alive = true;
        const dlg = openDialog({
            title: 'Register ONU', width: 520, description: `For ${esc(clientName)}. Compare the serial number with the sticker on the ONU.`,
            body: '<div data-role="out"></div><div class="form-error mt-2" role="alert"></div>',
            footer: '<button type="button" class="btn" data-role="cancel">Close</button><button type="button" class="btn" data-role="again">Search again</button><button type="button" class="btn btn-primary" data-role="ok" disabled>Register</button>',
            onClose: () => { alive = false; resolve(done); }
        });
        const out = dlg.body.querySelector('[data-role="out"]'), error = dlg.body.querySelector('.form-error');
        const [cancel, again, ok] = ['cancel', 'again', 'ok'].map(r => dlg.footer.querySelector(`[data-role="${r}"]`));
        const wait = (text) => { busy = true; again.disabled = ok.disabled = true; error.textContent = ''; out.innerHTML = `<div class="loading-block"><span class="spinner"></span>${text}</div>`; };
        async function search() {
            wait('Asking the OLT…');
            try {
                const { onus } = await api(`/api/jobs/${jobId}/onu/search`, { method: 'POST' });
                if (!alive) return;
                out.innerHTML = onus.length ? `<div class="check-list">${onus.map(o => `<label><input type="radio" name="onu" value="${esc(o.serial)}"><span class="grow"><strong class="text-mono">${esc(o.serial)}</strong><span class="text-xs text-muted" style="display:block">${esc([o.vendor, o.likely && 'On the line of this ODP'].filter(Boolean).join(' · '))}</span></span></label>`).join('')}</div>`
                    : emptyState({ iconName: 'onu', title: 'No new ONU found', desc: 'Check the cable and the power of the ONU, wait a minute and search again.' });
            } catch (err) { if (alive) { out.innerHTML = ''; error.textContent = err.message; } }
            busy = again.disabled = false;
        }
        out.onchange = () => { ok.disabled = busy || !out.querySelector('input:checked'); };
        again.onclick = search;
        cancel.onclick = () => dlg.close();
        ok.onclick = async () => {
            const serial = out.querySelector('input:checked')?.value;
            if (!serial || busy) return;
            wait(`Registering ${esc(serial)}. This can take a minute, please wait…`);
            try {
                const r = await api(`/api/jobs/${jobId}/onu`, { method: 'POST', body: { serial } });
                done = true;
                if (!alive) return toast({ title: 'ONU registered', message: serial, tone: 'success' });
                again.hidden = ok.hidden = true;
                out.innerHTML = `<div class="alert alert-success">${icon('checkCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">ONU ${esc(serial)} is registered</div><div class="alert-text">${r.manualLogin ? 'This ONU does not get its PPPoE login from the OLT. Set the login on the ONU itself; ask SA(HAL) for it.' : 'It connects by itself in a few minutes.'}${r.linked ? '' : '<br>It could not be linked to the client. Tell SA(HAL).'}</div></div></div>`;
            } catch (err) {
                if (!alive) return toast({ title: 'ONU not registered', message: err.message, tone: 'danger' });
                out.innerHTML = ''; error.textContent = err.message; busy = again.disabled = false;
            }
        };
        search();
    });
}
