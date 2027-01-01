// Which part of the map somebody sees. Every area of the map (olt_areas)
// belongs to one POP area (the areas of users and devices, table `areas`):
// that of its OLT when it has one, else the one chosen on the Areas page. A
// box belongs to the POP area of its area. Without one only SA(HAL) sees it.
'use strict';

const { pool } = require('../db/pool.js');
const { isSuperAdmin } = require('../utils/roles.js');

/**
 * The view of one user, read once per request.
 *   sees(areaId, oltId)   may this user see what is in this area of the map?
 *   popOf(areaId, oltId)  name of its POP area, or null
 *   oltPop(oltId)         name of the POP area of an OLT, or null
 * oltId: of a cabinet that has an OLT of its own but is in no area with a POP.
 * extraPops: names of further POP areas (somebody who works on a job there).
 */
async function scopeFor(session, oltStore, { db = pool, extraPops = [] } = {}) {
    const { rows } = await db.query('SELECT a.id, a.olt_id, p.name FROM olt_areas a LEFT JOIN areas p ON p.id = a.pop_area_id');
    const oltPop = (oltId) => oltStore.findOlt(oltId)?.area || null;
    const pops = new Map(rows.map(r => [r.id, r.olt_id == null ? r.name : oltPop(r.olt_id)]));
    const all = isSuperAdmin(session.role);
    const mine = new Set([...(session.areas ?? []), ...extraPops].filter(Boolean));
    const popOf = (areaId, oltId = null) => pops.get(areaId) ?? (oltId == null ? null : oltPop(oltId));
    return { all, mine, popOf, oltPop, sees: (areaId, oltId) => all || mine.has(popOf(areaId, oltId)) };
}

/** For code that has checked the access already. */
const SEES_ALL = { all: true, mine: new Set(), popOf: () => null, oltPop: () => null, sees: () => true };

/**
 * The POP area of a new area of the map: { id } or { error }. SA(HAL) may leave
 * it open; others get their own, and choose when they have several.
 */
async function popForNewArea(session, wanted, db = pool) {
    const id = wanted == null || wanted === '' ? null : Number(wanted);
    const { rows } = await db.query('SELECT id, name FROM areas');
    if (isSuperAdmin(session.role)) return id === null || rows.some(r => r.id === id) ? { id } : { error: 'This POP area no longer exists.' };
    const own = rows.filter(r => session.areas?.includes(r.name));
    if (id !== null) return own.some(r => r.id === id) ? { id } : { error: 'This POP area is not one of yours.' };
    if (own.length === 1) return { id: own[0].id };
    return { error: own.length ? 'Choose the POP area.' : 'You have no POP area yet. Ask SA(HAL).' };
}

module.exports = { scopeFor, SEES_ALL, popForNewArea };
