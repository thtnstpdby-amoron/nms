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
        {"index":"10.1","name":"Customer one","customer":{"id":7,"code":"C-7","name":"Budi"},"status":"online","rxPowerDbm":-21.5,"serial":"ZTEG0001","ponLabel":"1/1","odpName":"ODP-1","lastOnline":"2026-12-26T10:00:00.000Z","pppoeUsername":"one","pppoeRouterId":"r"},
        {"index":"10.2","name":"Customer two","status":"online","rxPowerDbm":-28.4,"mac":"AA:BB","ponLabel":"1/10"},
        {"index":"10.3","name":null,"status":"los","rxPowerDbm":null,"serial":"ZTEG0003","ponLabel":"1/2"}]}}"""
    private val routers = """{"type":"router-list","data":[{"id":"r","name":"R1","ip":"10.1.1.1","status":"connected","stats":{"rx":1500000,"tx":10,"cpu":5,"mem":40}}]}"""

    @Before fun english() = Settings.set(context, "language", "en")

    private fun start(role: String): MainActivity {
        val app = Robolectric.buildActivity(MainActivity::class.java).create().get()
        app.enter(Session("http://127.0.0.1:9", "t", "user", role, listOf("North")))
        if (Roles.hasOltAccess(role)) app.live!!.receive(olts)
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

    @Test fun technicianSeesOnlyClientsJobsAndTheMap() {
        val app = start(Roles.TECHNICIAN)
        fun clean() = texts(app).none { it.contains("Router") || it.contains("OLT") }
        assertTrue(texts(app).toString(), clean())
        assertFalse(page(app).any { it.contentDescription?.startsWith("Alerts") == true })
        for (tab in listOf(Tab.JOBS, Tab.CLIENTS, Tab.MORE)) { app.select(tab); assertTrue(texts(app).toString(), clean()) }
        assertTrue(texts(app).containsAll(listOf("Technician", "North")))
        assertFalse(texts(app).any { it in listOf("Administration", "Activity log", "Users", "Backup & Restore", "Topology", "Service plans") })
    }

    @Test fun leadTechnicianLooksAtDevicesAndAsksForJobs() {
        val app = start(Roles.LEAD_TECHNICIAN)
        app.push(OltScreen(app, "1", "OLT-A"))
        assertTrue(texts(app).containsAll(listOf("ONU", "FTTH map", "Topology")))
        assertFalse(texts(app).any { it in listOf("PON ports", "Register ONU", "Profiles & VLAN") })
        tap(app, "Actions")
        assertEquals(listOf("Ping"), menu())
        app.live!!.receive(detail)
        app.push(OnuScreen(app, "1", "10.1", "Customer one"))
        assertFalse("Speed now" in texts(app))
        tap(app, "Actions")
        assertEquals(listOf("Open the web page", "Request a job", "Choose the ODP"), menu())
        app.back(2)
        app.select(Tab.OLTS)
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("Connected", "Not connected", "1")))
    }

    private val network get() = Network(JSONObject("""{"canEdit":true,"canEditCustomers":true,"olts":[{"id":"1","name":"OLT-A"},{"id":"2","name":"OLT-B"}],"areas":[{"id":1,"oltId":"1","name":"North"}],"otbs":[{"id":4,"oltId":"1","name":"OTB-1"}],
        "odcs":[{"id":3,"oltId":"1","name":"ODC-1","otbId":4}],"odps":[{"id":1,"oltId":"1","name":"ODP-1","areaId":1,"areaName":"North","odcId":3,"latitude":-6.2,"longitude":106.8,"splitterPorts":8,"usedPorts":2},{"id":2,"oltId":"2","name":"ODP-2","areaName":"South"}],
        "links":[{"oltId":"1","onuIndex":"a","odpId":1},{"oltId":"1","onuIndex":"b","odpId":1},{"oltId":"2","onuIndex":"a","odpId":2}],"customers":[{"id":7,"oltId":"1","name":"Budi","onuIndex":"b","odpId":1,"latitude":-6.2001,"longitude":106.8}]}"""), JSONObject("""{"olts":[{"oltId":"1","link":{"fresh":true},"onus":[{"index":"a","health":"online"},{"index":"b","health":"down"}]},{"oltId":"2","link":{"fresh":false},"onus":[]}]}"""))

    @Test fun theMapShowsAllOltsWithADrawer() {
        val app = start(Roles.LEAD_TECHNICIAN)
        app.select(Tab.MAP)
        app.top!!.give("network", network)
        val t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("All OLTs", "Only problems", "Network", "1 Client · 2 ODP · 1 ODC · 1 OTB", "ODP-1", "ODP-2", "Topology of all OLTs", "Not reported lately, states unknown: OLT-B")))
        tap(app, "Only problems")
        assertFalse("ODP-2" in texts(app))
        tap(app, "ODP-1")
        shadowOf(Looper.getMainLooper()).idle()
        val d = texts(app)
        assertTrue(d.toString(), d.containsAll(listOf("Comes from", "ODC-1", "Connected here", "Budi", "2 of 8 ports used", "Go there", "Move")))
        tap(app, "Close")
        assertTrue("Network" in texts(app))
        tap(app, "Topology")
        app.top!!.give("all", network)
        assertTrue(texts(app).toString(), "ODP-1" in texts(app))
        tap(app, "By cable (OTB, ODC, ODP)")
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("OTB-1 › ODC-1", "ODP-1", "ODP-2")))
    }

    /** After a map file was imported: boxes without an OLT or of two OLTs, points and cables. */
    private val imported get() = """{"canEdit":true,"canEditCustomers":true,"olts":[{"id":"1","name":"OLT-A"},{"id":"2","name":"OLT-B"}],"areas":[{"id":1,"oltId":null,"name":"Golokan"}],
        "otbs":[{"id":4,"oltIds":[],"oltId":null,"otbType":"odpd","code":"D1","name":"ODPD-1"}],"odcs":[{"id":3,"oltIds":["1","2"],"oltId":"1","name":"ODC-1","otbId":4}],
        "odps":[{"id":1,"oltIds":["1","2"],"oltId":"1","name":"ODP-1","areaId":1,"areaName":"Golokan","odcId":3,"latitude":-7.0,"longitude":112.5,"splitterPorts":4,"usedPorts":2},{"id":2,"oltIds":[],"oltId":null,"name":"ODP-2","areaId":1,"areaName":"Golokan","splitterPorts":4,"usedPorts":0},{"id":5,"oltIds":["2"],"oltId":"2","name":"ODP-5","areaId":1,"areaName":"Golokan"}],
        "links":[{"oltId":"1","onuIndex":"a","odpId":1},{"oltId":"2","onuIndex":"a","odpId":1}],"customers":[],
        "points":[{"id":1,"kind":"pole","name":"T-1","areaId":null,"latitude":-7.0,"longitude":112.5},{"id":2,"kind":"closure","name":"JC-1","areaId":1,"areaName":"Golokan","latitude":-7.001,"longitude":112.5}],
        "cables":[{"id":9,"name":"FO 24","cableType":"ADSS","coreCount":24,"path":[[-7.0,112.5],[-7.001,112.5]],"lengthM":1250,"fromKind":"odp","fromId":1,"toKind":"point","toId":2}]}"""
    private val importedLive = """{"olts":[{"oltId":"1","link":{"fresh":true},"onus":[{"index":"a","health":"online"}]},{"oltId":"2","link":{"fresh":true},"onus":[{"index":"a","health":"down"}]}]}"""

    @Test fun boxesWorkWithoutAnOltAndWithSeveral() {
        val all = Network(JSONObject(imported), JSONObject(importedLive))
        val odp = all.find(Asset.ODP, 1)!!
        assertEquals("the ONU of the second OLT counts", "down", all.state(Asset.ODP, odp))
        assertEquals("OLT-A, OLT-B", all.oltNames(odp))
        assertNull(all.oltNames(all.find(Asset.ODP, 2)!!))
        assertEquals("ODPD", Asset.OTB.labelOf(all.find(Asset.OTB, 4)!!))
        assertEquals(listOf<Long>(1, 2), Network(JSONObject(imported), JSONObject(importedLive), "1").all(Asset.ODP).map { it.optLong("id") })
        assertEquals("ODP-1", all.end(all.cables[0], "from"))

        val app = start(Roles.LEAD_TECHNICIAN)
        app.select(Tab.MAP)
        app.top!!.give("network", all)
        val map = page0(app).filterIsInstance<MapView>().first()
        assertEquals(1, map.paths.size)
        assertEquals("poles only close by", 16.0, map.markers.first { it.key == "POINT/1" }.minZoom, 0.0)
        assertTrue(texts(app).toString(), texts(app).contains("2 Closures and poles · 0 Clients · 3 ODP · 1 ODC · 1 OTB"))
        map.onPath("9")
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("FO 24", "24", "ODP-1", "JC-1")))
        map.onTap(map.markers.first { it.key == "POINT/2" })
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("JC-1", "Closure")))
        map.measure(View.MeasureSpec.makeMeasureSpec(400, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(600, View.MeasureSpec.EXACTLY))
        map.layout(0, 0, 400, 600)
        map.draw(android.graphics.Canvas(android.graphics.Bitmap.createBitmap(400, 600, android.graphics.Bitmap.Config.ARGB_8888)))
        app.push(TopologyScreen(app, "1"))
        app.top!!.give("all", all)
        assertTrue(texts(app).toString(), "ODP-1" in texts(app) && "ODP-2" !in texts(app) && "ODP-5" !in texts(app))
        tap(app, "Also without an OLT")
        assertTrue(texts(app).toString(), "ODP-2" in texts(app) && "ODP-5" !in texts(app))
        tap(app, "All OLTs")
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("ODP-1", "ODP-2", "ODP-5")))
    }

    @Test fun theDrawerOpensInSteps() {
        val app = start(Roles.TECHNICIAN)
        val sheet = Sheet(app.ui)
        sheet.show(app.ui.text("head", 14f), app.ui.text("body", 14f))
        sheet.measure(View.MeasureSpec.makeMeasureSpec(400, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(1000, View.MeasureSpec.EXACTLY))
        sheet.layout(0, 0, 400, 1000)
        assertTrue("only the head shows", sheet.translationY > 800f && sheet.translationY < 1000f)
        sheet.go(Sheet.At.HALF)
        assertEquals(480, sheet.covers)
        val grip = everything(sheet).first { it.contentDescription == "Open the panel" }
        grip.performClick()
        assertEquals(Sheet.At.HIGH, sheet.at)
        grip.performClick()
        assertEquals(Sheet.At.LOW, sheet.at)
    }

    @Test fun aPinChoosesThePlace() {
        assertEquals(-6.2 to 106.8, placeOf(" -6.2, 106.8 "))
        assertNull(placeOf("hello"))
        assertNull(placeOf("95, 10"))
        val app = start(Roles.LEAD_TECHNICIAN)
        var got: Pair<Double, Double>? = null
        app.push(PickPlaceScreen(app, -6.25 to 106.75) { a, b -> got = a to b })
        app.top!!.update()
        tap(app, "Use this place")
        assertEquals(-6.25, got!!.first, 1e-5)
        assertEquals(106.75, got!!.second, 1e-5)
        page(app).filterIsInstance<EditText>().first().setText("-7.1, 110.4")
        tap(app, "Use this place")
        assertEquals(-7.1, got!!.first, 1e-5)
        assertEquals(110.4, got!!.second, 1e-5)
        app.push(FormScreen(app, "x", listOf(Field("place", "Place", Kind.PLACE))) { })
        assertTrue(texts(app).toString(), "Choose on the map…" in texts(app))
    }

    private val odps = org.json.JSONArray("""[{"id":1,"name":"ODP-1","area":"North","splitterPorts":8,"usedPorts":3,"takenPorts":[1,2,3],"latitude":-6.2,"longitude":106.8},
        {"id":2,"name":"ODP-2","area":"North","splitterPorts":4,"usedPorts":4,"takenPorts":[1,2,3,4],"latitude":-6.21,"longitude":106.8},{"id":3,"name":"ODP-3","area":"South","splitterPorts":8,"usedPorts":0,"takenPorts":[],"latitude":-6.3,"longitude":106.8}]""").map { it }

    @Test fun theOdpOfAClientIsChosenOnTheMap() {
        val app = start(Roles.LEAD_TECHNICIAN)
        var got: Pair<Long, Int?>? = null
        app.push(PickOdpScreen(app, JSONObject("""{"id":7,"name":"Budi","latitude":-6.2009,"longitude":106.8}""")) { o, p -> got = o to p })
        app.top!!.give("odps", odps)
        val t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("ODP-1", "ODP-3", "5 free")) && t.any { it == "North · 100 m" } && "ODP-2" !in t)
        val map = page0(app).filterIsInstance<MapView>().first()
        assertEquals(4, map.markers.size)
        assertEquals("starts at the client", -6.2009, map.centerLat, 1e-4)
        map.onTap(map.markers.first { it.key == "ODP/2" })
        assertNull("a full ODP cannot be chosen", map.selected)
        map.onTap(map.markers.first { it.key == "ODP/1" })
        assertEquals("ODP/1", map.selected)
        tap(app, "Port (optional)")
        assertEquals(listOf("None", "Port 4", "Port 5", "Port 6", "Port 7", "Port 8"), menu())
        pick("Port 5")
        tap(app, "Save")
        assertEquals(1L to 5, got)

        // The own place in a full ODP stays possible.
        app.push(PickOdpScreen(app, JSONObject("""{"id":8,"name":"Siti","odpId":2,"odpPort":4}""")) { o, p -> got = o to p })
        app.top!!.give("odps", odps)
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("ODP-2", "Port 4")))
        tap(app, "Save")
        assertEquals(2L to 4, got)
    }

    @Test fun clientsArePutOnAnOdp() {
        val app = start(Roles.LEAD_TECHNICIAN)
        app.push(AssignScreen(app, 1, "ODP-1", 1))
        val list = clients(edit = true, bill = false)
        list.getJSONArray("customers").getJSONObject(0).put("odpId", 1)
        list.getJSONArray("customers").getJSONObject(1).put("odpId", 2)
        app.top!!.give("data", list)
        assertTrue(texts(app).toString(), texts(app).any { it.startsWith("2 devices have no client yet") })
        tap(app, "All")
        assertTrue(texts(app).toString(), "Siti" in texts(app) && "Budi" !in texts(app))
        tap(app, "Siti")
        assertTrue(texts(app).toString(), "Connect 1 clients" in texts(app))

        app.push(AssetScreen(app, Asset.ODP, 1))
        val loaded = Class.forName("id.nms.mobile.AssetScreen\$Loaded").declaredConstructors.first { it.parameterCount == 5 }.apply { isAccessible = true }
        app.top!!.give("data", loaded.newInstance(network, network.find(Asset.ODP, 1), null, null, null))
        val t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("Clients", "Change…", "Budi")) && "Assign ONUs" !in t)
        assertTrue(t.toString(), t.containsAll(listOf("Gets its signal from", "ODC-1", "Port not written down", "Cable not written down")))
        page0(app).filterIsInstance<TextView>().last { it.text.toString() == "Change…" }.performClick()
        assertEquals(listOf("Existing clients", "New client", "Take a client off"), menu())
    }

    private val core = """{"id":31,"number":3,"tube":null,"color":"green","notes":null,"from":{"kind":"odc","id":3,"name":"ODC-1","port":2},"to":{"kind":"odp","id":2,"name":"ODP-2"},"free":false}"""
    private val freeCore = """{"id":32,"number":4,"tube":null,"color":"brown","notes":null,"from":null,"to":null,"free":true}"""

    @Test fun aCableShowsItsCores() {
        val app = start(Roles.TECHNICIAN)
        app.push(CableScreen(app, 9, "FO 24"))
        val answer = """{"cable":{"id":9,"name":"FO 24","coreCount":24,"lengthM":1250,"path":[[-6.2,106.8],[-6.3,106.8]],"fromKind":"odc","fromId":3,"toKind":"odp","toId":2},"cores":[$core,$freeCore]MORE}"""
        app.top!!.give("data", JSONObject(answer.replace("MORE", "")))
        val t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("Core 3 · Green", "ODC-1 · Port 2  →  ODP-2", "In use", "Core 4 · Brown", "–  →  –", "1.25 km")))
        assertFalse("only looks", page(app).any { it.contentDescription == "Actions" })
        app.top!!.give("data", JSONObject(answer.replace("MORE", ""","boxes":[],"joints":[]""")))
        tap(app, "Actions")
        assertEquals(listOf("Edit", "Choose another way", "Delete"), menu())
        tap(app, "Core 4 · Brown")
        assertTrue(texts(app).toString(), texts(app).any { it.startsWith("Number") } && "Brown" in texts(app))
    }

    @Test fun theWayOfACableIsConfirmed() {
        val app = start(Roles.TECHNICIAN)
        var sent: org.json.JSONArray? = null
        app.push(RouteScreen(app, "x", { JSONObject() }, { it.also { p -> sent = p } }))
        // The second way is a straight line without poles, longer than a span.
        app.top!!.give("data", JSONObject("""{"from":{"kind":"odp","id":1,"name":"ODP-1","at":[-6.2,106.8]},"to":{"kind":"customer","id":7,"name":"Budi","at":[-6.202,106.8]},"span":120,"current":null,"cables":[],"poles":[{"id":5,"at":[-6.201,106.8001]}],
            "routes":[{"path":[[-6.2,106.8],[-6.201,106.8001,5],[-6.202,106.8]]},{"path":[[-6.2,106.8],[-6.202,106.8]]}]}"""))
        val t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("Choose the way the cable goes.", "Way 1 · 222 m", "222 m · 1 poles", "Way 2 · 221 m")) && t.none { "red part" in it })
        val map = page0(app).filterIsInstance<MapView>().first()
        assertEquals(1, map.dots.size)
        assertEquals(listOf("from", "to"), map.markers.map { it.key })
        tap(app, "Way 2 · 221 m")
        assertTrue(texts(app).toString(), texts(app).any { it.startsWith("The red part has no pole on the map: 1 places") })
        tap(app, "Way 1 · 222 m")
        tap(app, "Use this way")
        for (i in 1..50) { if (sent != null) break; Thread.sleep(20); shadowOf(Looper.getMainLooper()).idle() }
        assertEquals("the pole stays known", 5, sent!!.getJSONArray(1).getInt(2))
        assertEquals(0.0, awayFrom(-6.201 to 106.8, -6.2 to 106.8, -6.202 to 106.8), .01)
        assertEquals(111.3, awayFrom(0.001 to 0.0, 0.0 to -1.0, 0.0 to 1.0), .5)
    }

    @Test fun theSourceOfAnOdpIsChosen() {
        val app = start(Roles.LEAD_TECHNICIAN)
        app.push(FeedScreen(app, network.find(Asset.ODP, 1)!!))
        val s = app.top!!
        val started = Class.forName("id.nms.mobile.FeedScreen\$Start").declaredConstructors.first().apply { isAccessible = true }
        fun set(name: String, v: Any?) = FeedScreen::class.java.getDeclaredField(name).apply { isAccessible = true }.set(s, v)
        fun get(name: String) = FeedScreen::class.java.getDeclaredField(name).apply { isAccessible = true }.get(s)
        s.give("start", started.newInstance(network, JSONObject("""{"odcId":3,"parentOdpId":null,"port":2,"core":null}""")))
        set("problem", null)
        set("options", JSONObject("""{"ports":{"size":4,"taken":[{"port":1,"name":"x","odpId":2},{"port":2,"name":"ODP-1","odpId":1}]},"current":null,"hasLocation":true,"cables":[{"id":9,"name":"FO 24","coreCount":24,"distanceM":3,"reaches":true,"cores":[$core,$freeCore]}]}"""))
        s.update()
        var t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("ODC-1", "Port 2", "3 of 4 free", "FO 24", "24 cores, 1 free · 3 m from this ODP · passes the source too", "New drop core (one core)")) && "Colour of the core this ODP uses" !in t)
        assertTrue("its ODC has no place", "Set the place of both boxes first." in t)
        tap(app, "Port 2")
        assertEquals(listOf("Not known", "Port 2", "Port 3", "Port 4"), menu())
        tap(app, "ODC-1")
        assertEquals("not itself", listOf("Not written down", "ODC-1", "ODP-2"), menu())
        tap(app, "FO 24")
        t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("Colour of the core this ODP uses", "Green", "3 · In use", "Brown", "4")))
        tap(app, "3 · In use")
        assertNull("a used core cannot be taken", get("coreId"))
        tap(app, "Brown")
        assertEquals(32L, get("coreId"))
    }

    @Test fun theHouseIsOnTopOfTheClient() {
        val app = start(Roles.TECHNICIAN)
        app.push(ClientScreen(app, 7, "Budi"))
        fun give(can: Boolean, photos: String, more: String = "") = app.top!!.give("data", JSONObject().put("customer", JSONObject(budi.dropLast(1) + ""","photos":$photos,"can":{"place":$can,"route":$can,"photos":$can}$more}""")).put("canEdit", false).put("canBill", false))
        give(false, "[]")
        assertFalse("nothing to show", "House" in texts(app))
        give(true, "[]")
        val t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("House", "Camera", "Gallery", "Assign to ODP")) && t.indexOf("House") < t.indexOf("Call"))
        assertFalse("no place yet", "Draw the drop core" in t)
        give(true, """[{"id":1,"uploader":"user"},{"id":2,"uploader":"joko"},{"id":3,"uploader":"joko"}]""", ""","odpId":1,"latitude":-6.2,"longitude":106.8,"dropCore":null,"way":{"odpLatitude":-6.2,"odpLongitude":106.81}""")
        assertTrue(texts(app).toString(), "Camera" !in texts(app) && "Draw the drop core" in texts(app) && "Not drawn yet" in texts(app))
        assertEquals(3, page(app).count { it.contentDescription?.startsWith("Photo from") == true })
    }

    @Test fun theServerIsUpdatedFromTheApp() {
        val app = start(Roles.SUPER_ADMIN)
        app.push(ServerScreen(app))
        fun server(more: String) = app.top!!.give("server", JSONObject("""{"version":"v2.3.3",$more}"""))
        server(""""enabled":false,"busy":false,"run":null""")
        app.top!!.give("releases", org.json.JSONArray("""[{"tag":"v2.4.0","publishedAt":"2026-12-31T00:00:00Z","notes":"\nMap"}]""").map { it })
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("v2.3.3", "v2.4.0")) && texts(app).any { "nms web-update on" in it } && "Update" !in texts(app))
        server(""""enabled":true,"busy":false,"run":null""")
        assertTrue("Update" in texts(app))
        server(""""enabled":true,"busy":true,"run":{"state":"running","tag":"v2.4.0","step":"Downloading v2.4.0"}""")
        assertTrue(texts(app).toString(), "Downloading…" in texts(app) && "v2.4.0" !in texts(app))
        server(""""enabled":true,"busy":false,"log":"a line","run":{"state":"rolled_back","tag":"v2.4.0","message":"It did not start."}""")
        assertTrue(texts(app).toString(), "The update failed. The old version runs again." in texts(app))
        tap(app, "Last lines of the update")
        assertTrue("a line" in texts(app))
    }

    /** Puts an answer of the server into a page. */
    private fun Screen.give(name: String, value: Any) {
        val data = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)
        data.javaClass.getDeclaredField("value").apply { isAccessible = true }.set(data, value)
        update()
    }

    private fun job(more: String = "") = JSONObject("""{"id":1,"title":"Fix fibre","description":"Look at the splice","status":"assigned","priority":"urgent","dueOn":"2020-01-01","creator":"boss","customer":"Budi","customerId":7,"members":[{"id":2,"username":"user"},{"id":3,"username":"joko"}],"delay":null,"canWork":true,"canManage":false$more}""")
    private val budi = """{"id":7,"name":"Budi","code":"C-7","phone":"0812345678","address":"Jl. Mawar 1","area":"North","odp":"ODP-1","odpPort":"3","dueOn":"2020-01-31","serviceStatus":"active","plan":{"id":1,"name":"Home 20","price":200000,"currency":"IDR","downloadMbps":20,"uploadMbps":null},"device":{"state":"los","rxPowerDbm":null,"serial":"ZTEG7"}}"""
    private val siti = """{"id":8,"name":"Siti","code":"C-8","area":"South","odp":"Mawar","serviceStatus":"active","plan":null,"device":{"state":"online","rxPowerDbm":-20.1}}"""
    private fun clients(edit: Boolean, bill: Boolean) = JSONObject("""{"customers":[$budi,$siti],"canEdit":$edit,"canBill":$bill,"devicesWithoutClient":2,"currency":"IDR"}""")

    @Test fun technicianHomeShowsOwnJobsFirst() {
        val app = start(Roles.TECHNICIAN)
        app.top!!.give("clients", clients(false, false))
        app.top!!.give("jobs", listOf(job()))
        val t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("My jobs", "Beta", "Fix fibre", "Clients with a problem", "C-7 · ODP-1:3 · Jl. Mawar 1")))
        assertTrue(t.indexOf("Fix fibre") < t.indexOf("Clients"))
        assertTrue(t.toString(), t.any { it.startsWith("Budi · user, joko · Urgent · Late: ") })
        tap(app, "Fix fibre")
        app.top!!.give("data", JSONObject().put("job", job()).put("client", JSONObject(budi)).put("files", org.json.JSONArray()))
        val d = texts(app)
        assertTrue(d.toString(), d.containsAll(listOf("Look at the splice", "Start", "Finish", "Another day", "Camera", "Gallery", "Call", "WhatsApp", "Jl. Mawar 1", "0812345678", "user, joko")))
        assertFalse(page(app).any { it.contentDescription == "Actions" })
        tap(app, "Another day")
        assertTrue(texts(app).toString(), texts(app).any { it.startsWith("New day") })
        app.back()
        tap(app, "Finish")
        assertTrue(texts(app).any { it.startsWith("Report: what was wrong") })
    }

    @Test fun theTeamRegistersTheOnuOfAnInstallation() {
        val app = start(Roles.TECHNICIAN)
        app.push(JobScreen(app, 1, "Fix fibre"))
        fun give(i: String, j: JSONObject = job()) = app.top!!.give("data", JSONObject().put("job", j.put("type", "installation")).put("client", JSONObject(budi)).put("installation", JSONObject(i)).put("files", org.json.JSONArray()))
        give("""{"automatic":false,"hasDevice":false,"missing":["plan","pppoe"]}""")
        assertTrue(texts(app).toString(), texts(app).any { it.contains("no service plan") } && "Register ONU" !in texts(app) && "Set the client's place" in texts(app))
        give("""{"automatic":true,"hasDevice":false,"missing":[]}""")
        assertTrue(texts(app).toString(), texts(app).any { it.contains("by itself") } && "Register ONU" !in texts(app))
        give("""{"automatic":false,"hasDevice":false,"missing":[]}""", job().put("canWork", false).put("canManage", true))
        assertFalse("only the team", "Register ONU" in texts(app) || "Set the client's place" in texts(app))
        give("""{"automatic":false,"hasDevice":false,"missing":[]}""")
        tap(app, "Finish")
        assertTrue(texts(app).any { it.startsWith("Report: what was done") })
        app.back()
        tap(app, "Register ONU")
        app.top!!.give("found", listOf(JSONObject("""{"serial":"ZTEGC1","vendor":"ZTE","likely":true}"""), JSONObject("""{"serial":"HWTC2","vendor":"Huawei","likely":false}""")))
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("ZTEGC1", "ZTE · On the line of this ODP", "HWTC2", "Huawei", "Search again")))
        app.back()
        give("""{"automatic":false,"hasDevice":true,"missing":[]}""", job().put("onu", JSONObject("""{"serial":"ZTEGC1","by":"user"}""")))
        assertTrue(texts(app).toString(), texts(app).any { it.startsWith("ONU ZTEGC1 was registered by user.") } && "Register ONU" !in texts(app))
    }

    @Test fun theClientPageShowsWhatWasDone() {
        val app = start(Roles.ADMIN)
        app.push(ClientScreen(app, 7, "Budi"))
        app.top!!.give("data", JSONObject().put("customer", JSONObject(budi)).put("canEdit", true).put("canBill", true))
        fun w(id: Int, type: String, title: String) = JSONObject("""{"id":$id,"type":"$type","title":"$title","description":null,"report":"Report $id","team":["joko"],"files":[],"onu":null,"finishedAt":"2026-12-30T10:00:00.000Z"}""")
        app.top!!.give("work", listOf(w(1, "installation", "New line"), w(2, "repair", "Bad plug")))
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("Work history", "New line", "Report 1", "Bad plug", "Report 2")) && texts(app).any { it.startsWith("New installation · ") && it.endsWith("joko") })
    }

    @Test fun onlySuperAdminSeesRegistrationProfiles() {
        for (role in listOf(Roles.SUPER_ADMIN, Roles.ADMIN)) {
            val app = start(role)
            app.push(PlansScreen(app))
            app.top!!.give("plans", JSONObject("""{"currency":"IDR","plans":[{"id":1,"name":"Home 20","price":1,"active":true,"clientCount":0}]}"""))
            app.top!!.give("profiles", listOf(JSONObject("""{"id":4,"name":"Way A","tcontProfile":"UP","downProfile":"DOWN","vlan":255}""")))
            val sa = role == Roles.SUPER_ADMIN
            assertEquals(sa, "Registration profiles" in texts(app))
            assertEquals(sa, "UP · DOWN · VLAN 255" in texts(app))
            tap(app, "Home 20")
            assertEquals(sa, texts(app).any { it.startsWith("Registration profile (ZTE OLT)") })
        }
    }

    @Test fun superAdminAnswersRequestsAndDelays() {
        val app = start(Roles.SUPER_ADMIN)
        app.push(JobScreen(app, 1, "Fix fibre"))
        fun give(j: JSONObject) = app.top!!.give("data", JSONObject().put("job", j).put("client", JSONObject(budi)).put("files", org.json.JSONArray()))
        give(job().put("canWork", false).put("canManage", true).put("delay", JSONObject("""{"to":"2030-01-02","reason":"Rain","by":"user"}""")))
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("Refuse", "Accept")) && texts(app).any { it.contains("Rain") })
        assertFalse("Camera" in texts(app))
        give(job().put("canWork", false).put("canManage", true).put("status", "requested"))
        assertTrue("Approve…" in texts(app))
        tap(app, "Approve…")
        assertTrue(texts(app).toString(), listOf("Approve the request", "Who does it (one or more)", "Client: Budi").all { x -> texts(app).any { it.startsWith(x) } })
    }

    @Test fun leadHomeShowsProblems() {
        val app = start(Roles.LEAD_TECHNICIAN)
        app.top!!.give("problems", JSONObject("""{"olts":[{"id":"2","name":"OLT-B","reason":"x"}],"counts":{"los":1,"weak":1,"offline":0,"power":0},"onus":[
            {"kind":"los","oltId":"1","oltName":"OLT-A","index":"10.3","name":"ZTEG0003","pon":"1/2","rxPowerDbm":null,"since":null,"odp":"ODP-7","customer":"Budi","customerId":7},
            {"kind":"weak","oltId":"1","oltName":"OLT-A","index":"10.2","name":"Customer two","pon":"1/10","rxPowerDbm":-28.4,"since":null,"odp":null}]}"""))
        val t = texts(app)
        assertTrue(t.toString(), t.containsAll(listOf("+ Request a job", "Problems now", "Budi", "ODP-7 · OLT-A · PON 1/2", "OLT-A · PON 1/10 · no client", "-28.4 dBm", "OLT-B does not answer. Its ONUs are not known.")))
        assertFalse("Client devices (ONU)" in t)
        assertTrue("Client devices (ONU)" in texts(start(Roles.SUPER_ADMIN)))
    }

    @Test fun clientsAreGroupedAndEditedByTheRole() {
        for (role in listOf(Roles.TECHNICIAN, Roles.ADMIN)) {
            val app = start(role)
            val admin = role == Roles.ADMIN
            app.select(Tab.CLIENTS)
            app.top!!.give("data", clients(admin, admin))
            val t = texts(app)
            assertTrue(t.toString(), t.containsAll(listOf("Budi", "Siti", "Groups: Area")) && t.any { it.equals("North · 1", true) })
            assertEquals(admin, page(app).any { it.contentDescription == "Add client" })
            assertEquals(admin, page(app).any { it.contentDescription == "Change several clients" })
            assertEquals(admin, "2 devices have no client: add them" in t)
            tap(app, "Groups: Area")
            assertEquals(listOf("Area", "ODP", "Plan", "Device state", "Service", "No groups"), menu())
            pick("ODP")
            assertTrue(texts(app).toString(), texts(app).any { it.equals("ODP-1 · 1", true) } && texts(app).any { it.equals("ODP Mawar · 1", true) })
            page(app).filterIsInstance<EditText>().first().setText("mawar 1")
            assertFalse("Siti" in texts(app))
            tap(app, "Budi")
            app.top!!.give("data", JSONObject("""{"customer":$budi,"canEdit":$admin,"canBill":$admin}"""))
            assertTrue(texts(app).toString(), texts(app).containsAll(listOf("Home 20", "20 / – Mbps", "RX power", "ZTEG7", "No light (LOS)")))
            assertEquals(admin, "Change…" in texts(app))
            tap(app, "Actions")
            assertEquals(if (admin) listOf("Edit", "Assign to ODP", "Delete") else listOf("Refresh"), menu())
        }
    }

    @Test fun manyClientsAreChangedAtOnce() {
        val app = start(Roles.ADMIN)
        assertTrue(texts(app).none { it.contains("OLT") || it.contains("Router") })
        app.top!!.give("clients", clients(true, true))
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("Total per month", "Overdue", "Without a plan")))
        app.select(Tab.CLIENTS)
        app.top!!.give("data", clients(true, true))
        tap(app, "Change several clients")
        tap(app, "Choose all shown")
        assertTrue("Change 2 clients…" in texts(app))
        tap(app, "Siti")
        tap(app, "Change 1 clients…")
        assertEquals(listOf("Paid", "Next payment…", "Plan…", "Service status…"), menu())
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

    @Test fun superAdminCanConnectAndManage() {
        val app = start(Roles.SUPER_ADMIN)
        app.select(Tab.MORE)
        assertTrue(texts(app).containsAll(listOf("Activity log", "Users", "POP areas", "Backup & Restore")))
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
        val app = start(Roles.VIEWER)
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
        val app = start(Roles.LEAD_TECHNICIAN)
        app.live!!.receive("""{"type":"notification-new","data":{"id":5,"category":"ONU_WEAK_SIGNAL","device_type":"olt","device_id":"1:10.2","customer_id":7,"device_name":"Budi","message":"Weak: -28 dBm","occurred_at":"2026-12-26T10:00:00Z","read":false,"resolved_at":null}}""")
        val bell = page(app).first { it.contentDescription?.startsWith("Alerts") == true }
        assertTrue("the unread alert is counted", "1" in texts(app))
        bell.performClick()
        val weak = """{"id":5,"category":"ONU_WEAK_SIGNAL","device_type":"olt","device_id":"1:10.2","customer_id":7,"device_name":"Budi","message":"Weak: -28 dBm","occurred_at":"2026-12-26T10:00:00Z","read":false,"resolved_at":null}"""
        app.top!!.give("data", JSONObject("""{"alerts":[$weak],"more":false,"counts":{"ONU_WEAK_SIGNAL":1},"areas":["North"]}"""))
        assertTrue(texts(app).toString(), "Weak signal · Budi" in texts(app))
        tap(app, "Weak signal · Budi")
        assertTrue("the client of the alert opens", app.top is ClientScreen)
        app.replace(AlertScreen(app, app.live!!.alerts[0]))
        tap(app, "Request a job")
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("Send the request", "Deadline")))
        assertFalse("Who does it (one or more)" in texts(app))
        app.back(2)
        app.live!!.receive("""{"type":"notification-resolved","data":{"id":5}}""")
        assertTrue(app.live!!.alerts.single().resolved)
        app.top!!.give("data", JSONObject("""{"alerts":[],"more":false,"counts":{},"areas":[]}"""))
        assertTrue(texts(app).toString(), "No alerts" in texts(app))
        assertFalse(page(start(Roles.VIEWER)).any { it.contentDescription?.startsWith("Alerts") == true })
    }

    @Test fun languageAndTheme() {
        Settings.set(context, "language", "id")
        Settings.set(context, "theme", "dark")
        val app = start(Roles.SUPER_ADMIN)
        assertTrue(app.ui.colors.dark)
        assertTrue(texts(app).containsAll(listOf("Beranda", "Peta", "Router online")))
        app.push(SettingsScreen(app))
        assertTrue(texts(app).containsAll(listOf("Tema", "Gelap", "Bahasa", "Bahasa Indonesia")))
        tap(app, "Gelap")
        assertEquals(listOf("Sama seperti HP", "Terang", "Gelap"), menu())
        assertEquals("12,5 dBm", Format.number(12.5, "dBm"))
        Settings.set(context, "theme", "light")
        assertFalse(start(Roles.ADMIN).ui.colors.dark)
    }

    @Test fun formsCheckAndHideFields() {
        val app = start(Roles.SUPER_ADMIN)
        val screen = oltForm(app, null)
        app.push(screen)
        assertFalse("SSH username" in texts(app))
        tap(app, "C-Data")
        pick("ZTE C300/C320")
        assertTrue("SSH username" in texts(app))
        assertFalse(screen.form.check())
        assertTrue("Fill this in." in texts(app))
        val pages = listOf(routerForm(app, null), passwordScreen(app), userlessBackup(app), JobsScreen(app, "1", null), DiscoveryScreen(app, "1"), RegisterScreen(app, "1", null), ConfigScreen(app, "1", "10.1", "x"),
            ProfilesScreen(app, "1"), PonScreen(app, "1"), TopologyScreen(app, null), TopologyScreen(app, "1"), MapScreen(app, null), MapScreen(app, "1"), AssetsScreen(app, "1"), AssetScreen(app, Asset.ODP, 1), NearestScreen(app, listOf("1"), 0.0, 0.0), CsvScreen(app, "1", true), AssignScreen(app, 1, "x", null), PickOdpScreen(app, JSONObject()) { _, _ -> }, ServerScreen(app), TextScreen(app, "x", "y"),
            PppoeScreen(app, "r"), IpScreen(app, "r"), ArpScreen(app, "r"), UsersScreen(app), AreasScreen(app), ActivityLogScreen(app), PingScreen(app, "olt", "1", "x", "10.0.0.1"), PingScreen(app, "router", "r", "x", null), LanScreen(app, "1", "10.1"),
            PlansScreen(app), ProblemsScreen(app, null), WorkJobsScreen(app), JobScreen(app, 1, "x"), ClientsScreen(app), ClientScreen(app, 7, "x"), AlertsScreen(app), PickPlaceScreen(app, null) { _, _ -> })
        jobForm(app)
        assertTrue("Choose the client" in texts(app))
        app.back()
        pages.forEach { app.push(it); shadowOf(Looper.getMainLooper()).idle(); assertTrue(it.title, texts(app).isNotEmpty()) }
        app.back(pages.size)
    }
    private fun userlessBackup(app: MainActivity) = BackupScreen(app)

    /** The server must get exactly these commands. */
    @Test fun changesAreShownBeforeTheyAreSent() {
        val app = start(Roles.SUPER_ADMIN)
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
        val n = network
        val odps = n.all(Asset.ODP)
        assertEquals(listOf("down", "unknown"), odps.map { n.state(Asset.ODP, it) })
        assertEquals("ODC-1", n.parent(Asset.ODP, odps[0])!!.second.optString("name"))
        assertNull(n.parent(Asset.ODP, odps[1]))
        assertEquals(1, Network(JSONObject("""{"canEdit":true,"canEditCustomers":true,"olts":[{"id":"1","name":"OLT-A"},{"id":"2","name":"OLT-B"}],"areas":[{"id":1,"oltId":"1","name":"North"}],"otbs":[{"id":4,"oltId":"1","name":"OTB-1"}],
        "odcs":[{"id":3,"oltId":"1","name":"ODC-1","otbId":4}],"odps":[{"id":1,"oltId":"1","name":"ODP-1","areaId":1,"areaName":"North","odcId":3,"latitude":-6.2,"longitude":106.8,"splitterPorts":8,"usedPorts":2},{"id":2,"oltId":"2","name":"ODP-2","areaName":"South"}],
        "links":[{"oltId":"1","onuIndex":"a","odpId":1},{"oltId":"1","onuIndex":"b","odpId":1},{"oltId":"2","onuIndex":"a","odpId":2}],"customers":[{"id":7,"oltId":"1","name":"Budi","onuIndex":"b","odpId":1,"latitude":-6.2001,"longitude":106.8}]}"""), JSONObject("""{"olts":[{"oltId":"1","link":{"fresh":true},"onus":[{"index":"a","health":"online"},{"index":"b","health":"down"}]},{"oltId":"2","link":{"fresh":false},"onus":[]}]}"""), "2").all(Asset.ODP).size)
    }

    @Test fun theAlertServiceShowsNewAlertsOnce() {
        SessionStore.save(context, Session("http://127.0.0.1:9", "t", "user", Roles.SUPER_ADMIN, emptyList()))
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
        live.receive("""{"type":"notification-job","data":{"event":"assigned","id":9,"title":"Fix","message":"New job from boss","notice":21}}""")
        assertEquals(3, shown.size())
        fun notice(n: Int, job: Int, event: String = "requested") = """{"notice":$n,"id":$job,"event":"$event","title":"t","message":"lead asks for a job","at":"2026-12-28T11:00:00.000Z"}"""
        service.missedJobs(JSONObject("""{"last":22,"notices":[${notice(20, 8, "removed")},${notice(21, 9)},${notice(22, 10)}]}"""))      // 21 is known
        assertEquals(5, shown.size())
        shown.setNotificationsEnabled(true)
        service.missedJobs(JSONObject("""{"last":22,"notices":[${notice(22, 10)}]}"""))
        assertEquals(5, shown.size())
        assertEquals(22L, context.getSharedPreferences("nms", 0).getLong("lastNotice", -1))
        // Every kind of alert is loud, except when many come at once.
        val manager = context.getSystemService(android.app.NotificationManager::class.java)
        assertTrue(manager.notificationChannels.filter { it.id.startsWith("loud-") }.let { l -> l.size == 4 && l.all { it.importance == android.app.NotificationManager.IMPORTANCE_HIGH } })
        assertFalse(AlertService.muted(context))
        org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofSeconds(5))
        live.receive("""{"type":"notification-new","data":{"id":30,"category":"PPPOE_DISCONNECT","device_type":"router","device_id":"r","device_name":"R1","message":"PPPoE user 'budi' disconnected.","read":false,"resolved_at":null,"customer_id":7,"onu_olt_id":"1","onu_index":"10.1","pppoe_user":"budi"}}""")
        live.receive("""{"type":"notification-new","data":{"id":31,"category":"PPPOE_DISCONNECT","device_type":"router","device_id":"r","message":"x","read":false,"resolved_at":null}}""")
        fun one(message: String) = shown.allNotifications.first { it.extras.getString("android.text") == message }
        assertEquals("loud-pppoe", one("PPPoE user 'budi' disconnected.").channelId)
        assertNull("the first one rings", one("PPPoE user 'budi' disconnected.").group)
        assertEquals("the next one within seconds does not", "burst", one("x").group)
        // Pressing them opens what they are about, also when the app was closed.
        fun press(n: android.app.Notification) = Robolectric.buildActivity(MainActivity::class.java, shadowOf(n.contentIntent).savedIntent).create().get()
        assertTrue(press(one("PPPoE user 'budi' disconnected.")).top is ClientScreen)
        assertEquals(10L, (press(shown.getNotification("job", 10)).top as JobScreen).id)
        assertTrue(press(shown.getNotification("job", 8)).top is WorkJobsScreen)
        service.onSessionEnded()
        assertTrue(shown.allNotifications.any { it.extras.getString("android.title") == "Please sign in again" })
    }

    @Test fun alertsAreFilteredByTheServer() {
        val app = start(Roles.SUPER_ADMIN)
        val screen = AlertsScreen(app)
        app.push(screen)
        fun path() = AlertsScreen::class.java.getDeclaredMethod("path").apply { isAccessible = true }.invoke(screen).toString().substringBefore('#')
        fun give(more: Boolean = false) = screen.give("data", JSONObject("""{"alerts":[{"id":9,"category":"ONU_DELETED","device_type":"olt","device_id":"1:10.2","customer_id":7,"customer_name":"Bu Ratna","device_name":"OLT-A","message":"The ONU was deleted"}],"more":$more,"counts":{"ONU_DELETED":1,"ONU_OFFLINE":4},"areas":["North","South"]}"""))
        assertEquals("/api/alerts?state=open&limit=50", path())
        give(more = true)
        assertTrue(texts(app).toString(), texts(app).containsAll(listOf("Client without an ONU · Bu Ratna", "All kinds 5", "Client without an ONU 1", "ONU offline 4", "PPPoE disconnect 0", "Show more")))
        tap(app, "Show more")
        assertEquals("/api/alerts?state=open&limit=100", path())
        tap(app, "Client without an ONU 1")
        tap(app, "Open"); pick("All")
        tap(app, "All POP areas"); assertEquals(listOf("All POP areas", "North", "South"), menu()); pick("South")
        tap(app, "All devices"); pick("OLT-A")
        tap(app, "Any time"); pick("Last 7 days")
        assertEquals("/api/alerts?state=all&category=ONU_DELETED&area=South&device=olt%3A1&days=7&limit=50", path())
        give()
        tap(app, "Client without an ONU · Bu Ratna")
        assertTrue(app.top is ClientScreen)
        val gone = parseAlert(JSONObject("""{"id":1,"category":"ONU_DELETED","message":"m","device_type":"olt","device_id":"1:10.2"}"""))
        assertTrue("client deleted too: the OLT, not an ONU that is gone", alertPage(app, gone) is OltScreen)
    }

    @Test fun anAlertOpensWhatItIsAbout() {
        fun alert(more: String) = parseAlert(JSONObject("""{"id":1,"category":"X","message":"m",$more}"""))
        val sa = start(Roles.SUPER_ADMIN)
        val lead = start(Roles.LEAD_TECHNICIAN)
        val onu = alert(""""device_type":"olt","device_id":"1:10.2"""")
        assertEquals("1" to "10.2", onu.onuOltId to onu.onuIndex)
        assertTrue(alertPage(lead, onu) is OnuScreen)
        assertTrue(alertPage(lead, alert(""""device_type":"olt","device_id":"1:10.2","customer_id":7""")) is ClientScreen)
        assertTrue(alertPage(lead, alert(""""device_type":"olt","device_id":"1"""")) is OltScreen)
        val user = alert(""""device_type":"router","device_id":"r","pppoe_user":"Budi"""")
        val page = alertPage(sa, user)
        assertTrue(page is PppoeScreen)
        sa.push(page)
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("budi", page(sa).filterIsInstance<EditText>().first().text.toString())
        assertTrue("no router page for the lead", alertPage(lead, user) is AlertScreen)
        assertTrue(alertPage(sa, alert(""""device_type":"router","device_id":"r"""")) is RouterScreen)
        assertEquals(user, parseAlert(JSONObject(user.pack())))
        AlertService.test(context)
        assertTrue(shadowOf(context.getSystemService(android.app.NotificationManager::class.java)).allNotifications.any { it.extras.getString("android.title") == "Test alert" })
    }

    @Test fun theRestoredSessionSkipsSignIn() {
        start(Roles.VIEWER)
        val app = Robolectric.buildActivity(MainActivity::class.java).create().get()
        assertEquals("user", app.session!!.username)
        app.signOut()
        assertNull(Robolectric.buildActivity(MainActivity::class.java).create().get().session)
    }
}
