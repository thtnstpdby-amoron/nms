// Jobs (beta). SA(HAL) gives a client's problem to one technician or a team; a
// lead technician can ask for a job; the team reports what was done, with photos,
// or asks for another day.
//
//   GET   /api/jobs[?mine=1][&customer=id]   jobs this user may see
//   GET   /api/jobs/assignees                who can be in a team          SA(HAL)
//   GET   /api/jobs/notices[?after=id]       what this user was told; without `after` only the newest id
//   GET   /api/jobs/:id                      with the client and the photos
//   POST  /api/jobs                          create                        SA(HAL)
//   POST  /api/jobs/requests                 ask for a job                 lead technician
//   PATCH /api/jobs/:id                      change; turns a request into a job  SA(HAL)
//   POST  /api/jobs/:id/status               { status, report }
//   POST  /api/jobs/:id/delay                { to, reason }                team
//   POST  /api/jobs/:id/delay/answer         { accept }                    SA(HAL)
//   POST  /api/jobs/:id/location             { latitude, longitude }       team of an open installation
//   POST  /api/jobs/:id/onu/search           ONUs that wait on the OLT     team of an open installation
//   POST  /api/jobs/:id/onu                  { serial }: registers it      team of an open installation
//   POST  /api/jobs/:id/files                a photo as the request body   team
//   GET, DELETE /api/jobs/:id/files/:fileId
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { canSeeJobs, canAssignJobs, canRequestJobs, JOB_WORKERS } = require('../../utils/roles.js');
const authService = require('../../services/authService.js');
const jobs = require('../../services/jobService.js');
const assets = require('../../services/ftthAssetService.js');
const { parseCustomer } = require('../../services/ftthValidation.js');
const { logActivity, broadcastActivity } = require('../../services/activityLogger.js');

const TYPES = ['installation', 'repair', 'other'];
const PRIORITIES = ['low', 'normal', 'urgent'];
const MAX_TEAM = 20;
const MAX_PHOTO = '4mb';
const isDay = (v) => /^20\d{2}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
const isId = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;

/** The type by the first bytes: what the sender says is not proof. */
function imageType(b) {
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    return null;
}

function createJobsRouter({ customers, installations, oltExists }) {
    const router = express.Router();
    const allow = (rule, error) => (req, res, next) => rule(req.session.role) ? next() : res.status(403).json({ error });
    router.use(requireApiAuth, allow(canSeeJobs, 'Your role does not work with jobs.'));
    const assigner = allow(canAssignJobs, 'Only SA(HAL) can give jobs.');

    const isMember = (s, job) => job.members.some(m => m.id === s.id);
    const shown = (s, job) => {
        const open = jobs.OPEN.includes(job.status);
        return { ...job, canManage: canAssignJobs(s.role), canWork: open && isMember(s, job), canWithdraw: job.status === 'requested' && job.createdBy === s.id };
    };
    const failed = (res, err, message) => { console.error(err); res.status(500).json({ error: message }); };
    const stale = (res) => res.status(409).json({ error: 'The job was changed meanwhile. Reload it.' });
    const log = (req, action, job, detail = {}) => logActivity({
        category: 'JOB', action, status: 'SUCCESS',
        actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
        targetType: 'job', targetId: String(job.id), detail: { title: job.title, client: job.customer, team: job.members.map(m => m.username), ...detail }, ipAddress: req.ip
    });
    const team = (job) => job.members.map(m => m.id);

    /** { values } or { error, field }. `old` fills what the request leaves out. */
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
        const type = text('type') ?? 'repair';
        if (!TYPES.includes(type)) return { error: 'Choose what kind of job it is.', field: 'type' };
        const dueOn = text('dueOn');
        if (dueOn && !isDay(dueOn)) return { error: 'The deadline is not a date.', field: 'dueOn' };
        const customerId = b.customerId === undefined ? old?.customerId ?? null : b.customerId === null || b.customerId === '' ? null : Number(b.customerId);
        let customerName = null;
        if (customerId !== null) {
            const row = isId(customerId) ? await customers.find(customerId, req.session) : null;
            if (!row) return { error: 'This client no longer exists.', field: 'customerId' };
            customerName = row.name;
        } else if (old?.customer && b.customerId === undefined) customerName = old.customer;    // the client was deleted
        else return { error: 'Choose the client.', field: 'customerId' };
        return { values: { type, title, description, priority, dueOn, customerId, customerName } };
    }

    async function readTeam(req, old = null) {
        const wanted = req.body?.members === undefined && old ? team(old) : req.body?.members;
        const ids = Array.isArray(wanted) ? [...new Set(wanted.map(Number))] : [];
        if (!ids.length || ids.length > MAX_TEAM) return { error: 'Choose who does this job.', field: 'members' };
        const users = (await authService.listUsers()).filter(u => ids.includes(u.id));
        const wrong = users.find(u => !JOB_WORKERS.includes(u.role) && !old?.members.some(m => m.id === u.id));
        if (wrong || users.length !== ids.length) return { error: 'Only technicians and lead technicians can do jobs.', field: 'members' };
        return { members: users };
    }

    async function load(req, res) {
        const id = Number(req.params.id);
        const job = isId(id) ? await jobs.get(id, req.session) : null;
        if (!job) res.status(404).json({ error: 'Job not found.' });
        return job;
    }
    const answer = async (req, res, id) => res.json({ job: shown(req.session, await jobs.get(id, req.session)) });

    router.get('/', async (req, res) => {
        try {
            const customerId = req.query.customer === undefined ? null : Number(req.query.customer);
            if (customerId !== null && !isId(customerId)) return res.status(400).json({ error: 'Invalid client id.' });
            const list = await jobs.list(req.session, { mine: req.query.mine === '1', customerId });
            res.json({ beta: true, canAssign: canAssignJobs(req.session.role), canRequest: canRequestJobs(req.session.role), jobs: list.map(j => shown(req.session, j)) });
        } catch (err) { failed(res, err, 'Failed to load the jobs.'); }
    });

    router.get('/assignees', assigner, async (req, res) => {
        try {
            const users = (await authService.listUsers()).filter(u => JOB_WORKERS.includes(u.role));
            const busy = new Map();
            for (const j of await jobs.list(req.session)) if (jobs.OPEN.includes(j.status)) for (const m of j.members) busy.set(m.id, (busy.get(m.id) ?? 0) + 1);
            res.json({ users: users.map(u => ({ id: u.id, username: u.username, role: u.role, areas: u.areas, openJobs: busy.get(u.id) ?? 0 })) });
        } catch (err) { failed(res, err, 'Failed to load the technicians.'); }
    });

    router.get('/notices', async (req, res) => {
        try {
            const after = req.query.after === undefined ? null : Number(req.query.after);
            if (after !== null && !(Number.isSafeInteger(after) && after >= 0)) return res.status(400).json({ error: 'Invalid notice id.' });
            res.json(await jobs.noticesAfter(req.session.id, after));
        } catch (err) { failed(res, err, 'Failed to load the notices.'); }
    });

    router.post('/', assigner, async (req, res) => {
        try {
            const r = await read(req);
            const t = r.error ? {} : await readTeam(req);
            const problem = r.error ? r : t.error ? t : null;
            if (problem) return res.status(400).json({ error: problem.error, field: problem.field });
            const job = await jobs.get(await jobs.create(r.values, req.session, t.members), req.session);
            await log(req, 'CREATE_JOB', job);
            res.status(201).json({ job: shown(req.session, job) });
            jobs.notify(team(job), 'assigned', job, `New job from ${req.session.username}`);
        } catch (err) { failed(res, err, 'Failed to create the job.'); }
    });

    router.post('/requests', allow(canRequestJobs, 'Only lead technicians ask for jobs.'), async (req, res) => {
        try {
            const r = await read(req);
            if (r.error) return res.status(400).json({ error: r.error, field: r.field });
            const job = await jobs.get(await jobs.create(r.values, req.session, null), req.session);
            await log(req, 'REQUEST_JOB', job);
            res.status(201).json({ job: shown(req.session, job) });
            jobs.notify(await jobs.superAdminIds(), 'requested', job, `${req.session.username} asks for a job`);
        } catch (err) { failed(res, err, 'Failed to send the request.'); }
    });

    router.get('/:id', async (req, res) => {
        try {
            const job = await load(req, res);
            if (!job) return;
            const client = job.customerId ? await customers.detail(job.customerId, req.session, { anyArea: true }) : null;
            const installation = client && job.type === 'installation' ? await installations.status(job.customerId) : null;
            res.json({ job: shown(req.session, job), client, installation, files: await jobs.listFiles(job.id) });
        } catch (err) { failed(res, err, 'Failed to load the job.'); }
    });

    router.patch('/:id', assigner, async (req, res) => {
        try {
            const old = await load(req, res);
            if (!old) return;
            if (old.status !== 'requested' && !jobs.OPEN.includes(old.status)) return res.status(409).json({ error: 'This job is closed. Open it again to change it.' });
            const r = await read(req, old);
            const t = r.error ? {} : await readTeam(req, old);
            const problem = r.error ? r : t.error ? t : null;
            if (problem) return res.status(400).json({ error: problem.error, field: problem.field });
            if (!await jobs.update(old.id, r.values, t.members)) return stale(res);
            const job = await jobs.get(old.id, req.session);
            await log(req, old.status === 'requested' ? 'APPROVE_JOB' : 'EDIT_JOB', job);
            res.json({ job: shown(req.session, job) });
            const before = team(old), now = team(job);
            jobs.notify(now.filter(id => !before.includes(id)), 'assigned', job, `New job from ${req.session.username}`);
            jobs.notify(now.filter(id => before.includes(id)), 'changed', job, 'A job was changed');
            jobs.notify(before.filter(id => !now.includes(id)), 'removed', job, 'A job was given to somebody else');
            if (old.status === 'requested') jobs.notify([job.createdBy], 'approved', job, 'Your job request was approved');
        } catch (err) { failed(res, err, 'Failed to save the job.'); }
    });

    router.post('/:id/status', async (req, res) => {
        try {
            const job = await load(req, res);
            if (!job) return;
            const s = req.session, manager = canAssignJobs(s.role), member = isMember(s, job);
            const status = String(req.body?.status ?? '');
            const report = String(req.body?.report ?? '').trim() || null;
            if (report && report.length > 4000) return res.status(400).json({ error: 'The report can have at most 4000 characters.', field: 'report' });

            const steps = {      // who, and from which states
                in_progress: { ok: member, from: ['assigned'] },
                done: { ok: member || manager, from: jobs.OPEN },
                cancelled: { ok: manager || (job.createdBy === s.id && job.status === 'requested'), from: ['requested', ...jobs.OPEN] },
                rejected: { ok: manager, from: ['requested'] },
                assigned: { ok: manager && job.members.length > 0, from: ['done', 'cancelled'] }
            };
            const step = Object.hasOwn(steps, status) ? steps[status] : null;
            if (!step) return res.status(400).json({ error: 'Unknown job status.' });
            if (!step.ok) return res.status(403).json({ error: 'You cannot do this with this job.' });
            if (status === 'done' && !report) return res.status(400).json({ error: job.type === 'repair' ? 'Write a short report: what was wrong and what was done.' : 'Write a short report: what was done.', field: 'report' });
            if (!await jobs.setStatus(job.id, status, step.from, report)) return stale(res);

            const now = await jobs.get(job.id, s);
            await log(req, `JOB_${status.toUpperCase()}`, now, report ? { report } : {});
            res.json({ job: shown(s, now) });
            const words = { in_progress: `${s.username} started a job`, done: `${s.username} finished a job`, cancelled: 'A job was cancelled', rejected: 'Your job request was not approved', assigned: 'A job was opened again' };
            const told = ['in_progress', 'done'].includes(status) ? [...team(now), ...await jobs.superAdminIds()] : [...team(now), now.createdBy];
            jobs.notify(told, status, now, words[status], { except: s.id });
        } catch (err) { failed(res, err, 'Failed to change the job.'); }
    });

    router.post('/:id/delay', async (req, res) => {
        try {
            const job = await load(req, res);
            if (!job) return;
            if (!isMember(req.session, job)) return res.status(403).json({ error: 'Only the team of this job can ask for another day.' });
            const to = String(req.body?.to ?? ''), reason = String(req.body?.reason ?? '').trim();
            // One day of room: the phone can be in another time zone than the server.
            if (!isDay(to) || Date.parse(to) < Date.now() - 2 * 86400e3) return res.status(400).json({ error: 'Choose a day from today on.', field: 'to' });
            if (!reason || reason.length > 500) return res.status(400).json({ error: 'Write why the job has to wait (at most 500 characters).', field: 'reason' });
            if (!await jobs.askDelay(job.id, req.session, to, reason)) return stale(res);
            await log(req, 'ASK_JOB_DELAY', job, { to, reason });
            await answer(req, res, job.id);
            jobs.notify(await jobs.superAdminIds(), 'delay', job, `${req.session.username} asks for another day`);
        } catch (err) { failed(res, err, 'Failed to send the request.'); }
    });

    router.post('/:id/delay/answer', assigner, async (req, res) => {
        try {
            const job = await load(req, res);
            if (!job) return;
            if (typeof req.body?.accept !== 'boolean') return res.status(400).json({ error: 'Accept or refuse the request.' });
            const { accept } = req.body;
            if (!await jobs.answerDelay(job.id, accept)) return stale(res);
            await log(req, accept ? 'ACCEPT_JOB_DELAY' : 'REFUSE_JOB_DELAY', job, { to: job.delay?.to });
            await answer(req, res, job.id);
            jobs.notify(team(job), accept ? 'delayed' : 'not-delayed', job, accept ? `New deadline: ${job.delay?.to}` : 'The deadline stays as it is');
        } catch (err) { failed(res, err, 'Failed to answer the request.'); }
    });

    // At the client's place the team of an installation can do two things to the
    // client: correct the place on the map and register the ONU. Nothing else.
    async function loadInstallation(req, res) {
        const job = await load(req, res);
        if (!job) return null;
        const no = (status, error) => { res.status(status).json({ error }); return null; };
        if (!isMember(req.session, job)) return no(403, 'Only the team of this job can do this.');
        if (job.type !== 'installation') return no(409, 'This works only in an installation job.');
        if (!jobs.OPEN.includes(job.status)) return no(409, 'This job is closed.');
        if (!job.customerId) return no(409, 'The client of this job no longer exists.');
        return job;
    }
    const refused = (res, err, message) => (err.status && err.code ? res.status(err.status).json({ error: err.message, code: err.code }) : failed(res, err, message));

    router.post('/:id/location', async (req, res) => {
        try {
            const job = await loadInstallation(req, res);
            if (!job) return;
            const { latitude, longitude } = req.body ?? {};
            const at = parseCustomer({ latitude, longitude }, { partial: true });
            if (!at.ok || at.value.latitude == null) return res.status(400).json({ error: at.error ?? 'Choose the place on the map.' });
            const { logged } = await assets.updateCustomer(job.customerId, { latitude: at.value.latitude, longitude: at.value.longitude }, { oltExists, session: req.session });
            broadcastActivity(logged);
            res.json({ ok: true });
        } catch (err) { refused(res, err, 'Failed to save the place.'); }
    });

    router.post('/:id/onu/search', async (req, res) => {
        try {
            const job = await loadInstallation(req, res);
            if (job) res.json({ onus: await installations.search(job.customerId) });
        } catch (err) { refused(res, err, 'Failed to look for the ONU.'); }
    });

    router.post('/:id/onu', async (req, res) => {
        let job = null;
        const serial = String(req.body?.serial ?? '').trim().toUpperCase();
        try {
            job = await loadInstallation(req, res);
            if (!job) return;
            if (!/^[A-Z0-9]{8,16}$/.test(serial)) return res.status(400).json({ error: 'Choose the ONU.' });
            const done = await installations.register(job, serial, req.session);
            await log(req, 'REGISTER_ONU', job, { serial, olt: done.oltName, onuIndex: done.onuIndex, linked: done.linked });
            res.json({ ok: true, serial, linked: done.linked, manualLogin: done.manualLogin });
            jobs.notify(await jobs.superAdminIds(), 'registered', job, `${req.session.username} registered ONU ${serial}. Save ${done.oltName} to flash`);
        } catch (err) {
            if (err.reason) {
                await logActivity({ category: 'JOB', action: 'REGISTER_ONU', status: 'FAILED', actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role, targetType: 'job', targetId: String(job.id), detail: { serial, client: job.customer, reason: err.reason }, ipAddress: req.ip });
                jobs.notify(await jobs.superAdminIds(), 'not-registered', job, `ONU ${serial} could not be registered`);
            }
            refused(res, err, 'Failed to register the ONU.');
        }
    });

    const photo = express.raw({ type: () => true, limit: MAX_PHOTO });
    router.post('/:id/files', async (req, res, next) => {
        try {
            const job = await load(req, res);
            if (!job) return;
            if (!jobs.OPEN.includes(job.status)) return res.status(409).json({ error: 'This job is closed.' });
            if (!isMember(req.session, job) && !canAssignJobs(req.session.role)) return res.status(403).json({ error: 'Only the team of this job can add photos.' });
            req.job = job;
            next();
        } catch (err) { failed(res, err, 'Failed to save the photo.'); }
    }, photo, async (req, res) => {
        const mime = Buffer.isBuffer(req.body) ? imageType(req.body) : null;
        if (!mime) return res.status(400).json({ error: 'Send a photo (JPEG, PNG or WebP).' });
        try {
            const id = await jobs.addFile(req.job.id, req.session, { mime, data: req.body });
            if (!id) return res.status(409).json({ error: `A job can have at most ${jobs.MAX_FILES} photos.` });
            res.status(201).json({ files: await jobs.listFiles(req.job.id) });
        } catch (err) { failed(res, err, 'Failed to save the photo.'); }
    });

    async function loadFile(req, res) {
        const job = await load(req, res);
        if (!job) return null;
        const id = Number(req.params.fileId);
        const file = isId(id) ? await jobs.getFile(job.id, id) : null;
        if (!file) { res.status(404).json({ error: 'Photo not found.' }); return null; }
        return { job, id, ...file };
    }

    router.get('/:id/files/:fileId', async (req, res) => {
        try {
            const f = await loadFile(req, res);
            if (!f) return;
            res.set({ 'Content-Type': f.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
            res.end(f.data);
        } catch (err) { failed(res, err, 'Failed to load the photo.'); }
    });

    router.delete('/:id/files/:fileId', async (req, res) => {
        try {
            const f = await loadFile(req, res);
            if (!f) return;
            if (!canAssignJobs(req.session.role) && !(f.uploaded_by === req.session.id && jobs.OPEN.includes(f.job.status))) return res.status(403).json({ error: 'You can only delete your own photos of an open job.' });
            await jobs.deleteFile(f.job.id, f.id);
            await log(req, 'DELETE_JOB_PHOTO', f.job);
            res.json({ files: await jobs.listFiles(f.job.id) });
        } catch (err) { failed(res, err, 'Failed to delete the photo.'); }
    });

    // Too large a photo, or a broken upload.
    router.use((err, req, res, next) => {
        if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The photo is larger than 4 MB.' });
        next(err);
    });

    return router;
}

module.exports = { createJobsRouter };
