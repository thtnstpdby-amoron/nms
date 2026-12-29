// Service plans and prices.
//
//   GET    /api/billing/plans       every plan (not for viewers)
//   POST   /api/billing/plans       create  \
//   PATCH  /api/billing/plans/:id   change   | admin, SA(HAL)
//   DELETE /api/billing/plans/:id   delete  /
//
// Which client has which plan: routes/customers.js.
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { canSeePlans, canManageBilling } = require('../../utils/roles.js');
const plans = require('../../services/servicePlanService.js');
const { logActivity } = require('../../services/activityLogger.js');

const MAX_ID = 2147483647;

const isId = (v) => Number.isInteger(v) && v > 0 && v <= MAX_ID;

/** { values } or { error, field }. `old` fills what the request leaves out. */
function readPlan(body, old = null) {
    const b = body && typeof body === 'object' ? body : {};
    const pick = (key, fallback) => (b[key] !== undefined ? b[key] : old ? old[key] : fallback);

    const name = String(pick('name', '') ?? '').trim();
    if (!name) return { error: 'The plan needs a name.', field: 'name' };
    if (name.length > 64) return { error: 'The name can have at most 64 characters.', field: 'name' };
    const description = String(pick('description', '') ?? '').trim() || null;
    if (description && description.length > 500) return { error: 'The description can have at most 500 characters.', field: 'description' };

    const speeds = {};
    for (const [key, label] of [['downloadMbps', 'Download'], ['uploadMbps', 'Upload']]) {
        const raw = pick(key, null);
        const v = raw === null || raw === '' ? null : Number(raw);
        if (v !== null && !(v >= 0.01 && v <= 1000000)) return { error: `${label} speed must be a number above 0, or empty.`, field: key };
        speeds[key] = v;
    }

    const rawPrice = pick('price', null);
    const price = rawPrice === null || rawPrice === '' || typeof rawPrice === 'boolean' ? NaN : Number(rawPrice);
    if (!(price >= 0 && price < 1e12)) return { error: 'The price must be a number, 0 or more.', field: 'price' };
    return { values: { name, description, ...speeds, price: Math.round(price * 100) / 100, active: pick('active', true) !== false } };
}

function createBillingRouter() {
    const router = express.Router();
    router.use(requireApiAuth);

    const see = (req, res, next) => canSeePlans(req.session.role) ? next() : res.status(403).json({ error: 'You do not have permission to see service plans.' });
    const manage = (req, res, next) => canManageBilling(req.session.role) ? next() : res.status(403).json({ error: 'You do not have permission to manage service plans.' });
    const failed = (res, err, message) => { console.error(err); res.status(500).json({ error: message }); };
    const log = (req, action, targetType, targetId, detail) => logActivity({
        category: 'BILLING', action, status: 'SUCCESS',
        actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
        targetType, targetId: String(targetId), detail, ipAddress: req.ip
    });

    router.param('id', (req, res, next, raw) => {
        req.planId = Number(raw);
        return isId(req.planId) ? next() : res.status(400).json({ error: 'Invalid plan id.' });
    });

    router.get('/plans', see, async (req, res) => {
        try {
            res.json({ currency: plans.currency(), canManage: canManageBilling(req.session.role), plans: await plans.listPlans() });
        } catch (err) { failed(res, err, 'Failed to load the service plans.'); }
    });

    router.post('/plans', manage, async (req, res) => {
        const p = readPlan(req.body);
        if (p.error) return res.status(400).json(p);
        try {
            const plan = await plans.createPlan(p.values);
            await log(req, 'CREATE_PLAN', 'service_plan', plan.id, p.values);
            res.status(201).json({ plan });
        } catch (err) {
            if (err.code === '23505') return res.status(409).json({ error: 'A plan with this name already exists.', field: 'name' });
            failed(res, err, 'Failed to create the plan.');
        }
    });

    router.patch('/plans/:id', manage, async (req, res) => {
        try {
            const old = await plans.getPlan(req.planId);
            if (!old) return res.status(404).json({ error: 'This plan no longer exists.' });
            const p = readPlan(req.body, old);
            if (p.error) return res.status(400).json(p);
            const plan = await plans.updatePlan(req.planId, p.values);
            if (!plan) return res.status(404).json({ error: 'This plan no longer exists.' });
            await log(req, 'EDIT_PLAN', 'service_plan', plan.id, { ...p.values, previousPrice: old.price, clients: plan.clientCount });
            res.json({ plan });
        } catch (err) {
            if (err.code === '23505') return res.status(409).json({ error: 'A plan with this name already exists.', field: 'name' });
            failed(res, err, 'Failed to save the plan.');
        }
    });

    router.delete('/plans/:id', manage, async (req, res) => {
        try {
            const old = await plans.getPlan(req.planId);
            if (!old || !(await plans.deletePlan(req.planId))) return res.status(404).json({ error: 'This plan no longer exists.' });
            await log(req, 'DELETE_PLAN', 'service_plan', req.planId, { name: old.name, price: old.price });
            res.json({ ok: true });
        } catch (err) {
            if (['23503', '23001'].includes(err.code)) return res.status(409).json({ error: 'Clients still have this plan. Give them another plan first, or stop offering this one.', code: 'IN_USE' });
            failed(res, err, 'Failed to delete the plan.');
        }
    });

    return router;
}

module.exports = { createBillingRouter };
