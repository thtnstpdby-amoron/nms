// Service plans: name, speed and monthly price, and the plans of the clients.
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
    price: Number(r.price), active: r.active, clientCount: num(r.client_count) ?? 0, registrationProfileId: r.registration_profile_id ?? null
});

async function listPlans() {
    const { rows } = await pool.query(
        `SELECT p.*, (SELECT count(*) FROM ftth_customers c WHERE c.service_plan_id = p.id)::int AS client_count
           FROM service_plans p ORDER BY p.active DESC, p.price, lower(p.name)`);
    return rows.map(toPlan);
}

async function getPlan(id) {
    const { rows } = await pool.query(
        `SELECT p.*, (SELECT count(*) FROM ftth_customers c WHERE c.service_plan_id = p.id)::int AS client_count
           FROM service_plans p WHERE p.id = $1`, [id]);
    return rows[0] ? toPlan(rows[0]) : null;
}

async function createPlan(p) {
    const { rows } = await pool.query(
        `INSERT INTO service_plans (name, description, download_mbps, upload_mbps, price, active, registration_profile_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [p.name, p.description, p.downloadMbps, p.uploadMbps, p.price, p.active, p.registrationProfileId]);
    return toPlan(rows[0]);
}

async function updatePlan(id, p) {
    const { rows } = await pool.query(
        `UPDATE service_plans SET name = $2, description = $3, download_mbps = $4, upload_mbps = $5, price = $6, active = $7, registration_profile_id = $8, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, p.name, p.description, p.downloadMbps, p.uploadMbps, p.price, p.active, p.registrationProfileId]);
    return rows[0] ? getPlan(id) : null;
}

// Refused by the database while a client has the plan. An ONU without a client
// can still have one from before clients had plans.
async function deletePlan(id) {
    const { rowCount } = await pool.query(
        'WITH old AS (UPDATE onus SET service_plan_id = NULL, service_plan_at = NULL WHERE service_plan_id = $1) DELETE FROM service_plans WHERE id = $1', [id]);
    return rowCount > 0;
}

/** onuIndex -> { servicePlan, customer } of the clients of one OLT. */
async function clientsOfOlt(oltId) {
    const { rows } = await pool.query(
        `SELECT c.onu_index, c.id, c.name AS customer, c.customer_code, p.id AS plan_id, p.name, p.price, p.download_mbps, p.upload_mbps
           FROM ftth_customers c LEFT JOIN service_plans p ON p.id = c.service_plan_id WHERE c.olt_id = $1 AND c.onu_index IS NOT NULL`, [oltId]);
    return new Map(rows.map(r => [r.onu_index, {
        customer: { id: r.id, name: r.customer, code: r.customer_code },
        servicePlan: r.plan_id == null ? null : { id: r.plan_id, name: r.name, price: Number(r.price), currency: currency(), downloadMbps: num(r.download_mbps), uploadMbps: num(r.upload_mbps) }
    }]));
}

module.exports = { currency, listPlans, getPlan, createPlan, updatePlan, deletePlan, clientsOfOlt };
