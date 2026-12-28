const { parseCookies } = require('../utils/cookies.js');
const authService = require('../services/authService.js');
const logger = require('../utils/logger.js');

async function attachSession(req, res, next) {
    const cookies = parseCookies(req);
    const token = cookies[authService.COOKIE_NAME];
    req.sessionToken = token;
    try {
        req.session = await authService.findSession(token);
    } catch (err) {
        logger.error('AUTH', `Could not check a session: ${err.message}`);
        return res.status(503).json({ error: 'The server cannot check your session right now. Try again in a moment.' });
    }
    next();
}

function requirePageAuth(req, res, next) {
    if (req.session) return next();
    res.redirect('/login.html');
}

function requireApiAuth(req, res, next) {
    if (req.session) return next();
    res.status(401).json({ error: 'Not authenticated.' });
}

module.exports = { attachSession, requirePageAuth, requireApiAuth };
