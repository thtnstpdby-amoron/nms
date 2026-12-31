// Jobs (beta): the records, their team and photos, and who is told about them.
//
//   requested -> assigned -> in_progress -> done
//        \-> rejected     \-------------\-> cancelled
'use strict';

const { pool } = require('../db/pool.js');
const topologyService = require('./topologyService.js');
const pushService = require('./pushService.js');
const { SUPER_ADMIN } = require('../utils/roles.js');

const OPEN = ['assigned', 'in_progress'];

const SELECT = `
    SELECT j.*, to_char(j.due_on, 'YYYY-MM-DD') AS due, to_char(j.delay_to, 'YYYY-MM-DD') AS delay_day,
           COALESCE(c.username, j.created_name) AS creator, COALESCE(k.name, j.customer_name) AS customer,
           (SELECT count(*) FROM job_files f WHERE f.job_id = j.id)::int AS file_count,
           COALESCE((SELECT json_agg(json_build_object('id', m.user_id, 'username', COALESCE(u.username, m.username)) ORDER BY m.username)
                       FROM job_members m LEFT JOIN users u ON u.id = m.user_id WHERE m.job_id = j.id), '[]') AS members,
           (SELECT m.assigned_at FROM job_members m WHERE m.job_id = j.id AND m.user_id = $1) AS my_assigned_at
      FROM jobs j LEFT JOIN users c ON c.id = j.created_by LEFT JOIN ftth_customers k ON k.id = j.customer_id`;

const toJob = (r) => ({
    id: r.id, type: r.type, title: r.title, description: r.description, priority: r.priority, status: r.status, dueOn: r.due,
    customerId: r.customer_id, customer: r.customer, members: r.members,
    assignedAt: r.my_assigned_at, createdBy: r.created_by, creator: r.creator, createdAt: r.created_at,
    startedAt: r.started_at, finishedAt: r.finished_at, report: r.result_note, fileCount: r.file_count,
    onu: r.onu_serial ? { serial: r.onu_serial, at: r.onu_registered_at, by: r.onu_registered_by } : null,
    delay: r.delay_day ? { to: r.delay_day, reason: r.delay_reason, by: r.delay_name } : null
});

// SA(HAL) sees every job; everybody else the ones given to them, and what they
// asked for themselves.
const VISIBLE = `($2::boolean OR j.created_by = $1 OR EXISTS (SELECT 1 FROM job_members m WHERE m.job_id = j.id AND m.user_id = $1))`;

async function list(session, { mine = false, customerId = null } = {}) {
    const { rows } = await pool.query(
        `${SELECT} WHERE ${VISIBLE} AND (NOT $3::boolean OR EXISTS (SELECT 1 FROM job_members m WHERE m.job_id = j.id AND m.user_id = $1))
            AND ($4::int IS NULL OR j.customer_id = $4)
          ORDER BY (j.status = 'requested' OR j.delay_to IS NOT NULL) DESC, (j.status IN ('assigned', 'in_progress')) DESC,
                   CASE WHEN j.status IN ('requested', 'assigned', 'in_progress') THEN CASE j.priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ELSE 3 END,
                   CASE WHEN j.status IN ('assigned', 'in_progress') THEN j.due_on END NULLS LAST, j.updated_at DESC
          LIMIT 500`, [session.id, session.role === SUPER_ADMIN, mine, customerId]);
    return rows.map(toJob);
}

async function get(id, session) {
    const { rows } = await pool.query(`${SELECT} WHERE ${VISIBLE} AND j.id = $3`, [session.id, session.role === SUPER_ADMIN, id]);
    return rows[0] ? toJob(rows[0]) : null;
}

async function inTransaction(fn) {
    const { client, release } = await topologyService.checkoutClient();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally { release(); }
}

// Who stays in the team keeps the time of the assignment.
async function setMembers(db, jobId, members) {
    await db.query('DELETE FROM job_members WHERE job_id = $1 AND NOT (user_id IS NOT NULL AND user_id = ANY($2::int[]))', [jobId, members.map(m => m.id)]);
    await db.query(
        `INSERT INTO job_members (job_id, user_id, username) SELECT $1, * FROM unnest($2::int[], $3::text[]) ON CONFLICT (job_id, username) DO NOTHING`,
        [jobId, members.map(m => m.id), members.map(m => m.username)]);
}

/** Without members it is a request. */
function create(j, creator, members) {
    return inTransaction(async (db) => {
        const { rows } = await db.query(
            `INSERT INTO jobs (title, description, priority, due_on, customer_id, customer_name, status, created_by, created_name, type)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
            [j.title, j.description, j.priority, j.dueOn, j.customerId, j.customerName, members ? 'assigned' : 'requested', creator.id, creator.username, j.type]);
        if (members) await setMembers(db, rows[0].id, members);
        return rows[0].id;
    });
}

/** Changes an open job. A request becomes a job. False when it was closed meanwhile. */
function update(id, j, members) {
    return inTransaction(async (db) => {
        const { rowCount } = await db.query(
            `UPDATE jobs SET title = $2, description = $3, priority = $4, due_on = $5, customer_id = $6, customer_name = $7, type = $8,
                    status = CASE WHEN status = 'requested' THEN 'assigned' ELSE status END,
                    delay_to = CASE WHEN due_on IS DISTINCT FROM $5::date THEN NULL ELSE delay_to END, updated_at = now()
              WHERE id = $1 AND status IN ('requested', 'assigned', 'in_progress')`,
            [id, j.title, j.description, j.priority, j.dueOn, j.customerId, j.customerName, j.type]);
        if (rowCount) await setMembers(db, id, members);
        return rowCount > 0;
    });
}

/** False when the job is not in one of the states `from` any more. */
async function setStatus(id, status, from, report) {
    const { rowCount } = await pool.query(
        `UPDATE jobs SET status = $2, result_note = COALESCE($4, result_note), delay_to = NULL,
                started_at = CASE WHEN $2 = 'assigned' THEN NULL WHEN $2 = 'in_progress' THEN now() ELSE started_at END,
                finished_at = CASE WHEN $2 IN ('done', 'cancelled', 'rejected') THEN now() END, updated_at = now()
          WHERE id = $1 AND status = ANY($3::text[])`, [id, status, from, report]);
    return rowCount > 0;
}

async function askDelay(id, user, to, reason) {
    const { rowCount } = await pool.query(
        `UPDATE jobs SET delay_to = $2, delay_reason = $3, delay_by = $4, delay_name = $5, updated_at = now() WHERE id = $1 AND status = ANY($6::text[])`,
        [id, to, reason, user.id, user.username, OPEN]);
    return rowCount > 0;
}

/** Accepted: the asked day is the new deadline. */
async function answerDelay(id, accept) {
    const { rowCount } = await pool.query(
        `UPDATE jobs SET due_on = CASE WHEN $2::boolean THEN delay_to ELSE due_on END, delay_to = NULL, updated_at = now()
          WHERE id = $1 AND delay_to IS NOT NULL AND status = ANY($3::text[])`, [id, accept, OPEN]);
    return rowCount > 0;
}

const MAX_FILES = 20;

async function listFiles(jobId) {
    const { rows } = await pool.query('SELECT id, size, uploaded_by, uploaded_name, created_at FROM job_files WHERE job_id = $1 ORDER BY id', [jobId]);
    return rows.map(r => ({ id: r.id, size: r.size, uploadedBy: r.uploaded_by, uploader: r.uploaded_name, createdAt: r.created_at }));
}

/** Null when the job has the most photos it can have. */
function addFile(jobId, user, { mime, data }) {
    return inTransaction(async (db) => {
        await db.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [jobId]);
        const { rows } = await db.query(
            `INSERT INTO job_files (job_id, mime, size, data, uploaded_by, uploaded_name)
             SELECT $1, $2, $3, $4, $5, $6 WHERE (SELECT count(*) FROM job_files WHERE job_id = $1) < $7 RETURNING id`,
            [jobId, mime, data.length, data, user.id, user.username, MAX_FILES]);
        return rows[0]?.id ?? null;
    });
}

/** The finished work at one client, newest first, with the reports and the photos. */
async function workOf(customerId) {
    const { rows } = await pool.query(
        `SELECT j.id, j.type, j.title, j.description, j.result_note, j.onu_serial, j.onu_registered_by, j.started_at, j.finished_at,
                COALESCE((SELECT json_agg(COALESCE(u.username, m.username) ORDER BY m.username) FROM job_members m LEFT JOIN users u ON u.id = m.user_id WHERE m.job_id = j.id), '[]') AS team,
                COALESCE((SELECT json_agg(json_build_object('id', f.id, 'uploader', f.uploaded_name, 'createdAt', f.created_at) ORDER BY f.id) FROM job_files f WHERE f.job_id = j.id), '[]') AS files
           FROM jobs j WHERE j.customer_id = $1 AND j.status = 'done' ORDER BY j.finished_at DESC, j.id DESC LIMIT 200`, [customerId]);
    return rows.map(r => ({
        id: r.id, type: r.type, title: r.title, description: r.description, report: r.result_note, team: r.team, files: r.files,
        onu: r.onu_serial ? { serial: r.onu_serial, by: r.onu_registered_by } : null, startedAt: r.started_at, finishedAt: r.finished_at
    }));
}

async function workFile(customerId, jobId, fileId) {
    const { rows } = await pool.query(
        `SELECT f.mime, f.data FROM job_files f JOIN jobs j ON j.id = f.job_id WHERE f.id = $3 AND j.id = $2 AND j.customer_id = $1 AND j.status = 'done'`, [customerId, jobId, fileId]);
    return rows[0] ?? null;
}

async function getFile(jobId, fileId) {
    const { rows } = await pool.query('SELECT mime, data, uploaded_by FROM job_files WHERE id = $2 AND job_id = $1', [jobId, fileId]);
    return rows[0] ?? null;
}

const deleteFile = (jobId, fileId) => pool.query('DELETE FROM job_files WHERE id = $2 AND job_id = $1', [jobId, fileId]);

async function superAdminIds() {
    return (await pool.query('SELECT id FROM users WHERE role = $1', [SUPER_ADMIN])).rows.map(r => r.id);
}

/** What this user was told about jobs after the notice `after`, oldest first; and the newest id. */
async function noticesAfter(userId, after) {
    const last = Number((await pool.query('SELECT COALESCE(max(id), 0) AS id FROM job_notices WHERE user_id = $1', [userId])).rows[0].id);
    if (after === null) return { last, notices: [] };
    const { rows } = await pool.query(
        `SELECT id, job_id, event, title, message, created_at FROM job_notices WHERE user_id = $1 AND id > $2 AND id <= $3 ORDER BY id DESC LIMIT 50`, [userId, after, last]);
    return { last, notices: rows.reverse().map(r => ({ notice: Number(r.id), id: r.job_id, event: r.event, title: r.title, message: r.message, at: r.created_at })) };
}

/** Tells some users about a job: open pages and the app at once, and by web push. */
async function notify(userIds, event, job, message, { except = null } = {}) {
    for (const userId of new Set(userIds)) {
        if (!userId || userId === except) continue;
        let notice = null;
        try {
            const { rows } = await pool.query('INSERT INTO job_notices (user_id, job_id, event, title, message) VALUES ($1, $2, $3, $4, $5) RETURNING id', [userId, job.id, event, job.title, message]);
            notice = Number(rows[0].id);
        } catch (err) {
            console.error('[JOBS] The notice could not be stored:', err.message);
        }
        const text = JSON.stringify({ type: 'notification-job', data: { notice, event, id: job.id, title: job.title, message, priority: job.priority, assignedAt: new Date().toISOString() } });
        for (const c of global.wss?.clients ?? []) {
            if (c.readyState === 1 && c.session?.id === userId && c.session.expiresAt > Date.now()) c.send(text);
        }
        try {
            await pushService.sendNotification({ title: message, body: job.title, category: 'JOB', tag: `job-${job.id}`, url: `/index.html#/job?id=${job.id}` }, { userId });
        } catch (err) {
            console.error('[JOBS] Push send failed:', err.message);
        }
    }
}

module.exports = {
    OPEN, MAX_FILES, list, get, create, update, setStatus, askDelay, answerDelay,
    listFiles, addFile, getFile, deleteFile, workOf, workFile, superAdminIds, notify, noticesAfter
};
