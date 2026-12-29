

const crypto = require('crypto');
const logger = require('../utils/logger.js');
const { pool } = require('../db/pool.js');
const areaService = require('./areaService.js');

const COOKIE_NAME = 'nms_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

// The phone app has to receive alerts for longer than one shift and across
// server restarts. Its sessions are therefore also stored (as a hash of the
// token) and run out after 30 days without use.
const APP_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const APP_SESSIONS_PER_USER = 10;
const APP_SESSION_SAVE_MS = 12 * 60 * 60 * 1000;
const APP_TOKEN_RE = /^app_[0-9a-f]{64}$/;
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

const ROLES = {
    VIEWER: 'viewer',
    TECHNICIAN: 'technician',
    LEAD_TECHNICIAN: 'lead-technician',
    ADMIN: 'admin',
    SUPER_ADMIN: 'SA(HAL)',
};

function isSuperAdmin(role) {
    return role === ROLES.SUPER_ADMIN;
}

const sessions = new Map();

function hashPassword(password, salt) {
    return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

async function verifyCredentials(username, password) {
    if (!username || !password) return false;

    try {
        const res = await pool.query(
            'SELECT * FROM users WHERE LOWER(username) = LOWER($1)',
            [username]
        );
        if (res.rows.length === 0) return false;

        const user = res.rows[0];
        const attemptHash = hashPassword(password, user.salt);
        const a = Buffer.from(attemptHash, 'hex');
        const b = Buffer.from(user.password_hash, 'hex');

        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

        return {
            id: user.id,
            username: user.username,
            role: user.role || ROLES.ADMIN,
        };
    } catch (err) {
        logger.error('AUTH', 'Database error during login:', err.message);
        return false;
    }
}

async function changePassword(username, newPassword) {
    try {
        const salt = crypto.randomBytes(16).toString('hex');
        const newHash = hashPassword(newPassword, salt);

        const res = await pool.query(
            'UPDATE users SET password_hash = $1, salt = $2 WHERE LOWER(username) = LOWER($3)',
            [newHash, salt, username]
        );
        return res.rowCount > 0;
    } catch (err) {
        logger.error('AUTH', 'Failed to update password in DB:', err.message);
        return false;
    }
}

// `first`: the account made by the installation. Refused when a SA(HAL) exists.
async function createUser(username, password, role = ROLES.VIEWER, { areas = [], first = false } = {}) {
    if (first) {
        const existing = await pool.query('SELECT id FROM users WHERE role = $1 LIMIT 1', [ROLES.SUPER_ADMIN]);
        if (existing.rows.length > 0) {
            const error = new Error('A SA(HAL) account already exists.');
            error.code = 'SUPER_ADMIN_EXISTS';
            throw error;
        }
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(password, salt);

    const result = await pool.query(
        `INSERT INTO users (username, salt, password_hash, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, username, role, created_at`,
        [username, salt, hash, role]
    );

    const user = result.rows[0];
    await areaService.setUserAreas(user.id, areas);

    return { ...user, areas };
}

async function listUsers() {
    const result = await pool.query(
        'SELECT id, username, role, created_at FROM users ORDER BY username ASC'
    );

    const users = [];
    for (const user of result.rows) {
        const areas = await areaService.getAreasForUser(user.id);
        users.push({ ...user, areas });
    }
    return users;
}

async function getUserById(id) {
    const result = await pool.query(
        'SELECT id, username, role, created_at FROM users WHERE id = $1',
        [id]
    );
    const user = result.rows[0];
    if (!user) return null;
    const areas = await areaService.getAreasForUser(id);
    return { ...user, areas };
}

// Somebody has to be able to manage the users.
async function keepOneSuperAdmin(id) {
    const { rows } = await pool.query('SELECT 1 FROM users WHERE role = $1 AND id <> $2 LIMIT 1', [ROLES.SUPER_ADMIN, id]);
    if (rows.length) return;
    const error = new Error('At least one SA(HAL) account must remain.');
    error.code = 'LAST_SUPER_ADMIN';
    throw error;
}

async function updateUser(id, { username, role, password, areas } = {}) {
    const existingResult = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
    const existing = existingResult.rows[0];
    if (!existing) return null;

    const nextUsername = username !== undefined ? username : existing.username;
    const nextRole = role !== undefined ? role : existing.role;

    if (existing.role === ROLES.SUPER_ADMIN && nextRole !== ROLES.SUPER_ADMIN) await keepOneSuperAdmin(id);

    const salt = password ? crypto.randomBytes(16).toString('hex') : existing.salt;
    const passwordHash = password ? hashPassword(password, salt) : existing.password_hash;

    const result = await pool.query(
        `UPDATE users
         SET username = $1, role = $2, salt = $3, password_hash = $4
         WHERE id = $5
         RETURNING id, username, role, created_at`,
        [nextUsername, nextRole, salt, passwordHash, id]
    );

    const updated = result.rows[0];

    if (areas !== undefined) {
        await areaService.setUserAreas(id, areas);
    }
    const resolvedAreas = await areaService.getAreasForUser(id);

    updateSessionsForUser(id, { username: updated.username, role: updated.role, areas: resolvedAreas });
    return { ...updated, areas: resolvedAreas };
}

async function deleteUser(id) {
    const existingResult = await pool.query('SELECT id, role FROM users WHERE id = $1', [id]);
    const existing = existingResult.rows[0];
    if (!existing) return false;

    if (existing.role === ROLES.SUPER_ADMIN) await keepOneSuperAdmin(id);

    const result = await pool.query('DELETE FROM users WHERE id = $1', [id]);
    invalidateSessionsForUser(id);
    return result.rowCount > 0;
}

function createSession(user) {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, {
        id: user.id,
        username: user.username,
        role: user.role,
        areas: user.areas || [],
        expiresAt: Date.now() + SESSION_TTL_MS
    });
    return token;
}

async function createAppSession(user, deviceName) {
    const token = `app_${crypto.randomBytes(32).toString('hex')}`;
    const tokenHash = hashToken(token);
    const expiresAt = Date.now() + APP_SESSION_TTL_MS;
    await pool.query(
        `INSERT INTO app_sessions (token_hash, user_id, device_name, expires_at) VALUES ($1, $2, $3, $4)`,
        [tokenHash, user.id, deviceName, new Date(expiresAt)]
    );
    await pool.query(
        `DELETE FROM app_sessions
          WHERE expires_at < now()
             OR (user_id = $1 AND token_hash NOT IN (
                 SELECT token_hash FROM app_sessions WHERE user_id = $1 ORDER BY last_used_at DESC LIMIT $2))`,
        [user.id, APP_SESSIONS_PER_USER]
    );
    sessions.set(token, { id: user.id, username: user.username, role: user.role, areas: user.areas || [], expiresAt, tokenHash, savedAt: Date.now() });
    return token;
}

// Keeps a used app session alive. The database is written at most twice a day.
function touchSession(session) {
    if (!session.tokenHash || Date.now() - session.savedAt < APP_SESSION_SAVE_MS) return;
    session.savedAt = Date.now();
    session.expiresAt = Date.now() + APP_SESSION_TTL_MS;
    pool.query('UPDATE app_sessions SET last_used_at = now(), expires_at = $2 WHERE token_hash = $1',
        [session.tokenHash, new Date(session.expiresAt)])
        .catch(err => logger.warn('AUTH', `Could not extend an app session: ${err.message}`));
}

// Like getSession(), and also finds app sessions from before a restart. Throws
// when the database cannot be asked: that is not the same as "signed out".
async function findSession(token) {
    const known = getSession(token);
    if (known) {
        touchSession(known);
        return known;
    }
    if (!APP_TOKEN_RE.test(token || '')) return null;

    const tokenHash = hashToken(token);
    const { rows } = await pool.query(
        `SELECT u.id, u.username, u.role, s.expires_at, s.last_used_at
           FROM app_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.expires_at > now()`, [tokenHash]);
    if (!rows[0]) return null;
    const { id, username, role, expires_at: expires, last_used_at: used } = rows[0];
    const areas = await areaService.getAreasForUser(id);
    // Two requests can arrive at once after a restart: they share one session.
    if (!sessions.has(token)) {
        sessions.set(token, { id, username, role, areas, expiresAt: new Date(expires).getTime(), tokenHash, savedAt: new Date(used).getTime() });
    }
    return getSession(token);
}

// After a password change: every phone of this user has to sign in again,
// except the one the change was made on.
async function endAppSessions(userId, { exceptToken = null } = {}) {
    await pool.query('DELETE FROM app_sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2',
        [userId, exceptToken ? hashToken(exceptToken) : null]);
    for (const [token, session] of sessions) {
        if (session.id !== userId || !session.tokenHash || token === exceptToken) continue;
        session.expiresAt = 0;
        sessions.delete(token);
    }
}

async function destroySession(token) {
    if (APP_TOKEN_RE.test(token || '')) await pool.query('DELETE FROM app_sessions WHERE token_hash = $1', [hashToken(token)]);
    const session = sessions.get(token);
    if (!session) return;
    session.expiresAt = 0;      // open WebSockets hold this object
    sessions.delete(token);
}

function updateSessionsForUser(userId, user) {
    for (const session of sessions.values()) {
        if (session.id !== userId) continue;
        if (user.username !== undefined) session.username = user.username;
        if (user.role !== undefined) session.role = user.role;
        if (user.areas !== undefined) session.areas = user.areas;
    }
}

// Area names are cached on the session at login time (see createSession)
// so every request doesn't need a DB round-trip. Renaming/deleting an
// area in the areas-management UI would otherwise leave that cache
// stale until the affected users next log in, so the two helpers below
// patch it in place for every live session as soon as it happens.
function renameAreaInSessions(oldName, newName) {
    for (const session of sessions.values()) {
        if (!Array.isArray(session.areas)) continue;
        const idx = session.areas.indexOf(oldName);
        if (idx !== -1) session.areas[idx] = newName;
    }
}

function removeAreaFromSessions(name) {
    for (const session of sessions.values()) {
        if (!Array.isArray(session.areas)) continue;
        session.areas = session.areas.filter(a => a !== name);
    }
}

function invalidateSessionsForUser(userId) {
    for (const [token, session] of sessions.entries()) {
        if (session.id === userId) {
            session.expiresAt = 0;
            sessions.delete(token);
        }
    }
}

function getSession(token) {
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;

    if (Date.now() > session.expiresAt) {
        sessions.delete(token);
        return null;
    }
    return session;
}

setInterval(() => {
    const now = Date.now();
    for (const [token, session] of sessions.entries()) {
        if (now > session.expiresAt) sessions.delete(token);
    }
}, 10 * 60 * 1000).unref();

module.exports = {
    ROLES,
    isSuperAdmin,
    COOKIE_NAME,
    SESSION_TTL_MS,
    verifyCredentials,
    changePassword,
    createUser,
    listUsers,
    getUserById,
    updateUser,
    deleteUser,
    APP_SESSION_TTL_MS,
    createSession,
    createAppSession,
    destroySession,
    findSession,
    touchSession,
    endAppSessions,
    renameAreaInSessions,
    removeAreaFromSessions,
};
