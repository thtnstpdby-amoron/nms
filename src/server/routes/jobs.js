// Jobs (beta): admin, SA(HAL) or a lead technician gives a technician a job.
//
//   GET   /api/jobs[?mine=1]     jobs this user may see
//   GET   /api/jobs/assignees    who can be given a job by this user
//   POST  /api/jobs              create
//   PATCH /api/jobs/:id          change (who may manage it)
//   POST  /api/jobs/:id/status   { status, note }
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { isAdmin, canSeeJobs, canAssignJobs, assignableJobRoles, canAccessOlt } = require('../../utils/roles.js');
const { isValidOnuIndex } = require('../../services/onuHistoryService.js');
const authService = require('../../services/authService.js');
const jobs = require('../../services/jobService.js');
const { logActivity } = require('../../services/activityLogger.js');

const PRIORITIES = ['low', 'normal', 'urgent'];
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

function createJobsRouter({ oltStore, getOltConnection }) {
    const router = express.Router();
    router.use(requireApiAuth, (req, res, next) => canSeeJobs(req.session.role) ? next() : res.status(403).json({ error: 'Your role does not work with jobs.' }));
    const assigner = (req, res, next) => canAssignJobs(req.session.role) ? next() : res.status(403).json({ error: 'You do not have permission to assign jobs.' });

    // SA(HAL) and the creator; an administrator every job they can see.
    const canManage = (s, job) => canAssignJobs(s.role) && (isAdmin(s.role) || job.createdBy === s.id);
    const viewOf = (s) => ({
        all: s.role === 'SA(HAL)', userId: s.id, manager: canAssignJobs(s.role), areas: s.areas ?? [],
        oltIds: canAssignJobs(s.role) ? oltStore.getOlts().filter(o => canAccessOlt(s, o)).map(o => o.id) : []
    });
    const shown = (s, job) => {
        const olt = job.oltId ? oltStore.findOlt(job.oltId) : null;
        return { ...job, oltName: olt?.name ?? null, canManage: canManage(s, job), canWork: job.assignedTo === s.id && jobs.OPEN.includes(job.status) };
    };
    const failed = (res, err, message) => { console.error(err); res.status(500).json({ error: message }); };
    const log = (req, action, job, detail = {}) => logActivity({
        category: 'JOB', action, status: 'SUCCESS',
        actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
        targetType: 'job', targetId: String(job.id), detail: { title: job.title, assignee: job.assignee, ...detail }, ipAddress: req.ip
    });

    async function assigneesFor(s) {
        const roles = assignableJobRoles(s.role);
        return (await authService.listUsers()).filter(u => u.id !== s.id && roles.includes(u.role)
            && (s.role === 'SA(HAL)' || u.areas.some(a => (s.areas ?? []).includes(a))));
    }

    /** { values, assignee } or { error, field, status? }. */
    async function read(req, old = null) {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const text = (key) => String((b[key] !== undefined ? b[key] : old?.[key]) ?? '').trim() || null;
        const title = text('title');
        if (!title) return { error: 'The job needs a title.', field: 'title' };
        if (title.length > 120) return { error: 'The title can have at most 120 characters.', field: 'title' };
        const description = text('description');
        if (description && description.length > 2000) return { error: 'The description can have at most 2000 characters.', field: 'description' };
        const priority = text('priority') ?? 'normal';
        if (!PRIORITIES.includes(priority)) return { error: 'Choose a priority.', field: 'priority' };
        const dueOn = text('dueOn');
        if (dueOn && !isDay(dueOn)) return { error: 'The due date is not a date.', field: 'dueOn' };

        const wanted = Number(b.assignedTo !== undefined ? b.assignedTo : old?.assignedTo);
        let assignee = (await assigneesFor(req.session)).find(u => u.id === wanted);
        // Whoever has it already can keep it, e.g. after an area change.
        if (!assignee && old && old.assignedTo === wanted) assignee = await authService.getUserById(wanted);
        if (!assignee) return { error: 'Choose who does this job.', field: 'assignedTo' };

        const oltId = text('oltId');
        const onuIndex = oltId ? text('onuIndex') : null;
        let onuName = null;
        if (oltId && old && old.oltId === oltId && old.onuIndex === onuIndex && old.assignedTo === assignee.id) onuName = old.onuName;
        else if (oltId) {
            const olt = oltStore.findOlt(oltId);
            if (!olt || !canAccessOlt(req.session, olt)) return { error: 'OLT not found.', field: 'oltId', status: 404 };
            if (!canAccessOlt(assignee, olt)) return { error: `${assignee.username} has no access to this OLT (area ${olt.area ?? 'not set'}).`, field: 'assignedTo' };
            if (onuIndex) {
                const onu = isValidOnuIndex(onuIndex) && getOltConnection(oltId)?.onus?.find(o => String(o.index) === onuIndex);
                if (!onu && !(old?.oltId === oltId && old?.onuIndex === onuIndex)) return { error: 'This ONU is not in the list of the OLT.', field: 'onuIndex' };
                onuName = onu ? onu.name || onu.displaySerial || onu.serial || onuIndex : old.onuName;
            }
        }
        return { values: { title, description, priority, dueOn, oltId, onuIndex, onuName }, assignee };
    }

    router.get('/', async (req, res) => {
        try {
            const list = await jobs.list(viewOf(req.session), { mine: req.query.mine === '1' });
            res.json({ beta: true, canAssign: canAssignJobs(req.session.role), jobs: list.map(j => shown(req.session, j)) });
        } catch (err) { failed(res, err, 'Failed to load the jobs.'); }
    });

    router.get('/assignees', assigner, async (req, res) => {
        try {
            res.json({ users: (await assigneesFor(req.session)).map(u => ({ id: u.id, username: u.username, role: u.role, areas: u.areas })) });
        } catch (err) { failed(res, err, 'Failed to load the technicians.'); }
    });

    router.post('/', assigner, async (req, res) => {
        try {
            const r = await read(req);
            if (r.error) return res.status(r.status ?? 400).json({ error: r.error, field: r.field });
            const job = await jobs.get(await jobs.create(r.values, req.session, r.assignee), viewOf(req.session));
            await log(req, 'CREATE_JOB', job);
            res.status(201).json({ job: shown(req.session, job) });
            jobs.notify(job.assignedTo, 'assigned', job, `New job from ${req.session.username}`);
        } catch (err) { failed(res, err, 'Failed to create the job.'); }
    });

    async function load(req, res) {
        const id = Number(req.params.id);
        const job = Number.isInteger(id) && id > 0 && id <= 2147483647 ? await jobs.get(id, viewOf(req.session)) : null;
        if (!job) res.status(404).json({ error: 'Job not found.' });
        return job;
    }

    router.patch('/:id', assigner, async (req, res) => {
        try {
            const old = await load(req, res);
            if (!old) return;
            if (!canManage(req.session, old)) return res.status(403).json({ error: 'Only who created this job or an administrator can change it.' });
            if (!jobs.OPEN.includes(old.status)) return res.status(409).json({ error: 'This job is closed. Open it again to change it.' });
            const r = await read(req, old);
            if (r.error) return res.status(r.status ?? 400).json({ error: r.error, field: r.field });
            await jobs.update(old.id, r.values, r.assignee);
            const job = { ...await jobs.get(old.id, { ...viewOf(req.session), all: true }) };
            await log(req, 'EDIT_JOB', job, old.assignedTo !== job.assignedTo ? { previousAssignee: old.assignee } : {});
            res.json({ job: shown(req.session, job) });
            if (old.assignedTo !== job.assignedTo) {
                jobs.notify(job.assignedTo, 'assigned', job, `New job from ${req.session.username}`);
                jobs.notify(old.assignedTo, 'removed', job, 'A job was given to somebody else');
            } else jobs.notify(job.assignedTo, 'changed', job, 'A job was changed');
        } catch (err) { failed(res, err, 'Failed to save the job.'); }
    });

    router.post('/:id/status', async (req, res) => {
        try {
            const job = await load(req, res);
            if (!job) return;
            const s = req.session;
            const status = String(req.body?.status ?? '');
            const note = String(req.body?.note ?? '').trim() || null;
            if (note && note.length > 2000) return res.status(400).json({ error: 'The note can have at most 2000 characters.', field: 'note' });

            const steps = {      // who, and from which states
                in_progress: { ok: job.assignedTo === s.id, from: ['assigned'] },
                done: { ok: job.assignedTo === s.id || canManage(s, job), from: jobs.OPEN },
                cancelled: { ok: canManage(s, job), from: jobs.OPEN },
                assigned: { ok: canManage(s, job) && job.assignedTo != null, from: ['done', 'cancelled'] }
            };
            const step = Object.hasOwn(steps, status) ? steps[status] : null;
            if (!step) return res.status(400).json({ error: 'Unknown job status.' });
            if (!step.ok) return res.status(403).json({ error: 'You cannot do this with this job.' });
            if (!(await jobs.setStatus(job.id, status, step.from, note))) return res.status(409).json({ error: 'The job was changed meanwhile. Reload the list.' });

            const now = await jobs.get(job.id, viewOf(s));
            await log(req, `JOB_${status.toUpperCase()}`, now, note ? { note } : {});
            res.json({ job: shown(s, now) });
            const words = { in_progress: `${s.username} started a job`, done: `${s.username} finished a job`, cancelled: 'A job was cancelled', assigned: 'A job was opened again' };
            for (const id of new Set([job.assignedTo, job.createdBy])) if (id !== s.id) jobs.notify(id, status, now, words[status]);
        } catch (err) { failed(res, err, 'Failed to change the job.'); }
    });

    return router;
}

module.exports = { createJobsRouter };
