package id.nms.mobile

/**
 * What each role sees. The same rules as the web client (client/js/utils/roles.js
 * and the menus in client/js/core/shell.js) and src/utils/roles.js: change all together.
 *
 * These rules only decide what is shown. The server checks the role and the
 * assigned areas again on every request.
 */
object Roles {
    const val SUPER_ADMIN = "SA(HAL)"
    /** Clients, plans and payments; no OLTs and routers. */
    const val ADMIN = "admin"
    const val LEAD_TECHNICIAN = "lead-technician"
    const val TECHNICIAN = "technician"
    const val VIEWER = "viewer"

    fun label(role: String): String = when (role) {
        ADMIN -> tr("Administrator")
        TECHNICIAN -> tr("Technician")
        LEAD_TECHNICIAN -> tr("Lead Technician")
        VIEWER -> tr("Viewer")
        else -> role
    }

    /** One line per role, for the user form. */
    fun hint(role: String): String = when (role) {
        SUPER_ADMIN -> tr("Everything, in every area")
        ADMIN -> tr("Clients, plans, payments, map; no OLTs and routers")
        LEAD_TECHNICIAN -> tr("OLTs, map, clients, alerts; asks for jobs")
        TECHNICIAN -> tr("Own jobs, clients (look only), map")
        else -> tr("Looks at OLTs, routers and the map")
    }

    /** Devices, users, areas, backups, activity log. */
    fun isSuperAdmin(role: String) = role == SUPER_ADMIN
    fun hasOltAccess(role: String) = role != ADMIN && role != TECHNICIAN
    fun canSeeRouters(role: String) = hasOltAccess(role) && role != LEAD_TECHNICIAN
    fun canSeeAlerts(role: String) = role == SUPER_ADMIN || role == LEAD_TECHNICIAN
    fun canEditTopology(role: String) = canSeeAlerts(role)
    fun canOpenOnuWeb(role: String) = canSeeAlerts(role)

    fun canSeeClients(role: String) = role in listOf(SUPER_ADMIN, ADMIN, LEAD_TECHNICIAN, TECHNICIAN)
    fun canEditClients(role: String) = role == SUPER_ADMIN || role == ADMIN || role == LEAD_TECHNICIAN
    fun canManagePlans(role: String) = role == SUPER_ADMIN || role == ADMIN

    /** Jobs (beta). */
    fun canSeeJobs(role: String) = role in listOf(SUPER_ADMIN, LEAD_TECHNICIAN, TECHNICIAN)
    fun canAssignJobs(role: String) = role == SUPER_ADMIN
    fun canRequestJobs(role: String) = role == LEAD_TECHNICIAN

    /** People who work outside: the map always shows where they are. */
    fun worksOutside(role: String) = role == TECHNICIAN || role == LEAD_TECHNICIAN

    fun tabs(role: String): List<Tab> = when (role) {
        ADMIN -> listOf(Tab.HOME, Tab.CLIENTS, Tab.PLANS, Tab.MAP, Tab.MORE)
        LEAD_TECHNICIAN -> listOf(Tab.HOME, Tab.OLTS, Tab.JOBS, Tab.MAP, Tab.MORE)
        TECHNICIAN -> listOf(Tab.HOME, Tab.JOBS, Tab.CLIENTS, Tab.MAP, Tab.MORE)
        else -> listOf(Tab.HOME, Tab.OLTS, Tab.ROUTERS, Tab.MAP, Tab.MORE)
    }

    /** The pages of one OLT. Changes to the OLT itself exist only for the ZTE C300/C320 (SSH). */
    fun oltModules(role: String, vendor: String?): List<Module> {
        if (!hasOltAccess(role)) return emptyList()
        val all = isSuperAdmin(role)
        return Module.entries.filter {
            when (it) {
                Module.ONUS, Module.MAP -> true
                Module.TOPOLOGY -> canEditTopology(role)
                Module.PON -> all
                Module.DISCOVERY, Module.REGISTER, Module.PROFILES, Module.HISTORY -> all && vendor == ZTE
            }
        }
    }

    const val ZTE = "zte300"
}

enum class Tab { HOME, OLTS, ROUTERS, CLIENTS, JOBS, PLANS, MAP, MORE }

enum class Module { ONUS, MAP, TOPOLOGY, PON, DISCOVERY, REGISTER, PROFILES, HISTORY }
