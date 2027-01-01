const express = require('express');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const logger = require('../utils/logger.js');
const activityLogRoutes = require('./routes/activityLog.js');
const deviceNotificationRoutes = require('./routes/notifications.js');
const deviceStore = require('../devices/deviceStore.js');
const createConnectionManager = require('../devices/connectionManager.js');
const oltStore = require('../olt/oltStore.js');
const createOltConnectionManager = require('../olt/oltConnectionManager.js');
const attachWsController = require('./wsController.js');
const { HTTP_PORT, HTTP_HOST, BROADCAST_INTERVAL_MS } = require('../config/constants.js');
const authService = require('../services/authService.js');
const { parseCookies } = require('../utils/cookies.js');
const { attachSession, requirePageAuth } = require('./authMiddleware.js');
const authRoutes = require('./routes/auth.js');
const pushRoutes = require('./routes/push.js');
const areasRoutes = require('./routes/areas.js');
const topologyRoutes = require('./routes/topology.js');
const setupRoutes = require('./routes/setup.js');
const backupRoutes = require('./routes/backup.js');
const { createFtthRouter } = require('./routes/ftth.js');
const { createBillingRouter } = require('./routes/billing.js');
const { createCustomersRouter } = require('./routes/customers.js');
const { createCustomerService } = require('../services/customerService.js');
const { createJobsRouter } = require('./routes/jobs.js');
const { createInstallationService } = require('../services/installationService.js');
const { createProblemsRouter } = require('./routes/problems.js');
const { hasRouterAccess, hasOltAccess } = require('../utils/roles.js');
const ftthService = require('../services/ftthService.js');
require('../services/dataRetention.js');
require('../services/onuMatchingService.js');
const shutdown = require('../services/shutdown.js');

const activeConnections = {};
const activeOltConnections = {};

function buildRouterListState() {
    return deviceStore.getRouters().map(router => {
        const conn = activeConnections[router.id];
        return {
            id: router.id,
            name: router.name,
            ip: router.ip,
            area: router.area ?? null,
            status: conn ? conn.status : 'disconnected',
            stats: conn ? conn.latestStats : null
        };
    });
}

function buildOltListState() {
    return oltStore.getOlts().map(olt => {
        const conn = activeOltConnections[olt.id];
        return {
            id: olt.id,
            name: olt.name,
            ip: olt.ip,
            area: olt.area ?? null,
            vendorProfile: olt.vendorProfile ?? null,
            status: conn ? conn.status : 'disconnected',
            summary: conn ? conn.summary : null,
            hardware: conn ? conn.hardware : null,
            rebootAlert: conn ? conn.rebootAlert : false
        };
    });
}

function filterDevicesForSession(devices, session) {
    if (!session) return [];
    if (session.role === 'SA(HAL)') return devices;

    const areas = Array.isArray(session.areas) ? session.areas : [];
    return devices.filter(d => d.area && areas.includes(d.area));
}

function broadcastState() {
    const fullList = buildRouterListState();
    wss.clients.forEach(client => {
        if (client.readyState !== WebSocket.OPEN || !client.session) return;

        const data = !hasRouterAccess(client.session.role) ? [] : filterDevicesForSession(fullList, client.session);
        client.send(JSON.stringify({ type: 'router-list', data }));
    });
}

function broadcastOltState() {
    const fullList = buildOltListState();
    wss.clients.forEach(client => {
        if (client.readyState !== WebSocket.OPEN || !client.session) return;
        client.send(JSON.stringify({ type: 'olt-list', data: !hasOltAccess(client.session.role) ? [] : filterDevicesForSession(fullList, client.session) }));
    });
}

const CLIENT_DIR = path.join(__dirname, '../../client');
const DIST_DIR = path.join(__dirname, '../../dist');
const isProduction = process.env.NODE_ENV === 'production';

const serverUpdateRoutes = require('./routes/serverUpdate.js');

const app = express();

// X-Forwarded-For / -Proto are believed only when the request really comes
// from a reverse proxy on this machine (the installer's Caddy). Port 8081 also
// listens on the network, and there a client could otherwise invent its own
// address and get around the login rate limit. A proxy on another host has to
// be named: TRUST_PROXY=<its address or subnet> (see CONFIGURATION.md).
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
app.use(express.json());
app.use(attachSession);

app.use('/api', authRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/activity-log', activityLogRoutes);
app.use('/api/device-notifications', deviceNotificationRoutes);
app.use('/api/alerts', require('./routes/alerts.js'));
app.use('/api/areas', areasRoutes);
app.use('/api/topology', topologyRoutes);
app.use('/setup/api', setupRoutes);
app.use('/api/backup', backupRoutes);
// FTTH Map: read-only view of the poll state already in memory.
const getOltConnection = (id) => activeOltConnections[id];
app.use('/api/ftth', createFtthRouter({ oltStore, ftthService, getOltConnection }));
const customers = createCustomerService({ oltStore, deviceStore, getOltConnection });
app.use('/api/customers', createCustomersRouter({ customers, oltExists: (id) => !!oltStore.findOlt(id) }));
app.use('/api/billing', createBillingRouter());
app.use('/api/jobs', createJobsRouter({ customers, installations: createInstallationService({ oltStore }), oltExists: (id) => !!oltStore.findOlt(id) }));
app.use('/api/server', serverUpdateRoutes);
app.use('/api/problems', createProblemsRouter({ oltStore, getOltConnection }));

app.get('/setup', (req, res) => {
    res.sendFile(path.join(__dirname, 'wizard', 'index.html'));
});

if (isProduction) {
    app.get(['/', '/index.html'], requirePageAuth, (req, res) => {
        res.sendFile(path.join(DIST_DIR, 'index.html'));
    });

    app.get('/login.html', (req, res) => {
        res.sendFile(path.join(DIST_DIR, 'login.html'));
    });

    app.use(express.static(DIST_DIR));
} else {
    app.get(['/', '/index.html'], requirePageAuth, (req, res) => {
        res.sendFile(path.join(CLIENT_DIR, 'index.html'));
    });

    app.get('/login.html', (req, res) => {
        res.sendFile(path.join(CLIENT_DIR, 'login.html'));
    });

    app.use(express.static(CLIENT_DIR));
}

const server = http.createServer(app);
const wss = new WebSocket.Server({
    server,
    verifyClient: async (info, done) => {
        const cookies = parseCookies(info.req);
        let session;
        try {
            session = await authService.findSession(cookies[authService.COOKIE_NAME]);
        } catch (err) {
            logger.error('WEBSOCKET', `Could not check a session: ${err.message}`);
            return done(false, 503, 'Service Unavailable');
        }
        if (!session) {
            logger.warn('WEBSOCKET', 'Rejected WebSocket connection with no valid session');
            return done(false, 401, 'Unauthorized');
        }
        info.req.session = session;
        done(true);
    }
});

global.wss = wss;

wss.on('connection', (ws, req) => {
    ws.session = req.session;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    // The app in the background only listens for alerts. Without the live lists
    // (several messages a second) the phone's radio can sleep.
    if (/[?&]mode=alerts\b/.test(req.url)) {
        const send = ws.send.bind(ws);
        ws.send = (message, ...rest) => {
            if (String(message).startsWith('{"type":"notification-')) send(message, ...rest);
        };
    }

    const routerData = !hasRouterAccess(ws.session.role)
        ? []
        : filterDevicesForSession(buildRouterListState(), ws.session);
    ws.send(JSON.stringify({ type: 'router-list', data: routerData }));

    const oltData = !hasOltAccess(ws.session.role) ? [] : filterDevicesForSession(buildOltListState(), ws.session);
    ws.send(JSON.stringify({ type: 'olt-list', data: oltData }));
});

const heartbeatInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
        // Signed out, expired, or the account was removed: no more live data.
        if (ws.session.expiresAt <= Date.now()) return ws.close(1008, 'Session expired');
        authService.touchSession(ws.session);
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
}, 30000);

wss.on('close', () => clearInterval(heartbeatInterval));

const connectionManager = createConnectionManager(activeConnections, broadcastState, wss);
const oltConnectionManager = createOltConnectionManager(activeOltConnections, broadcastOltState);

server.listen(HTTP_PORT, HTTP_HOST, () => {
    logger.info('SERVER', `Web UI and WebSocket running together on port ${HTTP_PORT}`);
});

attachWsController(wss, activeConnections, broadcastState, connectionManager.connectToDevice, connectionManager.disconnectDevice, {
    activeOltConnections,
    connectToOlt: oltConnectionManager.connectToOlt,
    disconnectOlt: oltConnectionManager.disconnectOlt,
    broadcastOltState
});

deviceStore.getRouters().forEach(router => connectionManager.connectToDevice(router));
oltStore.getOlts().forEach(olt => oltConnectionManager.connectToOlt(olt));
require('../olt/oltPppoeSync.js').start(activeOltConnections);
require('../services/onuWebGateway.js').start();
// Cables from before the cores (or from an older backup) are put on the poles once.
require('../services/cableService.js').adopt()
    .then(n => { if (n) logger.info('FTTH', `${n} cables were put on the poles they pass`); })
    .catch(err => logger.error('FTTH', `The cables could not be put on the poles: ${err.message}`));
setInterval(broadcastState, BROADCAST_INTERVAL_MS);
shutdown.install();

module.exports = server;
