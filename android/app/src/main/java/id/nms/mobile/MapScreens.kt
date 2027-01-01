package id.nms.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import org.json.JSONObject

/** The kinds of places in the fibre network. POINT: closures, poles, servers, cable slack and others. */
enum class Asset(val path: String, val icon: Int) {
    OTB("otbs", R.drawable.ic_server), ODC("odcs", R.drawable.ic_layers), ODP("odps", R.drawable.ic_network), CUSTOMER("customers", R.drawable.ic_home), POINT("points", R.drawable.ic_circle);

    val kind get() = name.lowercase()
    val label get() = when (this) { CUSTOMER -> tr("Client"); POINT -> tr("Closures and poles"); else -> name }
    /** What this one is: an ODPD is kept as an OTB, and points have a type of their own. */
    fun labelOf(o: JSONObject) = when (this) { OTB -> if (o.optString("otbType") == "odpd") "ODPD" else name; POINT -> o.str("typeLabel") ?: optionLabel(o.optString("kind")); else -> label }
    fun iconOf(o: JSONObject) = if (this != POINT) icon else when (o.optString("kind")) { "pop" -> R.drawable.ic_server; "closure" -> R.drawable.ic_link; "slack" -> R.drawable.ic_rotate; "pole" -> R.drawable.ic_circle; else -> R.drawable.ic_map_pin }
    /** Many and small: only shown when the map is close. */
    fun isSmall(o: JSONObject) = this == POINT && o.optString("kind") in listOf("pole", "slack")
}

fun JSONObject.place(): Pair<Double, Double>? { val a = num("latitude"); val b = num("longitude"); return if (a != null && b != null) a to b else null }

/**
 * The fibre network of all OLTs of the user, or of one: what the map and the
 * topology pages show. A box can serve no OLT yet, one, or several (`oltIds`):
 * its clients decide. ONU numbers repeat between OLTs.
 */
class Network(private val data: JSONObject, live: JSONObject, private val only: String? = null) {
    private fun rows(key: String) = data.optJSONArray(key).map { it }.filter { only == null || free(it) || serves(it, only) }
    private fun oltIds(o: JSONObject) = if (o.has("oltIds")) o.optJSONArray("oltIds").strings() else listOfNotNull(o.str("oltId"))
    fun serves(o: JSONObject, olt: String) = olt in oltIds(o)
    /** Belongs to no OLT yet. */
    fun free(o: JSONObject) = oltIds(o).isEmpty()
    fun oltNames(o: JSONObject) = oltIds(o).mapNotNull(::oltName).joinToString().ifEmpty { null }

    val olts = data.optJSONArray("olts").map { it }.filter { only == null || it.optString("id") == only }
    val areas = rows("areas")
    val canEdit = data.optBoolean("canEdit")
    val canEditClients = data.optBoolean("canEditCustomers")
    val installed = data.optJSONObject("ftth")?.optBoolean("installed") ?: true
    private val states = live.optJSONArray("olts").map { it }.filter { only == null || it.optString("oltId") == only }
    /** OLTs whose states are too old to trust; their ONUs are "unknown". */
    val stale = states.filter { it.optJSONObject("link")?.optBoolean("fresh") != true }.map { it.optString("oltId") }
    private val health = states.flatMap { o -> o.optJSONArray("onus").map { "${o.optString("oltId")}|${it.optString("index")}" to it.optString("health") } }.toMap()
    private val links = rows("links")
    private val onusOf = links.groupBy({ it.optLong("odpId") }, { it.optString("oltId") to it.optString("onuIndex") })
    private val lists = Asset.entries.associateWith { rows(it.path) }

    val cables = data.optJSONArray("cables").map { it }

    fun all(a: Asset) = lists[a]!!
    fun find(a: Asset, id: Long) = all(a).find { it.optLong("id") == id }
    fun name(a: Asset, o: JSONObject) = o.str("name") ?: o.str("code") ?: o.str("customerCode") ?: "?"
    fun oltName(id: String) = olts.find { it.optString("id") == id }?.str("name")
    /** OLT and index of the ONUs on an ODP. */
    fun onus(odp: JSONObject) = onusOf[odp.optLong("id")].orEmpty()
    /** ONUs that hang on no ODP. */
    val withoutOdp: Int = links.map { "${it.optString("oltId")}|${it.optString("onuIndex")}" }.toSet().let { known -> health.keys.count { it !in known } }

    private fun healthOf(olt: String, index: String) = health["$olt|$index"] ?: "unknown"

    /** The worst state among the ONUs behind it; a point has no state, so its type. */
    fun state(a: Asset, o: JSONObject): String {
        val states = when (a) {
            Asset.ODP -> onus(o).map { (olt, i) -> healthOf(olt, i) }
            Asset.CUSTOMER -> listOfNotNull(o.str("onuIndex")?.let { healthOf(o.optString("oltId"), it) })
            Asset.POINT -> return o.str("typeLabel") ?: o.optString("kind")
            else -> return o.str("status") ?: "active"
        }
        return listOf("down", "warning", "unknown", "online").firstOrNull { it in states } ?: "empty"
    }

    /** The straight lines OTB – ODC – ODP – client. */
    fun parent(a: Asset, o: JSONObject): Pair<Asset, JSONObject>? = when (a) {
        Asset.OTB, Asset.POINT -> null
        Asset.ODC -> o.num("otbId")?.let { find(Asset.OTB, it.toLong()) }?.let { Asset.OTB to it }
        // Some hang on the splitter of another ODP.
        Asset.ODP -> o.num("odcId")?.let { find(Asset.ODC, it.toLong()) }?.let { Asset.ODC to it } ?: o.num("parentOdpId")?.let { find(Asset.ODP, it.toLong()) }?.let { Asset.ODP to it }
        Asset.CUSTOMER -> o.num("odpId")?.let { find(Asset.ODP, it.toLong()) }?.let { Asset.ODP to it }
    }
    fun children(a: Asset, id: Long): List<Pair<Asset, JSONObject>> = when (a) {
        Asset.OTB -> all(Asset.ODC).filter { it.optLong("otbId", -1) == id }.map { Asset.ODC to it }
        Asset.ODC -> all(Asset.ODP).filter { it.optLong("odcId", -1) == id }.map { Asset.ODP to it }
        Asset.ODP -> all(Asset.ODP).filter { it.optLong("parentOdpId", -1) == id }.map { Asset.ODP to it } + all(Asset.CUSTOMER).filter { it.optLong("odpId", -1) == id }.map { Asset.CUSTOMER to it }
        Asset.CUSTOMER, Asset.POINT -> emptyList()
    }
    private val joints = cables.flatMap { c -> val (x, y) = listOf("from", "to").map { "${c.str("${it}Kind")}/${c.str("${it}Id")}" }; listOf(x + y, y + x) }.toSet()
    /** A real cable joins the two; no straight line is needed. */
    fun joined(a: Asset, o: JSONObject, b: Asset, p: JSONObject) = "${a.kind}/${o.optString("id")}${b.kind}/${p.optString("id")}" in joints
    /** The name of the box at the end of a cable, or null. */
    fun end(cable: JSONObject, side: String): String? = cable.str("${side}Kind")?.let { k -> Asset.valueOf(k.uppercase()).let { a -> find(a, cable.optLong("${side}Id"))?.let { name(a, it) } } }
    fun area(a: Asset, o: JSONObject): String? = if (a == Asset.CUSTOMER) parent(a, o)?.second?.str("areaName") else o.str("areaName")
    private val popOfArea = data.optJSONArray("areas").map { it }.associate { it.optLong("id") to it.str("pop") }
    /** The POP areas on this map. */
    val pops = areas.mapNotNull { it.str("pop") }.distinct().sorted()
    fun pop(a: Asset, o: JSONObject): String? = (if (a == Asset.CUSTOMER) parent(a, o)?.second else o)?.num("areaId")?.let { popOfArea[it.toLong()] }

    companion object {
        fun load(s: Session, oltId: String? = null) = Network(Api.call(s, "GET", "/api/ftth/map"), Api.call(s, "GET", "/api/ftth/live"), oltId)
    }
}

fun Colors.health(state: String) = when (state) { "online", "active" -> success; "down" -> danger; "warning", "maintenance" -> warning; "planned" -> primary; else -> muted }
fun healthLabel(state: String) = when (state) { "online" -> tr("Online"); "down" -> tr("Down"); "warning" -> tr("Weak or changing"); "empty" -> tr("No device"); else -> optionLabel(state) }

/** The labels of the fixed values the server uses for places and clients. */
fun optionLabel(v: String): String = when (v) {
    "planned" -> tr("Planned"); "active" -> tr("Active"); "maintenance" -> tr("Maintenance"); "decommissioned" -> tr("Taken out of service")
    "rack_mount" -> tr("Rack"); "wall_mount" -> tr("Wall"); "pole_mount" -> tr("Pole"); "odpd" -> "ODPD"; "closure" -> tr("Closure"); "pole" -> tr("Pole"); "pop" -> tr("Server (POP)"); "slack" -> tr("Cable slack"); "outdoor_cabinet" -> tr("Outdoor cabinet"); "joint_closure" -> tr("Joint closure"); "other" -> tr("Other")
    "survey" -> tr("Survey"); "waiting_installation" -> tr("Waiting for installation"); "ready_to_install" -> tr("Ready to install"); "installed" -> tr("Installed"); "inactive" -> tr("Inactive")
    "not_started" -> tr("Not started"); "suspended" -> tr("Suspended"); "terminated" -> tr("Terminated"); "unknown" -> tr("Unknown")
    else -> v
}

/** A page with a map: the map pictures, the zoom buttons and the own position. */
abstract class MapPage(app: MainActivity, title: String) : Screen(app, title) {
    protected val config = Data { api("GET", "/api/ftth/map-config") }
    protected val map by lazy { MapView(ui) }
    protected val prefs by lazy { app.getSharedPreferences("map", android.content.Context.MODE_PRIVATE) }
    private val credit by lazy { ui.text("", 9f, 0xFF111827.toInt()).apply { setBackgroundColor(0xB3FFFFFF.toInt()); setPadding(ui.dp(6), ui.dp(1), ui.dp(6), ui.dp(1)); maxLines = 1 } }

    /** The map with its buttons; the page puts its own things on top. */
    protected fun frame(): FrameLayout {
        fun round(icon: Int, label: String, onClick: (View) -> Unit) = ui.iconButton(icon, label, onClick = onClick).apply { background = ui.ripple(ui.round(colors.raised, 22), 22); elevation = ui.dp(4).toFloat() }
        return FrameLayout(app).apply {
            addView(map, MATCH_PARENT, MATCH_PARENT)
            addView(credit, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.START).apply { topMargin = ui.dp(60); marginStart = ui.dp(8) })
            addView(ui.column(round(R.drawable.ic_plus, tr("Zoom in")) { map.zoomBy(1.0) }, round(R.drawable.ic_minus, tr("Zoom out")) { map.zoomBy(-1.0) }, round(R.drawable.ic_crosshair, tr("My position")) { locate(move = true) }, gap = 10),
                FrameLayout.LayoutParams(ui.dp(44), WRAP_CONTENT, Gravity.END or Gravity.TOP).apply { topMargin = ui.dp(64); marginEnd = ui.dp(12) })
        }
    }

    override fun refresh() {
        if (config.value == null) config.load()
        LAST?.let { map.myPosition = it }
        // Asked once; after a "no" the button still works.
        if (!asked) { asked = true; firstLook() }
    }
    private var asked = false
    /** The page opened: what to do about the own position. */
    protected open fun firstLook() { if (Roles.worksOutside(role)) locate(move = false) }
    /** The own position is known, or changed. */
    protected open fun moved() {}

    protected fun basemaps() = config.value?.optJSONArray("basemaps").map { Basemap(it.optString("id"), if (it.optString("id") == "satellite") tr("Satellite") else tr("Map"), it.optString("url"), it.optString("attribution"), it.optInt("maxNativeZoom", it.optInt("maxZoom", 19))) }
    protected fun showBasemap() = basemaps().let { all -> all.find { it.id == prefs.getString("basemap", "") } ?: all.firstOrNull() }?.let { map.basemap = it; credit.text = it.attribution.replace(Regex("<[^>]*>"), "").replace("&copy;", "©").replace("&amp;", "&") }
    protected fun basemapChip(changed: () -> Unit): View? = basemaps().let { all ->
        if (all.size < 2) null else ui.chip(map.basemap?.label ?: tr("Map"), false, chevron = true) { v -> ui.menu(v, all.map { b -> Item(b.label, if (b.id == "satellite") R.drawable.ic_satellite else R.drawable.ic_map_pin, selected = b.id == map.basemap?.id) { prefs.edit().putString("basemap", b.id).apply(); showBasemap(); changed() } }) }
    }

    // ---- the own position

    private var listener: LocationListener? = null
    override fun hidden() { listener?.let { app.getSystemService(LocationManager::class.java).removeUpdates(it) }; listener = null; asked = false }
    override fun paused() { val on = listener != null; hidden(); asked = true; again = on }
    override fun resumed() { if (again) locate(move = false) }
    private var again = false

    @SuppressLint("MissingPermission")
    protected fun locate(move: Boolean) = app.withPermission(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION) { ok ->
        if (!ok) return@withPermission if (move) app.toast(tr("The app is not allowed to use the position.")) else Unit
        val manager = app.getSystemService(LocationManager::class.java)
        val providers = manager.getProviders(true).filter { it != LocationManager.PASSIVE_PROVIDER }
        if (providers.isEmpty()) return@withPermission app.toast(tr("Turn on the location of the phone."))
        var first = move
        fun show(l: Location) { LAST = l.latitude to l.longitude; map.myPosition = LAST; if (first) { first = false; map.moveTo(l.latitude, l.longitude, maxOf(map.zoom, 17.0)) }; moved() }
        listener?.let { manager.removeUpdates(it) }
        // All methods written out: older Android versions call them.
        val new = object : LocationListener {
            override fun onLocationChanged(l: Location) = show(l)
            override fun onProviderEnabled(provider: String) {}
            override fun onProviderDisabled(provider: String) {}
            @Deprecated("Android 9 and older") override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
        }
        listener = new
        try {
            providers.mapNotNull { manager.getLastKnownLocation(it) }.maxByOrNull { it.time }?.takeIf { System.currentTimeMillis() - it.time < 120_000 }?.let(::show)
            providers.forEach { manager.requestLocationUpdates(it, 3000L, 3f, new) }
            if (first) app.toast(tr("Looking for your position…"))
        } catch (_: SecurityException) { app.toast(tr("The app is not allowed to use the position.")) }
    }

    private companion object { var LAST: Pair<Double, Double>? = null }
}

fun navigate(app: MainActivity, at: Pair<Double, Double>) = app.open(Intent(Intent.ACTION_VIEW, Uri.parse("geo:${at.first},${at.second}?q=${at.first},${at.second}")))

/** Choose a place: the pin stays in the middle and the map moves under it. */
class PickPlaceScreen(app: MainActivity, private val start: Pair<Double, Double>?, private val near: Pair<Double, Double>? = null, private val onPick: (Double, Double) -> Unit) : MapPage(app, tr("Drop the pin")) {
    private val network = Data { Network.load(session) }
    private val chips by lazy { FrameLayout(app) }
    private var placed = false
    /** Where the map starts when neither a place nor the own position is known. */
    var otherwise: Pair<Double, Double>? = null

    override fun refresh() { super.refresh(); if (network.value == null) network.load() }

    override fun create(): View {
        map.onPlace = { lat, lng -> map.moveTo(lat, lng) }
        val pin = ui.icon(R.drawable.ic_map_pin, colors.danger, 48)
        val text = ui.input("-6.200000, 106.816666", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
        text.onText { t -> placeOf(t)?.let { map.moveTo(it.first, it.second, maxOf(map.zoom, 17.0)) } }
        val panel = ui.surface(ui.column(ui.text(tr("Move the map until the pin is at the right place, or tap the place."), 14f, colors.muted), ui.column(ui.text(tr("Or paste a position"), 12f, colors.muted), text, gap = 4),
            ui.row(ui.button(tr("Cancel")) { app.back() }, ui.button(tr("Use this place"), Style.PRIMARY, R.drawable.ic_check) { onPick(Math.round(map.centerLat * 1e6) / 1e6, Math.round(map.centerLng * 1e6) / 1e6) }, grow = setOf(0, 1), gap = 10), gap = 12), 14)
        val box = frame()
        // The tip of the pin (44 of 48 dp down) is the middle of the map.
        box.addView(pin, FrameLayout.LayoutParams(ui.dp(48), ui.dp(48), Gravity.CENTER).apply { bottomMargin = ui.dp(20) })
        box.addView(chips, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(8) })
        return ui.column().apply {
            addView(box, android.widget.LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(panel, android.widget.LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { setMargins(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(12)) })
        }
    }

    override fun update() {
        view
        showBasemap()
        chips.removeAllViews()
        chips.addView(ui.chips(listOfNotNull(basemapChip { update() })).apply { setPadding(ui.dp(12), 0, ui.dp(12), 0) })
        val n = network.value
        if (n != null) map.markers = Asset.entries.flatMap { a -> n.all(a).filter { !a.isSmall(it) }.mapNotNull { o -> o.place()?.let { Marker("${a.name}/${o.optLong("id")}", it.first, it.second, a.iconOf(o), colors.muted, n.name(a, o), small = true) } } }
        if (placed) return
        // The old place, else where the user stands, else where the network is.
        val at = start ?: near ?: map.myPosition
        if (at != null) { placed = true; map.moveTo(at.first, at.second, 18.0) }
        else if (otherwise != null) map.moveTo(otherwise!!.first, otherwise!!.second, 18.0)     // the own position can still come
        else if (map.markers.isNotEmpty()) { placed = true; map.post { map.fit(map.markers.map { it.lat to it.lng }) } }
    }
}

/** The map of all OLTs (`oltId` null) or of one, with a drawer for the network and for the chosen place. */
class MapScreen(app: MainActivity, private var oltId: String?, private var picked: Pair<Asset, Long>? = null) : MapPage(app, tr("FTTH map")) {
    private val network = Data { Network.load(session) }
    private val chips by lazy { FrameLayout(app) }
    private val sheet by lazy { Sheet(ui) }

    private var area: String? = null
    private var pop: String? = null
    private val hiddenKinds = HashSet<Asset>()
    private var showCables = true
    private var problems = false
    private var placed = false          // the map was moved to the devices once
    private var drawnFor: Any? = null
    private var kind = Asset.ODP
    private var query = ""
    private var client: Pair<Long, JSONObject>? = null     // data of the chosen client

    override val poll = true
    override fun refresh() { super.refresh(); network.load(); loadClient() }
    private fun loadClient() {
        val what = picked?.takeIf { it.first == Asset.CUSTOMER && Roles.canSeeClients(role) } ?: return
        app.background({ api("GET", "/api/customers/${what.second}").getJSONObject("customer") }, onError = { true }) { if (picked == what) { client = what.second to it; update() } }
    }

    /** Boxes without an OLT yet are always shown. */
    private fun inOlt(o: JSONObject) = oltId.let { olt -> olt == null || network.value?.let { it.free(o) || it.serves(o, olt) } != false }

    override fun actions() = listOfNotNull(
        Action(R.drawable.ic_topology, tr("Topology")) { app.push(TopologyScreen(app, oltId)) }.takeIf { Roles.canEditTopology(role) },
        Action(R.drawable.ic_more, tr("Actions")) { v ->
            val n = network.value ?: return@Action
            ui.menu(v, listOfNotNull(
                Item(tr("List of all places"), R.drawable.ic_list) { app.push(AssetsScreen(app, oltId)) },
                Item(tr("ODPs near the middle of the map"), R.drawable.ic_ruler) { app.push(NearestScreen(app, n.olts.map { it.optString("id") }.filter { oltId == null || it == oltId }, map.centerLat, map.centerLng)) },
                Item(tr("Export or import (CSV)"), R.drawable.ic_file_text) { withOlt(app, v, n, oltId) { app.push(CsvScreen(app, it, n.canEdit, n.canEditClients)) } }.takeIf { Roles.hasOltAccess(role) || n.canEditClients }))
        })

    override fun create(): View {
        map.onTap = { m -> if (m == null) { if (picked != null) pick(null) else sheet.go(Sheet.At.LOW) } else m.key.split("/").let { pick(Asset.valueOf(it[0]) to it[1].toLong(), move = false) } }
        map.onPath = { key -> network.value?.let { n -> n.cables.find { it.optString("id") == key }?.let { cable(n, it) } } }
        val box = frame()
        box.addView(chips, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(8) })
        box.addView(sheet, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT).apply { topMargin = ui.dp(56) })
        sheet.onRest = { map.covered = sheet.covers }
        return box
    }

    override fun update() {
        view
        val now = listOf(config.state, network.state, live.connected, client)
        if (now == drawnFor) return
        drawnFor = now
        draw()
    }

    private fun visible(a: Asset, o: JSONObject, n: Network) = inOlt(o) && (pop == null || n.pop(a, o).let { it == pop || it == null }) && (area == null || n.area(a, o).let { it == area || (it == null && (a == Asset.OTB || a == Asset.ODC)) }) && (!problems || n.state(a, o) in listOf("down", "warning"))

    private fun draw() {
        showBasemap()
        drawChips()
        val n = network.value ?: return showSheet()
        val shown = Asset.entries.filter { it !in hiddenKinds }.flatMap { a -> n.all(a).filter { visible(a, it, n) }.map { a to it } }
        map.markers = shown.mapNotNull { (a, o) -> o.place()?.let { Marker("${a.name}/${o.optLong("id")}", it.first, it.second, a.iconOf(o), if (a == Asset.POINT) colors.muted else colors.health(n.state(a, o)), n.name(a, o), small = a == Asset.CUSTOMER || a == Asset.POINT, minZoom = if (a.isSmall(o)) 16.0 else 0.0) } }
        map.paths = if (!showCables) emptyList() else n.cables.map { c -> MapPath(c.optString("id"), c.optJSONArray("path").let { p -> (0 until (p?.length() ?: 0)).map { i -> p!!.getJSONArray(i).let { it.getDouble(0) to it.getDouble(1) } } }, if ((c.num("coreCount") ?: 0.0) >= 12) 4f else 2.5f) }
        val keys = map.markers.map { it.key }.toSet()
        map.lines = shown.mapNotNull { (a, o) ->
            val (pa, p) = n.parent(a, o) ?: return@mapNotNull null
            val from = p.place() ?: return@mapNotNull null
            val to = o.place() ?: return@mapNotNull null
            if ("${pa.name}/${p.optLong("id")}" !in keys || (showCables && n.joined(a, o, pa, p))) null else MapLine(from.first, from.second, to.first, to.second, colors.health(n.state(a, o)))
        }
        showSheet()
        if (placed || map.markers.isEmpty()) return
        placed = true
        val first = picked
        map.post { map.covered = sheet.covers; if (first != null) pick(first) else map.fit(map.markers.map { it.lat to it.lng }) }
    }

    private fun drawChips() {
        fun changed() { picked = null; draw() }
        chips.removeAllViews()
        val n = network.value
        val olts = n?.olts.orEmpty().filter { it.str("name") != null }
        chips.addView(ui.chips(listOfNotNull(
            if (olts.size < 2) null else ui.chip(oltId?.let { n?.oltName(it) } ?: tr("All OLTs"), oltId != null, chevron = true) { v ->
                ui.menu(v, listOf(Item(tr("All OLTs"), R.drawable.ic_olt, selected = oltId == null) { oltId = null; placed = false; changed() }) + olts.map { o -> Item(o.optString("name"), R.drawable.ic_olt, selected = o.optString("id") == oltId) { oltId = o.optString("id"); area = null; placed = false; changed() } })
            },
            basemapChip { draw() },
            ui.chip(tr("Layers"), hiddenKinds.isNotEmpty() || !showCables, chevron = true) { v -> ui.menu(v, Asset.entries.map { a -> Item(a.label, a.icon, selected = a !in hiddenKinds) { if (!hiddenKinds.remove(a)) hiddenKinds += a; picked = null; draw() } } + Item(tr("Cables"), R.drawable.ic_topology, selected = showCables) { showCables = !showCables; draw() }) },
            n?.pops?.takeIf { it.size > 1 }?.let { pops -> ui.chip(pop ?: tr("All POP areas"), pop != null, chevron = true) { v -> ui.menu(v, listOf(Item(tr("All POP areas"), selected = pop == null) { pop = null; changed() }) + pops.map { p -> Item(p, selected = p == pop) { pop = p; area = null; changed() } }) } },
            ui.chip(area ?: tr("All areas"), area != null, chevron = true) { v -> ui.menu(v, listOf(Item(tr("All areas"), selected = area == null) { area = null; changed() }) +
                n?.areas.orEmpty().filter { inOlt(it) && (pop == null || it.str("pop") == pop) }.sortedWith(compareBy({ it.str("pop") ?: "~" }, { it.optString("name") })).distinctBy { it.optString("name") }.map { x -> x.optString("name").let { a -> Item(a, sub = x.str("pop")?.let { tr("POP area %s", it) } ?: tr("No POP area yet"), selected = area == a) { area = a; changed() } } } +
                listOfNotNull(n?.takeIf { it.canEdit }?.areas?.find { it.optString("name") == area }?.let { a -> Item(tr("Edit %s", area!!), R.drawable.ic_edit) { area = null; changed(); areaForm(app, n, a) } })) },
            ui.chip(tr("Only problems"), problems) { problems = !problems; changed() },
            addable(n).takeIf { it.isNotEmpty() }?.let { kinds -> ui.chip("+ " + tr("Add"), false) { v -> ui.menu(v, kinds.map { a -> Item(a.label, a.icon) { add(a) } } + listOfNotNull(Item(tr("Area"), R.drawable.ic_layers) { areaForm(app, n!!, null) }.takeIf { n!!.canEdit })) } }
        )).apply { setPadding(ui.dp(12), 0, ui.dp(12), 0) })
    }
    private fun addable(n: Network?) = if (n == null) emptyList() else Asset.entries.filter { if (it == Asset.CUSTOMER) n.canEditClients else n.canEdit && (it == Asset.ODP || n.installed) }

    /** First the place, then the form. */
    private fun add(a: Asset) {
        val near = map.centerLat to map.centerLng
        fun place(then: (Pair<Double, Double>) -> Unit) = app.push(PickPlaceScreen(app, null, near) { lat, lng -> app.back(); then(lat to lng) })
        place { if (a == Asset.CUSTOMER) clientForm(app, null, it) else assetForm(app, a, json("latitude" to it.first, "longitude" to it.second)) }
    }

    private fun pick(what: Pair<Asset, Long>?, move: Boolean = true) {
        picked = what
        client = null
        showSheet(if (what == null) Sheet.At.LOW else Sheet.At.HALF)
        val (a, id) = what ?: return
        val at = network.value?.find(a, id)?.place()
        if (at != null) { map.covered = sheet.covers; map.moveTo(at.first, at.second, if (move) maxOf(map.zoom, 17.0) else map.zoom) }
        loadClient()
    }

    // ---- the drawer

    private fun showSheet(to: Sheet.At? = null) {
        map.selected = picked?.let { "${it.first.name}/${it.second}" }
        val n = network.value
        val error = network.error ?: config.error
        if (n == null) return sheet.show(ui.text(if (error != null) tr("Could not load") + ": " + error else tr("Loading…"), 14f, colors.muted), ui.column())
        val (a, id) = picked ?: return overview(n, to)
        val o = n.find(a, id) ?: return overview(n, to)
        details(n, a, id, o, to)
    }

    private fun overview(n: Network, to: Sheet.At?) {
        fun count(a: Asset) = n.all(a).count(::inOlt)
        val title = ui.column(ui.text(oltId?.let { n.oltName(it) } ?: tr("Network"), 17f, bold = true), ui.text(Asset.entries.reversed().filter { it != Asset.POINT || count(it) > 0 }.joinToString(" · ") { a -> count(a).let { "$it ${if (a == Asset.CUSTOMER && it != 1) tr("Clients") else a.label}" } }, 13f, colors.muted), gap = 2)
        val list = FrameLayout(app)
        val kinds = FrameLayout(app)
        fun drawList() {
            kinds.removeAllViews()
            kinds.addView(ui.chips(Asset.entries.reversed().map { a -> ui.chip(a.label, a == kind) { kind = a; drawList() } }))
            val found = n.all(kind).filter { visible(kind, it, n) && (query.isEmpty() || listOf("name", "code", "customerCode", "areaName", "odpName").any { k -> it.str(k)?.lowercase()?.contains(query) == true }) }.sortedWith(compareBy(NATURAL) { (n.area(kind, it) ?: "") + " " + n.name(kind, it) })
            list.removeAllViews()
            list.addView(if (found.isEmpty()) ui.text(tr("Nothing found"), 14f, colors.muted).apply { setPadding(ui.dp(4), ui.dp(16), 0, ui.dp(16)) } else ui.column(*listOfNotNull(
                group(found.take(LIST).map { o -> val s = n.state(kind, o); Row(n.name(kind, o), assetLine(n, kind, o), healthLabel(s), colors.health(s), icon = kind.iconOf(o), pill = true) { choose(kind, o) } }),
                if (found.size > LIST) ui.button(tr("Show all %d", found.size)) { app.push(AssetsScreen(app, oltId, kind)) } else null).toTypedArray(), gap = 12))
        }
        val notes = listOfNotNull(
            if (map.markers.isEmpty()) ui.note(if (n.canEdit) tr("Nothing has a position yet. Use “Add” to put the first place on the map.") else tr("Nothing has a position yet."), colors.muted) else null,
            n.stale.filter { oltId == null || it == oltId }.takeIf { it.isNotEmpty() }?.let { ui.note(if (n.oltName(it[0]) == null) tr("The states of some devices are not known now.") else tr("Not reported lately, states unknown: %s", it.mapNotNull(n::oltName).joinToString()), colors.warning) },
            if (Roles.canEditTopology(role)) ui.button(tr("Topology of all OLTs"), icon = R.drawable.ic_topology) { app.push(TopologyScreen(app, null)) } else null)
        drawList()
        sheet.show(title, ui.column(*(listOf(ui.search(tr("Search…")) { query = it; drawList() }.apply { if (query.isNotEmpty()) setText(query) }, kinds) + notes + list).toTypedArray(), gap = 12), to)
    }

    private fun choose(a: Asset, o: JSONObject) = if (o.place() == null) openAsset(app, a, o.optLong("id"), "") else pick(a to o.optLong("id"))

    private fun details(n: Network, a: Asset, id: Long, o: JSONObject, to: Sheet.At?) {
        val state = n.state(a, o)
        val at = o.place()
        val c = client?.takeIf { it.first == id && a == Asset.CUSTOMER }?.second
        val title = ui.row(ui.badge(a.iconOf(o), colors.health(state)), ui.column(ui.text(n.name(a, o), 17f, bold = true).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.text(listOf(a.labelOf(o), assetLine(n, a, o)).filter { it.isNotEmpty() }.joinToString(" · "), 13f, colors.muted), gap = 2),
            ui.pill(healthLabel(state), colors.health(state)), ui.iconButton(R.drawable.ic_chevron_down, tr("Close")) { pick(null) }, grow = setOf(1), gap = 10)
        val parts = ArrayList<View>()
        val open = ui.button(if (a == Asset.CUSTOMER && c != null) tr("Client page") else tr("Details"), Style.PRIMARY) { openAsset(app, a, id, n.name(a, o)) }
        parts += ui.row(*listOfNotNull(open, at?.let { ui.button(tr("Go there"), icon = R.drawable.ic_navigation) { navigate(app, at) } }).toTypedArray(), grow = if (at == null) setOf(0) else setOf(0, 1), gap = 10)
        if (c != null) {
            c.str("phone")?.let { p -> parts += ui.row(ui.button(tr("Call"), icon = R.drawable.ic_phone) { call(app, p) }, ui.button("WhatsApp", icon = R.drawable.ic_chat) { whatsApp(app, p) }, grow = setOf(0, 1), gap = 10) }
            parts += values(tr("Address") to c.str("address"), tr("Phone") to c.str("phone"), tr("Device") to deviceLabel(c.deviceState), tr("RX power") to c.optJSONObject("device")?.num("rxPowerDbm")?.let { Format.number(it, "dBm") }, tr("Plan") to c.optJSONObject("plan")?.str("name"),
                tr("Next payment") to c.str("dueOn")?.let(Format::day), "ODP" to c.str("odp"), tr("ODP port") to c.str("odpPort"), tr("Notes") to c.str("notes"))
        }
        val size = o.num("splitterPorts")?.toInt().takeIf { a == Asset.ODP }
        if (size != null && size > 0) parts += ui.column(ui.text(ports(o)!!, 14f), ui.meter(o.optInt("usedPorts").toDouble() / size, if (o.optInt("usedPorts") >= size) colors.danger else colors.primary), gap = 6)
        // The pages of clients know the ODP by the same name.
        if (a == Asset.ODP && n.canEditClients) parts += ui.button(tr("Clients of this ODP…"), icon = R.drawable.ic_users) { v -> odpClientsMenu(app, v, n, o) { refresh() } }
        if (a == Asset.CUSTOMER && n.canEditClients) parts += ui.row(*listOfNotNull(ui.button(if (o.str("odpId") == null) tr("Assign to ODP") else tr("Change the ODP"), icon = Asset.ODP.icon) { assignOdp(app, o) },
            if (o.str("odpId") == null) null else ui.button(tr("Take off the ODP")) { takeOffOdp(app, id, n.name(a, o)) { refresh() } }).toTypedArray(), grow = setOf(0) + if (o.str("odpId") == null) emptySet() else setOf(1), gap = 10)
        n.parent(a, o)?.let { (pa, p) -> parts += ui.heading(tr("Comes from")); parts += group(listOf(Row(n.name(pa, p), listOfNotNull(if (a == Asset.ODP) o.str("feedPort")?.let { tr("Port %s", it) } else null, assetLine(n, pa, p)).joinToString(" · "), icon = pa.icon) { choose(pa, p) })) }
        if (a == Asset.ODP && n.canEdit && n.installed) parts += ui.button(tr("Port, cable and core…"), icon = R.drawable.ic_topology) { app.push(FeedScreen(app, o)) }
        val drop = if (a == Asset.CUSTOMER) n.cables.find { it.str("toKind") == "customer" && it.optLong("toId") == id } else null
        if (a == Asset.CUSTOMER && n.canEdit && at != null && o.str("odpId") != null) parts += ui.button(if (drop == null) tr("Draw the drop core") else tr("Change the way of the drop core"), icon = R.drawable.ic_topology) { app.push(dropScreen(app, id, n.name(a, o))) }
        val children = n.children(a, id)
        if (children.isNotEmpty()) { parts += ui.heading(tr("Connected here")); parts += group(children.sortedWith(compareBy(NATURAL) { n.name(it.first, it.second) }).take(LIST).map { (k, x) -> val s = n.state(k, x); Row(n.name(k, x), assetLine(n, k, x), healthLabel(s), colors.health(s), icon = k.icon, pill = true) { choose(k, x) } }) }
        if (if (a == Asset.CUSTOMER) n.canEditClients else n.canEdit) parts += ui.row(ui.button(tr("Edit"), icon = R.drawable.ic_edit) { editAsset(app, a, o) }, ui.button(if (at == null) tr("Set the place") else tr("Move"), icon = R.drawable.ic_map_pin) { moveAsset(app, a, o) }, grow = setOf(0, 1), gap = 10)
        sheet.show(title, ui.column(*parts.toTypedArray(), gap = 12), to)
    }

    private fun cable(n: Network, c: JSONObject) {
        picked = null
        map.selected = "cable/" + c.optString("id")
        val title = ui.row(ui.badge(R.drawable.ic_topology, colors.primary), ui.column(ui.text(c.optString("name"), 17f, bold = true), ui.text(tr("Cable"), 13f, colors.muted), gap = 2), ui.iconButton(R.drawable.ic_chevron_down, tr("Close")) { pick(null) }, grow = setOf(1), gap = 10)
        sheet.show(title, ui.column(ui.button(tr("Cores and colours"), Style.PRIMARY, R.drawable.ic_list) { app.push(CableScreen(app, c.optLong("id"), c.optString("name"))) }, values(tr("Type") to c.str("cableType"), tr("Cores") to c.str("coreCount"), tr("Length") to c.num("lengthM")?.let { if (it >= 1000) Format.number(it / 1000, "km") else Format.number(it, "m") },
            tr("From") to (n.end(c, "from") ?: "–"), tr("To") to (n.end(c, "to") ?: "–"), tr("Notes") to c.str("notes")), gap = 12), Sheet.At.HALF)
    }

    private companion object { const val LIST = 40 }
}

/** The line below the name of a place. */
fun assetLine(n: Network, a: Asset, o: JSONObject) = listOfNotNull(o.str("code") ?: o.str("customerCode"), n.area(a, o), if (a == Asset.ODP) ports(o) else null, n.oltNames(o).takeIf { n.olts.size > 1 && a != Asset.POINT }, tr("no position").takeIf { o.place() == null }).joinToString(" · ")

/** Runs `block` with the OLT; asks which one when there are several. */
fun withOlt(app: MainActivity, anchor: View, n: Network, now: String?, block: (String) -> Unit) = when {
    now != null -> block(now)
    n.olts.isEmpty() -> app.toast(tr("No OLTs are assigned to your areas."))
    n.olts.size == 1 -> block(n.olts[0].optString("id"))
    else -> { app.ui.menu(anchor, n.olts.map { o -> Item(o.str("name") ?: o.optString("id"), R.drawable.ic_olt) { block(o.optString("id")) } }); Unit }
}

fun openAsset(app: MainActivity, a: Asset, id: Long, name: String) = app.push(if (a == Asset.CUSTOMER && Roles.canSeeClients(app.session!!.role)) ClientScreen(app, id, name) else AssetScreen(app, a, id))
fun moveAsset(app: MainActivity, a: Asset, o: JSONObject) = app.push(PickPlaceScreen(app, o.place()) { lat, lng ->
    app.background({ Api.call(app.session!!, "PATCH", assetUrl(a, o.optLong("id")), json("latitude" to lat, "longitude" to lng)) }) { app.toast(tr("Saved")); app.back() }
})
