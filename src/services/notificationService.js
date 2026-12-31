const { pool } = require('../db/pool.js');
const pushService = require('./pushService.js');
const { canSeeAlert } = require('../utils/areaAccess.js');
const { canSeeAlerts, inScope } = require('../utils/roles.js');
const oltStore = require('../olt/oltStore.js');

const CATEGORY_TITLE = {
    PPPOE_DISCONNECT: 'PPPoE Disconnect',
    ONU_OFFLINE: 'ONU Offline',
    ONU_WEAK_SIGNAL: 'Weak Signal',
    ROUTER_DISCONNECT: 'Router Disconnected',
    OLT_DISCONNECT: 'OLT Disconnected',
};

function titleForCategory(category) {
    return CATEGORY_TITLE[category] ?? 'Network Management System';
}

// An alert with what it is about, so that a press on it can open that page: the
// ONU (device_id is "<olt>:<onu>"; for a PPPoE user the ONU linked to the
// account), its client, and the PPPoE user, who is only named in the message.
const PPPOE_USER = `CASE WHEN a.category = 'PPPOE_DISCONNECT' THEN substring(a.message from '^PPPoE user ''(.*)'' disconnected') END`;
const alertsWhere = (rest) => `
    SELECT a.id, a.router_id, a.device_type, a.device_id, a.device_name, a.category, a.message, a.created_at, a.occurred_at, a.read, a.area, a.resolved_at, a.downtime_ms,
           ${PPPOE_USER} AS pppoe_user, t.olt_id AS onu_olt_id, t.onu_index,
           (SELECT c.id FROM ftth_customers c WHERE c.olt_id = t.olt_id AND c.onu_index = t.onu_index) AS customer_id
      FROM system_alerts a
      LEFT JOIN LATERAL (
            SELECT split_part(a.device_id, ':', 1) AS olt_id, substr(a.device_id, strpos(a.device_id, ':') + 1) AS onu_index
             WHERE a.device_type = 'olt' AND strpos(a.device_id, ':') > 0
            UNION ALL
            (SELECT u.olt_id, u.onu_index FROM onus u
              WHERE a.device_type = 'router' AND u.pppoe_router_id = a.device_id AND u.pppoe_username = ${PPPOE_USER} LIMIT 1)
      ) t ON true
     ${rest}`;

// The router of a PPPoE user can be in the areas of somebody who does not have
// the OLT of that user: the alert stays, the way to the ONU does not.
function forSession(alert, session) {
    if (alert.onu_olt_id == null || inScope(session, oltStore.findOlt(alert.onu_olt_id))) return alert;
    return { ...alert, onu_olt_id: null, onu_index: null, customer_id: null };
}

const BELL_HISTORY_LIMIT = 30;
const DEVICE_HISTORY_LIMIT = 50;

async function getRecentNotifications(session, limit = BELL_HISTORY_LIMIT) {
    const isSuperAdmin = session?.role === 'SA(HAL)';
    if (!canSeeAlerts(session?.role)) return [];
    const areas = Array.isArray(session?.areas) ? session.areas : [];

    const result = await pool.query(
        alertsWhere('WHERE $1::boolean OR a.area = ANY($2::text[]) ORDER BY a.created_at DESC LIMIT $3'),
        [isSuperAdmin, areas, limit]
    );

    return result.rows.map(a => forSession(a, session));
}

async function getUnreadActiveCount(session) {
    const isSuperAdmin = session?.role === 'SA(HAL)';
    if (!canSeeAlerts(session?.role)) return 0;
    const areas = Array.isArray(session?.areas) ? session.areas : [];

    const result = await pool.query(
        `
        SELECT COUNT(*)::int AS count
        FROM system_alerts
        WHERE
            read = FALSE
            AND resolved_at IS NULL
            AND ($1::boolean OR area = ANY($2::text[]))
        `,
        [isSuperAdmin, areas]
    );

    return result.rows[0].count;
}

async function getNotificationsForDevice(
    deviceType,
    deviceId,
    session,
    limit = DEVICE_HISTORY_LIMIT
) {
    const result = await pool.query(
        alertsWhere('WHERE a.device_type = $1 AND a.device_id = $2 ORDER BY a.created_at DESC LIMIT $3'),
        [deviceType, deviceId, limit]
    );

    return result.rows.map(a => forSession(a, session));
}

async function markNotificationRead(id, session) {
    const lookup = await pool.query(
        `SELECT area FROM system_alerts WHERE id = $1`,
        [id]
    );

    const row = lookup.rows[0];

    if (!row) return;

    if (!canSeeAlert(session, row.area)) return;

    await pool.query(
        `UPDATE system_alerts SET read = TRUE WHERE id = $1`,
        [id]
    );
}

// Marks every unread alert this session can see as read (same visibility
// rule as getRecentNotifications: SA(HAL) all, lead technicians their areas). Idempotent: only rows with read = FALSE are touched.
// Returns { updated } = number of rows changed.
//
// Note: system_alerts.read is one flag per alert, shared by everyone who can
// see that alert (there is no per-user read table). Another user in the same
// area therefore sees these alerts as read too; alerts outside this session's
// scope are never touched.
async function markAllNotificationsRead(session) {
    const isSuperAdmin = session?.role === 'SA(HAL)';
    if (!canSeeAlerts(session?.role)) return { updated: 0 };
    const areas = Array.isArray(session?.areas) ? session.areas : [];

    const result = await pool.query(
        `
        UPDATE system_alerts
        SET read = TRUE
        WHERE
            read = FALSE
            AND ($1::boolean OR area = ANY($2::text[]))
        `,
        [isSuperAdmin, areas]
    );

    return { updated: result.rowCount };
}

// After a read-state change, send each connected client a fresh bell list for
// its own session (the existing 'notification-list' message), so the badge and
// dots in other tabs / for other users of the same area match the database.
async function pushNotificationListsToClients() {
    if (!global.wss) return;
    for (const client of global.wss.clients) {
        if (client.readyState !== 1 || !client.session) continue;
        try {
            const data = await getRecentNotifications(client.session);
            if (client.readyState === 1) client.send(JSON.stringify({ type: 'notification-list', data }));
        } catch (err) {
            console.error('[NOTIFICATIONS] Failed to refresh a client list:', err.message);
        }
    }
}

async function createNotification({
    deviceType,
    deviceId,
    deviceName,
    category,
    message,
    pushTag,
    area,
    occurredAt
}) {
    const result = await pool.query(
        `
        INSERT INTO system_alerts (
            router_id,
            device_type,
            device_id,
            device_name,
            category,
            message,
            area,
            occurred_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, now()))
        RETURNING id
        `,
        [
            deviceType === 'router' ? deviceId : null,
            deviceType,
            deviceId,
            deviceName,
            category,
            message,
            area ?? null,
            occurredAt ? new Date(occurredAt) : null,
        ]
    );

    const notification = (await pool.query(alertsWhere('WHERE a.id = $1'), [result.rows[0].id])).rows[0];

    if (global.wss) {
        global.wss.clients.forEach(client => {
            if (client.readyState !== 1) return;
            if (!canSeeAlert(client.session, area)) return;

            client.send(
                JSON.stringify({
                    type: 'notification-new',
                    data: forSession(notification, client.session)
                })
            );
        });
    }

    try {
        await pushService.sendNotification({
            id: notification.id,
            title: titleForCategory(category),
            body: message,
            category,
            tag: pushTag || `${deviceType}-${deviceId}-${category}`,
            url: `/index.html#/notifications?open=${notification.id}`,
        }, {
            area,
            alert: true
        });
    } catch (err) {
        console.error(
            '[NOTIFICATIONS] Push send failed:',
            err.message
        );
    }

    return notification;
}

async function resolveNotification({
    deviceType,
    deviceId,
    category,
    downtimeMs,
    message = null      // needed when one device can have several open alerts (PPPoE users of a router)
}) {
    const result = await pool.query(
        `
        UPDATE system_alerts
        SET
            resolved_at = now(),
            downtime_ms = $4
        WHERE id = (
            SELECT id
            FROM system_alerts
            WHERE
                device_type = $1
                AND device_id = $2
                AND category = $3
                AND ($5::text IS NULL OR message = $5)
                AND resolved_at IS NULL
            ORDER BY created_at DESC
            LIMIT 1
        )
        RETURNING *
        `,
        [
            deviceType,
            deviceId,
            category,
            downtimeMs,
            message
        ]
    );

    const resolved = result.rows[0];

    if (!resolved) return null;

    if (global.wss) {
        global.wss.clients.forEach(client => {
            if (client.readyState !== 1) return;
            if (!canSeeAlert(client.session, resolved.area)) return;

            client.send(
                JSON.stringify({
                    type: 'notification-resolved',
                    data: resolved
                })
            );
        });
    }

    return resolved;
}

module.exports = {
    BELL_HISTORY_LIMIT,
    DEVICE_HISTORY_LIMIT,
    getRecentNotifications,
    getUnreadActiveCount,
    pushNotificationListsToClients,
    getNotificationsForDevice,
    markNotificationRead,
    markAllNotificationsRead,
    createNotification,
    resolveNotification,
};