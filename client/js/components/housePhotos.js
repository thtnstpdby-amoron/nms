// Pictures of the house of a client: at the top of the client page and on the
// job page, so that a technician finds the place. At most three.

import { api } from '../utils/api.js';
import { shrinkPhoto } from '../utils/photo.js';
import { icon, esc, confirmDialog, toast, fmtDateTime } from '../utils/ui.js';

const MAX = 3;

/** c: a client of the server with `photos` and `can`. user: who looks. mayDelete: every picture, not only the own ones. */
export function housePhotosHtml(c, { user, mayDelete = false } = {}) {
    const can = c.can?.photos, list = c.photos ?? [];
    if (!list.length && !can) return '';
    const add = can && list.length < MAX ? `<label class="btn btn-sm">${icon('upload', { size: 14 })}<span>Add picture</span><input type="file" accept="image/*" data-house="add" hidden></label>` : '';
    return `<section class="card" id="house-photos"><div class="card-header"><div class="card-header-title">${icon('dashboard')}<h3>House</h3></div><div class="card-header-actions">${add}</div></div><div class="card-body">
        ${list.length ? `<div class="photo-grid house-photos">${list.map(p => `<div class="photo"><a href="/api/customers/${c.id}/photos/${p.id}" target="_blank" rel="noopener"><img loading="lazy" src="/api/customers/${c.id}/photos/${p.id}" alt="House of ${esc(c.name)}"></a>
            <div class="text-xs text-muted">${esc(p.uploader ?? '')} · ${esc(fmtDateTime(p.createdAt))}</div>
            ${can && (mayDelete || p.uploadedBy === user?.id) ? `<button type="button" class="icon-btn" data-house-delete="${p.id}" aria-label="Delete picture">${icon('trash', { size: 14 })}</button>` : ''}</div>`).join('')}</div>`
        : `<p class="text-muted">No picture of the house yet. Up to ${MAX} pictures help the team to find it.</p>`}</div></section>`;
}

/** root: the page. client(): the client shown now. reload(): loads it again. */
export function bindHousePhotos(root, { client, reload }) {
    root.addEventListener('change', async (e) => {
        if (e.target.dataset?.house !== 'add' || !e.target.files[0]) return;
        const file = e.target.files[0], label = e.target.closest('label');
        e.target.disabled = true;
        label.classList.add('is-disabled');
        label.querySelector('span').textContent = 'Sending…';
        try {
            const res = await fetch(`/api/customers/${client().id}/photos`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg' }, body: await shrinkPhoto(file) });
            if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? 'Try again.');
        } catch (err) { toast({ title: 'Picture not saved', message: err.message, tone: 'danger', timeout: 9000 }); }
        reload();
    });
    root.addEventListener('click', async (e) => {
        const id = e.target.closest('[data-house-delete]')?.dataset.houseDelete;
        if (!id || !await confirmDialog({ title: 'Delete this picture?', tone: 'danger', confirmLabel: 'Delete picture' })) return;
        try { await api(`/api/customers/${client().id}/photos/${id}`, { method: 'DELETE' }); } catch (err) { toast({ title: 'Not deleted', message: err.message, tone: 'danger' }); }
        reload();
    });
}
