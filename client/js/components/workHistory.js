// What was done at a client: every finished job with its report and photos.

import { fmtDay } from './clients.js';
import { JOB_TYPES } from './jobForm.js';
import { esc, icon, emptyState, fmtDateTime } from '../utils/ui.js';

/** `show`: 'all' or a kind of job. */
export function workHistoryHtml(work, clientId, { show = 'all' } = {}) {
    const list = work.filter(w => show === 'all' || w.type === show);
    const chip = (v, label, n) => `<button type="button" class="chip ${v === show ? 'is-active' : ''}" data-work="${v}" aria-pressed="${v === show}">${label}<span class="chip-count">${n}</span></button>`;
    const chips = work.length ? `<div class="chip-row work-chips">${chip('all', 'All', work.length)}${Object.entries(JOB_TYPES).map(([v, t]) => { const n = work.filter(w => w.type === v).length; return n ? chip(v, t.label, n) : ''; }).join('')}</div>` : '';
    const entry = (w) => `<article class="work-entry">
        <div class="work-head">${icon(JOB_TYPES[w.type]?.icon ?? 'list', { size: 18 })}<strong class="grow">${esc(w.title)}</strong><span class="badge badge-neutral badge-sm">${esc(JOB_TYPES[w.type]?.label ?? w.type)}</span></div>
        <div class="text-xs text-muted">${esc([w.finishedAt && fmtDay(w.finishedAt.slice(0, 10)), w.team.join(', ')].filter(Boolean).join(' · '))}</div>
        ${w.description ? `<p class="text-sm text-muted pre">${esc(w.description)}</p>` : ''}
        <p class="pre">${w.report ? esc(w.report) : '<span class="text-muted">No report.</span>'}</p>
        ${w.onu ? `<p class="text-sm">ONU registered: <span class="text-mono">${esc(w.onu.serial)}</span></p>` : ''}
        ${w.files.length ? `<div class="photo-grid">${w.files.map(f => { const src = `/api/customers/${clientId}/work/${w.id}/files/${f.id}`; return `<div class="photo"><a href="${src}" target="_blank" rel="noopener"><img loading="lazy" src="${src}" alt="Photo by ${esc(f.uploader)}, ${esc(fmtDateTime(f.createdAt))}"></a></div>`; }).join('')}</div>` : ''}
    </article>`;
    return `<section class="card" id="client-work"><div class="card-header"><div class="card-header-title">${icon('fileText')}<h3>Work history</h3></div></div><div class="card-body">${chips}${list.length ? list.map(entry).join('') : emptyState({ iconName: 'fileText', title: 'No finished work yet', desc: 'Installations, repairs and other jobs appear here with the report and the photos.' })}</div></section>`;
}
