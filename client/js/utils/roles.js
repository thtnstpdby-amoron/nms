export const SUPER_ADMIN_ROLE = 'SA(HAL)';

export const ROLE_LABELS = {
    admin: 'Administrator',
    technician: 'Technician',
    'lead-technician': 'Lead Technician',
    billing: 'Billing',
    viewer: 'Viewer',
    [SUPER_ADMIN_ROLE]: 'SA(HAL)',
};

export function roleLabel(role) {
    return ROLE_LABELS[role] || role || 'Viewer';
}

export function isSuperAdmin(user) {
    return user?.role === SUPER_ADMIN_ROLE;
}

export function isAdmin(user) {
    return user?.role === 'admin';
}

export function hasAdminPrivileges(user) {
    return isAdmin(user) || isSuperAdmin(user);
}

export function isLeadTechnician(user) {
    return user?.role === 'lead-technician';
}

/* The same rules as src/utils/roles.js; the server checks them again. */
export const hasRouterAccess = (user) => !['technician', 'lead-technician', 'billing'].includes(user?.role);
export const canManagePlans = (user) => hasAdminPrivileges(user) || user?.role === 'billing';
export const canSeePlans = (user) => canManagePlans(user) || ['technician', 'lead-technician'].includes(user?.role);
export const canAssignJobs = (user) => hasAdminPrivileges(user) || isLeadTechnician(user);
export const canSeeJobs = (user) => canAssignJobs(user) || user?.role === 'technician';
export const canOpenOnuWeb = (user) => !['viewer', 'billing'].includes(user?.role);

export function canEditTopology(user) {
    return hasAdminPrivileges(user) || isLeadTechnician(user);
}
