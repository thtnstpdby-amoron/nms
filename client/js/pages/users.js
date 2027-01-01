import { store } from '../core/store.js';
import { icon, pageHeader } from '../utils/ui.js';
import { confirmDialog, esc } from '../utils/ui.js';
import { openFormWindow } from '../components/windows.js';
import { SUPER_ADMIN_ROLE, ROLE_LABELS, ROLE_HINTS, isSuperAdmin } from '../utils/roles.js';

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

const ROLE_LABEL = ROLE_LABELS;

export function renderUsersPage({ appView }) {
    const actor = store.currentUser;

    if (!isSuperAdmin(actor)) {
        window.location.hash = '#/';
        return;
    }

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Users',
                subtitle: 'Accounts, roles and the POP areas each user can see. There can be several SA(HAL) users.',
                backId: 'btn-back-dashboard',
                backLabel: 'Back to overview',
                actions: `<button id="btn-add-user" type="button" class="btn btn-primary">${icon('plus')}Add user</button>`
            })}
            <div id="users-error" class="form-error" role="alert"></div>
            <section class="card">
            <div class="table-container">
                <table class="data-table">
                    <thead><tr><th>Username</th><th>Role</th><th>POP areas</th><th>Created</th><th class="align-right">Actions</th></tr></thead>
                    <tbody id="users-table-body"></tbody>
                </table>
            </div>
            </section>
        </div>
    `;

    const errorEl = document.getElementById('users-error');
    const bodyEl = document.getElementById('users-table-body');
    let users = [];

    const showError = (message = '') => { errorEl.textContent = message; };

    const areaSummary = (user) => {
        if (user.role === SUPER_ADMIN_ROLE) return '<span class="text-small text-muted">All POP areas</span>';
        if (!user.areas || user.areas.length === 0) return '<span class="text-small text-muted">None assigned</span>';
        return `<span class="text-small">${user.areas.map(escapeHtml).join(', ')}</span>`;
    };

    const renderRows = () => {
        bodyEl.innerHTML = users.length ? users.map((user) => `
            <tr data-user-id="${user.id}">
                <td>${escapeHtml(user.username)}</td>
                <td><span class="text-small">${ROLE_LABEL[user.role] || user.role}</span></td>
                <td>${areaSummary(user)}</td>
                <td class="text-small text-muted">${user.created_at ? new Date(user.created_at).toLocaleString() : '-'}</td>
                <td class="table-actions">
                    <button class="btn btn-muted btn-edit-user">Edit</button>
                    <button class="btn btn-danger btn-delete-user">Delete</button>
                </td>
            </tr>
        `).join('') : '<tr><td colspan="5"><div class="empty-banner">No user accounts found.</div></td></tr>';
    };

    const loadUsers = async () => {
        try {
            showError();
            users = (await request('/api/users')).users || [];
            renderRows();
        } catch (error) {
            showError(error.message);
        }
    };

    const openUserForm = async (user = null) => {
        const isEdit = Boolean(user);

        const isEditingSelf = isEdit && user.id === actor.id;

        let areaOptions = [];
        if (!isEditingSelf) {
            try {

                areaOptions = await store.loadAreas();
            } catch {
            }
        }

        const roleOptions = ['technician', 'lead-technician', 'admin', 'viewer', SUPER_ADMIN_ROLE].map(value => ({ value, label: ROLE_HINTS[value] }));

        const fields = [
            { id: 'user-name', label: 'Username', value: user?.username || '' },
        ];

        if (!isEditingSelf) {
            fields.push({
                id: 'user-role', label: 'Role', type: 'select',
                options: roleOptions,
                value: user?.role || 'technician'
            });
        }

        fields.push({ id: 'user-password', label: isEdit ? 'New Password (optional)' : 'Password', type: 'password' });

        if (!isEditingSelf) {
            fields.push({
                id: 'user-areas', label: 'POP areas (SA(HAL) always sees all of them)', type: 'checkbox-group',
                options: areaOptions.map(a => ({ value: a, label: a })),
                value: user?.areas || [],
            });
        }

        openFormWindow({
            title: isEdit ? `Edit User: ${user.username}` : 'Add User',
            fields,
            saveText: isEdit ? 'Save User' : 'Create User',
            onSave: async (data) => {
                try {
                    const payload = { username: data['user-name'] };
                    if (!isEditingSelf) {
                        payload.role = data['user-role'];
                        payload.areas = data['user-areas'];
                    }
                    if (data['user-password']) payload.password = data['user-password'];
                    if (isEdit) await request(`/api/users/${user.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
                    else await request('/api/users', { method: 'POST', body: JSON.stringify({ ...payload, password: data['user-password'] }) });
                    await loadUsers();
                } catch (error) {
                    showError(error.message);
                    return false;
                }
            }
        });
    };

    document.getElementById('btn-back-dashboard').addEventListener('click', () => { window.location.hash = '#/'; });
    document.getElementById('btn-add-user').addEventListener('click', () => openUserForm());
    bodyEl.addEventListener('click', async (event) => {
        const row = event.target.closest('tr[data-user-id]');
        if (!row) return;
        const user = users.find((entry) => entry.id === Number(row.dataset.userId));
        if (!user) return;
        if (event.target.closest('.btn-edit-user')) openUserForm(user);
        if (event.target.closest('.btn-delete-user') && await confirmDialog({ title: 'Delete user?', message: `<strong>${esc(user.username)}</strong> can no longer sign in.`, tone: 'danger', confirmLabel: 'Delete user' })) {
            try {
                await request(`/api/users/${user.id}`, { method: 'DELETE' });
                await loadUsers();
            } catch (error) {
                showError(error.message);
            }
        }
    });

    loadUsers();
}
