// Which role may do what. The one place for rules that several modules share.
'use strict';

const NO_ROUTER_ROLES = ['technician', 'lead-technician', 'billing'];

const isAdmin = (role) => role === 'admin' || role === 'SA(HAL)';

/** Routers and router alerts. */
const hasRouterAccess = (role) => !NO_ROUTER_ROLES.includes(role);

/** Service plans: prices are not shown to viewers. */
const canSeePlans = (role) => isAdmin(role) || ['billing', 'technician', 'lead-technician'].includes(role);
const canManagePlans = (role) => isAdmin(role) || role === 'billing';

/** Jobs (beta): who works with them, who hands them out, and to whom. */
const canSeeJobs = (role) => isAdmin(role) || role === 'lead-technician' || role === 'technician';
const canAssignJobs = (role) => isAdmin(role) || role === 'lead-technician';
const assignableJobRoles = (role) => isAdmin(role) ? ['technician', 'lead-technician'] : role === 'lead-technician' ? ['technician'] : [];

/** SA(HAL) sees every OLT, everyone else those of their areas. */
function canAccessOlt(session, olt) {
    if (!session || !olt) return false;
    if (session.role === 'SA(HAL)') return true;
    return !!olt.area && Array.isArray(session.areas) && session.areas.includes(olt.area);
}

module.exports = { NO_ROUTER_ROLES, isAdmin, hasRouterAccess, canSeePlans, canManagePlans, canSeeJobs, canAssignJobs, assignableJobRoles, canAccessOlt };
