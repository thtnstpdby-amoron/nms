const parser = require('../utils/parser.js');
const { queueRouterMetrics } = require('../services/dbBatchWriter.js');
const { queuePppoeSessions } = require('./routerPppoeWriter.js');
const { queueArpEntries } = require('./routerArpWriter.js');
const logger = require('../utils/logger.js');
const { logActivity } = require('../services/activityLogger.js');
const notificationService = require('../services/notificationService.js');
const { createDebouncer } = require('../services/disconnectDebouncer.js');
const deviceStore = require('./deviceStore.js');
const { createReconnector } = require('../utils/reconnector.js');
const { openSocket } = require('./routerosClient.js');
const { attachSentenceParser } = require('./sentenceStream.js');
const { processInterfaces } = require('./statsProcessor.js');
const { canSeeDevice } = require('../utils/areaAccess.js');
const {
    POLL_INTERVAL_MS,
    DEVICE_DISCONNECT_GRACE_MS,
    ROUTER_RECONNECT_BASE_MS,
    RECONNECT_MAX_MS
} = require('../config/constants.js');
const sessionMonitor = require('./sessionMonitor.js');
const pppoeTraffic = require('../services/pppoeTrafficService.js');

const routerDisconnectDebouncer =
    createDebouncer(DEVICE_DISCONNECT_GRACE_MS);

const trackedRouterDisconnects = new Set();

function broadcastRouterData(wss, router, payload) {
    const message = JSON.stringify(payload);
    wss.clients.forEach(client => {
        if (client.readyState !== 1) return;
        if (canSeeDevice(client.session, 'router', router.area)) client.send(message);
    });
}

function routerKey(routerId) {
    return String(routerId);
}

async function confirmRouterDisconnect(router, missingSince) {
    const message = `Router '${router.name}' disconnected.`;

    try {
        await notificationService.createNotification({
            deviceType: 'router',
            deviceId: router.id,
            deviceName: router.name,
            category: 'ROUTER_DISCONNECT',
            message,
            pushTag: `router-disconnect-${router.id}`,
            area: router.area ?? null,
            occurredAt: missingSince,
        });
    } catch (err) {
        logger.error(
            `ROUTER: ${router.name}`,
            `Failed to create router-disconnect notification: ${err.message}`
        );
    }
}

async function logRouterDisconnect(router, reason, error = null) {
    try {
        await logActivity({
            category: 'ROUTER',
            action: 'DISCONNECT_ROUTER',
            status: 'WARNING',
            targetType: 'ROUTER',
            targetId: String(router.id),
            detail: {
                routerName: router.name,
                reason,
                ...(error ? { error } : {})
            }
        });
    } catch (err) {
        logger.error(
            `ROUTER: ${router.name}`,
            `Failed to log router disconnection: ${err.message}`
        );
    }
}

function trackRouterDisconnect(router, reason, error = null) {
    const key = routerKey(router.id);

    if (trackedRouterDisconnects.has(key)) {
        return;
    }

    trackedRouterDisconnects.add(key);

    logRouterDisconnect(router, reason, error);

    routerDisconnectDebouncer.markMissing(
        key,
        (missingSince) =>
            confirmRouterDisconnect(router, missingSince)
    );
}

async function logRouterReconnect(router, missingSince) {
    const downtimeMs = Date.now() - missingSince;

    try {
        await notificationService.resolveNotification({
            deviceType: 'router',
            deviceId: router.id,
            category: 'ROUTER_DISCONNECT',
            downtimeMs,
        });

        await logActivity({
            category: 'ROUTER',
            action: 'RECONNECT_ROUTER',
            status: 'INFO',
            targetType: 'ROUTER',
            targetId: String(router.id),
            detail: {
                routerName: router.name,
                downtimeMs,
                downtime: formatDuration(downtimeMs),
            }
        });
    } catch (err) {
        logger.error(
            `ROUTER: ${router.name}`,
            `Failed to log router reconnection: ${err.message}`
        );
    }
}

function formatDuration(ms) {
    const totalSeconds = Math.max(1, Math.round(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;

    if (minutes === 0) {
        return `${seconds}s`;
    }

    return `${minutes}m ${seconds}s`;
}

module.exports = function(activeConnections, broadcastState, wss) {

    // Automatic retries use the stored router, which may have been edited or
    // deleted since the connection was lost.
    const reconnector = createReconnector({
        baseMs: ROUTER_RECONNECT_BASE_MS,
        maxMs: RECONNECT_MAX_MS,
        connect: (id) => {
            const router = deviceStore.findRouter(id);
            if (!router) return reconnector.cancel(id);
            connectToDevice(router, { isRetry: true }).catch(err =>
                logger.error(`ROUTER: ${router.name}`, `Reconnect failed: ${err.message}`));
        }
    });

    async function connectToDevice(router, { isRetry = false } = {}) {
        // An entry left behind by a failed attempt does not block a new one.
        const existing = activeConnections[router.id];
        if (existing && existing.status !== 'error') return;
        if (existing) {
            delete activeConnections[router.id];
            clearInterval(existing.pollInterval);
            existing.socket?.destroy();
        }
        if (!isRetry) reconnector.cancel(router.id);

        if (router._decryptionFailed) {
            logger.error(
                `ROUTER: ${router.name}`,
                'Cannot connect -- stored password failed to decrypt (wrong or rotated CREDENTIAL_ENCRYPTION_KEY). Re-add this router or restore the correct key.'
            );

            reconnector.cancel(router.id);      // retrying cannot help

            logActivity({
                category: 'ROUTER',
                action: 'CONNECT_ROUTER',
                status: 'FAILED',
                targetType: 'ROUTER',
                targetId: String(router.id),
                detail: {
                    routerName: router.name,
                    reason: 'PASSWORD_DECRYPT_FAILED'
                }
            });

            activeConnections[router.id] = {
                socket: null,
                status: 'error',
                latestStats: { cpu: 0, mem: 0, rx: 0, tx: 0 },
                interfaces: [],
                logs: [],
            };

            broadcastState();
            return;
        }

        const scope = `ROUTER: ${router.name}`;

        let tempInterfaces = [];
        let tempIps = [];
        let tempPppoe = [];
        let tempPppActive = [];
        let tempArp = [];
        let tempPppProfiles = [];
        let isLoggedIn = false;
        let loginRefused = false;

        const conn = activeConnections[router.id] = {
            socket: null,
            status: 'connecting',
            latestStats: { cpu: 0, mem: 0, rx: 0, tx: 0 },
            interfaces: [],
            logs: [],
            prevInterfaces: {},
            interfaceHistory: {},
            pollInterval: null,
            activeUsers: 0,
            lastSeen: Date.now()
        };

        const client = openSocket(router, {
            onConnect: (protocolLabel) => {
                logger.info(
                    scope,
                    `${protocolLabel} Socket connected! Sending /login payload...`
                );

                conn.status = 'authenticating';
                broadcastState();

                client.write(
                    parser.buildCommandPayload([
                        '/login',
                        `=name=${router.username}`,
                        `=password=${router.password}`
                    ])
                );
            },

            onTimeout: () => {}
        });

        conn.socket = client;

        function startPolling() {
            conn.pollInterval = setInterval(async () => {
                if (conn.status !== 'connected') return;

                if (Date.now() - conn.lastSeen > POLL_INTERVAL_MS * 3) {
                    logger.error(
                        scope,
                        'Polling timeout (no response). Forcing disconnect.'
                    );

                    trackRouterDisconnect(
                        router,
                        'POLL_TIMEOUT'
                    );

                    client.destroy();
                    return;
                }

                tempInterfaces = [];
                tempPppActive = [];
                tempArp = [];

                client.write(
                    parser.buildCommandPayload([
                        '/system/resource/print',
                        '.tag=sys'
                    ])
                );

                client.write(
                    parser.buildCommandPayload([
                        '/interface/print',
                        '=.proplist=name,type,running,disabled,rx-byte,tx-byte',
                        '.tag=int'
                    ])
                );

                client.write(
                    parser.buildCommandPayload([
                        '/ppp/active/print',
                        '=.proplist=.id,name,uptime,caller-id,address',
                        '.tag=ppp-active'
                    ])
                );

                client.write(
                    parser.buildCommandPayload([
                        '/ip/arp/print',
                        '=.proplist=.id,address,mac-address,interface,dynamic,complete',
                        '.tag=arp'
                    ])
                );
            }, POLL_INTERVAL_MS);
        }

        function applyPollResults() {
            const now = Date.now();

            if (tempInterfaces.length > 0) {
                // Read-only side copy of the PPPoE session counters (per-ONU
                // traffic). Never allowed to affect the router's own stats.
                try { pppoeTraffic.ingestInterfaces(router.id, tempInterfaces, now); }
                catch (err) { logger.warn(scope, `PPPoE traffic ingest failed: ${err.message}`); }

                processInterfaces(conn, tempInterfaces, now);

                queueRouterMetrics(
                    router.id,
                    conn.latestStats.cpu,
                    conn.activeUsers,       // from the last ppp-active reply
                    conn.latestStats,
                    conn.interfaces
                );
            }
        }

        function handleDataSentence(result) {
            if (
                result.tag &&
                typeof result.tag === 'string' &&
                result.tag.startsWith('ping-')
            ) {
                const targetIp = result.tag.substring(5);

                broadcastRouterData(wss, router, {
                    type: 'ping-data',
                    targetIp: targetIp,
                    data: result.data
                });

                return;
            }

            switch (result.tag) {
                case 'sys': {
                    conn.latestStats.cpu =
                        parseInt(result.data['cpu-load']) || 0;

                    const freeMem =
                        parseInt(result.data['free-memory']) || 0;

                    const totalMem =
                        parseInt(result.data['total-memory']) || 1;

                    conn.latestStats.mem =
                        Math.round(
                            100 - ((freeMem / totalMem) * 100)
                        );

                    break;
                }

                case 'int':
                    tempInterfaces.push(result.data);
                    break;

                case 'ip':
                    tempIps.push(result.data);
                    break;

                case 'pppoe':
                    tempPppoe.push(result.data);
                    break;

                case 'ppp-active':
                    tempPppActive.push(result.data);
                    break;

                case 'arp':
                    tempArp.push(result.data);
                    break;

                case 'ppp-profiles':
                    tempPppProfiles.push(result.data);
                    break;
            }
        }

        async function handleDoneSentence(result) {
            if (!isLoggedIn) {
                if (loginRefused) return;       // RouterOS sends !done after the !trap

                isLoggedIn = true;
                conn.status = 'connected';
                startPolling();

                logger.info(
                    scope,
                    'Authentication SUCCESS. Polling engine started.'
                );

                reconnector.succeeded(router.id);

                // Also after a drop too short to be alerted: the next one counts again.
                trackedRouterDisconnects.delete(routerKey(router.id));
                routerDisconnectDebouncer.markPresent(
                    routerKey(router.id),
                    (missingSince) =>
                        logRouterReconnect(router, missingSince)
                );

                await logActivity({
                    category: 'ROUTER',
                    action: 'CONNECT_ROUTER',
                    status: 'SUCCESS',
                    targetType: 'ROUTER',
                    targetId: String(router.id),
                    detail: {
                        routerName: router.name
                    }
                });

                return;
            }

            if (result.tag === 'int') {
                applyPollResults();

            } else if (result.tag === 'ip') {
                broadcastRouterData(wss, router, {
                    type: 'ip-list',
                    routerId: router.id,
                    data: tempIps
                });

                tempIps = [];

            } else if (result.tag === 'pppoe') {
                broadcastRouterData(wss, router, {
                    type: 'pppoe-list',
                    routerId: router.id,
                    data: tempPppoe
                });

                tempPppoe = [];

            } else if (result.tag === 'ppp-active') {
                conn.activeUsers = tempPppActive.length;

                try { pppoeTraffic.ingestActive(router.id, tempPppActive); }
                catch (err) { logger.warn(scope, `PPPoE traffic session ingest failed: ${err.message}`); }

                sessionMonitor.check(
                    router,
                    tempPppActive
                );

                queuePppoeSessions(
                    router.id,
                    tempPppActive
                );

                broadcastRouterData(wss, router, {
                    type: 'ppp-active',
                    routerId: router.id,
                    data: tempPppActive
                });

                tempPppActive = [];

            } else if (result.tag === 'arp') {
                queueArpEntries(
                    router.id,
                    tempArp
                );

                broadcastRouterData(wss, router, {
                    type: 'arp-list',
                    routerId: router.id,
                    data: tempArp
                });

                tempArp = [];

            } else if (result.tag === 'ppp-profiles') {
                broadcastRouterData(wss, router, {
                    type: 'ppp-profiles',
                    routerId: router.id,
                    data: tempPppProfiles
                });

                tempPppProfiles = [];
            }
        }

        // Wrong username or password. Not retried by itself: that would only fill
        // the router's log. Editing the router, or Connect, tries again.
        function handleLoginRefused(sentence) {
            loginRefused = true;
            const reason = sentence.data?.message || 'login refused';
            logger.error(scope, `Authentication FAILED: ${reason}`);
            reconnector.cancel(router.id);

            logActivity({
                category: 'ROUTER',
                action: 'CONNECT_ROUTER',
                status: 'FAILED',
                targetType: 'ROUTER',
                targetId: String(router.id),
                detail: { routerName: router.name, reason: 'LOGIN_REFUSED', error: reason }
            });
            client.destroy();
        }

        attachSentenceParser(client, async (sentence) => {
            conn.lastSeen = Date.now();

            if (sentence.status === 'data') {
                handleDataSentence(sentence);

            } else if (sentence.status === 'done') {
                await handleDoneSentence(sentence);

            } else if (sentence.status === 'error' && !isLoggedIn && !loginRefused) {
                handleLoginRefused(sentence);
            }
        });

        client.on('error', async (err) => {
            logger.error(
                scope,
                'FATAL SOCKET ERROR:',
                err.message
            );

            if (isLoggedIn) {
                trackRouterDisconnect(
                    router,
                    'SOCKET_ERROR',
                    err.message
                );
            } else if (!isRetry) {
                logActivity({
                    category: 'ROUTER',
                    action: 'CONNECT_ROUTER',
                    status: 'FAILED',
                    targetType: 'ROUTER',
                    targetId: String(router.id),
                    detail: {
                        routerName: router.name,
                        reason: 'SOCKET_ERROR',
                        error: err.message
                    }
                });
            }

            if (activeConnections[router.id] === conn) {
                conn.status = 'error';
                broadcastState();
            }
        });

        client.on('close', async (hadError) => {
            logger.info(
                scope,
                `Connection CLOSED. (Caused by error: ${hadError})`
            );

            clearInterval(conn.pollInterval);

            // Disconnected on purpose, or already replaced by a newer connection.
            if (activeConnections[router.id] !== conn) return;

            conn.status = 'disconnected';
            delete activeConnections[router.id];
            pppoeTraffic.clearRouter(router.id);
            broadcastState();

            if (isLoggedIn) trackRouterDisconnect(router, 'CONNECTION_CLOSED');

            if (!loginRefused) {
                const delay = reconnector.schedule(router.id);
                if (delay) logger.info(scope, `Reconnecting in ${Math.round(delay / 1000)}s.`);
            }
        });
    }

    // On purpose (Disconnect, edit, delete). The connection is gone when this
    // returns its promise, so an edit can connect again right after calling it.
    async function disconnectDevice(id) {
        reconnector.cancel(id);

        const conn = activeConnections[id];
        if (!conn) return;

        delete activeConnections[id];
        clearInterval(conn.pollInterval);
        conn.socket?.destroy();
        pppoeTraffic.clearRouter(id);
        broadcastState();

        await logActivity({
            category: 'ROUTER',
            action: 'DISCONNECT_ROUTER',
            status: 'INFO',
            targetType: 'ROUTER',
            targetId: String(id),
            detail: {
                reason: 'MANUAL_DISCONNECT'
            }
        });
    }

    return {
        connectToDevice,
        disconnectDevice
    };
};
