import { store } from '../core/store.js';
import { icon, pageHeader, emptyState, toast, confirmDialog } from '../utils/ui.js';
import { hasAdminPrivileges } from '../utils/roles.js';

function escapeHtml(value) {
    const element = document.createElement('div');
    element.textContent = value ?? '';
    return element.innerHTML;
}

async function request(url, options = {}) {
    const response = await fetch(url, {
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Request failed.');
    return body;
}

function formatBytes(n) {
    if (n == null) return '-';
    const units = ['B', 'KB', 'MB', 'GB'];
    let v = n, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

const KIND_LABEL = {
    manual: 'Manual',
    scheduled: 'Scheduled',
    'pre-restore-safety': 'Pre-restore safety copy',
    'pre-update': 'Before an update',
    uploaded: 'Uploaded',
    unknown: 'Unknown'
};

export function renderBackupPage({ appView }) {
    if (!hasAdminPrivileges(store.currentUser)) {
        window.location.hash = '#/';
        return () => {};
    }

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Backup & Restore',
                subtitle: 'Database snapshots including the OLT/device list. Restoring replaces the current database entirely.',
                backId: 'btn-back',
                backLabel: 'Back to overview',
                actions: `<button id="btn-create" type="button" class="btn btn-primary">${icon('database')}Create backup now</button>`
            })}

            <div class="alert alert-warning">${icon('shield', { size: 18 })}
                <div class="alert-body"><div class="alert-title">Backup files are sensitive</div>
                <div class="alert-text">A backup contains the full database and device list, including encrypted credentials. Store downloaded files securely. Before any restore, a safety backup of the current state is taken automatically.</div></div>
            </div>

            <div id="backup-error" style="display:none;" role="alert"></div>

            <section class="card">
                <div class="card-header"><div class="card-header-title">${icon('archive')}<h3>Backups</h3></div><span class="card-header-desc" id="backup-count"></span></div>
                <div id="backup-loading" class="loading-block"><span class="spinner"></span>Loading backups…</div>
                <div class="table-container">
                    <table class="data-table" id="backup-table" style="display:none;">
                        <thead><tr><th>Created</th><th>Kind</th><th>Size</th><th>File</th><th class="col-actions">Actions</th></tr></thead>
                        <tbody id="backup-table-body"></tbody>
                    </table>
                </div>
            </section>

            <section class="card">
                <div class="card-header"><div class="card-header-title">${icon('upload')}<h3>Upload a backup file</h3></div><span class="card-header-desc">.backup.tar created by this system (this install or another)</span></div>
                <div class="card-body">
                    <div class="upload-row">
                        <label class="file-drop" for="backup-file-input">
                            ${icon('upload', { size: 20 })}
                            <span id="backup-file-name">Choose a .tar file…</span>
                            <input type="file" id="backup-file-input" accept=".tar" class="sr-only" />
                        </label>
                        <button id="btn-upload" type="button" class="btn" disabled>${icon('upload')}Upload</button>
                    </div>
                    <div id="upload-status" class="text-sm mt-2"></div>
                    <div class="text-xs text-muted mt-2">Uploading does not restore anything: the file appears in the list above, where you can restore it.</div>
                </div>
            </section>
        </div>
    `;

    const $ = (id) => document.getElementById(id);
    const showError = (m = '') => {
        $('backup-error').innerHTML = m ? `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}<div class="alert-body"><div class="alert-text">${escapeHtml(m)}</div></div></div>` : '';
        $('backup-error').style.display = m ? '' : 'none';
    };

    // One backup operation at a time: a second click while the database is being
    // restored must not start anything else.
    let busy = false;
    const syncBusy = () => {
        document.querySelectorAll('.btn-restore, .btn-delete, #btn-create').forEach(b => { b.disabled = busy; });
        const up = $('btn-upload');
        if (up) up.disabled = busy || !$('backup-file-input').files.length;
    };
    const exclusive = (fn) => async (...args) => {
        if (busy) return;
        busy = true;
        syncBusy();
        try { await fn(...args); }
        finally { busy = false; syncBusy(); }
    };

    async function load() {
        showError('');
        $('backup-loading').style.display = '';
        $('backup-table').style.display = 'none';

        try {
            const { backups } = await request('/api/backup');
            const tbody = $('backup-table-body');
            $('backup-count').textContent = `${backups.length} backup${backups.length === 1 ? '' : 's'}`;
            tbody.innerHTML = backups.length ? backups.map(b => `
                <tr>
                    <td>${b.createdAt ? escapeHtml(new Date(b.createdAt).toLocaleString()) : '-'}</td>
                    <td><span class="badge badge-${b.kind === 'pre-restore-safety' ? 'warning' : b.kind === 'uploaded' ? 'info' : 'neutral'} badge-sm">${KIND_LABEL[b.kind] ?? escapeHtml(b.kind)}</span></td>
                    <td class="text-mono">${formatBytes(b.sizeBytes)}</td>
                    <td class="text-mono text-xs text-muted text-truncate" style="max-width:280px" title="${escapeHtml(b.filename)}">${escapeHtml(b.filename)}</td>
                    <td class="col-actions">
                        <div class="table-actions">
                            <a class="btn btn-sm" href="/api/backup/${encodeURIComponent(b.filename)}/download">${icon('download', { size: 14 })}Download</a>
                            <button type="button" class="btn btn-sm btn-warning-outline btn-restore" data-file="${escapeHtml(b.filename)}">${icon('rotate', { size: 14 })}Restore</button>
                            <button type="button" class="btn btn-sm btn-ghost btn-icon btn-delete" data-file="${escapeHtml(b.filename)}" aria-label="Delete backup" data-tip="Delete backup">${icon('trash', { size: 14 })}</button>
                        </div>
                    </td>
                </tr>`).join('') : `<tr><td colspan="5">${emptyState({ iconName: 'archive', title: 'No backups yet', desc: 'Create one now, or upload a backup file below.' })}</td></tr>`;

            tbody.querySelectorAll('.btn-restore').forEach(btn => btn.onclick = () => runRestore(btn.dataset.file));
            tbody.querySelectorAll('.btn-delete').forEach(btn => btn.onclick = () => runRemove(btn.dataset.file));
            syncBusy();

            $('backup-loading').style.display = 'none';
            $('backup-table').style.display = '';
        } catch (err) {
            $('backup-loading').style.display = 'none';
            showError(err.message);
        }
    }

    async function createBackup() {
        const btn = $('btn-create');
        btn.innerHTML = '<span class="spinner"></span>Creating… (can take a while on a large database)';
        try {
            await request('/api/backup', { method: 'POST' });
            toast({ title: 'Backup created', tone: 'success' });
            await load();
        } catch (err) {
            showError(err.message);
        } finally {
            btn.innerHTML = `${icon('database')}Create backup now`;
        }
    }

    // Restore is the most destructive action in the system: it gets its own
    // danger dialog with an impact list and a typed confirmation.
    async function restore(filename) {
        const ok = await confirmDialog({
            title: 'Restore this backup?',
            message: `<span class="text-mono">${escapeHtml(filename)}</span>`,
            impacts: [
                '<strong>The entire current database is replaced</strong> with the contents of this backup.',
                'Every change made since this backup was taken is lost (devices, users, areas, history).',
                'A safety backup of the current state is taken automatically first, so this can be reverted by restoring that copy.',
                'Connected users may need to sign in again.'
            ],
            tone: 'danger',
            confirmLabel: 'Restore database',
            typeToConfirm: 'RESTORE'
        });
        if (!ok) return;

        const row = [...document.querySelectorAll('.btn-restore')].find(b => b.dataset.file === filename);
        if (row) { row.innerHTML = '<span class="spinner"></span>Restoring…'; }
        try {
            showError('');
            const result = await request(`/api/backup/${encodeURIComponent(filename)}/restore`, { method: 'POST' });
            await confirmDialog({
                title: 'Restore complete',
                message: `The database was restored. A safety backup of the previous state was saved as <span class="text-mono">${escapeHtml(result.safetyBackup)}</span>.`,
                confirmLabel: 'OK',
                cancelLabel: 'Close'
            });
            await load();
        } catch (err) {
            showError(`Restore failed: ${err.message}`);
            if (row) { row.innerHTML = `${icon('rotate', { size: 14 })}Restore`; }
        }
    }

    async function remove(filename) {
        const ok = await confirmDialog({
            title: 'Delete this backup?',
            message: `<span class="text-mono">${escapeHtml(filename)}</span> is deleted from the server. This cannot be undone.`,
            tone: 'danger',
            confirmLabel: 'Delete backup'
        });
        if (!ok) return;
        try {
            await request(`/api/backup/${encodeURIComponent(filename)}`, { method: 'DELETE' });
            toast({ title: 'Backup deleted', tone: 'success' });
            await load();
        } catch (err) {
            showError(`Delete failed: ${err.message}`);
        }
    }

    async function upload() {
        const input = $('backup-file-input');
        const statusEl = $('upload-status');
        if (!input.files.length) return;

        statusEl.className = 'text-sm mt-2 text-muted';
        statusEl.innerHTML = '<span class="spinner"></span> Uploading…';
        try {
            const res = await fetch('/api/backup/upload', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: input.files[0]
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(body.error || 'Upload failed.');
            statusEl.className = 'text-sm mt-2 text-success';
            statusEl.textContent = `Uploaded as "${body.filename}". You can restore it from the list above.`;
            await load();
        } catch (err) {
            statusEl.className = 'text-sm mt-2 text-danger';
            statusEl.textContent = `Upload failed: ${err.message}`;
        }
    }

    const runRestore = exclusive(restore);
    const runRemove = exclusive(remove);

    $('backup-file-input').addEventListener('change', (e) => {
        const f = e.target.files[0];
        $('backup-file-name').textContent = f ? `${f.name} · ${formatBytes(f.size)}` : 'Choose a .tar file…';
        syncBusy();
    });
    $('btn-back').onclick = () => { window.location.hash = '#/'; };
    $('btn-create').onclick = exclusive(createBackup);
    $('btn-upload').onclick = exclusive(upload);

    load();

    return () => {};
}
