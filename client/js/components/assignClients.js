// Put existing clients on an ODP. Used by the map and the topology page.

import { icon, esc, openDialog, toast } from '../utils/ui.js';
import { deviceBadge, clientText, loadClients, odpLabel } from './clients.js';
import { saveOdp } from './odpPicker.js';

const MAX_ROWS = 100;

/** odp: { id, name, splitterPorts, used }. Resolves true when saved. */
export async function openAssignClients(odp) {
    let data;
    try { data = await loadClients(); } catch (err) { toast({ title: 'Could not load the clients', message: err.message, tone: 'danger' }); return false; }
    const clients = data.customers.filter(c => c.odpId !== odp.id);
    const free = odp.splitterPorts == null ? null : Math.max(0, odp.splitterPorts - odp.used);
    return new Promise((resolve) => {
        const chosen = new Set();
        let only = clients.some(c => !c.odpId);           // first those without an ODP
        const dlg = openDialog({
            title: `Clients for ${esc(odpLabel(odp.name))}`, width: 560,
            description: free == null ? '' : `${free} of ${odp.splitterPorts} ports free.`,
            body: `<input type="search" class="input-field w-fill" data-role="search" placeholder="Search name, number, phone, address, ODP…" aria-label="Search client">
                <div class="ftth-filters mt-2"><button type="button" class="ftth-filter" data-only="1">Without ODP</button><button type="button" class="ftth-filter" data-only="0">All clients</button></div>
                <div class="pick-list pick-list-tall" data-role="list"></div>
                ${data.devicesWithoutClient ? `<div class="field-hint">${icon('info', { size: 13 })} ${data.devicesWithoutClient} device${data.devicesWithoutClient === 1 ? ' has' : 's have'} no client yet. The <a href="#/clients" data-role="leave">Clients page</a> can make a client for each.</div>` : ''}
                <div class="form-error" role="alert"></div>`,
            footer: '<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok" disabled></button>',
            onClose: (r) => resolve(r === true)
        });
        const $ = (role) => dlg.el.querySelector(`[data-role="${role}"]`);
        const error = dlg.body.querySelector('.form-error');
        function draw() {
            const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
            const hits = clients.filter(c => (!only || !c.odpId || chosen.has(c.id)) && words.every(w => clientText(c).includes(w)));
            dlg.body.querySelectorAll('[data-only]').forEach(b => b.classList.toggle('is-active', (b.dataset.only === '1') === only));
            $('list').innerHTML = hits.slice(0, MAX_ROWS).map(c => `<label class="pick-item"><input type="checkbox" data-id="${c.id}" ${chosen.has(c.id) ? 'checked' : ''}>
                <span class="grow"><strong>${esc(c.name)}</strong><span class="text-xs text-muted"> ${esc([c.code, c.odp ? `now on ${odpLabel(c.odp)}` : null, c.address].filter(Boolean).join(' · '))}</span></span>${deviceBadge(c.device)}</label>`).join('')
                + (hits.length > MAX_ROWS ? `<div class="text-sm text-muted p-2">${hits.length - MAX_ROWS} more. Search to find them.</div>` : '')
                || `<div class="text-sm text-muted p-2">${!clients.length ? 'Every client is on this ODP already.' : only ? 'No client without an ODP matches.' : 'No client matches.'}</div>`;
            foot();
        }
        function foot() {
            const n = chosen.size;
            $('ok').textContent = n ? `Put ${n} client${n === 1 ? '' : 's'} on it` : 'Choose clients';
            error.textContent = free != null && n > free ? `Only ${free} port${free === 1 ? ' is' : 's are'} free.` : '';
            $('ok').disabled = !n || !!error.textContent;
        }
        draw();
        $('search').oninput = draw;
        dlg.body.addEventListener('click', (e) => {
            const b = e.target.closest('[data-only]');
            if (b) { only = b.dataset.only === '1'; draw(); }
            if (e.target.closest('[data-role="leave"]')) dlg.close();
        });
        $('list').addEventListener('change', (e) => { const id = Number(e.target.dataset.id); if (e.target.checked) chosen.add(id); else chosen.delete(id); foot(); });
        $('cancel').onclick = () => dlg.close();
        $('ok').onclick = async () => {
            $('ok').disabled = true;
            try {
                const { updated } = await saveOdp([...chosen], odp.id);
                toast({ title: 'Saved', message: `${updated} client${updated === 1 ? '' : 's'} on ${odpLabel(odp.name)}`, tone: 'success' });
                dlg.close(true);
            } catch (err) { error.textContent = err.message; $('ok').disabled = false; }
        };
    });
}
