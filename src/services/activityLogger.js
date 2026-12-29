const { pool } = require('../db/pool.js');
const { isSuperAdmin } = require('../utils/roles.js');

const WS_OPEN = 1;

// Who may see the activity log, over REST and live over the WebSocket.
function canSeeActivityLog(session) {
    return isSuperAdmin(session?.role);
}

// Pushes new activity rows to the open sessions that may see them.
function broadcastActivity(rows) {
    const clients = global.wss?.clients;
    if (!clients) return;
    for (const data of rows) {
        const msg = JSON.stringify({ type: 'activity-log-new', data });
        clients.forEach(c => {
            if (c.readyState !== WS_OPEN || !canSeeActivityLog(c.session)) return;
            try { c.send(msg); } catch { /* client gone */ }
        });
    }
}

async function logActivity({
    category,
    action,
    status = 'INFO',

    actorId = null,
    actorUsername = null,
    actorRole = null,

    targetType = null,
    targetId = null,

    detail = null,

    ipAddress = null
}) {
    try {
        const result = await pool.query(
            `
            INSERT INTO activity_log (
                category,
                action,
                status,
                actor_id,
                actor_username,
                actor_role,
                target_type,
                target_id,
                detail,
                ip_address
            )
            VALUES (
                $1,$2,$3,
                $4,$5,$6,
                $7,$8,
                $9,
                $10
            )
            RETURNING *
            `,
            [
                category,
                action,
                status,
                actorId,
                actorUsername,
                actorRole,
                targetType,
                targetId,
                detail,
                ipAddress
            ]
        );
        const activity = result.rows[0];
        broadcastActivity([activity]);
        return activity;
    } catch (err) {

        console.error('[ACTIVITY]', err.message);
        // Never throws (callers rely on that). Callers that must know whether
        // the row was written check for null.
        return null;
    }
}

module.exports = {
    logActivity,
    broadcastActivity,
    canSeeActivityLog
};