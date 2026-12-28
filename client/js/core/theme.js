// Theme preference. Storage contract is unchanged: localStorage 'nms-theme'
// holds 'light' or 'dark'; when the key is absent the OS preference is used
// ("System"). The inline <head> script in index.html/login.html applies the
// same rule before first paint, so there is no flash between themes.

const STORAGE_KEY = 'nms-theme';
const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function systemTheme() {
    return mq && mq.matches ? 'dark' : 'light';
}

export function getTheme() {
    return localStorage.getItem(STORAGE_KEY) || systemTheme();
}

// 'light' | 'dark' | 'system'
export function getThemePreference() {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'system';
}

export function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    document.querySelectorAll('meta[name="theme-color"]').forEach(meta => {
        meta.removeAttribute('media');
        meta.setAttribute('content', theme === 'dark' ? '#0B1120' : '#F5F7FB');
    });
    window.dispatchEvent(new CustomEvent('nms-theme-change', { detail: { theme } }));
}

export function setTheme(theme) {
    localStorage.setItem(STORAGE_KEY, theme);
    applyTheme(theme);
}

export function setThemePreference(pref) {
    if (pref === 'system') {
        localStorage.removeItem(STORAGE_KEY);
        applyTheme(systemTheme());
    } else {
        setTheme(pref);
    }
}

export function initTheme() {
    applyTheme(getTheme());
}

// Follow OS changes while the preference is "System".
mq?.addEventListener?.('change', () => {
    if (getThemePreference() === 'system') applyTheme(systemTheme());
});

export function createThemeToggleButton() {
    const btn = document.createElement('button');
    btn.className = 'theme-toggle';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Toggle dark mode');
    btn.innerHTML = `
        <svg class="icon-sun" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
        <svg class="icon-moon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>
    `;
    btn.addEventListener('click', () => {
        setTheme(getTheme() === 'dark' ? 'light' : 'dark');
    });
    return btn;
}
