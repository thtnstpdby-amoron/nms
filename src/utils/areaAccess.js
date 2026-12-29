const { hasOltAccess, hasRouterAccess, canSeeAlerts, inScope } = require('./roles.js');

/** Data of one router or OLT. */
function canSeeDevice(session, deviceType, area) {
    if (!session) return false;
    if (deviceType === 'router' ? !hasRouterAccess(session.role) : !hasOltAccess(session.role)) return false;
    return inScope(session, { area });
}

/** Alerts, of routers too: a lead technician has no router pages, but has to know that one is down. */
function canSeeAlert(session, area) {
    return !!session && canSeeAlerts(session.role) && inScope(session, { area });
}

module.exports = { canSeeDevice, canSeeAlert };
