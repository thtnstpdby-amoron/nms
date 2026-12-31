const logger = require('../utils/logger.js');
const { logActivity } = require('../services/activityLogger.js');
const notificationService = require('../services/notificationService.js');
const { createDebouncer } = require('../services/disconnectDebouncer.js');
const {
    openSession,
    checkAlive,
    closeSession
} = require('./oltSnmpClient.js');

const {
    summarize
} = require('./oltStatsProcessor.js');

const {
    createPoller
} = require('./oltPollScheduler.js');

const {
    queueOnuMetrics
} = require('./oltMetricsWriter.js');

const {
    queueOnuMacs
} = require('./oltMacWriter.js');

const removedOnus = require('./removedOnus.js');
const weakSignal = require('./weakSignalMonitor.js');
const oltStore = require('./oltStore.js');
const { createReconnector } = require('../utils/reconnector.js');

const {
    OLT_FAST_POLL_INTERVAL_MS,
    OLT_POLL_TIMEOUT_MULTIPLIER
} = require('./oltConstants.js');

const {
    DEVICE_DISCONNECT_GRACE_MS,
    OLT_RECONNECT_BASE_MS,
    RECONNECT_MAX_MS
} = require('../config/constants.js');

const vendors = require('./vendors');

const onuDebouncer = createDebouncer();
const oltDebouncer = createDebouncer(DEVICE_DISCONNECT_GRACE_MS);

function onuKey(oltId, onuIndex) {
    return `${oltId}:${onuIndex}`;
}

function oltKey(oltId) {
    return String(oltId);
}

function formatDuration(ms) {
    const totalSeconds = Math.max(1, Math.round(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes === 0) return `${seconds}s`;
    return `${minutes}m ${seconds}s`;
}

async function confirmOnuOffline(olt, onu, reason, missingSince) {
    const label = onu.name || onu.displaySerial || onu.serial || `ONU ${onu.index}`;
    const message = `ONU '${label}' on OLT '${olt.name}' went offline (${reason}).`;

    try {
        await notificationService.createNotification({
            deviceType: 'olt',
            deviceId: `${olt.id}:${onu.index}`,
            deviceName: olt.name,
            category: 'ONU_OFFLINE',
            message,
            pushTag: `onu-offline-${olt.id}-${onu.index}`,
            area: olt.area ?? null,
            occurredAt: missingSince,
        });
    } catch (err) {
        logger.error(
            `OLT: ${olt.name}`,
            `Failed to create ONU-offline notification for ${label}: ${err.message}`
        );
    }
}

async function logOnuOffline(olt, onu, reason) {
    const label = onu.name || onu.displaySerial || onu.serial || `ONU ${onu.index}`;

    try {
        await logActivity({
            category: 'ONU',
            action: 'ONU_OFFLINE',
            status: 'WARNING',
            targetType: 'onu',
            targetId: onu.index,
            detail: {
                oltId: olt.id,
                oltName: olt.name,
                onuLabel: label,
                serial: onu.serial ?? null,
                reason,
            },
        });
    } catch (err) {
        logger.error(
            `OLT: ${olt.name}`,
            `Failed to log ONU-offline activity for ${label}: ${err.message}`
        );
    }
}

async function logOnuReconnect(olt, onu, missingSince) {
    const label = onu.name || onu.displaySerial || onu.serial || `ONU ${onu.index}`;
    const downtimeMs = Date.now() - missingSince;

    try {
        await notificationService.resolveNotification({
            deviceType: 'olt',
            deviceId: `${olt.id}:${onu.index}`,
            category: 'ONU_OFFLINE',
            downtimeMs,
        });

        await logActivity({
            category: 'ONU',
            action: 'ONU_RECONNECT',
            status: 'INFO',
            targetType: 'onu',
            targetId: onu.index,
            detail: {
                oltId: olt.id,
                oltName: olt.name,
                onuLabel: label,
                serial: onu.serial ?? null,
                downtimeMs,
                downtime: formatDuration(downtimeMs),
            },
        });
    } catch (err) {
        logger.error(
            `OLT: ${olt.name}`,
            `Failed to log ONU reconnection for ${label}: ${err.message}`
        );
    }
}

async function confirmOltOffline(olt, missingSince) {
    const message = `OLT '${olt.name}' disconnected.`;

    try {
        await notificationService.createNotification({
            deviceType: 'olt',
            deviceId: String(olt.id),
            deviceName: olt.name,
            category: 'OLT_DISCONNECT',
            message,
            pushTag: `olt-disconnect-${olt.id}`,
            area: olt.area ?? null,
            occurredAt: missingSince,
        });
    } catch (err) {
        logger.error(
            `OLT: ${olt.name}`,
            `Failed to create OLT-disconnect notification: ${err.message}`
        );
    }
}

async function logOltReconnect(olt, missingSince) {
    const downtimeMs = Date.now() - missingSince;

    try {
        await notificationService.resolveNotification({
            deviceType: 'olt',
            deviceId: String(olt.id),
            category: 'OLT_DISCONNECT',
            downtimeMs,
        });

        await logActivity({
            category: 'OLT',
            action: 'RECONNECT_OLT',
            status: 'INFO',
            targetType: 'olt',
            targetId: String(olt.id),
            detail: {
                oltName: olt.name,
                downtimeMs,
                downtime: formatDuration(downtimeMs),
            },
        });
    } catch (err) {
        logger.error(
            `OLT: ${olt.name}`,
            `Failed to log OLT reconnection: ${err.message}`
        );
    }
}

async function trackOnuStatus(olt, previousOnus, currentOnus) {
    const currentByIndex = new Map(currentOnus.map(o => [o.index, o]));

    if (previousOnus && previousOnus.length > 0) {
        for (const prev of previousOnus) {
            if (prev.status !== 'online') continue;

            const now = currentByIndex.get(prev.index);
            const stillOnline = now && now.status === 'online';
            if (stillOnline) continue;

            const reason = now ? now.status : 'removed';
            const key = onuKey(olt.id, prev.index);

            // Log the outage immediately.
            await logOnuOffline(olt, prev, reason);

            // Notification is only created after the 90-second grace period.
            onuDebouncer.markMissing(
                key,
                (missingSince) =>
                    confirmOnuOffline(olt, prev, reason, missingSince)
            );
        }
    }

    for (const onu of currentOnus) {
        if (onu.status !== 'online') continue;

        const key = onuKey(olt.id, onu.index);

        onuDebouncer.markPresent(
            key,
            (missingSince) =>
                logOnuReconnect(olt, onu, missingSince)
        );
    }
}

module.exports = function (activeOltConnections, broadcastOltState) {

    // Automatic retries use the stored OLT, which may have been edited or
    // deleted since the connection was lost.
    const reconnector = createReconnector({
        baseMs: OLT_RECONNECT_BASE_MS,
        maxMs: RECONNECT_MAX_MS,
        connect: (id) => {
            const olt = oltStore.findOlt(id);
            if (!olt) return reconnector.cancel(id);
            connectToOlt(olt, { isRetry: true }).catch(err =>
                logger.error(`OLT: ${olt.name}`, `Reconnect failed: ${err.message}`));
        }
    });

    function scheduleReconnect(olt) {
        const delay = reconnector.schedule(olt.id);
        if (delay) logger.info(`OLT: ${olt.name}`, `Retrying in ${Math.round(delay / 1000)}s.`);
    }

    async function connectToOlt(olt, { isRetry = false } = {}) {

        // An entry left behind by a failed attempt does not block a new one.
        const existing = activeOltConnections[olt.id];
        if (existing && existing.status !== 'error') {
            return;
        }
        if (!isRetry) {
            reconnector.cancel(olt.id);
        }

        if (olt._decryptionFailed) {

            logger.error(
                `OLT: ${olt.name}`,
                'Cannot connect -- stored community string failed to decrypt (wrong or rotated CREDENTIAL_ENCRYPTION_KEY).'
            );

            reconnector.cancel(olt.id);      // retrying cannot help

            logActivity({
                category: 'OLT',
                action: 'CONNECT_OLT',
                status: 'FAILED',
                targetType: 'olt',
                targetId: String(olt.id),
                detail: {
                    oltName: olt.name,
                    reason: 'COMMUNITY_DECRYPT_FAILED'
                }
            });

            activeOltConnections[olt.id] = {
                status: 'error',
                onus: [],
                summary: {
                    totalOnus: 0,
                    onlineOnus: 0,
                    offlineOnus: 0,
                    unknownOnus: 0,
                    weakSignalOnus: 0
                }
            };

            broadcastOltState();
            return;
        }

        const scope = `OLT: ${olt.name}`;

        const conn = activeOltConnections[olt.id] = {
            status: 'connecting',
            onus: [],
            summary: {
                totalOnus: 0,
                onlineOnus: 0,
                offlineOnus: 0,
                unknownOnus: 0,
                weakSignalOnus: 0
            },
            session: null,
            poller: null,
            pollInterval: null,
            lastSeen: null,
            missedPolls: 0,
            syncing: false
        };

        broadcastOltState();

        // True once this attempt was disconnected or replaced while it waited.
        const superseded = () => activeOltConnections[olt.id] !== conn;

        let session;

        try {

            session = openSession(olt);

            conn.session = session;

            await checkAlive(session);

        } catch (err) {

            if (superseded()) return;

            logger.error(
                scope,
                `Initial SNMP check failed: ${err.message}`
            );

            conn.status = 'error';

            if (session) {
                closeSession(session);
                conn.session = null;
            }

            broadcastOltState();
            scheduleReconnect(olt);

            // Once per outage, not once per retry.
            if (!isRetry) {
                await logActivity({
                    category: 'OLT',
                    action: 'CONNECT_OLT',
                    status: 'FAILED',
                    targetType: 'olt',
                    targetId: String(olt.id),
                    detail: {
                        oltName: olt.name,
                        reason: 'SNMP_UNREACHABLE',
                        error: err.message
                    }
                });
            }

            return;
        }

        if (superseded()) return;

        reconnector.succeeded(olt.id);

        logger.info(
            scope,
            'SNMP reachable. Starting poll loop.'
        );

        // A successful connection means an earlier device-level
        // disconnect is no longer pending/active.
        oltDebouncer.markPresent(
            oltKey(olt.id),
            (missingSince) => logOltReconnect(olt, missingSince)
        );

        await logActivity({
            category: 'OLT',
            action: 'CONNECT_OLT',
            status: 'SUCCESS',
            targetType: 'olt',
            targetId: String(olt.id),
            detail: {
                oltName: olt.name
            }
        });

        if (superseded()) return;

        const profile =
            vendors[olt.vendorProfile] ??
            vendors.cdata;

        const poller = createPoller(session, profile, scope);
        conn.poller = poller;

        await poller.start();

        if (superseded()) return;       // teardown() has stopped the poller

        conn.status = 'connected';
        conn.lastSeen = Date.now();

        broadcastOltState();

        conn.pollInterval = setInterval(
            () => {
                sync(olt, conn, scope);
            },
            OLT_FAST_POLL_INTERVAL_MS
        );

        sync(olt, conn, scope);
    }

    async function sync(olt, conn, scope) {

        if (
            conn.status !== 'connected' &&
            conn.status !== 'degraded'
        ) {
            return;
        }

        if (conn.syncing) {
            return;
        }

        conn.syncing = true;

        try {

            const health = conn.poller.getHealth();

            if (health.consecutiveFastFailures >= OLT_POLL_TIMEOUT_MULTIPLIER) {

                logger.error(
                    scope,
                    'Too many failed polls in a row. Marking disconnected.'
                );

                // Log the outage immediately.
                await logActivity({
                    category: 'OLT',
                    action: 'DISCONNECT_OLT',
                    status: 'WARNING',
                    targetType: 'olt',
                    targetId: String(olt.id),
                    detail: {
                        oltName: olt.name,
                        reason: 'POLL_TIMEOUT'
                    }
                });

                // Start the 10-second device confirmation.
                // Notification is created only if the OLT remains
                // disconnected for the full grace period.
                oltDebouncer.markMissing(
                    oltKey(olt.id),
                    (missingSince) =>
                        confirmOltOffline(olt, missingSince)
                );

                teardown(olt.id);
                broadcastOltState();
                scheduleReconnect(olt);

                return;
            }

            // ONUs this NMS has just removed stay out of the list even if the
            // OLT still reports them for a moment (see removedOnus.js).
            const polled = conn.poller.getOnus();
            const before = removedOnus.filter(olt.id, conn.onus);
            if (before !== conn.onus) for (const o of conn.onus) if (removedOnus.isHidden(olt.id, o.index)) onuDebouncer.clear(onuKey(olt.id, o.index));    // deleted on purpose: not "offline"
            removedOnus.reconcile(olt.id, polled);
            const onus = removedOnus.filter(olt.id, polled);

            await trackOnuStatus(olt, before, onus);
            await weakSignal.check(olt, onus);

            conn.onus = onus;

            conn.summary = summarize(onus);

            // Fetch and attach OLT-level hardware statistics
            const hw = conn.poller.getHardwareStats();
            conn.hardware = { uptime: hw.uptime, cpu: hw.cpu, ram: hw.ram };

            // Trigger the Unsaved Changes Recovery if a reboot is detected
            if (hw.justRebooted) {
                logger.error(scope, 'CRITICAL: OLT unexpected reboot detected! RAM configurations lost.');
                conn.rebootAlert = true; 
                // We will wire this flag to the frontend modal in the next step
            }

            conn.missedPolls = health.consecutiveFastFailures;

            conn.status = health.consecutiveFastFailures > 0
                ? 'degraded'
                : 'connected';

            if (health.consecutiveFastFailures === 0) {
                conn.lastSeen = Date.now();
            }

            queueOnuMetrics(
                olt.id,
                onus
            );

            queueOnuMacs(
                olt.id,
                conn.poller.getMacs()
            );

            broadcastOltState();

        } catch (err) {

            logger.warn(
                scope,
                `Sync from poller failed: ${err.message}`
            );

        } finally {

            conn.syncing = false;
        }
    }

    // Stops polling and closes the SNMP session. Returns false if there was none.
    function teardown(id) {

        const conn = activeOltConnections[id];

        if (!conn) {
            return false;
        }

        delete activeOltConnections[id];

        clearInterval(conn.pollInterval);

        if (conn.poller) {
            conn.poller.stop();
        }

        if (conn.session) {
            closeSession(conn.session);
        }

        return true;
    }

    // On purpose (Disconnect, edit, delete). The connection is gone when this
    // returns its promise, so an edit can connect again right after calling it.
    async function disconnectOlt(id) {

        reconnector.cancel(id);

        if (!teardown(id)) {
            return;
        }

        broadcastOltState();

        await logActivity({
            category: 'OLT',
            action: 'DISCONNECT_OLT',
            status: 'INFO',
            targetType: 'olt',
            targetId: String(id),
            detail: {
                reason: 'MANUAL_DISCONNECT'
            }
        });
    }

    return {
        connectToOlt,
        disconnectOlt
    };
};