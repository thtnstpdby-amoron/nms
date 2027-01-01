

const { pool } = require('../db/pool.js');

async function getAreas() {
    const result = await pool.query('SELECT id, name FROM areas ORDER BY name ASC');
    return result.rows;
}

async function ensureArea(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return null;

    const result = await pool.query(
        `
        INSERT INTO areas (name) VALUES ($1)
        ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
        RETURNING id, name
        `,
        [trimmed]
    );
    return result.rows[0];
}

async function getAreasForUser(userId) {
    const result = await pool.query(
        `
        SELECT a.name
        FROM user_areas ua
        JOIN areas a ON a.id = ua.area_id
        WHERE ua.user_id = $1
        ORDER BY a.name ASC
        `,
        [userId]
    );
    return result.rows.map(r => r.name);
}

async function setUserAreas(userId, areaNames = []) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM user_areas WHERE user_id = $1', [userId]);

        for (const rawName of areaNames) {
            const trimmed = String(rawName || '').trim();
            if (!trimmed) continue;

            const areaResult = await client.query(
                `
                INSERT INTO areas (name) VALUES ($1)
                ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
                RETURNING id
                `,
                [trimmed]
            );
            const areaId = areaResult.rows[0].id;

            await client.query(
                `INSERT INTO user_areas (user_id, area_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                [userId, areaId]
            );
        }

        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

async function getAreaById(id) {
    const result = await pool.query('SELECT id, name FROM areas WHERE id = $1', [id]);
    return result.rows[0] || null;
}

async function renameAreaRecord(id, newName) {
    const trimmed = String(newName || '').trim();
    if (!trimmed) throw new Error('Area name cannot be empty.');

    try {
        const result = await pool.query(
            'UPDATE areas SET name = $1 WHERE id = $2 RETURNING id, name',
            [trimmed, id]
        );
        return result.rows[0] || null;
    } catch (err) {
        if (err.code === '23505') {
            const conflict = new Error(`An area named "${trimmed}" already exists.`);
            conflict.code = 'AREA_NAME_TAKEN';
            throw conflict;
        }
        throw err;
    }
}

async function deleteAreaRecord(id) {
    // user_areas rows for this area are removed automatically via its
    // ON DELETE CASCADE foreign key.
    const result = await pool.query('DELETE FROM areas WHERE id = $1 RETURNING id, name', [id]);
    return result.rows[0] || null;
}

async function countUsersInArea(name) {
    const result = await pool.query(
        `
        SELECT COUNT(*)::int AS count
        FROM user_areas ua
        JOIN areas a ON a.id = ua.area_id
        WHERE a.name = $1
        `,
        [name]
    );
    return result.rows[0]?.count || 0;
}

/* ------------------------------------------------------------------ areas of the map in a POP area (popScope.js) */

const ODP_POPS = `
    SELECT d.id AS odp_id, d.name AS odp, d.area_id, x.olt_id, x.name AS who FROM odps d JOIN (
        SELECT odp_id, olt_id, name FROM ftth_customers WHERE odp_id IS NOT NULL
        UNION ALL SELECT u.odp_id, u.olt_id, 'ONU ' || u.onu_index FROM onus u
         WHERE u.odp_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ftth_customers c WHERE c.olt_id = u.olt_id AND c.onu_index = u.onu_index AND c.odp_id IS NOT NULL)) x ON x.odp_id = d.id`;

/**
 * Every area of the map with its POP area, and a suggestion for those without
 * one: where the OLTs of its clients are. mismatches: connections from before
 * that go from one POP area to another.
 */
async function mapAreas(scope, findOlt) {
    const q = async (sql) => (await pool.query(sql)).rows;
    const areas = await q(`SELECT a.*, (SELECT count(*) FROM odps o WHERE o.area_id = a.id)::int AS odps,
        ((SELECT count(*) FROM ftth_odcs o WHERE o.area_id = a.id) + (SELECT count(*) FROM ftth_otbs o WHERE o.area_id = a.id) + (SELECT count(*) FROM ftth_points o WHERE o.area_id = a.id))::int AS others
        FROM olt_areas a ORDER BY lower(a.name), a.id`);
    const users = await q(ODP_POPS);
    const votes = new Map();
    const mismatches = [];
    const check = (from, popA, to, popB) => { if (popA && popB && popA !== popB) mismatches.push({ from, fromPop: popA, to, toPop: popB }); };
    for (const u of users) {
        const pop = scope.oltPop(u.olt_id);
        if (!pop) continue;
        const v = votes.get(u.area_id) ?? votes.set(u.area_id, new Map()).get(u.area_id);
        v.set(pop, (v.get(pop) ?? 0) + 1);
        check(`Client ${u.who}`, pop, `ODP ${u.odp}`, scope.popOf(u.area_id));
    }
    for (const r of await q('SELECT o.name, o.area_id, d.code, d.area_id AS odc_area, d.olt_id, p.name AS parent, p.area_id AS parent_area FROM odps o LEFT JOIN ftth_odcs d ON d.id = o.odc_id LEFT JOIN odps p ON p.id = o.parent_odp_id WHERE d.id IS NOT NULL OR p.id IS NOT NULL ORDER BY o.name')) {
        check(`ODP ${r.name}`, scope.popOf(r.area_id), r.code ? `ODC ${r.code}` : `ODP ${r.parent}`, r.code ? scope.popOf(r.odc_area, r.olt_id) : scope.popOf(r.parent_area));
    }
    for (const r of await q('SELECT d.code, d.area_id, d.olt_id, t.code AS otb, t.area_id AS otb_area, t.olt_id AS otb_olt FROM ftth_odcs d JOIN ftth_otbs t ON t.id = d.otb_id ORDER BY d.code')) {
        check(`ODC ${r.code}`, scope.popOf(r.area_id, r.olt_id), `OTB ${r.otb}`, scope.popOf(r.otb_area, r.otb_olt));
    }
    return {
        areas: areas.map(a => {
            const best = [...votes.get(a.id) ?? []].sort((x, y) => y[1] - x[1])[0];
            return {
                id: a.id, name: a.name, code: a.code, olt: a.olt_id ? findOlt(a.olt_id)?.name ?? a.olt_id : null,
                popAreaId: a.pop_area_id, pop: scope.popOf(a.id), odps: a.odps, others: a.others, suggested: scope.popOf(a.id) ? null : best?.[0] ?? null
            };
        }),
        mismatches: mismatches.slice(0, 300), mismatchCount: mismatches.length
    };
}

/** rows: [{ id, popAreaId }]. An area with an OLT has the POP area of that OLT. Returns how many. */
async function setMapAreas(rows) {
    const { rowCount } = await pool.query(
        `UPDATE olt_areas a SET pop_area_id = x.pop, updated_at = now() FROM unnest($1::int[], $2::int[]) AS x (id, pop) WHERE a.id = x.id AND a.olt_id IS NULL AND a.pop_area_id IS DISTINCT FROM x.pop`,
        [rows.map(r => r.id), rows.map(r => r.popAreaId)]);
    return rowCount;
}

module.exports = {
    mapAreas, setMapAreas,
    getAreas,
    ensureArea,
    getAreasForUser,
    setUserAreas,
    getAreaById,
    renameAreaRecord,
    deleteAreaRecord,
    countUsersInArea,
};
