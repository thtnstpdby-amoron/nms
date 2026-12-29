const express = require('express');
const authService = require('../../services/authService.js');
const areaService = require('../../services/areaService.js');
const loginThrottle = require('../../services/loginThrottle.js');
const { serializeCookie } = require('../../utils/cookies.js');
const { requireApiAuth } = require('../authMiddleware.js');
const logger = require('../../utils/logger.js');
const { logActivity } = require('../../services/activityLogger.js');

const router = express.Router();
const { ROLES, isSuperAdmin } = authService;
const ALL_ROLES = Object.values(ROLES);

function secondsUntil(ms) {
    return Math.ceil(ms / 1000);
}

function requireSuperAdmin(req, res, next) {
    if (isSuperAdmin(req.session?.role)) return next();
    return res.status(403).json({ error: 'SA(HAL) permission is required.' });
}

function validateUserInput({ username, password, role }, { passwordRequired = false } = {}) {
    if (!username || !String(username).trim()) return 'Username is required.';
    if (passwordRequired && (!password || String(password).length < 6)) return 'Password must be at least 6 characters.';
    if (password && String(password).length < 6) return 'Password must be at least 6 characters.';
    if (!ALL_ROLES.includes(role)) return `Role must be one of: ${ALL_ROLES.join(', ')}.`;
    return null;
}

router.post('/login', async (req, res) => {
    const { username, password } = req.body || {};
    const isApp = req.body?.client === 'android';
    const deviceName = isApp ? String(req.body.device ?? '').trim().slice(0, 64) || 'Android' : null;
    const ip = req.ip;

    const ipStatus = loginThrottle.checkIpRateLimit(ip);
    if (ipStatus.limited) {
        logger.warn('AUTH', `Rate limit hit from ${ip}`);
        res.setHeader('Retry-After', secondsUntil(ipStatus.retryAfterMs));
        await logActivity({
            category: 'AUTH',
            action: 'LOGIN',
            status: 'FAILED',
            actorUsername: username || null,
            detail: {
                reason: 'IP_RATE_LIMIT'
            },
            ipAddress: ip
        });
        return res.status(429).json({ error: 'Too many login attempts from this address. Try again later.' });
    }

    const userStatus = loginThrottle.checkUserLockout(username);
    if (userStatus.locked) {
        logger.warn('AUTH', `Login attempt for locked account "${username || '(empty)'}"`);
        res.setHeader('Retry-After', secondsUntil(userStatus.retryAfterMs));
        await logActivity({
            category: 'AUTH',
            action: 'LOGIN',
            status: 'FAILED',
            actorUsername: username || null,
            detail: {
                reason: 'ACCOUNT_LOCKED'
            },
            ipAddress: ip
        });
        return res.status(429).json({ error: 'Too many failed attempts for this account. Try again later.' });
    }

    loginThrottle.recordIpAttempt(ip);

    const user = await authService.verifyCredentials(username, password);

    if (!user) {
        loginThrottle.recordFailedLogin(username);
        await logActivity({
            category: 'AUTH',
            action: 'LOGIN',
            status: 'FAILED',
            actorUsername: username || null,
            detail: {
                reason: 'INVALID_CREDENTIALS'
            },
            ipAddress: ip
        });
        logger.warn('AUTH', `Failed login attempt for user "${username || '(empty)'}" from ${ip}`);
        return res.status(401).json({ error: 'Invalid username or password.' });
    }

    loginThrottle.clearFailedLogins(username);

    const areas = await areaService.getAreasForUser(user.id);
    const token = isApp
        ? await authService.createAppSession({ ...user, areas }, deviceName)
        : authService.createSession({ ...user, areas });
    res.setHeader('Set-Cookie', serializeCookie(authService.COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'Lax',
        secure: req.secure,
        maxAge: isApp ? authService.APP_SESSION_TTL_MS : authService.SESSION_TTL_MS,
    }));
    res.json({
        ok: true,
        id: user.id,
        username: user.username,
        role: user.role,
        areas
    });

    logger.info('AUTH', `User "${username}" logged in from ${ip}`);
    await logActivity({
        category: 'AUTH',
        action: 'LOGIN',
        status: 'SUCCESS',
        actorId: user.id,
        actorUsername: user.username,
        actorRole: user.role,
        detail: isApp ? { client: 'android', device: deviceName } : null,
        ipAddress: ip
    });
});

router.post('/logout', async (req, res) => {
    await logActivity({
        category: 'AUTH',
        action: 'LOGOUT',
        status: 'SUCCESS',
        actorId: req.session?.id ?? null,
        actorUsername: req.session?.username ?? null,
        actorRole: req.session?.role ?? null,
        ipAddress: req.ip
    });
    await authService.destroySession(req.sessionToken);
    res.setHeader('Set-Cookie', serializeCookie(authService.COOKIE_NAME, '', {
        httpOnly: true,
        sameSite: 'Lax',
        secure: req.secure,
        maxAge: 0,
    }));
    res.json({ ok: true });
});

router.get('/session', (req, res) => {
    if (req.session) {
        res.json({
            authenticated: true,
            id: req.session.id,
            username: req.session.username,
            role: req.session.role,
            areas: req.session.areas
        });
    } else {
        res.json({ authenticated: false });
    }
});

router.get('/users', requireApiAuth, requireSuperAdmin, async (req, res) => {
    try {
        const users = await authService.listUsers();

        res.json({ users });
    } catch (err) {
        logger.error('AUTH', 'Failed to list users:', err.message);
        res.status(500).json({ error: 'Could not load users.' });
    }
});

router.post('/users', requireApiAuth, requireSuperAdmin, async (req, res) => {
    const { username, password, role = ROLES.VIEWER, areas = [] } = req.body || {};
    const actor = req.session;

    const validationError = validateUserInput({ username, password, role }, { passwordRequired: true });
    if (validationError) return res.status(400).json({ error: validationError });

    try {
        const user = await authService.createUser(String(username).trim(), password, role, { areas });
        logger.info('AUTH', `User "${user.username}" created by "${actor.username}"`);
        await logActivity({
            category: 'USER',
            action: 'CREATE_USER',
            status: 'SUCCESS',

            actorId: actor.id,
            actorUsername: actor.username,
            actorRole: actor.role,

            targetType: 'USER',
            targetId: String(user.id),

            detail: {
                username: user.username,
                role: user.role,
                areas: user.areas
            },

            ipAddress: req.ip
        });
        res.status(201).json({ user });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
        logger.error('AUTH', 'Failed to create user:', err.message);
        res.status(500).json({ error: 'Could not create user.' });
    }
});

router.patch('/users/me', requireApiAuth, async (req, res) => {
    const actor = req.session;
    const body = req.body || {};

    const patch = {};
    if (body.username !== undefined) patch.username = String(body.username).trim();
    if (body.password) patch.password = body.password;

    if (patch.username !== undefined && !patch.username) {
        return res.status(400).json({ error: 'Username is required.' });
    }
    if (patch.password !== undefined && String(patch.password).length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    if (Object.keys(patch).length === 0) {
        return res.status(400).json({ error: 'Nothing to update.' });
    }

    try {
        const user = await authService.updateUser(actor.id, patch);
        if (!user) return res.status(404).json({ error: 'User not found.' });
        if (patch.password) await authService.endAppSessions(actor.id, { exceptToken: req.sessionToken });

        logger.info('AUTH', `User "${actor.username}" updated their own account.`);
        await logActivity({
            category: 'USER',
            action: 'UPDATE_USER',
            status: 'SUCCESS',

            actorId: actor.id,
            actorUsername: actor.username,
            actorRole: actor.role,

            targetType: 'USER',
            targetId: String(user.id),

            detail: {
                username: user.username,
                selfService: true
            },

            ipAddress: req.ip
        });

        res.json({ user });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
        logger.error('AUTH', 'Failed to update own account:', err.message);
        res.status(500).json({ error: 'Could not update your account.' });
    }
});

router.patch('/users/:id', requireApiAuth, requireSuperAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid user id.' });

    const actor = req.session;
    const isSelf = actor.id === id;

    const target = await authService.getUserById(id);
    if (!target) return res.status(404).json({ error: 'User not found.' });

    const body = req.body || {};
    const patch = {};
    if (body.username !== undefined) patch.username = String(body.username).trim();
    if (body.password) patch.password = body.password;

    if (!isSelf) {
        if (body.role !== undefined) patch.role = body.role;
        if (body.areas !== undefined) patch.areas = body.areas;
    }

    if (patch.username !== undefined && !patch.username) {
        return res.status(400).json({ error: 'Username is required.' });
    }
    if (patch.password !== undefined && String(patch.password).length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    if (patch.role !== undefined && !ALL_ROLES.includes(patch.role)) {
        return res.status(400).json({ error: `Role must be one of: ${ALL_ROLES.join(', ')}.` });
    }

    try {
        const user = await authService.updateUser(id, patch);
        if (!user) return res.status(404).json({ error: 'User not found.' });
        if (patch.password) await authService.endAppSessions(id, { exceptToken: isSelf ? req.sessionToken : null });
        logger.info('AUTH', `User "${user.username}" updated by "${actor.username}"`);
        await logActivity({
            category: 'USER',
            action: 'UPDATE_USER',
            status: 'SUCCESS',

            actorId: actor.id,
            actorUsername: actor.username,
            actorRole: actor.role,

            targetType: 'USER',
            targetId: String(user.id),

            detail: {
                username: user.username,
                role: user.role,
                areas: user.areas
            },

            ipAddress: req.ip
        });
        res.json({ user });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
        if (err.code === 'LAST_SUPER_ADMIN') return res.status(400).json({ error: err.message });
        logger.error('AUTH', 'Failed to update user:', err.message);
        res.status(500).json({ error: 'Could not update user.' });
    }
});

router.delete('/users/:id', requireApiAuth, requireSuperAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid user id.' });
    if (id === req.session.id) return res.status(400).json({ error: 'You cannot delete your own account.' });

    const actor = req.session;

    const target = await authService.getUserById(id);
    if (!target) return res.status(404).json({ error: 'User not found.' });

    try {
        const deleted = await authService.deleteUser(id);
        if (!deleted) return res.status(404).json({ error: 'User not found.' });
        logger.info('AUTH', `User ${id} deleted by "${actor.username}"`);
        await logActivity({
            category: 'USER',
            action: 'DELETE_USER',
            status: 'SUCCESS',

            actorId: actor.id,
            actorUsername: actor.username,
            actorRole: actor.role,

            targetType: 'USER',
            targetId: String(id),

            ipAddress: req.ip
        });
        res.json({ ok: true });
    } catch (err) {
        if (err.code === 'LAST_SUPER_ADMIN') return res.status(400).json({ error: err.message });
        logger.error('AUTH', 'Failed to delete user:', err.message);
        res.status(500).json({ error: 'Could not delete user.' });
    }
});

router.post('/change-password', requireApiAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    const username = req.session.username;

    const isCurrentValid = await authService.verifyCredentials(username, currentPassword);

    if (!isCurrentValid) {
        await logActivity({
            category: 'AUTH',
            action: 'CHANGE_PASSWORD',
            status: 'FAILED',

            actorId: req.session.id,
            actorUsername: req.session.username,
            actorRole: req.session.role,

            detail: {
                reason: 'CURRENT_PASSWORD_INCORRECT'
            },

            ipAddress: req.ip
        });
        return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    if (!newPassword || String(newPassword).length < 6) {
        await logActivity({
            category: 'AUTH',
            action: 'CHANGE_PASSWORD',
            status: 'FAILED',

            actorId: req.session.id,
            actorUsername: req.session.username,
            actorRole: req.session.role,

            detail: {
                reason: 'PASSWORD_TOO_SHORT'
            },

            ipAddress: req.ip
        });
        return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }

    if (!await authService.changePassword(username, newPassword)) {
        return res.status(500).json({ error: 'The password could not be changed. Try again.' });
    }
    await authService.endAppSessions(req.session.id, { exceptToken: req.sessionToken });
    logger.info('AUTH', `User "${username}" changed their password`);
    await logActivity({
        category: 'AUTH',
        action: 'CHANGE_PASSWORD',
        status: 'SUCCESS',

        actorId: req.session.id,
        actorUsername: req.session.username,
        actorRole: req.session.role,

        ipAddress: req.ip
    });
    res.json({ ok: true });
});

module.exports = router;
