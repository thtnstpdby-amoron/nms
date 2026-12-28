// Service plans and prices.
//
//   GET    /api/billing/plans       every plan (not for viewers)
//   POST   /api/billing/plans       create        \
//   PATCH  /api/billing/plans/:id   change         | billing, admin, SA(HAL)
//   DELETE /api/billing/plans/:id   delete         |
//   GET    /api/billing/onus        ONUs with plan |
//   POST   /api/billing/assign      one plan for many ONUs /
'use strict';

const express = require('express');
const { requireApiAuth } = require('../authMiddleware.js');
const { canSeePlans, canManagePlans, canAccessOlt } = require('../../utils/roles.js');
const plans = require('../../services/servicePlanService.js');
const removedOnus = require('../../olt/removedOnus.js');
const { isValidOnuIndex } = require('../../services/onuHistoryService.js');
const { logActivity } = require('../../services/activityLogger.js');

const MAX_ASSIGN = 5000;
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

function createBillingRouter({ oltStore, deviceStore, getOltConnection }) {
    const router = express.Router();
    router.use(requireApiAuth);

    const see = (req, res, next) => canSeePlans(req.session.role) ? next() : res.status(403).json({ error: 'You do not have permission to see service plans.' });
    const manage = (req, res, next) => canManagePlans(req.session.role) ? next() : res.status(403).json({ error: 'You do not have permission to manage service plans.' });
    const failed = (res, err, message) => { console.error(err); res.status(500).json({ error: message }); };
    const log = (req, action, targetType, targetId, detail) => logActivity({
        category: 'BILLING', action, status: 'SUCCESS',
        actorId: req.session.id, actorUsername: req.session.username, actorRole: req.session.role,
        targetType, targetId: String(targetId), detail, ipAddress: req.ip
    });
    const oltsOf = (session) => oltStore.getOlts().filter(o => canAccessOlt(session, o));

    router.param('id', (req, res, next, raw) => {
        req.planId = Number(raw);
        return isId(req.planId) ? next() : res.status(400).json({ error: 'Invalid plan id.' });
    });

    router.get('/plans', see, async (req, res) => {
        try {
            res.json({ currency: plans.currency(), canManage: canManagePlans(req.session.role), plans: await plans.listPlans() });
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
            await log(req, 'EDIT_PLAN', 'service_plan', plan.id, { ...p.values, previousPrice: old.price, onus: plan.onuCount });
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
            if (['23503', '23001'].includes(err.code)) return res.status(409).json({ error: 'ONUs still have this plan. Give them another plan first, or stop offering this one.', code: 'IN_USE' });
            failed(res, err, 'Failed to delete the plan.');
        }
    });

    // The ONUs of the last poll. Without a poll (OLT not reached yet), and for
    // ONUs that have a plan but are gone from the OLT, the stored record.
    async function onuList(session) {
        const olts = oltsOf(session);
        const records = new Map();
        for (const r of await plans.listRecords(olts.map(o => o.id))) {
            if (!records.has(r.olt_id)) records.set(r.olt_id, new Map());
            records.get(r.olt_id).set(r.onu_index, r);
        }
        const out = [];
        for (const olt of olts) {
            const stored = records.get(olt.id) ?? new Map();
            const live = removedOnus.filter(olt.id, getOltConnection(olt.id)?.onus) ?? [];
            const add = (index, o) => {
                const r = stored.get(index);
                out.push({
                    oltId: olt.id, oltName: olt.name, index,
                    name: o?.name ?? null, serial: o?.displaySerial ?? o?.serial ?? null, pon: o?.ponLabel ?? null,
                    status: o ? o.status ?? 'unknown' : live.length ? 'missing' : 'unknown',
                    customer: r?.customer_name ?? null, customerCode: r?.customer_code ?? null,
                    odp: r?.odp_name ?? null, area: r?.area_name ?? null,
                    pppoeUsername: r?.pppoe_username ?? null,
                    router: r?.pppoe_router_id ? deviceStore.findRouter(r.pppoe_router_id)?.name ?? null : null,
                    plan: plans.planOfRow(r)
                });
            };
            const seen = new Set();
            for (const o of live) { seen.add(String(o.index)); add(String(o.index), o); }
            for (const [index, r] of stored) if (!seen.has(index) && (!live.length || r.plan_id != null)) add(index, null);
        }
        return out;
    }

    router.get('/onus', manage, async (req, res) => {
        try {
            const onus = await onuList(req.session);
            const paid = onus.filter(o => o.plan);
            res.json({
                currency: plans.currency(), onus,
                summary: { onus: onus.length, withPlan: paid.length, monthly: Math.round(paid.reduce((sum, o) => sum + o.plan.price, 0) * 100) / 100 }
            });
        } catch (err) { failed(res, err, 'Failed to load the ONUs.'); }
    });

    router.post('/assign', manage, async (req, res) => {
        const planId = req.body?.planId ?? null;
        const onus = Array.isArray(req.body?.onus) ? req.body.onus.map(o => ({ oltId: String(o?.oltId ?? ''), index: String(o?.index ?? '') })) : [];
        if (planId !== null && !isId(planId)) return res.status(400).json({ error: 'Choose a plan.' });
        if (!onus.length) return res.status(400).json({ error: 'Choose at least one ONU.' });
        if (onus.length > MAX_ASSIGN) return res.status(400).json({ error: `At most ${MAX_ASSIGN} ONUs at a time.` });
        for (const id of new Set(onus.map(o => o.oltId))) {
            const olt = oltStore.findOlt(id);
            if (!olt) return res.status(404).json({ error: 'OLT not found.' });
            if (!canAccessOlt(req.session, olt)) return res.status(403).json({ error: 'You do not have access to one of the selected OLTs.' });
        }
        if (onus.some(o => !isValidOnuIndex(o.index))) return res.status(400).json({ error: 'Invalid ONU index.' });

        try {
            const known = new Set((await onuList(req.session)).map(o => `${o.oltId}|${o.index}`));
            const gone = onus.filter(o => !known.has(`${o.oltId}|${o.index}`));
            if (gone.length) return res.status(409).json({ error: `${gone.length} of the selected ONUs no longer exist. Reload the list and try again.`, code: 'ONU_GONE' });
            const plan = planId === null ? null : await plans.getPlan(planId);
            if (planId !== null && !plan) return res.status(404).json({ error: 'This plan no longer exists.' });
            if (plan && !plan.active) return res.status(409).json({ error: 'This plan is not offered any more.' });

            const updated = await plans.assign(planId, onus);
            await log(req, plan ? 'ASSIGN_PLAN' : 'REMOVE_PLAN', 'onu', onus.length === 1 ? onus[0].index : `${updated} ONUs`,
                { planId, plan: plan?.name ?? null, price: plan?.price ?? null, count: updated, onus: onus.slice(0, 200).map(o => `${o.oltId}|${o.index}`) });
            res.json({ ok: true, updated });
        } catch (err) {
            if (err.code === '23503') return res.status(404).json({ error: 'This plan no longer exists.' });
            failed(res, err, 'Failed to assign the plan.');
        }
    });

    return router;
}

module.exports = { createBillingRouter };
