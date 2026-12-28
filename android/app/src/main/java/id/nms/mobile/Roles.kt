package id.nms.mobile

/**
 * What each role sees. The same rules as the web client (client/js/utils/roles.js
 * and oltModules() in client/js/core/shell.js): change both together.
 *
 * These rules only decide what is shown. The server checks the role and the
 * assigned areas again on every request.
 */
object Roles {
    const val SUPER_ADMIN = "SA(HAL)"
    const val ADMIN = "admin"
    const val LEAD_TECHNICIAN = "lead-technician"
    const val TECHNICIAN = "technician"
    const val BILLING = "billing"
    const val VIEWER = "viewer"

    fun label(role: String): String = when (role) {
        ADMIN -> tr("Administrator")
        TECHNICIAN -> tr("Technician")
        LEAD_TECHNICIAN -> tr("Lead Technician")
        BILLING -> tr("Billing")
        VIEWER -> tr("Viewer")
        else -> role
    }

    fun isAdmin(role: String) = role == ADMIN || role == SUPER_ADMIN

    fun isTechnician(role: String) = role == TECHNICIAN || role == LEAD_TECHNICIAN

    /** Technicians and billing have no access to routers or router data. */
    fun canSeeRouters(role: String) = !isTechnician(role) && role != BILLING

    /** Service plans and their prices. */
    fun canManagePlans(role: String) = isAdmin(role) || role == BILLING
    fun canSeePlans(role: String) = canManagePlans(role) || isTechnician(role)

    /** Jobs (beta). */
    fun canAssignJobs(role: String) = isAdmin(role) || role == LEAD_TECHNICIAN
    fun canSeeJobs(role: String) = isAdmin(role) || isTechnician(role)

    fun canOpenOnuWeb(role: String) = role != VIEWER && role != BILLING

    fun canEditTopology(role: String) = isAdmin(role) || role == LEAD_TECHNICIAN

    fun tabs(role: String): List<Tab> = Tab.entries.filter { it != Tab.ROUTERS || canSeeRouters(role) }

    /** The pages of one OLT. Changes to the OLT itself exist only for the ZTE C300/C320 (SSH). */
    fun oltModules(role: String, vendor: String?): List<Module> {
        val admin = isAdmin(role)
        val zteAdmin = admin && vendor == ZTE
        return Module.entries.filter {
            when (it) {
                Module.ONUS, Module.MAP -> true
                Module.TOPOLOGY -> canEditTopology(role)
                Module.PON -> admin
                Module.DISCOVERY, Module.REGISTER, Module.PROFILES, Module.HISTORY -> zteAdmin
            }
        }
    }

    const val ZTE = "zte300"
}

enum class Tab { HOME, OLTS, MAP, ROUTERS, ALERTS, MORE }

enum class Module { ONUS, MAP, TOPOLOGY, PON, DISCOVERY, REGISTER, PROFILES, HISTORY }
