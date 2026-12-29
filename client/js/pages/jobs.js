// Jobs (beta): work for technicians at a client. SA(HAL) sees every job,
// everybody else their own and what they asked for.

import { store } from '../core/store.js';
import { api } from '../utils/api.js';
import { canAssignJobs } from '../utils/roles.js';
import { openJobForm, jobRowHtml, isOpenJob, needsAnswer } from '../components/jobForm.js';
import { icon, esc, pageHeader, emptyState } from '../utils/ui.js';

export function renderJobsPage({ appView }) {
    const assign = canAssignJobs(store.currentUser);
    const me = store.currentUser?.id;
    let alive = true, data = null, error = '', show = null;
    const FILTERS = {
        ...(assign ? { answer: ['To answer', needsAnswer] } : {}),
        open: ['Open', j => isOpenJob(j) && (assign || j.members.some(m => m.id === me))],
        ...(assign ? {} : { asked: ['My requests', j => j.status === 'requested'] }),
        closed: ['Closed', j => ['done', 'cancelled', 'rejected'].includes(j.status)]
    };
    appView.innerHTML = `
        <div class="page">
            ${pageHeader({
                title: 'Jobs', titleExtra: '<span class="badge badge-info badge-sm">Beta</span>',
                subtitle: assign ? 'Give work at a client to one technician or to a team.' : 'Work given to you.',
                actions: `<button type="button" class="btn" id="job-reload">${icon('refresh')}Reload</button><button type="button" class="btn btn-primary" id="job-add" hidden>${icon('plus')}${assign ? 'New job' : 'Request job'}</button>`
            })}
            <section class="card">
                <div class="toolbar"><div class="chip-row" id="job-chips" role="group" aria-label="Filter"></div></div>
                <div id="job-rows"></div>
            </section>
        </div>`;
    const $ = (id) => appView.querySelector(`#${id}`);

    async function load() {
        try { data = await api('/api/jobs'); error = ''; } catch (err) { error = err.message; }
        if (alive) render();
    }
    function render() {
        const jobs = data?.jobs ?? [];
        if (data && !show) show = assign && jobs.some(needsAnswer) ? 'answer' : 'open';
        $('job-add').hidden = !(data?.canAssign || data?.canRequest);
        $('job-chips').innerHTML = Object.entries(FILTERS).map(([k, [label, test]]) => `<button type="button" class="chip ${show === k ? 'is-active' : ''}" data-show="${k}">${label}<span class="chip-count">${jobs.filter(test).length}</span></button>`).join('');
        const rows = data ? jobs.filter(FILTERS[show][1]) : [];
        $('job-rows').innerHTML = rows.map(jobRowHtml).join('')
            || emptyState({ iconName: data ? 'checkCircle' : error ? 'alertCircle' : 'clock', title: data ? 'No jobs here' : error ? 'Could not load' : 'Loading…', desc: esc(error) });
    }

    $('job-reload').onclick = load;
    $('job-add').onclick = async () => { if (await openJobForm()) load(); };
    $('job-chips').onclick = (e) => { const k = e.target.closest('[data-show]')?.dataset.show; if (k) { show = k; render(); } };
    window.addEventListener('nms-job', load);
    const timer = setInterval(() => { if (!document.hidden) load(); }, 30000);
    render();
    load();
    return () => { alive = false; clearInterval(timer); window.removeEventListener('nms-job', load); };
}
