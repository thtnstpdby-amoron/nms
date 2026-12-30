// Which role may do what. The one place for rules that several modules share.
//
//   SA(HAL)          everything; there can be several
//   admin            clients, service plans, payments, the map. No OLTs, no routers
//   lead-technician  OLTs, map, topology, clients, alerts; asks for jobs
//   technician       clients (without network data), map, own jobs
//   viewer           looks at OLTs, routers and the map
'use strict';

const SUPER_ADMIN = 'SA(HAL)';
const LEAD = 'lead-technician';
const TECHNICIAN = 'technician';

const isSuperAdmin = (role) => role === SUPER_ADMIN;

/** OLT pages, PON ports and ONUs. */
const hasOltAccess = (role) => [SUPER_ADMIN, LEAD, 'viewer'].includes(role);
/** Router pages and router data. */
const hasRouterAccess = (role) => [SUPER_ADMIN, 'viewer'].includes(role);

/** Alerts of routers, OLTs and client devices. */
const ALERT_ROLES = [SUPER_ADMIN, LEAD];
const canSeeAlerts = (role) => ALERT_ROLES.includes(role);

/** OTB, ODC, ODP and the areas of the network. */
const canEditNetwork = (role) => [SUPER_ADMIN, LEAD].includes(role);

const canSeeCustomers = (role) => [SUPER_ADMIN, 'admin', LEAD, TECHNICIAN].includes(role);
const canEditCustomers = (role) => [SUPER_ADMIN, 'admin', LEAD].includes(role);
/** Plan, due date and payment of a client, and the plans themselves. */
const canManageBilling = (role) => [SUPER_ADMIN, 'admin'].includes(role);
const canSeePlans = canSeeCustomers;

/** Jobs: SA(HAL) gives them, a lead technician asks for them, both kinds of technician do them. */
const canSeeJobs = (role) => [SUPER_ADMIN, LEAD, TECHNICIAN].includes(role);
const canAssignJobs = isSuperAdmin;
const canRequestJobs = (role) => role === LEAD;
const JOB_WORKERS = [TECHNICIAN, LEAD];

/** SA(HAL) works in every area, everyone else in those given to them. */
function inScope(session, olt) {
    if (!session || !olt) return false;
    if (isSuperAdmin(session.role)) return true;
    return !!olt.area && Array.isArray(session.areas) && session.areas.includes(olt.area);
}

/**
 * A box of the network (ODP, ODC, OTB) with the OLTs it serves. A box without
 * an OLT yet is for everyone; one of several OLTs for whoever has one of them.
 */
const inScopeOfAny = (session, oltIds, findOlt) => !!session
    && (!oltIds?.length || isSuperAdmin(session.role) || oltIds.some(id => inScope(session, findOlt(id))));

/** The OLT itself: the role and the area. */
const canAccessOlt = (session, olt) => !!session && hasOltAccess(session.role) && inScope(session, olt);

module.exports = {
    SUPER_ADMIN, isSuperAdmin, hasOltAccess, hasRouterAccess, ALERT_ROLES, canSeeAlerts, canEditNetwork,
    canSeeCustomers, canEditCustomers, canManageBilling, canSeePlans,
    canSeeJobs, canAssignJobs, canRequestJobs, JOB_WORKERS, inScope, inScopeOfAny, canAccessOlt
};
