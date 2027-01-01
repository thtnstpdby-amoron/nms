package id.nms.mobile

import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.LinearLayout
import org.json.JSONArray
import org.json.JSONObject

// Which client is on which ODP. The device of a client always goes with it.

fun metres(a: Pair<Double, Double>, b: Pair<Double, Double>) = FloatArray(1).also { android.location.Location.distanceBetween(a.first, a.second, b.first, b.second, it) }[0].toDouble()
private fun distance(m: Double) = if (m >= 1000) Format.number(Math.round(m / 10) / 100.0, "km") else Format.number(Math.round(m).toDouble(), "m")

/** Puts clients on an ODP, or takes them off (`odpId` null). Call off the main thread. */
fun saveOdp(s: Session, ids: Collection<Long>, odpId: Long?, port: Int? = null) = Api.call(s, "POST", "/api/customers/odp", json("ids" to JSONArray(ids), "odpId" to odpId, "odpPort" to port))

/** Asks first, then takes a client off its ODP. */
fun takeOffOdp(app: MainActivity, id: Long, name: String, done: () -> Unit) =
    app.confirm(tr("Take %s off the ODP?", name), tr("The port becomes free. The device keeps working."), tr("Take off")) { app.background({ saveOdp(app.session!!, listOf(id), null) }) { app.toast(tr("Saved")); done() } }

/**
 * Choose the ODP of a client on the map. It opens at the place of the client, else
 * where the user stands, else where the ODPs are. `client`: name, latitude,
 * longitude, odpId and odpPort, as far as known.
 */
class PickOdpScreen(app: MainActivity, private val client: JSONObject, private val label: String = tr("Save"), private val onPick: (Long, Int?) -> Unit) : MapPage(app, tr("Choose the ODP")) {
    private val odps = Data { (client.num("id")?.let { api("GET", "/api/customers/${it.toLong()}/odps") } ?: api("GET", "/api/customers/options")).optJSONArray("odps").map { it } }
    private val chips by lazy { FrameLayout(app) }
    private val panel by lazy { FrameLayout(app) }
    private val home = client.place()
    private val now = client.num("odpId")?.toLong()
    private var chosen: Long? = now
    private var port: Int? = client.num("odpPort")?.toInt()
    private var placed = false
    private var drawnFor: Any? = null

    override val subtitle get() = client.str("name") ?: ""
    override fun refresh() { super.refresh(); if (odps.value == null) odps.load() }
    // Without a place of the client the own position is where the work is.
    override fun firstLook() { if (home == null) locate(move = true) else super.firstLook() }
    override fun moved() = update()

    override fun create(): View {
        map.onTap = { m -> m?.key?.removePrefix("ODP/")?.toLongOrNull()?.let(::choose) }
        val box = frame()
        box.addView(chips, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(8) })
        return ui.column().apply {
            addView(box, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(panel, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { setMargins(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(12)) })
        }
    }

    private fun free(o: JSONObject) = o.num("splitterPorts")?.let { maxOf(0, it.toInt() - o.optInt("usedPorts")) }
    private fun full(o: JSONObject) = free(o) == 0 && o.optLong("id") != now
    private fun from() = home ?: map.myPosition
    private fun away(o: JSONObject) = from()?.let { f -> o.place()?.let { metres(f, it) } }
    private fun line(o: JSONObject) = listOfNotNull(o.str("area"), away(o)?.let(::distance), if (o.place() == null) tr("no position") else null).joinToString(" · ")
    private fun freeText(o: JSONObject) = if (full(o)) tr("Full") else free(o)?.let { tr("%s free", it) } ?: ""

    private fun choose(id: Long) {
        val o = odps.value?.find { it.optLong("id") == id } ?: return
        if (full(o)) return app.toast(tr("%s is full.", odpLabel(o.optString("name"))))
        chosen = id
        port = if (id == now) client.num("odpPort")?.toInt() else null
        o.place()?.let { map.moveTo(it.first, it.second, maxOf(map.zoom, 17.0)) }
        update()
    }

    override fun update() {
        view
        val key = listOf(config.state, odps.state, chosen, port, map.myPosition, map.basemap?.id)
        if (key == drawnFor) return
        drawnFor = key
        showBasemap()
        val all = odps.value.orEmpty()
        chips.removeAllViews()
        chips.addView(ui.chips(listOfNotNull(basemapChip { update() }, if (all.isEmpty()) null else ui.chip(tr("Find an ODP"), false, chevron = true) { v ->
            ui.menu(v, all.sortedWith(compareBy(NATURAL) { it.optString("name") }).map { o -> Item(o.optString("name"), sub = listOf(line(o), freeText(o)).filter { it.isNotEmpty() }.joinToString(" · "), selected = o.optLong("id") == chosen) { choose(o.optLong("id")) } })
        })).apply { setPadding(ui.dp(12), 0, ui.dp(12), 0) })
        map.markers = all.mapNotNull { o -> o.place()?.let { Marker("ODP/${o.optLong("id")}", it.first, it.second, Asset.ODP.icon, if (full(o)) colors.danger else colors.success, listOf(o.optString("name"), freeText(o)).filter { t -> t.isNotEmpty() }.joinToString(" · ")) } } +
            listOfNotNull(home?.let { Marker("CLIENT", it.first, it.second, Asset.CUSTOMER.icon, colors.primary, client.str("name") ?: tr("Client")) })
        map.selected = chosen?.let { "ODP/$it" }
        map.lines = all.find { it.optLong("id") == chosen }?.place()?.let { o -> home?.let { listOf(MapLine(it.first, it.second, o.first, o.second, colors.primary)) } }.orEmpty()
        drawPanel(all)
        if (placed || odps.value == null) return
        placed = true
        val at = home ?: all.find { it.optLong("id") == chosen }?.place() ?: map.myPosition
        if (at != null) map.moveTo(at.first, at.second, 17.0) else if (map.markers.isNotEmpty()) map.post { map.fit(map.markers.map { it.lat to it.lng }) }
    }

    private fun drawPanel(all: List<JSONObject>) {
        panel.removeAllViews()
        odps.placeholder()?.let { return panel.addView(it) }
        val o = all.find { it.optLong("id") == chosen }
        val parts = if (o == null) listOf(
            ui.text(if (all.isEmpty()) tr("There are no ODPs yet. Add them on the map.") else tr("Tap an ODP on the map, or choose one here."), 14f, colors.muted),
            group(all.filter { !full(it) }.map { it to away(it) }.sortedBy { it.second ?: Double.MAX_VALUE }.take(3).map { (x, _) -> Row(x.optString("name"), line(x), freeText(x), colors.success, icon = Asset.ODP.icon, pill = true) { choose(x.optLong("id")) } }))
        else {
            val taken = o.optJSONArray("takenPorts").strings().mapNotNull { it.toIntOrNull() } - listOfNotNull(client.num("odpPort")?.toInt().takeIf { chosen == now }).toSet()
            val ports = (1..(o.num("splitterPorts")?.toInt() ?: 64)) - taken.toSet()
            listOf(ui.row(ui.badge(Asset.ODP.icon, colors.primary), ui.column(ui.text(odpLabel(o.optString("name")), 17f, bold = true), ui.text(line(o), 13f, colors.muted), gap = 2), ui.pill(freeText(o).ifEmpty { "–" }, colors.success), ui.iconButton(R.drawable.ic_chevron_down, tr("Close")) { chosen = null; update() }, grow = setOf(1), gap = 10),
                ui.row(ui.select(port?.let { tr("Port %s", it) } ?: tr("Port (optional)")) { v -> ui.menu(v, listOf(Item(tr("None"), selected = port == null) { port = null; update() }) + ports.map { p -> Item(tr("Port %s", p), selected = p == port) { port = p; update() } }) },
                    ui.button(label, Style.PRIMARY, R.drawable.ic_check) { onPick(o.optLong("id"), port) }, grow = setOf(0, 1), gap = 10))
        }
        panel.addView(ui.surface(ui.column(*parts.toTypedArray(), gap = 12), 14))
    }
}

/** Opens the picker for a client that exists, and saves the choice. Then the way of the drop core is asked, when the user may draw it. */
fun assignOdp(app: MainActivity, client: JSONObject) = app.push(PickOdpScreen(app, client) { odp, port ->
    val s = app.session!!
    val id = client.optLong("id")
    val draws = client.optJSONObject("can")?.optBoolean("route") ?: Roles.canEditTopology(s.role)
    val name = client.str("name") ?: ""
    app.background({
        Api.call(s, "PUT", "/api/customers/$id/odp", json("odpId" to odp, "odpPort" to port))
        // Without a place of both there is no way to show yet.
        if (draws && client.place() != null) try { Api.call(s, "GET", "/api/customers/$id/drop") } catch (_: ApiException) { null } else null
    }) { ways ->
        app.toast(tr("Saved"))
        if (ways == null || client.str("odpId") == "$odp" && !client.isNull("dropCore")) app.back() else app.replace(dropScreen(app, id, name))
    }
})

/** Tick the clients that are connected to one ODP. */
class AssignScreen(app: MainActivity, private val odpId: Long, name: String, private val free: Int?) : ListScreen(app, name) {
    private val data = Data { api("GET", "/api/customers") }
    private val chosen = HashSet<Long>()
    private var query = ""
    private var without = true
    private val chips by lazy { FrameLayout(app) }
    private val save by lazy { ui.button("", Style.PRIMARY, R.drawable.ic_check) { store() } }
    override val subtitle get() = tr("Add clients") + (free?.let { " · " + tr("%s free", it) } ?: "")
    override fun refresh() = data.load()
    override fun header(): View = ui.column(ui.search(tr("Name, number, phone, address, ODP…")) { query = it; update() }, chips, save, gap = 10).also { drawChips() }
    private fun drawChips() { chips.removeAllViews(); chips.addView(ui.chips(listOf(ui.chip(tr("Without ODP"), without) { without = true; drawChips(); update() }, ui.chip(tr("All"), !without) { without = false; drawChips(); update() }))) }

    override fun update() {
        val many = free != null && chosen.size > free
        save.text = if (many) tr("Only %d ports are free", free!!) else tr("Connect %d clients", chosen.size)
        ui.enable(save, chosen.isNotEmpty() && !many)
        super.update()
    }

    private fun shown() = data.value?.optJSONArray("customers").map { it }.filter { c ->
        c.str("odpId") != "$odpId" && (!without || c.str("odpId") == null || c.optLong("id") in chosen) &&
            query.split(' ').all { w -> listOf("name", "code", "phone", "address", "odp", "area").any { c.str(it)?.lowercase()?.contains(w) == true } }
    }
    override fun statusKey() = listOf(data.state, shown().isEmpty(), without)
    override fun placeholder() = data.placeholder() ?: if (shown().isEmpty()) ui.empty(if (without) tr("No client without an ODP") else tr("Nothing found"),
        data.value?.optInt("devicesWithoutClient")?.takeIf { it > 0 }?.let { tr("%d devices have no client yet. Add them on the page Clients.", it) } ?: "", R.drawable.ic_users) else null
    override fun rows() = shown().map { c -> val id = c.optLong("id"); clientRow(c, choose = id in chosen) { if (!chosen.remove(id)) chosen += id; update() } }

    private fun store() = app.background({ saveOdp(session, chosen, odpId) }) { app.toast(tr("Saved")); app.back() }
}

/** What can be done with the clients of an ODP: for the map and for the page of the ODP. */
fun odpClientsMenu(app: MainActivity, anchor: View, n: Network, odp: JSONObject, done: () -> Unit) {
    val id = odp.optLong("id")
    val here = n.children(Asset.ODP, id).filter { it.first == Asset.CUSTOMER }.map { it.second }
    val size = odp.num("splitterPorts")?.toInt()
    app.ui.menu(anchor, listOfNotNull(
        Item(tr("Existing clients"), R.drawable.ic_users, sub = tr("Choose from the list")) { app.push(AssignScreen(app, id, n.name(Asset.ODP, odp), size?.let { maxOf(0, it - odp.optInt("usedPorts")) })) },
        Item(tr("New client"), R.drawable.ic_plus, sub = tr("Fill in a new client on this ODP")) { clientForm(app, null, odp = odp) },
        Item(tr("Take a client off"), R.drawable.ic_unplug) { app.ui.menu(anchor, here.sortedWith(compareBy(NATURAL) { it.optString("name") }).map { c -> Item(c.optString("name"), sub = c.str("customerCode") ?: "") { takeOffOdp(app, c.optLong("id"), c.optString("name"), done) } }) }.takeIf { here.isNotEmpty() }))
}

/** The POP area of an area of the map: a choice only when the user has several. */
fun popField(s: Session, pops: List<JSONObject>, now: String, visible: (Map<String, String>) -> Boolean) = if (pops.size < 2 && !Roles.isSuperAdmin(s.role)) null
    else Field("popAreaId", tr("POP area"), Kind.SELECT, now, (if (Roles.isSuperAdmin(s.role)) listOf(Option("", tr("Not yet: only SA(HAL) sees it"))) else emptyList()) + pops.map { Option(it.optString("id"), it.optString("name")) }, required = !Roles.isSuperAdmin(s.role), help = tr("Users of this POP area see everything in it."), visible = visible)
fun loadPops(s: Session) = Api.call(s, "GET", "/api/areas").optJSONArray("list").map { it }

/** Add (`a` null) or change an area of the network. */
fun areaForm(app: MainActivity, n: Network, a: JSONObject?) {
    val s = app.session ?: return
    app.background({ loadPops(s) }) { pops ->
        val fields = listOfNotNull(Field("name", tr("Name"), value = a?.str("name") ?: "", required = true), Field("description", tr("Description"), Kind.LINES, a?.str("description") ?: ""),
            Field("oltId", tr("Its ODPs belong to"), Kind.SELECT, a?.str("oltId") ?: "", listOf(Option("", tr("The OLT of their clients"))) + n.olts.map { Option(it.optString("id"), it.str("name") ?: it.optString("id")) }, help = tr("With an OLT here, the area has the POP area of that OLT.")),
            popField(s, pops, a?.str("popAreaId") ?: "") { it["oltId"].isNullOrEmpty() })
        app.push(object : FormScreen(app, a?.optString("name") ?: tr("Add area"), fields, save = { v ->
            val olt = v["oltId"]!!
            val body = json("name" to v["name"], "description" to v["description"], "oltId" to olt.ifEmpty { JSONObject.NULL })
            if (olt.isEmpty() && "popAreaId" in v) body.put("popAreaId", v["popAreaId"]!!.toLongOrNull() ?: JSONObject.NULL)
            if (a == null) Api.call(s, "POST", if (olt.isEmpty()) "/api/topology/areas" else "/api/topology/olts/${enc(olt)}/areas", body) else Api.call(s, "PATCH", "/api/topology/areas/${a.optLong("id")}", body)
        }) {
            override fun actions() = if (a == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Delete")) {
                app.confirm(tr("Delete %s?", a.optString("name")), tr("All ODPs of this area are deleted too. Their ONUs are kept."), tr("Delete"), danger = true) { app.background({ Api.call(s, "DELETE", "/api/topology/areas/${a.optLong("id")}") }) { app.back() } }
            })
        })
    }
}
