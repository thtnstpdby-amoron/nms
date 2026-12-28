package id.nms.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RolesTest {
    private fun modules(role: String, vendor: String = Roles.ZTE) = Roles.oltModules(role, vendor)

    @Test fun techniciansHaveNoRouters() {
        for (role in listOf(Roles.TECHNICIAN, Roles.LEAD_TECHNICIAN, Roles.BILLING)) assertFalse(Tab.ROUTERS in Roles.tabs(role))
        for (role in listOf(Roles.VIEWER, Roles.ADMIN, Roles.SUPER_ADMIN)) assertTrue(Tab.ROUTERS in Roles.tabs(role))
    }

    @Test fun oltPagesPerRole() {
        val everyone = listOf(Module.ONUS, Module.MAP)
        for (role in listOf(Roles.VIEWER, Roles.TECHNICIAN, Roles.BILLING, "something new")) assertEquals(everyone, modules(role))
        assertEquals(everyone + Module.TOPOLOGY, modules(Roles.LEAD_TECHNICIAN))
        for (role in listOf(Roles.ADMIN, Roles.SUPER_ADMIN)) {
            assertEquals(Module.entries, modules(role))
            assertEquals(everyone + Module.TOPOLOGY + Module.PON, modules(role, "cdata"))      // configuration pages exist for ZTE only
        }
    }

    @Test fun serverAddress() {
        assertEquals("https://nms.example.com", Api.normalizeServer(" nms.example.com/ "))
        assertEquals("http://192.168.1.5:8081", Api.normalizeServer("http://192.168.1.5:8081/login.html"))
        assertEquals("https://nms.example.com", Api.normalizeServer("https://nms.example.com:443"))
        assertNull(Api.normalizeServer(""))
        assertNull(Api.normalizeServer("ftp://x"))
    }
}
