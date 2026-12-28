// Shared rendering for the preview → confirm → execute → result workflow.
// Every write to the OLT is first sent with dryRun:true; the backend answers
// with the exact (password-masked) CLI commands and its preflight checks.
// Nothing here talks to the server: pages call oltSsh() and pass the replies in.

import { icon, esc, confirmDialog } from '../utils/ui.js';

// Result statuses written by oltSshManager.executePlan / recordJob.
export const RESULT_META = {
    success:         { tone: 'success', title: 'Applied successfully', text: 'The change is live on the OLT. It is not written to flash yet: use “Save to Flash” on the OLT page so it survives a reboot.' },
    applied_unsaved: { tone: 'warning', title: 'Applied, but saving failed', text: 'The change is live, but writing it to flash failed. Run “Save to Flash” on the OLT page.' },
    rolled_back:     { tone: 'danger',  title: 'Failed and rolled back', text: 'A command failed, so the steps already applied were undone. Nothing was left on the OLT.' },
    rollback_failed: { tone: 'danger',  title: 'Failed and rollback failed', text: 'A command failed AND undoing it also failed. Check this ONU on the OLT before trying again.' },
    failed:          { tone: 'danger',  title: 'Failed', text: 'Nothing was changed on the OLT.' },
    // ONU reboot only: the confirmation was sent but the OLT's answer was lost.
    unknown:         { tone: 'warning', title: 'Result unknown', text: 'The command was sent, but its result could not be confirmed. Check the ONU status before trying again.' }
};

export function stepperHtml(steps, activeIndex, { errorIndex = -1 } = {}) {
    return `<div class="stepper" role="list">${steps.map((label, i) => {
        const cls = i === errorIndex ? 'is-error' : i < activeIndex ? 'is-done' : i === activeIndex ? 'is-active' : '';
        const mark = i === errorIndex ? icon('x', { size: 13 }) : i < activeIndex ? icon('check', { size: 13 }) : String(i + 1);
        return `${i ? '<span class="step-line"></span>' : ''}<div class="step ${cls}" role="listitem"${i === activeIndex ? ' aria-current="step"' : ''}><span class="step-num">${mark}</span><span class="step-label">${esc(label)}</span></div>`;
    }).join('')}</div>`;
}

function listAlert(tone, title, items, iconName) {
    if (!items?.length) return '';
    return `<div class="alert alert-${tone}">${icon(iconName, { size: 18 })}
        <div class="alert-body"><div class="alert-title">${esc(title)}</div>
        <ul class="alert-list">${items.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div></div>`;
}

// res: dry-run reply ({ ok, preview, preflight, validation, reprovision, changed, warning })
export function previewHtml(res, { intro = '', impacts = [] } = {}) {
    if (!res.ok && res.validation) {
        return `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}
            <div class="alert-body"><div class="alert-title">The form is not valid</div>
            <div class="alert-text">${esc(res.validation.message)}${res.validation.field ? ` <span class="text-mono">(${esc(res.validation.field)})</span>` : ''}</div></div></div>`;
    }
    const errors = res.preflight?.errors ?? [];
    const warnings = [...(res.preflight?.warnings ?? []), ...(res.warning ? [res.warning] : [])];
    const cmds = res.preview ?? [];
    return `
        ${intro ? `<p class="text-muted mb-3">${intro}</p>` : ''}
        ${listAlert('danger', 'Blocked by preflight checks: this cannot be applied', errors, 'xCircle')}
        ${listAlert('warning', 'Warnings', warnings, 'alert')}
        ${res.reprovision ? `<div class="alert alert-warning">${icon('rotate', { size: 18 })}<div class="alert-body"><div class="alert-title">This changes the ONU's service settings</div><div class="alert-text">Structural fields changed${res.changed?.length ? ` (${esc(res.changed.join(', '))})` : ''}: only the changed settings are sent; the ONU stays registered. The subscriber may lose service for a short time.</div></div></div>` : ''}
        ${impacts.length ? `<ul class="impact-list">${impacts.map(x => `<li>${icon('alertCircle', { size: 14 })}<span>${x}</span></li>`).join('')}</ul>` : ''}
        <div class="code-head"><span>${icon('terminal', { size: 14 })}Commands that will be sent to the OLT</span><span class="text-tertiary">${cmds.length} line${cmds.length === 1 ? '' : 's'} · passwords masked</span></div>
        ${cmds.length
            ? `<pre class="code-block">${cmds.map(c => esc(c)).join('\n')}</pre>`
            : `<div class="text-muted text-sm">No commands: nothing would change.</div>`}`;
}

export function previewBlocked(res) {
    return !res.ok || (res.preflight?.errors?.length ?? 0) > 0;
}

// res: execute reply ({ ok, applied, result: { status, failure, log } })
export function resultHtml(res, { showStatus = true } = {}) {
    if (!res.ok && !res.applied) {
        const reason = res.validation?.message ?? res.preflight?.errors?.join(' ') ?? 'The server refused the change.';
        return `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">Not applied</div><div class="alert-text">${esc(reason)}</div></div></div>`;
    }
    const r = res.result ?? {};
    const meta = RESULT_META[r.status] ?? { tone: 'neutral', title: r.status ?? 'Done', text: '' };
    const failure = r.failure ? `<div class="alert-text"><strong>Step ${r.failure.step + 1} failed:</strong> ${esc(r.failure.error)}</div>` : '';
    const log = r.log ?? [];
    return `
        ${showStatus ? `<div class="alert alert-${meta.tone}">${icon(meta.tone === 'success' ? 'checkCircle' : meta.tone === 'warning' ? 'alert' : 'xCircle', { size: 18 })}
            <div class="alert-body"><div class="alert-title">${esc(meta.title)}</div><div class="alert-text">${esc(meta.text)}</div>${failure}</div></div>` : ''}
        ${log.length ? `
            <div class="code-head"><span>${icon('terminal', { size: 14 })}Execution log</span><span class="text-tertiary">${log.filter(l => l.ok).length}/${log.length} OK</span></div>
            <ul class="cmd-list">${log.map(l => `
                <li class="${l.ok ? 'is-ok' : 'is-fail'}">
                    ${icon(l.ok ? 'check' : 'x', { size: 13 })}<code>${esc(l.command)}</code>
                    ${!l.ok && l.output ? `<pre class="cmd-output">${esc(l.output)}</pre>` : ''}
                </li>`).join('')}</ul>` : ''}`;
}

export function isApplied(res) {
    return res?.result?.status === 'success' || res?.result?.status === 'applied_unsaved';
}

// Drop-in replacement for oltSsh(action, payload) on write actions whose
// backend supports dryRun: previews the commands in a confirmation dialog,
// then executes. Throws (err.cancelled = true) if the admin cancels, and
// throws with the backend's reason if validation or execution fails.
export async function previewedChange(oltSshFn, action, payload, { title = 'Apply this change to the OLT?', confirmLabel = 'Apply to OLT', tone = 'primary', impacts = [], message = '' } = {}) {

    const dry = await oltSshFn(action, { ...payload, dryRun: true });
    if (!dry.ok) throw new Error(dry.validation?.message ?? 'The OLT rejected this change.');
    const ok = await confirmDialog({
        title, message, impacts, tone, confirmLabel,
        bodyHtml: previewHtml(dry),
        width: 640,
        confirmDisabled: previewBlocked(dry)
    });
    if (!ok) {
        const err = new Error('Cancelled: nothing was sent to the OLT.');
        err.cancelled = true;
        throw err;
    }
    const res = await oltSshFn(action, payload, { timeoutMs: 180000 });
    if (res.applied && !isApplied(res)) {
        const meta = RESULT_META[res.result?.status];
        throw new Error(`${meta?.title ?? 'Failed'}${res.result?.failure ? `: step ${res.result.failure.step + 1}: ${res.result.failure.error}` : ''}`);
    }
    if (res.ok === false) throw new Error(res.validation?.message ?? 'Not applied.');
    return res;
}
