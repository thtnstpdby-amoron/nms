// Sign-in page. Contract unchanged: POST /api/login {username, password};
// on success the response body is stored as sessionStorage.currentUser and
// the app is opened. There is deliberately no self-registration.

import { icon, BRAND_MARK } from '../utils/ui.js';
import { setThemePreference } from '../core/theme.js';

const appView = document.getElementById('app-view');

appView.innerHTML = `
    <div class="auth-screen">
        <aside class="auth-aside" aria-hidden="true">
            <div class="auth-aside-inner">
                <div class="auth-brand"><span class="brand-mark">${BRAND_MARK}</span><span>NMS</span></div>
                <div class="auth-pitch">
                    <h2>Network operations, in one place.</h2>
                    <p>Monitor OLTs and ONUs in real time, provision and configure subscribers with a reviewed command preview, and keep a full audit trail of every change.</p>
                </div>
                <ul class="auth-points">
                    <li>${icon('activity', { size: 16 })}Live SNMP status and optical levels</li>
                    <li>${icon('eye', { size: 16 })}Preview every CLI command before it runs</li>
                    <li>${icon('history', { size: 16 })}Configuration history and activity log</li>
                </ul>
                <div class="auth-foot">Authorized personnel only. Activity is logged.</div>
            </div>
        </aside>

        <main class="auth-main">
            <button type="button" class="icon-btn auth-theme" id="auth-theme" aria-label="Toggle theme"></button>
            <form id="login-form" class="auth-card" novalidate>
                <div class="auth-brand auth-brand-mobile"><span class="brand-mark">${BRAND_MARK}</span><span>NMS</span></div>
                <div class="auth-head">
                    <h1 class="auth-title">Sign in</h1>
                    <p class="auth-subtitle">Use the account your administrator created for you.</p>
                </div>

                <div class="input-group">
                    <label class="input-label" for="login-username">Username</label>
                    <input type="text" id="login-username" class="input-field" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus>
                </div>
                <div class="input-group">
                    <label class="input-label" for="login-password">Password</label>
                    <div class="input-affix">
                        <input type="password" id="login-password" class="input-field" autocomplete="current-password" required>
                        <button type="button" class="affix-btn" id="toggle-password" aria-label="Show password" aria-pressed="false">${icon('eye', { size: 16 })}</button>
                    </div>
                    <span class="input-hint" id="caps-hint" hidden>Caps Lock is on</span>
                </div>

                <div id="login-error" class="auth-error" role="alert"></div>

                <button type="submit" id="login-submit" class="btn btn-primary btn-lg btn-block">Sign in</button>
                <p class="text-sm text-muted text-center">${icon('download', { size: 14 })} <a href="/app/nms.apk" download>Get the Android app</a></p>
            </form>
        </main>
    </div>
`;

const form = document.getElementById('login-form');
const errorEl = document.getElementById('login-error');
const submitBtn = document.getElementById('login-submit');
const pwd = document.getElementById('login-password');
const toggle = document.getElementById('toggle-password');
const themeBtn = document.getElementById('auth-theme');

function showError(message) {
    errorEl.innerHTML = message ? `${icon('alertCircle', { size: 16 })}<span></span>` : '';
    if (message) errorEl.querySelector('span').textContent = message;
}

toggle.addEventListener('click', () => {
    const show = pwd.type === 'password';
    pwd.type = show ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(show));
    toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    toggle.innerHTML = icon(show ? 'eyeOff' : 'eye', { size: 16 });
    pwd.focus();
});

pwd.addEventListener('keyup', (e) => {
    document.getElementById('caps-hint').hidden = !(e.getModifierState && e.getModifierState('CapsLock'));
});

function renderThemeBtn() {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    themeBtn.innerHTML = icon(dark ? 'sun' : 'moon');
    themeBtn.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
}
themeBtn.addEventListener('click', () => {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    setThemePreference(dark ? 'light' : 'dark');
    renderThemeBtn();
});
window.addEventListener('nms-theme-change', renderThemeBtn);

renderThemeBtn();

form.addEventListener('submit', async (e) => {
    e.preventDefault();
    showError('');

    const username = document.getElementById('login-username').value;
    const password = pwd.value;
    if (!username.trim() || !password) {
        showError('Enter your username and password.');
        (username.trim() ? pwd : document.getElementById('login-username')).focus();
        return;
    }

    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="spinner"></span>Signing in…';

    try {
        const res = await fetch('/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ username, password }),
        });

        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            showError(body.error || 'Login failed.');
            pwd.select();
            return;
        }

        const body = await res.json();
        sessionStorage.setItem('currentUser', JSON.stringify(body));
        submitBtn.innerHTML = `${icon('check')}Signed in`;
        window.location.href = './index.html';
        return;
    } catch (err) {
        showError('Could not reach the server. Check your connection and try again.');
    } finally {
        if (!submitBtn.innerHTML.includes('Signed in')) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Sign in';
        }
    }
});
