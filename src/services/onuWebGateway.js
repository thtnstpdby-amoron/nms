// Opens the web page of an ONU through this server: browser -> Caddy -> here ->
// ONU. The user needs no route to the ONU, only this server does.
//
// - The address comes from the live PPPoE session or the ARP link of the ONU,
//   never from the browser, and is checked again on every request: another
//   customer may get the address after a reconnect.
// - It ends when the NMS session it was opened from ends.
// - The page belongs to a device in the customer's house, so it is not trusted.
//   It runs on its own port (another origin), never sees the NMS cookies, and
//   may not call anything but itself (Content-Security-Policy).
//
// Off unless ONU_WEB_URL is set (see CONFIGURATION.md).

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const net = require('net');
const authService = require('./authService.js');
const logger = require('../utils/logger.js');
const { parseCookies, serializeCookie } = require('../utils/cookies.js');

const COOKIE = 'nms_onu_web';
const OPEN_PATH = '/__nms_open/';
const TICKET_MS = 60 * 1000;
const IDLE_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 200;
const PROBE_MS = 4000;
const PROXY_TIMEOUT_MS = 30 * 1000;
const PORTS = [{ port: 80, scheme: 'http' }, { port: 443, scheme: 'https' }];
const REDIRECT_PORTS = new Set([80, 443, 8080, 8443]);

const RESERVED = new Set([COOKIE, authService.COOKIE_NAME]);
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const NOT_TO_ONU = [...HOP_BY_HOP, 'host', 'cookie', 'origin', 'referer', 'forwarded', 'via', 'x-real-ip'];
const NOT_TO_BROWSER = [...HOP_BY_HOP, 'set-cookie', 'location', 'refresh', 'strict-transport-security', 'content-security-policy',
    'content-security-policy-report-only', 'clear-site-data', 'service-worker-allowed', 'alt-svc', 'x-frame-options', 'referrer-policy'];
const CSP = "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'self'; base-uri 'self'; worker-src 'none'";

// Old ONU firmware: self-signed certificates, old TLS versions, odd headers.
const ONU_TLS = { rejectUnauthorized: false, minVersion: 'TLSv1', ciphers: 'DEFAULT:@SECLEVEL=0' };

class OnuWebError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const sessions = new Map();     // cookie value -> session
const tickets = new Map();      // one-time value in the link -> session

const publicUrl = () => (process.env.ONU_WEB_URL || '').trim().replace(/\/+$/, '');

// Only addresses a customer device can have: not this server, not multicast.
function isUsableAddress(ip) {
    if (!net.isIPv4(String(ip ?? ''))) return false;
    const [a, b] = ip.split('.').map(Number);
    return a !== 0 && a !== 127 && a < 224 && !(a === 169 && b === 254);
}

function canConnect(host, port) {
    return new Promise(resolve => {
        const socket = net.connect({ host, port });
        const done = (ok) => { socket.destroy(); resolve(ok); };
        socket.setTimeout(PROBE_MS, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
    });
}

function prune(now = Date.now()) {
    for (const [key, t] of tickets) if (t.until < now) tickets.delete(key);
    for (const [key, s] of sessions) if (s.usedAt + IDLE_MS < now) sessions.delete(key);
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    while (tickets.size >= MAX_SESSIONS) tickets.delete(tickets.keys().next().value);
}

// `findAddress` returns the current address of the ONU or null. Resolves to a
// link that works once, within a minute.
async function open({ nmsToken, findAddress }, { ports = PORTS } = {}) {
    const base = publicUrl();
    if (!base) throw new OnuWebError(501, 'Opening ONU web pages is not set up on this server (ONU_WEB_URL).');

    const ip = await findAddress();
    if (!ip) throw new OnuWebError(409, 'This ONU has no known IP address right now. It needs a linked PPPoE account that is online, or an ARP link.');
    if (!isUsableAddress(ip)) throw new OnuWebError(409, 'The IP address of this ONU cannot be opened.');

    const open = await Promise.all(ports.map(p => canConnect(ip, p.port)));
    const target = ports[open.indexOf(true)];
    if (!target) {
        throw new OnuWebError(502, 'The web page of this ONU does not answer to the NMS server. Either the server has no route to the customer addresses, or the ONU does not allow the address of the server (ONU_WEB_ACCESS_RANGES).');
    }

    prune();
    const ticket = crypto.randomBytes(32).toString('hex');
    tickets.set(ticket, { until: Date.now() + TICKET_MS, session: { ip, ...target, ports, nmsToken, findAddress, usedAt: Date.now() } });
    return `${base}${OPEN_PATH}${ticket}`;
}

function page(res, status, text) {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>NMS</title><body style="font:16px system-ui;margin:15vh auto;max-width:28rem;padding:0 1rem"><h1 style="font-size:1.25rem">ONU web page</h1><p>${text}</p>`);
}

function useTicket(req, res) {
    const key = req.url.slice(OPEN_PATH.length).split(/[?/]/)[0];
    const ticket = tickets.get(key);
    tickets.delete(key);
    if (!ticket || ticket.until < Date.now()) return page(res, 403, 'This link was already used or is too old. Open the ONU again from the NMS.');

    const id = crypto.randomBytes(32).toString('hex');
    sessions.set(id, ticket.session);
    res.writeHead(302, {
        Location: '/',
        'Cache-Control': 'no-store',
        'Set-Cookie': serializeCookie(COOKIE, id, { httpOnly: true, sameSite: 'Lax', secure: publicUrl().startsWith('https:') })
    });
    res.end();
}

function requestHeaders(req, session, origin) {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
        if (!NOT_TO_ONU.includes(name) && !name.startsWith('x-forwarded-')) headers[name] = value;
    }
    headers.host = origin.slice(origin.indexOf('//') + 2);
    headers.connection = 'close';

    const cookies = (req.headers.cookie || '').split(';').map(c => c.trim()).filter(c => c && !RESERVED.has(c.split('=')[0].trim()));
    if (cookies.length) headers.cookie = cookies.join('; ');

    // The pages of many ONUs refuse a form that does not come from themselves.
    if (req.headers.origin) headers.origin = origin;
    if (req.headers.referer) {
        try { const u = new URL(req.headers.referer); headers.referer = origin + u.pathname + u.search; } catch { /* left out */ }
    }
    return headers;
}

function responseHeaders(upstream, session, origin) {
    const headers = {};
    for (const [name, value] of Object.entries(upstream.headers)) if (!NOT_TO_BROWSER.includes(name)) headers[name] = value;
    headers['content-security-policy'] = CSP;
    headers['referrer-policy'] = 'same-origin';
    headers['x-content-type-options'] = 'nosniff';

    const cookies = (upstream.headers['set-cookie'] || [])
        .filter(c => !RESERVED.has(c.split('=')[0].trim()))
        .map(c => c.split(';').filter(part => !/^\s*(domain|secure|samesite)\b/i.test(part)).join(';'));
    if (cookies.length) headers['set-cookie'] = cookies;

    // A redirect to the ONU itself (often http -> https) stays inside the gateway.
    if (upstream.headers.location) {
        try {
            const to = new URL(upstream.headers.location, origin + upstream.req.path);
            const port = Number(to.port) || (to.protocol === 'https:' ? 443 : 80);
            const allowed = REDIRECT_PORTS.has(port) || session.ports.some(p => p.port === port);
            if (to.hostname === session.ip && allowed && /^https?:$/.test(to.protocol)) {
                session.scheme = to.protocol.slice(0, -1);
                session.port = port;
                headers.location = to.pathname.replace(/^\/{2,}/, '/') + to.search + to.hash;
            }
        } catch { /* left out */ }
    }
    return headers;
}

async function handle(req, res) {
    if (req.url.startsWith(OPEN_PATH)) return useTicket(req, res);

    const id = parseCookies(req)[COOKIE];
    const session = sessions.get(id);
    if (!session || session.usedAt + IDLE_MS < Date.now()) {
        sessions.delete(id);
        return page(res, 403, 'Open the ONU from the NMS first.');
    }
    if (!(await authService.findSession(session.nmsToken))) {
        sessions.delete(id);
        return page(res, 403, 'Your NMS session has ended. Sign in again.');
    }
    if (await session.findAddress() !== session.ip) {
        sessions.delete(id);
        return page(res, 409, 'The ONU was disconnected or got another address. Open it again from the NMS.');
    }
    if (!req.url.startsWith('/') || req.headers['service-worker']) return page(res, 400, 'This request is not possible.');
    session.usedAt = Date.now();

    const standard = session.port === (session.scheme === 'https' ? 443 : 80);
    const origin = `${session.scheme}://${session.ip}${standard ? '' : `:${session.port}`}`;
    const secure = session.scheme === 'https';

    const upstream = (secure ? https : http).request({
        host: session.ip, port: session.port, method: req.method, path: req.url,
        headers: requestHeaders(req, session, origin),
        insecureHTTPParser: true, agent: false, timeout: PROXY_TIMEOUT_MS, ...(secure ? ONU_TLS : {})
    });
    const fail = (err) => {
        if (res.headersSent) return res.destroy();
        logger.warn('ONU-WEB', `No answer: ${err.message}`);
        page(res, 502, 'The ONU did not answer. Try again in a moment.');
    };
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', fail);
    upstream.on('response', (answer) => {
        try { res.writeHead(answer.statusCode, responseHeaders(answer, session, origin)); }
        catch (err) { answer.destroy(); return fail(err); }
        answer.on('error', () => res.destroy());
        answer.pipe(res);
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
}

const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
        logger.error('ONU-WEB', `Request failed: ${err.message}`);
        if (res.headersSent) res.destroy(); else page(res, 500, 'Something went wrong. Try again.');
    });
});

// Only Caddy on this machine talks to it.
function start() {
    if (!publicUrl()) return null;
    const port = Number(process.env.ONU_WEB_PORT) || 8082;
    server.on('error', err => logger.error('ONU-WEB', `Cannot listen on port ${port}: ${err.message}`));
    server.listen(port, '127.0.0.1', () => logger.info('ONU-WEB', `ONU web pages: ${publicUrl()} -> port ${port}`));
    setInterval(prune, 60 * 1000).unref();
    return server;
}

module.exports = { open, start, isUsableAddress, OnuWebError };
