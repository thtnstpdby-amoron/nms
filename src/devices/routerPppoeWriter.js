const logger = require('../utils/logger.js');
const { pool } = require('../db/pool.js');
const { isTransientDbError } = require('../utils/dbErrors.js');
const { onShutdown } = require('../services/shutdown.js');

let sessionBuffer = new Map();

const MAX_BUFFER_SIZE = 5000;

function stripInvalidBytes(value) {
    if (typeof value !== 'string') return value;
    return value.replace(/\u0000/g, '');
}

function queuePppoeSessions(routerId, sessions) {
    if (!sessions || sessions.length === 0) return;

    const now = new Date();

    sessions.forEach(session => {
        const username = stripInvalidBytes(session['name'] ?? null);

        if (!username) {
            logger.warn('ROUTER-DB', `PPPoE session skipped (router_id=${routerId}): missing username.`);
            return;
        }

        sessionBuffer.set(`${routerId}::${username}`, {
            router_id: routerId,
            username,
            mac: stripInvalidBytes(session['caller-id'] ?? null),
            ip_address: stripInvalidBytes(session['address'] ?? null),
            uptime: stripInvalidBytes(session['uptime'] ?? null),
            recorded_at: now,
        });
    });

    trimBuffer();
}

function trimBuffer() {
    if (sessionBuffer.size > MAX_BUFFER_SIZE) {
        const overflow = sessionBuffer.size - MAX_BUFFER_SIZE;
        const oldestKeys = Array.from(sessionBuffer.keys()).slice(0, overflow);
        oldestKeys.forEach(key => sessionBuffer.delete(key));
        logger.error('ROUTER-DB', `PPPoE buffer exceeded ${MAX_BUFFER_SIZE}, dropping oldest ${overflow} entries.`);
    }
}

// Puts rows back that the database could not take. A newer row for the same
// key, queued in the meantime, wins.
function requeue(rows) {
    const newer = sessionBuffer;
    sessionBuffer = new Map(rows.map(row => [`${row.router_id}::${row.username}`, row]));
    for (const [key, row] of newer) {
        sessionBuffer.delete(key);        // re-inserted at the end: oldest rows stay first
        sessionBuffer.set(key, row);
    }
    trimBuffer();
}

const COLUMNS = ['router_id', 'username', 'mac', 'ip_address', 'uptime', 'recorded_at'];

function buildUpsert(rows) {
    const values = [];
    const placeholders = rows.map((m, i) => {
        const base = i * COLUMNS.length;
        COLUMNS.forEach(col => values.push(m[col]));
        const params = COLUMNS.map((_, j) => `$${base + j + 1}`).join(', ');
        return `(${params})`;
    }).join(', ');

    return {
        text: `INSERT INTO pppoe_sessions (${COLUMNS.join(', ')}) VALUES ${placeholders}
            ON CONFLICT (router_id, username) DO UPDATE SET
                mac = EXCLUDED.mac,
                ip_address = EXCLUDED.ip_address,
                uptime = EXCLUDED.uptime,
                recorded_at = EXCLUDED.recorded_at`,
        values,
    };
}

async function upsertOneByOne(rows) {
    let succeeded = 0;
    let failed = 0;

    for (const [i, row] of rows.entries()) {
        const { text, values } = buildUpsert([row]);
        try {
            await pool.query(text, values);
            succeeded++;
        } catch (err) {
            if (isTransientDbError(err)) {
                logger.error('ROUTER-DB', `PPPoE per-row fallback stopped, keeping ${rows.length - i} rows: ${err.message}`);
                requeue(rows.slice(i));
                return;
            }
            failed++;
            logger.error('ROUTER-DB', `PPPoE row rejected (router_id=${row.router_id}, username=${row.username}): ${err.message}`);
        }
    }

    logger.warn('ROUTER-DB', `PPPoE per-row fallback finished: ${succeeded} upserted, ${failed} rejected.`);
}

async function flushPppoeSessions(batch) {
    if (batch.length === 0) return;

    const { text, values } = buildUpsert(batch);

    try {
        await pool.query(text, values);
    } catch (err) {
        if (isTransientDbError(err)) {
            logger.error('ROUTER-DB', `PPPoE batch upsert failed, keeping ${batch.length} rows: ${err.message}`);
            requeue(batch);
            return;
        }
        logger.error('ROUTER-DB', `PPPoE batch upsert failed (${batch.length} rows): ${err.message}. Falling back to per-row upsert.`);
        await upsertOneByOne(batch);
    }
}

async function flush() {
    if (sessionBuffer.size === 0) return;

    const batch = Array.from(sessionBuffer.values());
    sessionBuffer = new Map();

    await flushPppoeSessions(batch);
}

setInterval(flush, 30000).unref();
onShutdown('PPPoE flush', flush);

module.exports = { queuePppoeSessions, flush };
