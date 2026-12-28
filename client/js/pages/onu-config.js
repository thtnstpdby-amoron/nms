import { store } from '../core/store.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { oltSsh, escapeHtml } from '../utils/oltSsh.js';
import { createOnuConfigForm, needsReprovision } from '../components/onuConfigForm.js';
import { mountOnuConfigLog } from '../components/configLog.js';
import { previewHtml, previewBlocked, resultHtml, isApplied } from '../components/changeFlow.js';
import { oltContextLine } from '../core/shell.js';
import { rebootOnu, removeOnu, isOnuBusy } from '../components/onuActions.js';
import { icon, esc, pageHeader, emptyState, toast, confirmDialog } from '../utils/ui.js';

const SECTION_TITLES = {
    registration: 'Registration',
    onuInterface: 'ONU interface',
    ponOnuMng: 'ONU management'
};

export function renderOnuConfigPage({ appView, routerId: oltId, onuIndex }) {
    if (!oltId || !onuIndex || !hasAdminPrivileges(store.currentUser)) {
        appView.innerHTML = `<div class="page">${pageHeader({ title: 'ONU Configuration' })}<div class="card">${emptyState({ iconName: 'lock', title: 'Not available', desc: 'Changing ONU configuration requires administrator privileges.' })}</div></div>`;
        return () => {};
    }

    const onuHash = `#/olt/${encodeURIComponent(oltId)}/onu/${encodeURIComponent(onuIndex)}`;
    const findOnu = () => store.oltDetails?.[oltId]?.onus?.find(o => String(o.index) === String(onuIndex));
    const onuLabel = () => { const o = findOnu(); return o?.name || o?.displaySerial || onuIndex; };

    appView.innerHTML = `
        <div class="page cfg-page">
            ${pageHeader({
                title: `ONU Configuration`,
                titleExtra: `<span class="text-mono text-muted text-lg" id="cfg-onu-label"></span>`,
                subtitle: 'Read live from the OLT over SSH. Every change is previewed as CLI commands before it is applied.',
                backId: 'btn-back',
                backLabel: 'Back to ONU',
                meta: oltContextLine(oltId),
                actions: `
                    <button id="btn-reload" type="button" class="btn">${icon('refresh')}Reload</button>
                    <button id="btn-reboot" type="button" class="btn btn-warning-outline">${icon('power')}Reboot ONU</button>
                    <button id="btn-remove" type="button" class="btn btn-danger-outline">${icon('trash')}Delete ONU</button>`
            })}

            <div id="cfg-error" style="display:none;" role="alert"></div>
            <div id="cfg-loading" class="card"><div class="loading-block"><span class="spinner"></span>Reading the configuration from the OLT…</div></div>
            <div id="cfg-action-result"></div>

            <div id="cfg-body" class="flex-col gap-4" style="display:none;">
                <div id="cfg-form"></div>

                <div class="form-actions sticky-actions">
                    <span id="reprovision-note" class="text-sm text-warning"></span>
                    <div id="cfg-status" class="text-sm" role="alert"></div>
                    <span class="grow"></span>
                    <button id="btn-reset" type="button" class="btn">Discard changes</button>
                    <button id="btn-save" type="button" class="btn btn-primary">${icon('eye')}Preview changes</button>
                </div>

                <div class="grid grid-2">
                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('fileText')}<h3>Current configuration</h3></div><span class="card-header-desc">As read from the OLT · passwords hidden</span></div>
                        <div class="card-body" id="cfg-sections"></div>
                    </section>
                    <section class="card">
                        <div class="card-header"><div class="card-header-title">${icon('network')}<h3>LAN ports</h3></div></div>
                        <div class="card-body"><div id="lan-ports-body" class="text-sm text-muted">Checking…</div></div>
                    </section>
                </div>

                <div id="cfg-log"></div>
            </div>
        </div>
    `;

    const $ = (id) => document.getElementById(id);
    const form = createOnuConfigForm($('cfg-form'), { mode: 'edit' });
    let alive = true;
    let busy = false;
    let loaded = null;                 // the form as read from the OLT
    let structural = { possible: false };
    let log = null;

    const showError = (m = '') => {
        $('cfg-error').innerHTML = m ? `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">Could not read the ONU</div><div class="alert-text">${esc(m)}</div></div><div class="alert-actions"><button type="button" class="btn btn-sm" data-act="retry">Retry</button></div></div>` : '';
        $('cfg-error').style.display = m ? '' : 'none';
        $('cfg-error').querySelector('[data-act="retry"]')?.addEventListener('click', () => load());
    };
    const setStatus = (m, tone = '') => { $('cfg-status').textContent = m; $('cfg-status').className = `text-sm ${tone ? `text-${tone}` : ''}`; };
    const showActionResult = (title, html) => {
        $('cfg-action-result').innerHTML = `
            <section class="card">
                <div class="card-header"><div class="card-header-title">${icon('terminal')}<h3>${esc(title)}</h3></div>
                <div class="card-header-actions"><button type="button" class="btn btn-ghost btn-sm btn-icon" data-act="dismiss" aria-label="Dismiss">${icon('x')}</button></div></div>
                <div class="card-body">${html}</div>
            </section>`;
        $('cfg-action-result').querySelector('[data-act="dismiss"]').onclick = () => { $('cfg-action-result').innerHTML = ''; };
        $('cfg-action-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    const setBusyBtn = (id, on, label) => {
        const b = $(id);
        if (!b) return;
        if (on) { b._html = b.innerHTML; b.disabled = true; b.innerHTML = `<span class="spinner"></span>${label}`; }
        else { b.disabled = false; if (b._html) b.innerHTML = b._html; }
    };

    function updateNote() {
        if (!loaded) return;
        $('reprovision-note').innerHTML = needsReprovision(form.read(), loaded)
            ? `${icon('alert', { size: 14 })} This change re-provisions the ONU: the customer goes offline for about a minute.`
            : '';
    }

    // LAN port status is capability-detected: this ONU/OLT combination may
    // simply not expose it over SSH/SNMP, and that's shown plainly rather
    // than left blank or faked.
    async function loadLanPorts() {
        const el = $('lan-ports-body');
        try {
            const res = await oltSsh('olt-get-onu-lan', { oltId, onuIndex });
            if (!res.supported) {
                el.innerHTML = `<div class="empty-state-block compact">${icon('info', { size: 20 })}<div><strong>Not available on this ONU/OLT</strong><div class="text-muted">${escapeHtml(res.reason)}</div></div></div>`;
                return;
            }
            const rows = res.ports.map(p => `
                <tr>
                    <td>LAN ${p.port}</td>
                    <td>${p.link === 'up' ? '<span class="badge badge-success badge-sm"><span class="dot"></span>Up</span>' : '<span class="badge badge-danger badge-sm"><span class="dot"></span>Down</span>'}</td>
                    <td>${p.speed ?? '-'}</td>
                    <td>${p.duplex ?? '-'}</td>
                    <td>${p.mac ? escapeHtml(p.mac) : '-'}</td>
                </tr>`).join('');
            el.innerHTML = `
                ${res.warning ? `<div class="alert alert-warning mb-3">${icon('alert', { size: 16 })}<div class="alert-body"><div class="alert-text">${escapeHtml(res.warning)}</div></div></div>` : ''}
                <div class="table-container"><table class="data-table">
                    <thead><tr><th>Port</th><th>Link</th><th>Speed</th><th>Duplex</th><th>MAC</th></tr></thead>
                    <tbody>${rows}</tbody>
                </table></div>`;
        } catch (err) {
            el.innerHTML = `<span class="text-danger">Could not check: ${escapeHtml(err.message)}</span>`;
        }
    }

    function renderSections(sections) {
        const el = $('cfg-sections');
        el.innerHTML = '';

        for (const [k, lines] of Object.entries(sections)) {
            if (!lines.length) continue;
            const block = document.createElement('div');
            block.className = 'cfg-section';
            block.innerHTML = `
                <div class="code-head"><span>${SECTION_TITLES[k] ?? k}</span><span class="text-tertiary">${lines.length} lines</span></div>
                <pre class="code-block">${escapeHtml(lines.join('\n'))}</pre>`;
            el.appendChild(block);
        }

        if (!el.children.length) el.innerHTML = '<div class="text-muted text-sm">No configuration lines found.</div>';
    }

    async function load() {
        showError('');
        $('cfg-loading').style.display = '';
        $('cfg-body').style.display = 'none';

        try {
            const data = await oltSsh('olt-get-onu-config', { oltId, onuIndex });
            if (!alive) return;

            $('cfg-onu-label').textContent = onuLabel();
            if (!data.exists) {
                showError('This ONU has no configuration on the OLT.');
                $('cfg-loading').style.display = 'none';
                return;
            }

            loaded = { ...data.form, pppoePassword: '' };
            structural = data.structural;

            try {
                const profiles = await oltSsh('olt-get-profiles', { oltId });
                if (alive) form.populateProfiles(profiles);
            } catch (err) {
                console.warn('Failed to load OLT profiles for edit form:', err);
            }

            form.write({ ...loaded });
            form.setWhere(`PON ${data.location.slot}/${data.location.pon} · ONU ID ${data.location.onuId} (fixed)`);
            
            form.field('pppoePassword').placeholder = data.form.pppoePasswordSet ? 'Leave blank to keep the current one' : '';

            renderSections(data.sections);
            $('cfg-loading').style.display = 'none';
            $('cfg-body').style.display = '';
            updateNote();

            if (!log) log = mountOnuConfigLog($('cfg-log'), { oltId, onuIndex });
            loadLanPorts();
        } catch (err) {
            if (!alive) return;
            $('cfg-loading').style.display = 'none';
            showError(err.message);
        }
    }

    // Edit: dry run first (exact masked commands + re-provision flag), then
    // the admin confirms, then the same form values are applied.
    async function save() {
        if (busy || !loaded) return;
        if (isOnuBusy(oltId, onuIndex)) { toast({ title: 'Please wait', message: 'Another operation on this ONU is still running.' }); return; }
        busy = true;
        setBusyBtn('btn-save', true, 'Checking…');
        setStatus('');
        const values = form.read();

        try {
            const dry = await oltSsh('olt-edit-onu', { oltId, onuIndex, form: values, dryRun: true }, { timeoutMs: 120000 });
            if (!alive) return;
            if (!dry.ok) {
                setStatus(`Not valid: ${dry.validation?.message ?? 'invalid change.'}`, 'danger');
                return;
            }
            if (!(dry.preview?.length)) {
                setStatus('Nothing changed: there is nothing to apply.', 'muted');
                return;
            }
            busy = false;
            setBusyBtn('btn-save', false);
            const ok = await confirmDialog({
                title: dry.reprovision ? 'Re-provision this ONU?' : 'Apply these changes?',
                message: `ONU <strong>${esc(onuLabel())}</strong> on ${esc(store.olts?.find(o => o.id === oltId)?.name ?? 'this OLT')}`,
                bodyHtml: previewHtml(dry),
                width: 680,
                tone: dry.reprovision ? 'warning' : 'primary',
                confirmLabel: dry.reprovision ? 'Re-provision now' : 'Apply changes',
                confirmDisabled: previewBlocked(dry)
            });
            if (!ok || !alive) return;

            busy = true;
            setBusyBtn('btn-save', true, 'Applying…');
            const res = await oltSsh('olt-edit-onu', { oltId, onuIndex, form: values }, { timeoutMs: 240000 });
            if (!alive) return;
            log?.reload();
            showActionResult('Configuration change', resultHtml(res));
            if (isApplied(res)) {
                toast({ title: 'Configuration applied', message: onuLabel(), tone: 'success' });
                await load();
            }
        } catch (err) {
            if (alive) setStatus(err.message, 'danger');
        } finally {
            busy = false;
            setBusyBtn('btn-save', false);
        }
    }

    // Reboot and delete use the same implementation as the ONU list menu and
    // the ONU detail page (components/onuActions.js): dry-run preview, explicit
    // confirmation (typed name for delete), then execute and show the result.
    function reboot() {
        if (busy) { toast({ title: 'Please wait', message: 'Another operation on this ONU is still running.' }); return; }
        rebootOnu(oltId, onuIndex, {
            onBusy: (on, label) => setBusyBtn('btn-reboot', on, label),
            showResult: (title, html) => { if (alive) showActionResult(title, html); }
        });
    }

    function remove() {
        if (busy) { toast({ title: 'Please wait', message: 'Another operation on this ONU is still running.' }); return; }
        removeOnu(oltId, onuIndex, {
            onBusy: (on, label) => setBusyBtn('btn-remove', on, label),
            showResult: (title, html) => { if (alive) showActionResult(title, html); }
        });
    }

    form.onChange(updateNote);
    $('btn-save').onclick = save;
    $('btn-remove').onclick = remove;
    $('btn-reboot').onclick = reboot;
    $('btn-reload').onclick = load;
    $('btn-reset').onclick = () => { if (loaded) { form.write({ ...loaded }); updateNote(); setStatus(''); } };
    $('btn-back').onclick = () => { window.location.hash = onuHash; };

    // The ONU's name (for the header and the typed delete confirmation) comes
    // from the live SNMP detail of its OLT.
    const onStore = () => { const el = $('cfg-onu-label'); if (el) el.textContent = onuLabel(); };
    store.init();
    store.subscribe(onStore);
    if (!findOnu()) store.getOltDetail(oltId);
    load();

    return () => { alive = false; log?.destroy(); store.unsubscribe(onStore); };
}