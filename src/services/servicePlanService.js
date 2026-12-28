// Service plans: name, speed and monthly price, and which ONU has which plan.
'use strict';

const { pool } = require('../db/pool.js');

const currency = () => {
    const c = (process.env.BILLING_CURRENCY || 'IDR').trim().toUpperCase();
    return /^[A-Z]{3}$/.test(c) ? c : 'IDR';
};

const num = (v) => (v == null ? null : Number(v));
const toPlan = (r) => ({
    id: r.id, name: r.name, description: r.description ?? null,
    downloadMbps: num(r.download_mbps), uploadMbps: num(r.upload_mbps),
    price: Number(r.price), active: r.active, onuCount: num(r.onu_count) ?? 0
});

async function listPlans() {
    const { rows } = await pool.query(
        `SELECT p.*, (SELECT count(*) FROM onus o WHERE o.service_plan_id = p.id)::int AS onu_count
           FROM service_plans p ORDER BY p.active DESC, p.price, lower(p.name)`);
    return rows.map(toPlan);
}

async function getPlan(id) {
    const { rows } = await pool.query(
        `SELECT p.*, (SELECT count(*) FROM onus o WHERE o.service_plan_id = p.id)::int AS onu_count
           FROM service_plans p WHERE p.id = $1`, [id]);
    return rows[0] ? toPlan(rows[0]) : null;
}

async function createPlan(p) {
    const { rows } = await pool.query(
        `INSERT INTO service_plans (name, description, download_mbps, upload_mbps, price, active)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [p.name, p.description, p.downloadMbps, p.uploadMbps, p.price, p.active]);
    return toPlan(rows[0]);
}

async function updatePlan(id, p) {
    const { rows } = await pool.query(
        `UPDATE service_plans SET name = $2, description = $3, download_mbps = $4, upload_mbps = $5, price = $6, active = $7, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, p.name, p.description, p.downloadMbps, p.uploadMbps, p.price, p.active]);
    return rows[0] ? getPlan(id) : null;
}

// Refused by the database (23503) while an ONU has the plan.
async function deletePlan(id) {
    const { rowCount } = await pool.query('DELETE FROM service_plans WHERE id = $1', [id]);
    return rowCount > 0;
}

/** What is recorded about the ONUs of some OLTs: plan, PPPoE account, place, customer. */
async function listRecords(oltIds) {
    const { rows } = await pool.query(
        `SELECT o.olt_id, o.onu_index, o.pppoe_username, o.pppoe_router_id, d.name AS odp_name, a.name AS area_name,
                c.name AS customer_name, c.customer_code,
                p.id AS plan_id, p.name AS plan_name, p.price, p.download_mbps, p.upload_mbps
           FROM onus o
           LEFT JOIN odps d ON d.id = o.odp_id
           LEFT JOIN olt_areas a ON a.id = d.area_id
           LEFT JOIN ftth_customers c ON c.olt_id = o.olt_id AND c.onu_index = o.onu_index
           LEFT JOIN service_plans p ON p.id = o.service_plan_id
          WHERE o.olt_id = ANY($1::text[])`, [oltIds]);
    return rows;
}

const planOfRow = (r) => (r?.plan_id == null ? null : {
    id: r.plan_id, name: r.plan_name, price: Number(r.price), currency: currency(), downloadMbps: num(r.download_mbps), uploadMbps: num(r.upload_mbps)
});

/** onuIndex -> plan, for one OLT. */
async function plansOfOlt(oltId) {
    const { rows } = await pool.query(
        `SELECT o.onu_index, p.id AS plan_id, p.name AS plan_name, p.price, p.download_mbps, p.upload_mbps
           FROM onus o JOIN service_plans p ON p.id = o.service_plan_id WHERE o.olt_id = $1`, [oltId]);
    return new Map(rows.map(r => [r.onu_index, planOfRow(r)]));
}

/** Sets (or with null removes) the plan of many ONUs, all or none. Returns how many. */
async function assign(planId, onus) {
    const { rowCount } = await pool.query(
        `INSERT INTO onus (olt_id, onu_index, service_plan_id, service_plan_at)
         SELECT DISTINCT x.olt_id, x.onu_index, $3::int, CASE WHEN $3::int IS NULL THEN NULL ELSE now() END
           FROM unnest($1::text[], $2::text[]) AS x (olt_id, onu_index)
         ON CONFLICT (olt_id, onu_index)
         DO UPDATE SET service_plan_id = EXCLUDED.service_plan_id, service_plan_at = EXCLUDED.service_plan_at, updated_at = now()`,
        [onus.map(o => o.oltId), onus.map(o => o.index), planId]);
    return rowCount;
}

/** The ONU was removed from the OLT: the next one on this number is another customer. */
async function clearForOnu(oltId, onuIndex) {
    await pool.query('UPDATE onus SET service_plan_id = NULL, service_plan_at = NULL WHERE olt_id = $1 AND onu_index = $2 AND service_plan_id IS NOT NULL', [oltId, onuIndex]);
}

module.exports = { currency, listPlans, getPlan, createPlan, updatePlan, deletePlan, listRecords, planOfRow, plansOfOlt, assign, clearForOnu };
