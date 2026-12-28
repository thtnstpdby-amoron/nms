const webpush = require('web-push');
const { pool } = require('../db/pool.js');
const logger = require('../utils/logger.js');
const { NO_ROUTER_ROLES } = require('../utils/roles.js');

const publicKey = process.env.VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;
const subject = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';

if (publicKey && privateKey) {
    webpush.setVapidDetails(
        subject,
        publicKey,
        privateKey
    );
} else {
    logger.warn(
        'PUSH',
        'VAPID keys are missing. Push notifications are disabled.'
    );
}

async function saveSubscription(subscription, userId) {
    await pool.query(
        `
        INSERT INTO push_subscriptions (
            endpoint,
            keys,
            user_id
        )
        VALUES ($1, $2, $3)
        ON CONFLICT (endpoint)
        DO UPDATE SET
            keys = EXCLUDED.keys,
            user_id = EXCLUDED.user_id
        -- The endpoint belongs to one browser. Another account may take it over
        -- only from that same browser (same keys): somebody else signed in there.
        WHERE push_subscriptions.user_id IS NULL
           OR push_subscriptions.user_id = EXCLUDED.user_id
           OR push_subscriptions.keys = EXCLUDED.keys
        `,
        [
            subscription.endpoint,
            JSON.stringify(subscription.keys),
            userId
        ]
    );
}

// For a user: only their own subscription.
async function removeOwnSubscription(endpoint, userId) {
    await pool.query(
        `DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2`,
        [endpoint, userId]
    );
}

// Internal: the push service reported that this endpoint no longer exists.
async function removeSubscription(endpoint) {
    await pool.query(
        `
        DELETE FROM push_subscriptions
        WHERE endpoint = $1
        `,
        [endpoint]
    );
}

/** To everyone who may see the device, or with `userId` to that user only. */
async function sendNotification(payload, { deviceType = null, area = null, userId = null } = {}) {
    if (!publicKey || !privateKey) {
        logger.warn('PUSH', 'Skipped sending push -- VAPID keys are not configured.');
        return;
    }

    const { rows } = await pool.query(
        `
        SELECT
            ps.id,
            ps.endpoint,
            ps.keys
        FROM push_subscriptions ps
        JOIN users u ON u.id = ps.user_id
        WHERE ($4::int IS NULL OR u.id = $4) AND (
            $1::text IS NULL
            OR (
                NOT ($1::text = 'router' AND u.role = ANY($3::text[]))
                AND (
                    u.role = 'SA(HAL)'
                    OR (
                        $2::text IS NOT NULL
                        AND EXISTS (
                            SELECT 1
                            FROM user_areas ua
                            JOIN areas a ON a.id = ua.area_id
                            WHERE ua.user_id = u.id AND a.name = $2::text
                        )
                    )
                )
            )
        )
        `,
        [deviceType, area, NO_ROUTER_ROLES, userId]
    );

    const message = JSON.stringify(payload);

    if (rows.length === 0) {
        logger.info('PUSH', `No eligible push subscriptions for deviceType=${deviceType ?? 'any'} area=${area ?? 'none'} -- nothing sent.`);
        return;
    }

    await Promise.all(
        rows.map(async (row) => {
            const subscription = {
                endpoint: row.endpoint,
                keys: row.keys,
            };

            try {
                await webpush.sendNotification(
                    subscription,
                    message
                );
            } catch (err) {
                logger.warn(
                    'PUSH',
                    `Push failed (${err.statusCode || 'unknown'}) for subscription ${row.id}`
                );

                if (err.statusCode === 404 || err.statusCode === 410) {
                    await removeSubscription(row.endpoint);
                }
            }
        })
    );
}

function getPublicKey() {
    return publicKey;
}

module.exports = {
    saveSubscription,
    removeOwnSubscription,
    sendNotification,
    getPublicKey,
};