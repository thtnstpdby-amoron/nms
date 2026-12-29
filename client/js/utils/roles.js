export const SUPER_ADMIN_ROLE = 'SA(HAL)';

export const ROLE_LABELS = {
    admin: 'Administrator',
    technician: 'Technician',
    'lead-technician': 'Lead Technician',
    viewer: 'Viewer',
    [SUPER_ADMIN_ROLE]: 'SA(HAL)',
};

/** One line per role, for the user form. */
export const ROLE_HINTS = {
    [SUPER_ADMIN_ROLE]: 'SA(HAL): everything, in every area',
    admin: 'Administrator: clients, plans, payments, map (no OLTs or routers)',
    'lead-technician': 'Lead Technician: OLTs, map, topology, clients, alerts; asks for jobs',
    technician: 'Technician: own jobs, clients (look only), map',
    viewer: 'Viewer: looks at OLTs, routers and the map',
};

export function roleLabel(role) {
    return ROLE_LABELS[role] || role || 'Viewer';
}

/* The same rules as src/utils/roles.js; the server checks them again. */
const is = (...roles) => (user) => roles.includes(user?.role);
const SA = SUPER_ADMIN_ROLE, LEAD = 'lead-technician', TECH = 'technician';

/** Devices, users, areas, backups, activity log. */
export const isSuperAdmin = is(SA);
export const isLeadTechnician = is(LEAD);
export const hasOltAccess = is(SA, LEAD, 'viewer');
export const hasRouterAccess = is(SA, 'viewer');
export const canSeeAlerts = is(SA, LEAD);
export const canEditTopology = is(SA, LEAD);
export const canOpenOnuWeb = is(SA, LEAD);
export const canSeeCustomers = is(SA, 'admin', LEAD, TECH);
export const canEditCustomers = is(SA, 'admin', LEAD);
export const canManagePlans = is(SA, 'admin');
export const canSeeJobs = is(SA, LEAD, TECH);
export const canAssignJobs = is(SA);
export const canRequestJobs = is(LEAD);
/** People who work outside: the map always shows where they are. */
export const worksOutside = is(LEAD, TECH);
