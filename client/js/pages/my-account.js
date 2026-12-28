import { store } from '../core/store.js';
import { icon, esc, pageHeader } from '../utils/ui.js';
import { roleLabel } from '../utils/roles.js';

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

export function renderMyAccountPage({ appView }) {
    const user = store.currentUser;

    appView.innerHTML = `
        <div class="page">
            ${pageHeader({ title: 'My Account', subtitle: 'Your sign-in name and password.', backId: 'btn-back-dashboard', backLabel: 'Back to overview' })}

            <div class="grid grid-account">
                <section class="card">
                    <div class="card-body account-id">
                        <span class="avatar avatar-lg">${esc((user?.username || '?').slice(0, 2).toUpperCase())}</span>
                        <div>
                            <div class="text-lg text-strong">${esc(user?.username || '')}</div>
                            <div class="text-muted text-sm">${esc(roleLabel(user?.role))}</div>
                        </div>
                    </div>
                    <div class="card-body"><dl class="kv">
                        <dt>Role</dt><dd>${esc(roleLabel(user?.role))}</dd>
                        <dt>Assigned areas</dt><dd>${(user?.areas || []).length ? esc(user.areas.join(', ')) : '<span class="text-tertiary">None assigned</span>'}</dd>
                    </dl></div>
                </section>

                <section class="card">
                    <div class="card-header"><div class="card-header-title">${icon('lock')}<h3>Sign-in details</h3></div></div>
                    <form id="my-account-form" class="card-body form-stack" autocomplete="off">
                        <div class="input-group">
                            <label class="input-label" for="my-username">Username</label>
                            <input id="my-username" type="text" class="input-field" value="${esc(user?.username || '')}" required autocomplete="username" />
                        </div>
                        <div class="form-grid cols-2">
                            <div class="input-group">
                                <label class="input-label" for="my-password">New password</label>
                                <input id="my-password" type="password" class="input-field" placeholder="Leave blank to keep current" autocomplete="new-password" />
                            </div>
                            <div class="input-group">
                                <label class="input-label" for="my-password-confirm">Confirm new password</label>
                                <input id="my-password-confirm" type="password" class="input-field" placeholder="Repeat new password" autocomplete="new-password" />
                            </div>
                        </div>
                        <div id="my-account-error" class="form-error" role="alert"></div>
                        <div id="my-account-success" class="alert alert-success" style="display:none;">${icon('checkCircle', { size: 16 })}<div class="alert-body"><div class="alert-text">Saved.</div></div></div>
                        <div class="form-actions"><span class="grow"></span><button type="submit" class="btn btn-primary">${icon('save')}Save changes</button></div>
                    </form>
                </section>
            </div>
        </div>
    `;

    document.getElementById('btn-back-dashboard').addEventListener('click', () => {
        window.location.hash = '#/';
    });

    const form = document.getElementById('my-account-form');
    const errorEl = document.getElementById('my-account-error');
    const successEl = document.getElementById('my-account-success');

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        errorEl.textContent = '';
        successEl.style.display = 'none';

        const username = document.getElementById('my-username').value.trim();
        const password = document.getElementById('my-password').value;
        const passwordConfirm = document.getElementById('my-password-confirm').value;

        if (password && password !== passwordConfirm) {
            errorEl.textContent = 'New password and confirmation do not match.';
            return;
        }

        const payload = { username };
        if (password) payload.password = password;

        try {
            const { user: updated } = await request('/api/users/me', {
                method: 'PATCH',
                body: JSON.stringify(payload)
            });

            store.currentUser = { ...store.currentUser, username: updated.username };
            sessionStorage.setItem('currentUser', JSON.stringify(store.currentUser));

            document.getElementById('my-password').value = '';
            document.getElementById('my-password-confirm').value = '';
            successEl.style.display = '';
        } catch (error) {
            errorEl.textContent = error.message;
        }
    });

    return () => {};
}
