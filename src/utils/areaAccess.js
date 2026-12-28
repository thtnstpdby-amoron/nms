const { hasRouterAccess } = require('./roles.js');

function canSeeDevice(session, deviceType, area) {
    if (!session) return false;

    if (deviceType === 'router' && !hasRouterAccess(session.role)) {
        return false;
    }

    if (session.role === 'SA(HAL)') {
        return true;
    }

    if (!area) return false;

    return Array.isArray(session.areas) && session.areas.includes(area);
}

module.exports = { canSeeDevice };
