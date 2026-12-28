// Jobs for technicians (beta): the records, and who is told about them.
'use strict';

const { pool } = require('../db/pool.js');
const pushService = require('./pushService.js');

const OPEN = ['assigned', 'in_progress'];

const SELECT = `
    SELECT j.*, to_char(j.due_on, 'YYYY-MM-DD') AS due, COALESCE(u.username, j.assigned_name) AS assignee,
           COALESCE(c.username, j.created_name) AS creator
      FROM jobs j LEFT JOIN users u ON u.id = j.assigned_to LEFT JOIN users c ON c.id = j.created_by`;

const toJob = (r) => ({
    id: r.id, title: r.title, description: r.description, priority: r.priority, status: r.status, dueOn: r.due,
    oltId: r.olt_id, onuIndex: r.onu_index, onuName: r.onu_name,
    assignedTo: r.assigned_to, assignee: r.assignee, assignedAt: r.assigned_at,
    createdBy: r.created_by, creator: r.creator, createdAt: r.created_at,
    startedAt: r.started_at, finishedAt: r.finished_at, resultNote: r.result_note
});

// Everybody: jobs given to or created by them. Those who hand out jobs also
// see the jobs of their areas (the assignee works there, or the OLT is there).
const VISIBLE = `($1::boolean OR j.assigned_to = $2 OR j.created_by = $2 OR ($3::boolean AND (
    j.olt_id = ANY($4::text[]) OR EXISTS (
        SELECT 1 FROM user_areas ua JOIN areas a ON a.id = ua.area_id WHERE ua.user_id = j.assigned_to AND a.name = ANY($5::text[])))))`;
const viewer = (v) => [v.all, v.userId, v.manager, v.oltIds, v.areas];

async function list(v, { mine = false } = {}) {
    const { rows } = await pool.query(
        `${SELECT} WHERE ${VISIBLE} AND (NOT $6::boolean OR j.assigned_to = $2)
          ORDER BY (j.status IN ('assigned', 'in_progress')) DESC,
                   CASE WHEN j.status IN ('assigned', 'in_progress') THEN CASE j.priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ELSE 3 END,
                   CASE WHEN j.status IN ('assigned', 'in_progress') THEN j.due_on END NULLS LAST, j.updated_at DESC
          LIMIT 500`, [...viewer(v), mine]);
    return rows.map(toJob);
}

async function get(id, v) {
    const { rows } = await pool.query(`${SELECT} WHERE ${VISIBLE} AND j.id = $6`, [...viewer(v), id]);
    return rows[0] ? toJob(rows[0]) : null;
}

async function create(j, creator, assignee) {
    const { rows } = await pool.query(
        `INSERT INTO jobs (title, description, priority, due_on, olt_id, onu_index, onu_name, assigned_to, assigned_name, created_by, created_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [j.title, j.description, j.priority, j.dueOn, j.oltId, j.onuIndex, j.onuName, assignee.id, assignee.username, creator.id, creator.username]);
    return rows[0].id;
}

/** Changes what the job is. Another assignee starts it again. */
async function update(id, j, assignee) {
    await pool.query(
        `UPDATE jobs SET title = $2, description = $3, priority = $4, due_on = $5, olt_id = $6, onu_index = $7, onu_name = $8,
                started_at = CASE WHEN assigned_to IS DISTINCT FROM $9 THEN NULL ELSE started_at END,
                status = CASE WHEN assigned_to IS DISTINCT FROM $9 THEN 'assigned' ELSE status END,
                assigned_at = CASE WHEN assigned_to IS DISTINCT FROM $9 THEN now() ELSE assigned_at END,
                assigned_name = $10, assigned_to = $9, updated_at = now()
          WHERE id = $1`,
        [id, j.title, j.description, j.priority, j.dueOn, j.oltId, j.onuIndex, j.onuName, assignee.id, assignee.username]);
}

/** False when the job is not in one of the states `from` any more. */
async function setStatus(id, status, from, note) {
    const { rowCount } = await pool.query(
        `UPDATE jobs SET status = $2, result_note = COALESCE($4, result_note),
                started_at = CASE WHEN $2 = 'assigned' THEN NULL WHEN $2 = 'in_progress' THEN now() ELSE started_at END,
                finished_at = CASE WHEN $2 IN ('done', 'cancelled') THEN now() END,
                assigned_at = CASE WHEN $2 = 'assigned' THEN now() ELSE assigned_at END, updated_at = now()
          WHERE id = $1 AND status = ANY($3::text[])`, [id, status, from, note]);
    return rowCount > 0;
}

/** Tells one user about a job: open pages and the app at once, and by web push. */
async function notify(userId, event, job, message) {
    if (!userId) return;
    const text = JSON.stringify({ type: 'notification-job', data: { event, id: job.id, title: job.title, message, priority: job.priority, assignedAt: job.assignedAt } });
    for (const c of global.wss?.clients ?? []) {
        if (c.readyState === 1 && c.session?.id === userId && c.session.expiresAt > Date.now()) c.send(text);
    }
    try {
        await pushService.sendNotification({ title: message, body: job.title, category: 'JOB', tag: `job-${job.id}`, url: '/index.html#/jobs' }, { userId });
    } catch (err) {
        console.error('[JOBS] Push send failed:', err.message);
    }
}

module.exports = { OPEN, list, get, create, update, setStatus, notify };
