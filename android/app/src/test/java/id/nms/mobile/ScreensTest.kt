package id.nms.mobile

import android.app.Application
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ListView
import android.widget.TextView
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowDialog

/** Builds the real screens for each role, without a device or emulator, on the oldest and the newest Android version. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 34])
class ScreensTest {
    private val context get() = RuntimeEnvironment.getApplication() as Application
    private val olts = """{"type":"olt-list","data":[
        {"id":"1","name":"OLT-A","ip":"10.0.0.1","area":"North","vendorProfile":"zte300","status":"connected","summary":{"totalOnus":3,"onlineOnus":2,"offlineOnus":1,"unknownOnus":0,"weakSignalOnus":1}},
        {"id":"2","name":"OLT-B","ip":"10.0.0.2","area":null,"vendorProfile":"cdata","status":"disconnected","summary":null}]}"""
    private val detail = """{"type":"olt-detail","id":"1","data":{"onus":[
        {"index":"10.1","name":"Customer one","status":"online","rxPowerDbm":-21.5,"serial":"ZTEG0001","ponLabel":"1/1","odpName":"ODP-1","lastOnline":"2026-12-26T10:00:00.000Z","pppoeUsername":"one","pppoeRouterId":"r"},
        {"index":"10.2","name":"Customer two","status":"online","rxPowerDbm":-28.4,"mac":"AA:BB","ponLabel":"1/10"},
        {"index":"10.3","name":null,"status":"los","rxPowerDbm":null,"serial":"ZTEG0003","ponLabel":"1/2"}]}}"""
    private val routers = """{"type":"router-list","data":[{"id":"r","name":"R1","ip":"10.1.1.1","status":"connected","stats":{"rx":1500000,"tx":10,"cpu":5,"mem":40}}]}"""

    @Before fun english() = Settings.set(context, "language", "en")

    private fun start(role: String): MainActivity {
        val app = Robolectric.buildActivity(MainActivity::class.java).create().get()
        app.enter(Session("http://127.0.0.1:9", "t", "user", role, listOf("North")))
        app.live!!.receive(olts)
        if (Roles.canSeeRouters(role)) app.live!!.receive(routers)
        return app
    }

    private fun views(v: View): List<View> = when {
        v.visibility != View.VISIBLE -> emptyList()
        v is ListView -> (0 until v.adapter.count).flatMap { views(v.adapter.getView(it, null, v)) }
        v is ViewGroup -> listOf(v) + (0 until v.childCount).flatMap { views(v.getChildAt(it)) }
        else -> listOf(v)
    }
    private fun page(app: MainActivity) = views(app.findViewById(android.R.id.content))
    private fun texts(app: MainActivity) = page(app).filterIsInstance<TextView>().map { it.text.toString() }.filter { it.isNotEmpty() }

    /** Presses the text, the icon with this description, or the list row with this title. */
    private fun tap(app: MainActivity, label: String) {
        val list = page0(app).filterIsInstance<ListView>().firstOrNull()
        val i = list?.let { l -> (0 until l.adapter.count).firstOrNull { (l.adapter.getItem(it) as Row).title == label } }
        if (i != null) { list.onItemClickListener!!.onItemClick(list, null, i, i.toLong()); return }
        var v: View? = page(app).first { (it as? TextView)?.text?.toString() == label || it.contentDescription?.toString() == label }
        while (v != null && !v.hasOnClickListeners()) v = v.parent as? View
        assertNotNull("$label can be pressed", v)
        v!!.performClick()
    }
    private fun everything(v: View): List<View> =
        listOf(v) + (if (v is ViewGroup && v !is ListView) (0 until v.childCount).flatMap { everything(v.getChildAt(it)) } else emptyList())
    private fun page0(app: MainActivity) = everything(app.findViewById(android.R.id.content))

    private fun menu() = Ui.lastMenu.map { it.label }
    private fun pick(label: String) = Ui.lastMenu.first { it.label == label }.onClick()

    @Test fun signInPageComesFirst() {
        val app = Robolectric.buildActivity(MainActivity::class.java).create().get()
        assertNull(app.session)
        assertTrue(texts(app).containsAll(listOf("NMS", "Server address", "Sign in")))
    }

    @Test fun technicianSeesNoRoutersAndNoAdministration() {
        val app = start(Roles.TECHNICIAN)
        assertFalse(texts(app).any { it.contains("Router") })
        app.select(Tab.ROUTERS)
        assertFalse(texts(app).any { it.contains("Router") })
        app.select(Tab.MORE)
        assertTrue(texts(app).containsAll(listOf("Technician", "North")))
        assertFalse(texts(app).any { it in listOf("Administration", "Activity log", "Users", "Backup & Restore") })
        app.push(OltScreen(app, "1", "OLT-A"))
        assertTrue(texts(app).containsAll(listOf("ONU", "FTTH map")))
        assertFalse(texts(app).any { it in listOf("Topology", "PON ports", "Register ONU", "Profiles & VLAN") })
        tap(app, "Actions")
        assertEquals(listOf("Ping"), menu())
        app.live!!.receive(detail)
        app.push(OnuScreen(app, "1", "10.1", "Customer one"))
        assertFalse("Speed now" in texts(app))
        tap(app, "Actions")
        assertEquals(listOf("Open the web page"), menu())
    }

    @Test fun viewerSeesRoutersButCannotControlThem() {
        val app = start(Roles.VIEWER)
        assertEquals("1.5 Mbps", Format.bits(app.live!!.routers!![0].rx))
        app.select(Tab.ROUTERS)
        assertFalse(page(app).any { it.contentDescription == "Add router" })
        tap(app, "R1")
        assertTrue(texts(app).containsAll(listOf("PPPoE accounts", "IP addresses", "ARP table")))
        tap(app, "Actions")
        assertEquals(listOf("Ping", "Ping from the router"), menu())
        app.select(Tab.MORE)
        assertFalse("Administration" in texts(app))
    }

    @Test fun administratorCanConnectAndManage() {
        val app = start(Roles.ADMIN)
        app.select(Tab.MORE)
        assertTrue(texts(app).containsAll(listOf("Activity log", "Users", "Areas", "Backup & Restore")))
        app.select(Tab.OLTS)
        tap(app, "OLT-A")
        assertTrue(texts(app).containsAll(listOf("Topology", "PON ports", "New ONUs", "Register ONU", "Profiles & VLAN", "Change history")))
        tap(app, "Actions")
        assertTrue(menu().containsAll(listOf("Ping", "Save to flash", "Disconnect", "Edit", "Delete")))
        pick("Delete")
        val asked = views(ShadowDialog.getLatestDialog().window!!.decorView).filterIsInstance<TextView>().map { it.text.toString() }
        assertTrue(asked.containsAll(listOf("Delete OLT-A?", "Cancel", "Delete")))
        app.back()
        tap(app, "OLT-B")                     // not a ZTE: no configuration pages
        assertFalse("Register ONU" in texts(app))
        app.live!!.receive(detail)
        app.push(OnuScreen(app, "1", "10.1", "Customer one"))
        assertTrue("Speed now" in texts(app))
        tap(app, "Actions")
        assertTrue(menu().containsAll(listOf("Choose the ODP", "Lock the customer", "Edit configuration", "Restart ONU", "Delete ONU")))
    }

    @Test fun onuListFiltersWithDropdowns() {
        val app = start(Roles.TECHNICIAN)
        app.select(Tab.OLTS)
        tap(app, "OLT-A")
        tap(app, "ONU")
        assertTrue("Loading…" in texts(app))
        app.live!!.receive(detail)
        assertTrue("3 of 3 ONUs" in texts(app))
        assertTrue("ZTEG0003" in texts(app))              // an ONU without a name shows its serial
        val names = texts(app).filter { it.startsWith("Customer") || it == "ZTEG0003" }
        assertEquals(listOf("Customer one", "ZTEG0003", "Customer two"), names)      // PON 1/1, 1/2, 1/10
        tap(app, "All states")
        pick("Weak signal")
        assertTrue("1 of 3 ONUs" in texts(app))
        tap(app, "Weak signal")
        assertTrue(Ui.lastMenu.single { it.selected }.label == "Weak signal")
        pick("All states")
        val search = page(app).filterIsInstance<EditText>().first()
        search.setText("aa:bb")
        assertTrue("1 of 3 ONUs" in texts(app))
        search.setText("")
        tap(app, "Customer one")
        val page = texts(app)
        assertTrue(page.containsAll(listOf("ZTEG0001", "ODP-1", "Online", "-21.5 dBm")))
        app.back()
        assertTrue("3 of 3 ONUs" in texts(app))
    }

    @Test fun alertsUpdate() {
        val app = start(Roles.TECHNICIAN)
        app.live!!.receive("""{"type":"notification-new","data":{"id":5,"category":"ONU_OFFLINE","device_name":"OLT-A","message":"ONU down","occurred_at":"2026-12-26T10:00:00Z","read":false,"resolved_at":null}}""")
        app.select(Tab.ALERTS)
        assertTrue("ONU offline · OLT-A" in texts(app))
        app.live!!.receive("""{"type":"notification-resolved","data":{"id":5}}""")
        assertTrue(texts(app).any { it.endsWith("Resolved") })
        tap(app, "Active")
        assertTrue("No alerts" in texts(app))
    }

    @Test fun languageAndTheme() {
        Settings.set(context, "language", "id")
        Settings.set(context, "theme", "dark")
        val app = start(Roles.ADMIN)
        assertTrue(app.ui.colors.dark)
        assertTrue(texts(app).containsAll(listOf("Beranda", "Peringatan", "Router online")))
        app.push(SettingsScreen(app))
        assertTrue(texts(app).containsAll(listOf("Tema", "Gelap", "Bahasa", "Bahasa Indonesia")))
        tap(app, "Gelap")
        assertEquals(listOf("Sama seperti HP", "Terang", "Gelap"), menu())
        assertEquals("12,5 dBm", Format.number(12.5, "dBm"))
        Settings.set(context, "theme", "light")
        assertFalse(start(Roles.ADMIN).ui.colors.dark)
    }

    @Test fun formsCheckAndHideFields() {
        val app = start(Roles.ADMIN)
        val screen = oltForm(app, null)
        app.push(screen)
        assertFalse("SSH username" in texts(app))
        tap(app, "C-Data")
        pick("ZTE C300/C320")
        assertTrue("SSH username" in texts(app))
        assertFalse(screen.form.check())
        assertTrue("Fill this in." in texts(app))
        val pages = listOf(routerForm(app, null), passwordScreen(app), userlessBackup(app), JobsScreen(app, "1", null), DiscoveryScreen(app, "1"), RegisterScreen(app, "1", null), ConfigScreen(app, "1", "10.1", "x"),
            ProfilesScreen(app, "1"), PonScreen(app, "1"), TopologyScreen(app, "1"), MapScreen(app, "1"), AssetsScreen(app, "1"), AssetScreen(app, "1", Asset.ODP, 1), NearestScreen(app, "1", 0.0, 0.0), CsvScreen(app, "1", true), AssignScreen(app, "1", 1, "x"),
            PppoeScreen(app, "r"), IpScreen(app, "r"), ArpScreen(app, "r"), UsersScreen(app), AreasScreen(app), ActivityLogScreen(app), PingScreen(app, "olt", "1", "x", "10.0.0.1"), PingScreen(app, "router", "r", "x", null), LanScreen(app, "1", "10.1"))
        pages.forEach { app.push(it); shadowOf(Looper.getMainLooper()).idle(); assertTrue(it.title, texts(app).isNotEmpty()) }
        app.back(pages.size)
    }
    private fun userlessBackup(app: MainActivity) = BackupScreen(app)

    /** The server must get exactly these commands. */
    @Test fun changesAreShownBeforeTheyAreSent() {
        val app = start(Roles.ADMIN)
        val s = ChangeScreen(app, "1", "Delete ONU", "olt-remove-onu", arrayOf("onuIndex" to "10.1"), typed = "Customer one")
        app.push(s)
        val data = s.javaClass.getDeclaredField("preview").apply { isAccessible = true }.get(s)
        data.javaClass.getDeclaredField("value").apply { isAccessible = true }.set(data, JSONObject("""{"ok":true,"preview":["no onu 1"],"preflight":{"errors":[],"warnings":["Careful"]}}"""))
        s.update()
        assertTrue(texts(app).containsAll(listOf("no onu 1", "Careful", "Type the name to confirm:")))
        val send = page(app).filterIsInstance<TextView>().first { it.text.toString() == "Apply to the OLT" }
        assertFalse(send.isEnabled)
        page(app).filterIsInstance<EditText>().first().setText("Customer one")
        assertTrue(send.isEnabled)
    }

    @Test fun mapPositions() {
        for ((lat, lng) in listOf(-6.2 to 106.8, 0.0 to 0.0, 51.5 to -0.1)) {
            assertEquals(lat, Mercator.lat(Mercator.y(lat)), 1e-9)
            assertEquals(lng, Mercator.lng(Mercator.x(lng)), 1e-9)
        }
        val n = Network(JSONObject("""{"canEdit":true,"areas":[],"odcs":[{"id":3,"name":"C"}],"odps":[{"id":1,"name":"P","odcId":3},{"id":2,"name":"Q"}],"links":[{"onuIndex":"a","odpId":1},{"onuIndex":"b","odpId":1}]}"""),
            JSONObject("""{"link":{"fresh":true},"onus":[{"index":"a","health":"online"},{"index":"b","health":"down"}]}"""))
        val odps = n.all(Asset.ODP)
        assertEquals(listOf("down", "empty"), odps.map { n.state(Asset.ODP, it) })
        assertEquals("C", n.parent(Asset.ODP, odps[0])!!.second.optString("name"))
        assertNull(n.parent(Asset.ODP, odps[1]))
    }

    @Test fun theAlertServiceShowsNewAlertsOnce() {
        SessionStore.save(context, Session("http://127.0.0.1:9", "t", "user", Roles.VIEWER, emptyList()))
        val service = Robolectric.buildService(AlertService::class.java).create().startCommand(0, 1).get()
        val shown = shadowOf(context.getSystemService(android.app.NotificationManager::class.java))
        val live = AlertService::class.java.getDeclaredField("live").apply { isAccessible = true }.get(service) as Live
        fun row(id: Int, resolved: String = "null") = """{"id":$id,"category":"OLT_DISCONNECT","device_name":"OLT-A","message":"gone $id","read":false,"resolved_at":$resolved}"""
        live.receive("""{"type":"notification-list","data":[${row(1)}]}""")            // the first list is history, not news
        assertEquals(1, shown.size())                                                        // only the permanent one
        live.receive("""{"type":"notification-new","data":${row(2)}}""")
        assertEquals(2, shown.size())
        live.receive("""{"type":"notification-list","data":[${row(3)},${row(2)},${row(1)}]}""")   // 3 was missed while offline
        assertEquals(3, shown.size())
        live.receive("""{"type":"notification-resolved","data":{"id":2}}""")
        assertEquals(2, shown.size())
        service.onSessionEnded()
        assertTrue(shown.allNotifications.any { it.extras.getString("android.title") == "Please sign in again" })
    }

    @Test fun theRestoredSessionSkipsSignIn() {
        start(Roles.VIEWER)
        val app = Robolectric.buildActivity(MainActivity::class.java).create().get()
        assertEquals("user", app.session!!.username)
        app.signOut()
        assertNull(Robolectric.buildActivity(MainActivity::class.java).create().get().session)
    }
}
