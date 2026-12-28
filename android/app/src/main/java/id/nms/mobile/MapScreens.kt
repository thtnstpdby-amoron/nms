package id.nms.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import org.json.JSONArray
import org.json.JSONObject

/** The four kinds of places in the fibre network. */
enum class Asset(val path: String, val icon: Int) {
    OTB("otbs", R.drawable.ic_server), ODC("odcs", R.drawable.ic_layers), ODP("odps", R.drawable.ic_network), CUSTOMER("customers", R.drawable.ic_home);

    val kind get() = name.lowercase()
    val label get() = if (this == CUSTOMER) tr("Customer") else name
}

fun JSONObject.place(): Pair<Double, Double>? { val a = num("latitude"); val b = num("longitude"); return if (a != null && b != null) a to b else null }

/** Everything of one OLT that the map and the topology pages show. */
class Network(val map: JSONObject, live: JSONObject) {
    val areas = map.optJSONArray("areas").map { it }
    val canEdit = map.optBoolean("canEdit")
    val installed = map.optJSONObject("ftth")?.optBoolean("installed") ?: true
    val fresh = live.optJSONObject("link")?.optBoolean("fresh") == true
    private val health = live.optJSONArray("onus").map { it }.associate { it.optString("index") to it.optString("health") }
    private val onusOf = map.optJSONArray("links").map { it }.groupBy({ it.optLong("odpId") }, { it.optString("onuIndex") })
    private val lists = Asset.entries.associateWith { map.optJSONArray(it.path).map { o -> o } }

    fun all(a: Asset) = lists[a]!!
    fun find(a: Asset, id: Long) = all(a).find { it.optLong("id") == id }
    fun name(a: Asset, o: JSONObject) = o.str("name") ?: o.str("code") ?: o.str("customerCode") ?: "?"
    fun onus(odp: JSONObject) = onusOf[odp.optLong("id")].orEmpty()

    /** The worst state among the ONUs behind it. */
    fun state(a: Asset, o: JSONObject): String {
        val states = when (a) {
            Asset.ODP -> onus(o).map { health[it] ?: "unknown" }
            Asset.CUSTOMER -> listOfNotNull(o.str("onuIndex")?.let { health[it] ?: "unknown" })
            else -> return o.str("status") ?: "active"
        }
        return listOf("down", "warning", "unknown", "online").firstOrNull { it in states } ?: "empty"
    }

    /** The straight lines OTB – ODC – ODP – customer. */
    fun parent(a: Asset, o: JSONObject): Pair<Asset, JSONObject>? = when (a) {
        Asset.OTB -> null
        Asset.ODC -> o.num("otbId")?.let { find(Asset.OTB, it.toLong()) }?.let { Asset.OTB to it }
        Asset.ODP -> o.num("odcId")?.let { find(Asset.ODC, it.toLong()) }?.let { Asset.ODC to it }
        Asset.CUSTOMER -> o.num("odpId")?.let { find(Asset.ODP, it.toLong()) }?.let { Asset.ODP to it }
    }

    companion object {
        fun load(s: Session, oltId: String): Network {
            val base = "/api/ftth/olts/${enc(oltId)}"
            return Network(Api.call(s, "GET", "$base/map"), Api.call(s, "GET", "$base/live"))
        }
    }
}

fun Colors.health(state: String) = when (state) { "online", "active" -> success; "down" -> danger; "warning", "maintenance" -> warning; "planned" -> primary; else -> muted }
fun healthLabel(state: String) = when (state) { "online" -> tr("Online"); "down" -> tr("Down"); "warning" -> tr("Weak or changing"); "empty" -> tr("No ONU"); else -> optionLabel(state) }

/** The labels of the fixed values the server uses for places and customers. */
fun optionLabel(v: String): String = when (v) {
    "planned" -> tr("Planned"); "active" -> tr("Active"); "maintenance" -> tr("Maintenance"); "decommissioned" -> tr("Taken out of service")
    "rack_mount" -> tr("Rack"); "wall_mount" -> tr("Wall"); "pole_mount" -> tr("Pole"); "outdoor_cabinet" -> tr("Outdoor cabinet"); "joint_closure" -> tr("Joint closure"); "other" -> tr("Other")
    "survey" -> tr("Survey"); "waiting_installation" -> tr("Waiting for installation"); "ready_to_install" -> tr("Ready to install"); "installed" -> tr("Installed"); "inactive" -> tr("Inactive")
    "not_started" -> tr("Not started"); "suspended" -> tr("Suspended"); "terminated" -> tr("Terminated"); "unknown" -> tr("Unknown")
    else -> v
}

class MapScreen(app: MainActivity, private val oltId: String) : Screen(app, tr("FTTH map")) {
    private val config = Data { api("GET", "/api/ftth/map-config") }
    private val network = Data { Network.load(session, oltId) }
    private val map by lazy { MapView(ui) }
    private val chips by lazy { FrameLayout(app) }
    private val sheet by lazy { FrameLayout(app) }
    private val credit by lazy { ui.text("", 10f, 0xFF111827.toInt()).apply { setBackgroundColor(0xB3FFFFFF.toInt()); setPadding(ui.dp(6), ui.dp(2), ui.dp(6), ui.dp(2)) } }
    private val cross by lazy { ui.icon(R.drawable.ic_crosshair, colors.danger, 44).apply { visibility = View.GONE } }
    private val prefs by lazy { app.getSharedPreferences("map", android.content.Context.MODE_PRIVATE) }

    private var area: String? = null
    private val hiddenKinds = HashSet<Asset>()
    private var problems = false
    private var picked: Pair<Asset, Long>? = null
    private var placed = false          // the map was moved to the devices once
    private var placing = false
    private var drawnFor: Any? = null

    /** With several OLTs the name is on the button that changes the OLT. */
    override val subtitle get() = if (live.olts.orEmpty().size > 1) "" else live.olt(oltId)?.name ?: ""
    override val poll = true
    override fun refresh() { prefs.edit().putString("olt", oltId).apply(); if (config.value == null) config.load(); network.load() }

    override fun actions() = listOf(
        Action(R.drawable.ic_search, tr("Search")) { v ->
            val n = network.value ?: return@Action
            ui.menu(v, Asset.entries.flatMap { a -> n.all(a).map { o -> Item(n.name(a, o), a.icon, sub = listOfNotNull(a.label, o.str("code") ?: o.str("customerCode") ?: o.str("areaName")).joinToString(" · ")) {
                val at = o.place()
                if (at == null) app.push(AssetScreen(app, oltId, a, o.optLong("id"))) else { map.moveTo(at.first, at.second, maxOf(map.zoom, 17.0)); pick(a, o.optLong("id")) }
            } } })
        },
        Action(R.drawable.ic_more, tr("Actions")) { v ->
            ui.menu(v, listOfNotNull(
                Item(tr("List of all places"), R.drawable.ic_list) { app.push(AssetsScreen(app, oltId)) },
                Item(tr("ODPs near the middle of the map"), R.drawable.ic_ruler) { app.push(NearestScreen(app, oltId, map.centerLat, map.centerLng)) },
                Item(tr("Export or import (CSV)"), R.drawable.ic_file_text) { app.push(CsvScreen(app, oltId, network.value?.canEdit == true)) },
                Item(tr("Topology"), R.drawable.ic_topology) { app.push(TopologyScreen(app, oltId)) }.takeIf { Roles.canEditTopology(role) }))
        })

    override fun create(): View {
        map.onTap = { m -> if (!placing) { if (m == null) { picked = null; showSheet() } else m.key.split("/").let { pick(Asset.valueOf(it[0]), it[1].toLong()) } } }
        fun round(icon: Int, label: String, onClick: (View) -> Unit) = ui.iconButton(icon, label, onClick = onClick).apply { background = ui.ripple(ui.round(colors.raised, 22), 22); elevation = ui.dp(4).toFloat() }
        val buttons = ui.column(round(R.drawable.ic_plus, tr("Zoom in")) { map.zoomBy(1.0) }, round(R.drawable.ic_minus, tr("Zoom out")) { map.zoomBy(-1.0) }, round(R.drawable.ic_crosshair, tr("My position")) { locate() }, gap = 10)
        val box = FrameLayout(app)
        box.addView(map, MATCH_PARENT, MATCH_PARENT)
        box.addView(cross, FrameLayout.LayoutParams(ui.dp(44), ui.dp(44), Gravity.CENTER))
        box.addView(credit, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.BOTTOM or Gravity.START))
        box.addView(chips, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(8) })
        box.addView(buttons, FrameLayout.LayoutParams(ui.dp(44), WRAP_CONTENT, Gravity.END or Gravity.TOP).apply { topMargin = ui.dp(64); marginEnd = ui.dp(12) })
        box.addView(sheet, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.BOTTOM).apply { setMargins(ui.dp(12), 0, ui.dp(12), ui.dp(22)) })
        return box
    }

    override fun update() {
        view
        val now = listOf(config.state, network.state, live.connected, live.olts?.map { it.id to it.name })
        if (now == drawnFor) return
        drawnFor = now
        draw()
    }

    private fun basemaps() = config.value?.optJSONArray("basemaps").map { Basemap(it.optString("id"), if (it.optString("id") == "satellite") tr("Satellite") else tr("Map"), it.optString("url"), it.optString("attribution"), it.optInt("maxZoom", 19)) }

    private fun draw() {
        val base = basemaps()
        base.find { it.id == prefs.getString("basemap", "") }.let { it ?: base.firstOrNull() }?.let { map.basemap = it; credit.text = it.attribution.replace(Regex("<[^>]*>"), "").replace("&copy;", "©").replace("&amp;", "&") }
        drawChips(base)
        val n = network.value
        if (n == null) { showSheet(); return }
        val shown = Asset.entries.filter { it !in hiddenKinds }.flatMap { a -> n.all(a).map { a to it } }.filter { (a, o) ->
            (area == null || areaOf(n, a, o) == area) && (!problems || n.state(a, o) in listOf("down", "warning"))
        }
        map.markers = shown.mapNotNull { (a, o) -> o.place()?.let { Marker("${a.name}/${o.optLong("id")}", it.first, it.second, a.icon, colors.health(n.state(a, o)), n.name(a, o), small = a == Asset.CUSTOMER) } }
        val keys = map.markers.map { it.key }.toSet()
        map.lines = shown.mapNotNull { (a, o) ->
            val (pa, p) = n.parent(a, o) ?: return@mapNotNull null
            val from = p.place() ?: return@mapNotNull null
            val to = o.place() ?: return@mapNotNull null
            if ("${pa.name}/${p.optLong("id")}" !in keys) null else MapLine(from.first, from.second, to.first, to.second, colors.health(n.state(a, o)))
        }
        if (!placed && map.markers.isNotEmpty()) { placed = true; map.post { map.fit(map.markers.map { it.lat to it.lng }) } }
        showSheet()
    }

    private fun areaOf(n: Network, a: Asset, o: JSONObject): String? = when (a) {
        Asset.ODP -> o.str("areaName")
        Asset.CUSTOMER -> n.parent(a, o)?.second?.str("areaName")
        else -> area            // a cabinet can serve several areas
    }

    private fun drawChips(base: List<Basemap>) {
        fun changed() { picked = null; draw() }
        chips.removeAllViews()
        val olts = live.olts.orEmpty()
        chips.addView(ui.chips(listOfNotNull(
            if (olts.size < 2) null else ui.chip(live.olt(oltId)?.name ?: "OLT", true, chevron = true) { v -> ui.menu(v, olts.map { o -> Item(o.name, R.drawable.ic_olt, selected = o.id == oltId) { if (o.id != oltId) app.replace(MapScreen(app, o.id)) } }) },
            if (base.size < 2) null else ui.chip(map.basemap?.label ?: tr("Map"), false, chevron = true) { v -> ui.menu(v, base.map { b -> Item(b.label, if (b.id == "satellite") R.drawable.ic_satellite else R.drawable.ic_map_pin, selected = b.id == map.basemap?.id) { prefs.edit().putString("basemap", b.id).apply(); draw() } }) },
            ui.chip(tr("Layers"), hiddenKinds.isNotEmpty(), chevron = true) { v -> layers(v) },
            ui.chip(area ?: tr("All areas"), area != null, chevron = true) { v -> ui.menu(v, listOf(Item(tr("All areas"), selected = area == null) { area = null; changed() }) + network.value?.areas.orEmpty().map { a -> Item(a.optString("name"), selected = area == a.optString("name")) { area = a.optString("name"); changed() } }) },
            ui.chip(tr("Only problems"), problems) { problems = !problems; changed() },
            if (network.value?.canEdit != true) null else ui.chip("+ " + tr("Add"), false) { v -> ui.menu(v, Asset.entries.filter { it == Asset.ODP || network.value?.installed == true }.map { a -> Item(a.label, a.icon) { place(a, null) } }) }
        )).apply { setPadding(ui.dp(12), 0, ui.dp(12), 0) })
    }

    private fun layers(v: View) { ui.menu(v, Asset.entries.map { a -> Item(a.label, a.icon, selected = a !in hiddenKinds) { if (!hiddenKinds.remove(a)) hiddenKinds += a; picked = null; draw() } }) }

    private fun pick(a: Asset, id: Long) { picked = a to id; showSheet() }

    // ---- the card at the bottom

    private fun showSheet() {
        sheet.removeAllViews()
        cross.visibility = if (placing) View.VISIBLE else View.GONE
        if (placing) return
        map.selected = picked?.let { "${it.first.name}/${it.second}" }
        val n = network.value
        val error = network.error ?: config.error
        if (n == null || error != null) return sheet.addView(ui.surface(ui.text(if (error != null) tr("Could not load") + ": " + error else tr("Loading…"), 14f, colors.muted), 14))
        val (a, id) = picked ?: run {
            if (map.markers.isEmpty()) sheet.addView(ui.surface(ui.text(if (n.canEdit) tr("Nothing has a position yet. Use “Add” to put the first place on the map.") else tr("Nothing has a position yet."), 14f, colors.muted), 14))
            else if (!n.fresh) sheet.addView(ui.note(tr("The OLT has not reported lately. States are unknown."), colors.warning).apply { background = ui.round(colors.raised, 14) })
            return
        }
        val o = n.find(a, id) ?: return
        val state = n.state(a, o)
        val sub = listOfNotNull(a.label, o.str("code") ?: o.str("customerCode"), o.str("areaName"), if (a == Asset.ODP) ports(o) else null).joinToString(" · ")
        val at = o.place()
        sheet.addView(ui.surface(ui.column(
            ui.row(ui.badge(a.icon, colors.health(state)), ui.column(ui.text(n.name(a, o), 16f, bold = true), ui.text(sub, 13f, colors.muted), gap = 2), ui.pill(healthLabel(state), colors.health(state)), grow = setOf(1), gap = 12),
            ui.row(*listOfNotNull(ui.button(tr("Details"), Style.PRIMARY) { app.push(AssetScreen(app, oltId, a, id)) }, at?.let { ui.button(tr("Drive there"), icon = R.drawable.ic_navigation) { navigate(app, at) } }).toTypedArray(), grow = setOf(0, 1).take(if (at == null) 1 else 2).toSet(), gap = 10), gap = 12), 14).apply { elevation = ui.dp(8).toFloat() })
    }

    /** Move the map under the cross to choose a position. */
    fun place(a: Asset, old: JSONObject?) {
        placing = true
        showSheet()
        old?.place()?.let { map.moveTo(it.first, it.second, maxOf(map.zoom, 17.0)) }
        fun stop() { placing = false; showSheet() }
        sheet.addView(ui.surface(ui.column(ui.text(tr("Move the map until the cross is at the right place."), 14f, colors.muted), ui.row(ui.button(tr("Cancel")) { stop() },
            ui.button(tr("Use this place"), Style.PRIMARY, R.drawable.ic_check) {
                val lat = Math.round(map.centerLat * 1e6) / 1e6
                val lng = Math.round(map.centerLng * 1e6) / 1e6
                stop()
                if (old == null) assetForm(app, oltId, a, json("latitude" to lat, "longitude" to lng))
                else app.background({ api("PATCH", assetUrl(a, old.optLong("id")), json("latitude" to lat, "longitude" to lng)) }) { app.toast(tr("Saved")); refresh() }
            }, grow = setOf(0, 1), gap = 10), gap = 12), 14))
    }

    fun moveAsset(a: Asset, o: JSONObject) { picked = a to o.optLong("id"); place(a, o) }

    private var listener: LocationListener? = null
    override fun hidden() { listener?.let { app.getSystemService(LocationManager::class.java).removeUpdates(it) }; listener = null }

    @SuppressLint("MissingPermission")
    private fun locate() = app.withPermission(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION) { ok ->
        if (!ok) return@withPermission app.toast(tr("The app is not allowed to use the position."))
        val manager = app.getSystemService(LocationManager::class.java)
        val providers = manager.getProviders(true).filter { it != LocationManager.PASSIVE_PROVIDER }
        if (providers.isEmpty()) return@withPermission app.toast(tr("Turn on the location of the phone."))
        var first = true
        fun show(l: Location) { map.myPosition = l.latitude to l.longitude; if (first) { first = false; map.moveTo(l.latitude, l.longitude, maxOf(map.zoom, 17.0)) } }
        hidden()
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
}

fun navigate(app: MainActivity, at: Pair<Double, Double>) = app.open(Intent(Intent.ACTION_VIEW, Uri.parse("geo:${at.first},${at.second}?q=${at.first},${at.second}")))

/** ODPs belong to the topology part of the server, the others to its FTTH part. */
fun assetUrl(a: Asset, id: Long) = if (a == Asset.ODP) "/api/topology/odps/$id" else "/api/ftth/${a.path}/$id"

class AssetsScreen(app: MainActivity, private val oltId: String) : ListScreen(app, tr("List of all places")) {
    private val network = Data { Network.load(session, oltId) }
    private var kind = Asset.ODP
    private var query = ""
    private val chips by lazy { FrameLayout(app) }
    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override fun refresh() = network.load()
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add")) { if (network.value?.canEdit == true) assetForm(app, oltId, kind, JSONObject()) else app.toast(tr("You are not allowed to change this.")) })
    override fun header(): View = ui.column(ui.search(tr("Search…")) { query = it; update() }, chips, gap = 10).also { drawChips() }
    private fun drawChips() { chips.removeAllViews(); chips.addView(ui.chips(Asset.entries.map { a -> ui.chip(a.label, a == kind) { kind = a; drawChips(); update() } })) }

    private fun items() = network.value?.all(kind).orEmpty().filter { o -> query.isEmpty() || listOf("name", "code", "customerCode", "areaName", "address").any { o.str(it)?.lowercase()?.contains(query) == true } }
    override fun statusKey() = network.state + items().isEmpty() + kind
    override fun placeholder() = network.placeholder() ?: if (items().isEmpty()) ui.empty(tr("Nothing found"), icon = kind.icon) else null
    override fun rows(): List<Row> {
        val n = network.value ?: return emptyList()
        return items().map { o ->
            val state = n.state(kind, o)
            Row(n.name(kind, o), listOfNotNull(o.str("code") ?: o.str("customerCode"), o.str("areaName"), if (kind == Asset.ODP) ports(o) else null, tr("no position").takeIf { o.place() == null }).joinToString(" · "), healthLabel(state), colors.health(state), icon = kind.icon, pill = true) { app.push(AssetScreen(app, oltId, kind, o.optLong("id"))) }
        }
    }
}

/** One OTB, ODC, ODP or customer. */
class AssetScreen(app: MainActivity, private val oltId: String, private val a: Asset, private val id: Long) : PageScreen(app, a.label) {
    private class Loaded(val network: Network, val full: JSONObject, val ports: JSONObject?, val trace: JSONObject?)
    private val data = Data {
        val n = Network.load(session, oltId)
        val light = n.find(a, id) ?: throw ApiException(404, tr("It was deleted, or it is outside your areas."))
        // The list has no phone, address and notes; the single record has.
        val full = if (a == Asset.ODP) light else try { api("GET", assetUrl(a, id)).optJSONObject(a.kind) ?: light } catch (e: ApiException) { if (e.status == 403) light else throw e }
        Loaded(n, full, if (a == Asset.ODP && n.installed) api("GET", "/api/ftth/odps/$id/ports") else null, if (a == Asset.CUSTOMER) api("GET", "/api/ftth/customers/$id/trace").optJSONObject("trace") else null)
    }
    override fun refresh() = data.load()
    override fun state() = data.state

    override fun actions() = listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
        val d = data.value ?: return@Action
        val at = d.full.place()
        ui.menu(v, listOfNotNull(
            Item(tr("Drive there"), R.drawable.ic_navigation) { navigate(app, at!!) }.takeIf { at != null },
            Item(tr("Edit"), R.drawable.ic_edit) { assetForm(app, oltId, a, d.full) }.takeIf { d.network.canEdit },
            Item(if (at == null) tr("Set the position on the map") else tr("Move on the map"), R.drawable.ic_map_pin) { app.push(MapScreen(app, oltId).also { m -> app.later(300) { m.moveAsset(a, d.full) } }) }.takeIf { d.network.canEdit },
            Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
                app.confirm(tr("Delete %s?", d.network.name(a, d.full)), if (a == Asset.ODP) tr("Its ONUs are kept and are then without an ODP.") else tr("This cannot be undone."), tr("Delete"), danger = true) { app.background({ api("DELETE", assetUrl(a, id)) }) { app.toast(tr("Deleted")); app.back() } }
            }.takeIf { d.network.canEdit }).ifEmpty { listOf(Item(tr("Refresh"), R.drawable.ic_refresh) { refresh() }) })
    })

    override fun build() {
        val d = data.value ?: return add(data.placeholder())
        val o = d.full
        val n = d.network
        val state = n.state(a, n.find(a, id) ?: o)
        add(ui.surface(ui.row(ui.badge(a.icon, colors.health(state), 52), ui.column(ui.text(n.name(a, o), 18f, bold = true), ui.text(o.str("code") ?: o.str("customerCode") ?: o.str("areaName") ?: a.label, 14f, colors.muted), gap = 2), ui.pill(healthLabel(state), colors.health(state)), grow = setOf(1), gap = 12)))
        val parent = n.parent(a, n.find(a, id) ?: o)
        add(values(
            tr("Address") to o.str("address"), tr("Position") to o.place()?.let { "${it.first}, ${it.second}" }, parent?.first?.label.orEmpty().ifEmpty { "–" } to parent?.let { n.name(it.first, it.second) },
            tr("Area") to o.str("areaName"), tr("Type") to o.str("otbType")?.let(::optionLabel), tr("Cores") to o.str("coreCapacity")?.let { "${o.str("coresUsed") ?: "?"} / $it" }, tr("Output ports") to o.str("capacityPorts"), tr("Splitter") to o.str("splitterConfig"),
            tr("Phone") to o.str("phone"), tr("Package") to o.str("servicePackage"), tr("ODP port") to o.str("odpPort"), "ONU" to o.str("onuIndex")?.let { i -> live.onus[oltId]?.find { it.index == i }?.name ?: i },
            tr("Installation") to o.str("installationStatus")?.let(::optionLabel), tr("Service") to o.str("serviceStatus")?.let(::optionLabel), tr("Installed on") to o.str("installedOn"),
            tr("Description") to o.str("description"), tr("Notes") to (o.str("notes") ?: o.str("technicianNotes"))))
        o.str("phone")?.let { phone -> add(ui.button(tr("Call"), icon = R.drawable.ic_phone) { app.open(Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(phone)))) }) }

        if (a == Asset.ODP) {
            val size = o.num("splitterPorts")?.toInt()
            if (size != null) {
                val used = d.ports?.optInt("usedPorts") ?: o.optInt("usedPorts")
                heading(tr("Ports"))
                add(ui.card(ui.row(ui.text(tr("%d of %d ports used", used, size), 15f, bold = true)), ui.meter(used.toDouble() / size, if (used >= size) colors.danger else colors.primary)))
            }
            val customers = d.ports?.optJSONArray("customers").map { it }
            if (customers.isNotEmpty()) { heading(tr("Customers")); add(group(customers.map { c -> Row(c.optString("name"), c.optString("code"), c.str("port")?.let { tr("Port %s", it) } ?: "", icon = Asset.CUSTOMER.icon) { app.push(AssetScreen(app, oltId, Asset.CUSTOMER, c.optLong("id"))) } })) }
            heading("ONU", if (n.canEdit) ui.chip(tr("Assign ONUs"), true) { app.push(AssignScreen(app, oltId, id, n.name(a, o))) } else null)
            val onus = n.onus(n.find(a, id) ?: o)
            add(if (onus.isEmpty()) ui.text(tr("No ONU is assigned."), 14f, colors.muted) else group(onus.map { i ->
                val onu = live.onus[oltId]?.find { it.index == i }
                Row(onu?.name ?: i, onu?.pon?.let { "PON $it" } ?: "", onu?.let { statusLabel(it.status) } ?: "", onu?.let { colors.status(it.status) }, icon = R.drawable.ic_onu) { app.push(OnuScreen(app, oltId, i, onu?.name ?: i)) }
            }))
        }
        val children = when (a) { Asset.OTB -> n.all(Asset.ODC).filter { it.optLong("otbId", -1) == id }.map { Asset.ODC to it }; Asset.ODC -> n.all(Asset.ODP).filter { it.optLong("odcId", -1) == id }.map { Asset.ODP to it }; else -> emptyList() }
        if (children.isNotEmpty()) { heading(tr("Connected here")); add(group(children.map { (k, c) -> Row(n.name(k, c), if (k == Asset.ODP) ports(c) ?: "" else c.optString("code"), healthLabel(n.state(k, c)), colors.health(n.state(k, c)), icon = k.icon, pill = true) { app.push(AssetScreen(app, oltId, k, c.optLong("id"))) } })) }

        d.trace?.let { t ->
            heading(tr("Way to the OLT"))
            t.optJSONArray("warnings").map { it }.forEach { add(ui.note(it.optString("message"), colors.warning, R.drawable.ic_alert)) }
            add(group(t.optJSONArray("hops").map { h ->
                val kind = h.optString("kind")
                val ok = h.optString("state") == "linked"
                val icon = when (kind) { "onu" -> R.drawable.ic_onu; "olt" -> R.drawable.ic_olt; else -> Asset.valueOf(kind.uppercase()).icon }
                val name = h.str("name") ?: h.str("code") ?: h.str("onuIndex") ?: tr("Not linked")
                val sub = if (!ok) h.str("reason") ?: "" else listOfNotNull(if (kind == "customer") tr("Customer") else kind.uppercase(), h.str("port")?.let { tr("Port %s", it) }, h.optJSONObject("pon")?.str("label")?.let { "PON $it" }, h.num("rxPowerDbm")?.let { Format.number(it, "dBm") }).joinToString(" · ")
                Row(if (ok) name else tr("Not linked") + " · " + kind.uppercase(), sub, h.str("health")?.let(::healthLabel) ?: "", h.str("health")?.let { colors.health(it) } ?: if (ok) colors.primary else colors.muted, icon = icon)
            }))
            t.optJSONArray("notes").map { it }.forEach { add(ui.text(it.optString("message"), 13f, colors.muted)) }
        }
    }
    init { app.live?.takeIf { it.onus[oltId] == null }?.send("get-olt-detail", "id" to oltId) }
}

/** Opens the form to add (`old` without id) or change a place. */
fun assetForm(app: MainActivity, oltId: String, a: Asset, old: JSONObject) {
    val s = app.session ?: return
    val base = "/api/ftth/olts/${enc(oltId)}"
    app.background({ Network.load(s, oltId) to if (a == Asset.CUSTOMER) Api.call(s, "GET", "$base/onu-options").optJSONArray("onus").map { it } else emptyList() }) { (n, onus) ->
        val id = if (old.has("id")) old.optLong("id") else null
        fun v(key: String, other: String = "") = old.str(key) ?: other
        fun choose(kind: Asset) = listOf(Option("", tr("None"))) + n.all(kind).map { Option(it.optString("id"), n.name(kind, it), listOfNotNull(it.str("code"), it.str("areaName"), if (kind == Asset.ODP) ports(it) else null).joinToString(" · ")) }
        fun pick(key: String, label: String, first: String, vararg options: String) = Field(key, label, Kind.SELECT, v(key, first), options.map { Option(it, optionLabel(it)) })
        val status = pick("status", tr("Status"), "active", "planned", "active", "maintenance", "decommissioned")
        val number = setOf("latitude", "longitude", "coreCapacity", "coresUsed", "capacityPorts", "splitterPorts", "otbId", "odcId", "odpId", "odpPort", "areaId")
        val place = listOf(Field("latitude", tr("Latitude"), Kind.DECIMAL, v("latitude"), hint = "-6.200000"), Field("longitude", tr("Longitude"), Kind.DECIMAL, v("longitude"), hint = "106.816666"))
        val fields: List<Field> = when (a) {
            Asset.OTB -> listOf(Field("code", tr("Code"), value = v("code"), required = true), Field("name", tr("Name"), value = v("name"), required = true),
                pick("otbType", tr("Type"), "other", "rack_mount", "wall_mount", "pole_mount", "outdoor_cabinet", "joint_closure", "other"), status, Field("coreCapacity", tr("Number of cores"), Kind.NUMBER, v("coreCapacity")), Field("coresUsed", tr("Cores used"), Kind.NUMBER, v("coresUsed")),
                Field("address", tr("Address"), value = v("address"))) + place + listOf(Field("description", tr("Description"), value = v("description")), Field("notes", tr("Notes"), Kind.LINES, v("notes")))
            Asset.ODC -> listOf(Field("code", tr("Code"), value = v("code"), required = true), Field("name", tr("Name"), value = v("name"), required = true), Field("otbId", "OTB", Kind.SELECT, v("otbId"), choose(Asset.OTB)), status,
                Field("capacityPorts", tr("Output ports"), Kind.NUMBER, v("capacityPorts")), Field("splitterConfig", tr("Splitter"), value = v("splitterConfig"), hint = "1:8"), Field("address", tr("Address"), value = v("address"))) + place + listOf(Field("description", tr("Description"), value = v("description")), Field("notes", tr("Notes"), Kind.LINES, v("notes")))
            Asset.ODP -> listOfNotNull(Field("name", tr("Name"), value = v("name"), required = true),
                Field("areaId", tr("Area"), Kind.SELECT, v("areaId"), n.areas.map { Option(it.optString("id"), it.optString("name")) }, required = true, help = tr("Add areas under Topology.")).takeIf { id == null },
                Field("splitterPorts", tr("Ports"), Kind.SELECT, v("splitterPorts", "8"), listOf("2", "4", "8", "16", "32", "64").map { Option(it) }), Field("odcId", "ODC", Kind.SELECT, v("odcId"), choose(Asset.ODC)).takeIf { n.installed }, Field("description", tr("Description"), value = v("description")).takeIf { id == null || old.has("description") }) + place
            Asset.CUSTOMER -> listOf(Field("customerCode", tr("Customer number"), value = v("customerCode"), required = true), Field("name", tr("Name"), value = v("name"), required = true), Field("phone", tr("Phone"), value = v("phone")), Field("address", tr("Address"), Kind.LINES, v("address")),
                Field("servicePackage", tr("Package"), value = v("servicePackage")), Field("odpId", "ODP", Kind.SELECT, v("odpId"), choose(Asset.ODP)), Field("odpPort", tr("ODP port"), Kind.NUMBER, v("odpPort"), visible = { !it["odpId"].isNullOrEmpty() }),
                Field("onuIndex", "ONU", Kind.SELECT, v("onuIndex"), listOf(Option("", tr("None"))) + onus.filter { it.isNull("customerId") || it.optLong("customerId") == id }.map { Option(it.optString("onuIndex"), it.str("name") ?: it.str("serial") ?: it.optString("onuIndex"), listOfNotNull(it.str("ponLabel")?.let { p -> "PON $p" }, it.str("serial")).joinToString(" · ")) }),
                pick("installationStatus", tr("Installation"), "survey", "survey", "waiting_installation", "ready_to_install", "installed", "active", "inactive"), pick("serviceStatus", tr("Service"), "not_started", "not_started", "active", "suspended", "terminated"),
                Field("installedOn", tr("Installed on"), Kind.DATE, v("installedOn"))) + place + Field("technicianNotes", tr("Notes"), Kind.LINES, v("technicianNotes"))
        }
        app.push(FormScreen(app, if (id == null) tr("Add %s", a.label) else tr("Edit %s", n.name(a, old)), fields) { f ->
            val body = JSONObject()
            f.forEach { (k, value) -> if (k != "areaId") body.put(k, if (value.isEmpty()) JSONObject.NULL else if (k in number) value.replace(',', '.').toDoubleOrNull()?.let { d -> if (d == Math.floor(d) && k !in listOf("latitude", "longitude")) d.toLong() else d } ?: value else value) }
            if (a == Asset.CUSTOMER && f["odpId"].isNullOrEmpty()) body.put("odpPort", JSONObject.NULL)
            if (id != null) Api.call(s, "PATCH", assetUrl(a, id), body)
            else if (a == Asset.ODP) Api.call(s, "POST", "/api/topology/areas/${f["areaId"]}/odps", body)
            else Api.call(s, "POST", "$base/${a.path}", body)
        })
    }
}

/** The ODPs with a free port around a point: for a new customer. */
class NearestScreen(app: MainActivity, private val oltId: String, private val lat: Double, private val lng: Double) : PageScreen(app, tr("ODPs nearby")) {
    private var radius = 250
    private val found = Data { api("GET", "/api/ftth/olts/${enc(oltId)}/nearest-odps?lat=$lat&lng=$lng&radius=$radius") }
    override fun refresh() = found.load()
    override fun state() = listOf(found.state, radius)
    override fun build() {
        add(ui.chips(listOf(100, 250, 500, 1000).map { r -> ui.chip("$r m", r == radius) { radius = r; found.load(); update() } }))
        val list = found.value?.optJSONArray("candidates")?.map { it } ?: return add(found.placeholder())
        if (list.isEmpty()) return add(ui.empty(tr("No ODP in this distance"), icon = Asset.ODP.icon))
        add(ui.text(tr("Straight distance, not the length of the cable."), 13f, colors.muted))
        add(group(list.map { o ->
            val full = o.optString("capacity") == "full"
            Row(o.optString("name"), listOfNotNull(Format.number(o.optDouble("distanceMeters"), "m"), o.str("areaName")).joinToString(" · "), if (full) tr("Full") else o.str("freePorts")?.let { tr("%s free", it) } ?: "", if (full) colors.danger else colors.success, icon = Asset.ODP.icon, pill = true) { app.push(AssetScreen(app, oltId, Asset.ODP, o.optLong("id"))) }
        }))
    }
}

/** Export and import as CSV files. An import is checked first and saved only as a whole. */
class CsvScreen(app: MainActivity, private val oltId: String, private val canEdit: Boolean) : PageScreen(app, "CSV") {
    private val base = "/api/ftth/olts/${enc(oltId)}"
    private var preview: JSONObject? = null
    private var kind = Asset.OTB
    private var working = false
    override fun state() = listOf(preview, kind, working)

    override fun build() {
        if (working) return add(busy(tr("Checking the file…")))
        preview?.let { return showPreview(it) }
        heading(tr("Export"))
        add(group(Asset.entries.filter { it != Asset.CUSTOMER || canEdit }.map { a -> Row(a.label, icon = a.icon) { app.download("$base/export?kind=${a.kind}", "${a.kind}.csv", "text/csv") } }))
        if (!canEdit) return
        heading(tr("Import"))
        add(ui.text(tr("Import in this order: OTB, ODC, ODP, customers. Existing records are never changed."), 14f, colors.muted))
        add(ui.surface(ui.row(ui.text(tr("The file contains"), 15f), ui.select(kind.label) { v -> ui.menu(v, Asset.entries.map { a -> Item(a.label, a.icon, selected = a == kind) { kind = a; update() } }) }, grow = setOf(0), gap = 10), 14))
        add(ui.row(ui.button(tr("Empty template"), icon = R.drawable.ic_download) { app.download("$base/import/template?kind=${kind.kind}", "template-${kind.kind}.csv", "text/csv") },
            ui.button(tr("Choose a file"), Style.PRIMARY, R.drawable.ic_upload) { app.pickFile(::check) }, grow = setOf(0, 1), gap = 10))
    }

    private fun check(uri: Uri) {
        working = true
        update()
        app.background({ Api.upload(session, "$base/import/preview?kind=${kind.kind}&file=import.csv", "text/csv") { app.contentResolver.openInputStream(uri)!! } }, onDone = { working = false }, onEnd = { update() }) { preview = it }
    }

    private fun showPreview(p: JSONObject) {
        val rows = p.optJSONObject("summary")?.optInt("rows") ?: 0
        val token = p.str("token")
        val errors = p.optJSONArray("errors").map { it }
        add(if (token != null) ui.note(tr("The file is fine: %d rows can be imported.", rows), colors.success, R.drawable.ic_check_circle) else ui.note(tr("The file has %d problems. Nothing was saved.", p.optInt("errorCount", errors.size)), colors.danger, R.drawable.ic_alert_circle))
        fun list(a: List<JSONObject>) = group(a.take(100).map { e -> Row(tr("Line %s", e.optString("line")) + (e.str("column")?.let { " · $it" } ?: ""), e.optString("message")) })
        if (errors.isNotEmpty()) { heading(tr("Problems")); add(list(errors)) }
        p.optJSONArray("warnings").map { it }.takeIf { it.isNotEmpty() }?.let { heading(tr("Notes")); add(list(it)) }
        val columns = p.optJSONArray("columns").strings()
        heading(tr("Rows"))
        add(group(p.optJSONArray("rows").map { it }.take(50).map { r -> Row(tr("Line %s", r.optString("line")), columns.mapNotNull { c -> r.optJSONObject("cells")?.str(c)?.let { "$c: $it" } }.joinToString(" · "), tone = if (r.optBoolean("ok")) null else colors.danger) }))
        add(ui.row(*listOfNotNull(ui.button(tr("Cancel")) { drop(); update() }, token?.let { t -> ui.button(tr("Import %d rows", rows), Style.PRIMARY) { commit(t, rows) } }).toTypedArray(), grow = if (token == null) setOf(0) else setOf(0, 1), gap = 10))
    }

    private fun commit(token: String, rows: Int) = app.confirm(tr("Import %d rows?", rows), tr("There is no undo for all at once: wrong records have to be deleted one by one."), tr("Import")) {
        app.background({ api("POST", "$base/import/commit", json("token" to token)) }, onEnd = { update() }) { preview = null; app.toast(tr("%d records were added.", it.optInt("created"))) }
    }

    // The server forgets the rows at once instead of after ten minutes.
    private fun drop() {
        val token = preview?.str("token")
        preview = null
        val s = app.session ?: return
        if (token != null) app.background({ Api.call(s, "POST", "$base/import/discard", json("token" to token)) }, onError = { true }) {}
    }
    override fun hidden() = drop()
}

/** Areas with their ODPs, and the routers that serve this OLT. */
class TopologyScreen(app: MainActivity, private val oltId: String) : PageScreen(app, tr("Topology")) {
    private val network = Data { Network.load(session, oltId) }
    private val linked = Data { api("GET", "/api/topology/olts/${enc(oltId)}/routers").optJSONArray("routerIds").strings() }
    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override fun refresh() { network.load(); if (admin) linked.load(); if (live.onus[oltId] == null) live.send("get-olt-detail", "id" to oltId) }
    override fun state() = listOf(network.state, linked.value, live.onus[oltId]?.count { it.text("odpName") == null })
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add")) { v -> ui.menu(v, listOf(Item(tr("Area"), R.drawable.ic_map_pin) { area(null) }, Item("ODP", Asset.ODP.icon) { assetForm(app, oltId, Asset.ODP, JSONObject()) })) })

    override fun build() {
        val n = network.value ?: return add(network.placeholder())
        val without = live.onus[oltId]?.count { it.text("odpName") == null } ?: 0
        val odps = n.all(Asset.ODP)
        val used = odps.sumOf { it.optInt("usedPorts") }
        val size = odps.sumOf { it.optInt("splitterPorts") }
        fun fact(label: String, value: String) = ui.surface(ui.column(ui.text(value, 20f, bold = true), ui.text(label, 13f, colors.muted), gap = 3), 14)
        add(ui.grid(listOf(fact(tr("Areas"), "${n.areas.size}"), fact("ODP", "${odps.size}"), fact(tr("Ports used"), if (size == 0) "–" else "${used * 100 / size}%")), 3, 10))
        if (without > 0) add(group(listOf(Row(tr("%d ONUs without ODP", without), tr("Open an ODP to assign them."), icon = R.drawable.ic_onu, tone = colors.warning))))
        if (admin) add(group(listOf(Row(tr("Linked routers"), linked.value?.let { ids -> ids.mapNotNull { live.router(it)?.name }.joinToString().ifEmpty { tr("None") } } ?: tr("Loading…"), icon = R.drawable.ic_router) { routers() })))
        if (n.areas.isEmpty()) add(ui.empty(tr("No areas yet"), tr("An area groups the ODPs of a village or street. Start with “Add”."), R.drawable.ic_map_pin))
        n.areas.forEach { a ->
            heading(a.optString("name"), ui.iconButton(R.drawable.ic_edit, tr("Edit"), colors.muted) { area(a) })
            val mine = odps.filter { it.optLong("areaId") == a.optLong("id") }.sortedWith(compareBy(NATURAL) { it.optString("name") })
            add(if (mine.isEmpty()) ui.text(tr("No ODP yet."), 14f, colors.muted) else group(mine.map { o -> val s = n.state(Asset.ODP, o); Row(o.optString("name"), ports(o) ?: "", healthLabel(s), colors.health(s), icon = Asset.ODP.icon, pill = true) { app.push(AssetScreen(app, oltId, Asset.ODP, o.optLong("id"))) } }))
        }
    }

    private fun routers() {
        val now = linked.value ?: return
        app.push(FormScreen(app, tr("Linked routers"), listOf(Field("routerIds", tr("Routers"), Kind.MANY, now.joinToString("\n"), live.routers.orEmpty().map { Option(it.id, it.name) })), intro = tr("The PPPoE sessions of these routers are matched with the ONUs of this OLT.")) { v ->
            Api.call(app.session!!, "PUT", "/api/topology/olts/${enc(oltId)}/routers", json("routerIds" to JSONArray(v["routerIds"]!!.split("\n").filter { it.isNotEmpty() })))
        })
    }

    private fun area(a: JSONObject?) = app.push(object : FormScreen(app, a?.optString("name") ?: tr("Add area"), listOf(Field("name", tr("Name"), value = a?.str("name") ?: "", required = true), Field("description", tr("Description"), Kind.LINES, a?.str("description") ?: "")), save = { v ->
        val body = json("name" to v["name"], "description" to v["description"])
        if (a == null) Api.call(app.session!!, "POST", "/api/topology/olts/${enc(oltId)}/areas", body) else Api.call(app.session!!, "PATCH", "/api/topology/areas/${a.optLong("id")}", body)
    }) {
        override fun actions() = if (a == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Delete")) {
            app.confirm(tr("Delete %s?", a.optString("name")), tr("All ODPs of this area are deleted too. Their ONUs are kept."), tr("Delete"), danger = true) { app.background({ Api.call(app.session!!, "DELETE", "/api/topology/areas/${a.optLong("id")}") }) { app.back() } }
        })
    })
}

/** Tick the ONUs that hang on one ODP. */
class AssignScreen(app: MainActivity, private val oltId: String, private val odpId: Long, name: String) : ListScreen(app, name) {
    private val chosen = HashSet<String>()
    private var query = ""
    private var unassigned = true
    private val chips by lazy { FrameLayout(app) }
    private val save by lazy { ui.button("", Style.PRIMARY, R.drawable.ic_check) { store() } }
    override val subtitle get() = tr("Assign ONUs")
    override fun refresh() { live.send("get-olt-detail", "id" to oltId) }
    override fun header(): View = ui.column(ui.search(tr("Name, serial, ODP, PPPoE…")) { query = it; update() }, chips, save, gap = 10).also { drawChips() }
    private fun drawChips() { chips.removeAllViews(); chips.addView(ui.chips(listOf(ui.chip(tr("Without ODP"), unassigned) { unassigned = true; drawChips(); update() }, ui.chip(tr("All"), !unassigned) { unassigned = false; drawChips(); update() }))) }

    override fun update() {
        save.text = tr("Assign %d ONUs", chosen.size)
        ui.enable(save, chosen.isNotEmpty())
        super.update()
    }

    override fun rows() = live.onus[oltId].orEmpty().filter { o ->
        o.text("odpId") != "$odpId" && (!unassigned || o.text("odpId") == null || o.index in chosen) && (query.isEmpty() || listOf(o.name, o.text("displaySerial"), o.text("serial"), o.text("pppoeUsername"), o.pon).any { it?.lowercase()?.contains(query) == true })
    }.map { o -> Row(o.name, listOfNotNull(o.pon?.let { "PON $it" }, o.text("odpName"), o.text("displaySerial") ?: o.text("serial")).joinToString(" · "), checked = o.index in chosen, choose = true) { if (!chosen.remove(o.index)) chosen += o.index; update() } }

    private fun store() = app.background({ api("POST", "/api/topology/olts/${enc(oltId)}/onus/bulk-assign", json("onuIndexes" to JSONArray(chosen), "odpId" to odpId)) }) { app.toast(tr("Saved")); app.back() }
}
