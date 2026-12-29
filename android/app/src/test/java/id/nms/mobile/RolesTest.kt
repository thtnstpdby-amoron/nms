package id.nms.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RolesTest {
    private fun modules(role: String, vendor: String = Roles.ZTE) = Roles.oltModules(role, vendor)

    @Test fun tabsPerRole() {
        assertEquals(listOf(Tab.HOME, Tab.CLIENTS, Tab.PLANS, Tab.MAP, Tab.MORE), Roles.tabs(Roles.ADMIN))
        assertEquals(listOf(Tab.HOME, Tab.JOBS, Tab.CLIENTS, Tab.MAP, Tab.MORE), Roles.tabs(Roles.TECHNICIAN))
        assertEquals(listOf(Tab.HOME, Tab.OLTS, Tab.JOBS, Tab.MAP, Tab.MORE), Roles.tabs(Roles.LEAD_TECHNICIAN))
        for (role in listOf(Roles.VIEWER, Roles.SUPER_ADMIN)) assertEquals(listOf(Tab.HOME, Tab.OLTS, Tab.ROUTERS, Tab.MAP, Tab.MORE), Roles.tabs(role))
    }

    @Test fun oltPagesPerRole() {
        for (role in listOf(Roles.TECHNICIAN, Roles.ADMIN)) { assertTrue(modules(role).isEmpty()); assertFalse(Roles.canSeeRouters(role)); assertFalse(Roles.canSeeAlerts(role)) }
        val everyone = listOf(Module.ONUS, Module.MAP)
        assertEquals(everyone, modules(Roles.VIEWER))
        assertEquals(everyone + Module.TOPOLOGY, modules(Roles.LEAD_TECHNICIAN))
        assertEquals(Module.entries, modules(Roles.SUPER_ADMIN))
        assertEquals(everyone + Module.TOPOLOGY + Module.PON, modules(Roles.SUPER_ADMIN, "cdata"))      // configuration pages exist for ZTE only
    }

    @Test fun alertsJobsAndPlansPerRole() {
        val all = listOf(Roles.SUPER_ADMIN, Roles.ADMIN, Roles.LEAD_TECHNICIAN, Roles.TECHNICIAN, Roles.VIEWER)
        assertEquals(listOf(Roles.SUPER_ADMIN, Roles.LEAD_TECHNICIAN), all.filter(Roles::canSeeAlerts))
        assertEquals(listOf(Roles.SUPER_ADMIN), all.filter(Roles::canAssignJobs))
        assertEquals(listOf(Roles.LEAD_TECHNICIAN), all.filter(Roles::canRequestJobs))
        assertEquals(listOf(Roles.SUPER_ADMIN, Roles.ADMIN), all.filter(Roles::canManagePlans))
        assertEquals(listOf(Roles.LEAD_TECHNICIAN, Roles.TECHNICIAN), all.filter(Roles::worksOutside))
    }

    @Test fun serverAddress() {
        assertEquals("https://nms.example.com", Api.normalizeServer(" nms.example.com/ "))
        assertEquals("http://192.168.1.5:8081", Api.normalizeServer("http://192.168.1.5:8081/login.html"))
        assertEquals("https://nms.example.com", Api.normalizeServer("https://nms.example.com:443"))
        assertNull(Api.normalizeServer(""))
        assertNull(Api.normalizeServer("ftp://x"))
    }
}
