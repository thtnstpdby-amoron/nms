package id.nms.mobile

import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.FrameLayout
import org.json.JSONArray
import org.json.JSONObject

/** ODPs belong to the topology part of the server, the others to its FTTH part. */
fun assetUrl(a: Asset, id: Long) = if (a == Asset.ODP) "/api/topology/odps/$id" else "/api/ftth/${a.path}/$id"

/** All places of one kind, of one OLT or of all. */
class AssetsScreen(app: MainActivity, private val oltId: String?, private var kind: Asset = Asset.ODP) : ListScreen(app, tr("List of all places")) {
    private val network = Data { Network.load(session, oltId) }
    private var query = ""
    private val chips by lazy { FrameLayout(app) }
    override val subtitle get() = oltId?.let { live.olt(it)?.name } ?: ""
    override fun refresh() = network.load()
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add")) {
        val n = network.value ?: return@Action
        when {
            kind == Asset.CUSTOMER && n.canEditClients -> clientForm(app, null)
            kind != Asset.CUSTOMER && n.canEdit -> assetForm(app, kind, JSONObject())
            else -> app.toast(tr("You are not allowed to change this."))
        }
    })
    override fun header(): View = ui.column(ui.search(tr("Search…")) { query = it; update() }, chips, gap = 10).also { drawChips() }
    private fun drawChips() { chips.removeAllViews(); chips.addView(ui.chips(Asset.entries.map { a -> ui.chip(a.label, a == kind) { kind = a; drawChips(); update() } })) }

    private fun items() = network.value?.all(kind).orEmpty().filter { o -> query.isEmpty() || listOf("name", "code", "customerCode", "areaName", "odpName").any { o.str(it)?.lowercase()?.contains(query) == true } }
    override fun statusKey() = network.state + items().isEmpty() + kind
    override fun placeholder() = network.placeholder() ?: if (items().isEmpty()) ui.empty(tr("Nothing found"), icon = kind.icon) else null
    override fun rows(): List<Row> {
        val n = network.value ?: return emptyList()
        return items().map { o ->
            val state = n.state(kind, o)
            Row(n.name(kind, o), assetLine(n, kind, o), healthLabel(state), colors.health(state), icon = kind.iconOf(o), pill = true) { openAsset(app, kind, o.optLong("id"), n.name(kind, o)) }
        }
    }
}

/** One OTB, ODC, ODP or point; and the way from a client to the OLT. */
class AssetScreen(app: MainActivity, private val a: Asset, private val id: Long) : PageScreen(app, a.label) {
    private class Loaded(val network: Network, val full: JSONObject, val ports: JSONObject?, val trace: JSONObject?)
    private val data = Data {
        val n = Network.load(session)
        val light = n.find(a, id) ?: throw ApiException(404, tr("It was deleted, or it is outside your areas."))
        // The list has no phone, address and notes; the single record has.
        val full = if (a == Asset.ODP || a == Asset.POINT) light else try { api("GET", assetUrl(a, id)).optJSONObject(a.kind) ?: light } catch (e: ApiException) { if (e.status == 403) light else throw e }
        Loaded(n, full, if (a == Asset.ODP && n.installed) api("GET", "/api/ftth/odps/$id/ports") else null, if (a == Asset.CUSTOMER) api("GET", "/api/ftth/customers/$id/trace").optJSONObject("trace") else null)
    }
    private val sees get() = Roles.hasOltAccess(role)
    override fun refresh() = data.load()
    override fun state() = data.state

    override fun actions() = listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
        val d = data.value ?: return@Action
        val at = d.full.place()
        val can = if (a == Asset.CUSTOMER) d.network.canEditClients else d.network.canEdit
        ui.menu(v, listOfNotNull(
            Item(tr("Go there"), R.drawable.ic_navigation) { navigate(app, at!!) }.takeIf { at != null },
            Item(tr("Show on the map"), R.drawable.ic_map_pin) { app.push(MapScreen(app, null, a to id)) }.takeIf { at != null },
            Item(tr("Edit"), R.drawable.ic_edit) { editAsset(app, a, d.full) }.takeIf { can },
            Item(if (at == null) tr("Set the position on the map") else tr("Move on the map"), R.drawable.ic_crosshair) { moveAsset(app, a, d.full) }.takeIf { can },
            Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
                app.confirm(tr("Delete %s?", d.network.name(a, d.full)), if (a == Asset.ODP) tr("Its ONUs are kept and are then without an ODP.") else tr("This cannot be undone."), tr("Delete"), danger = true) { app.background({ api("DELETE", assetUrl(a, id)) }) { app.toast(tr("Deleted")); app.back() } }
            }.takeIf { can }).ifEmpty { listOf(Item(tr("Refresh"), R.drawable.ic_refresh) { refresh() }) })
    })

    override fun build() {
        val d = data.value ?: return add(data.placeholder())
        val o = d.full
        val n = d.network
        val light = n.find(a, id) ?: o
        val oltId = light.str("oltId")
        val box = a == Asset.OTB || a == Asset.ODC || a == Asset.ODP
        val state = n.state(a, light)
        add(ui.surface(ui.row(ui.badge(a.iconOf(light), colors.health(state), 52), ui.column(ui.text(n.name(a, o), 18f, bold = true), ui.text(o.str("code") ?: o.str("customerCode") ?: o.str("areaName") ?: a.labelOf(light), 14f, colors.muted), gap = 2), ui.pill(healthLabel(state), colors.health(state)), grow = setOf(1), gap = 12)))
        val parent = n.parent(a, light)
        add(values(
            tr("Address") to o.str("address"), tr("Position") to o.place()?.let { "${it.first}, ${it.second}" }, parent?.first?.label.orEmpty().ifEmpty { "–" } to parent?.let { n.name(it.first, it.second) },
            "OLT" to (n.oltNames(light) ?: if (box) tr("None yet. The first client on it decides.") else null).takeIf { sees }, tr("Area") to o.str("areaName"), tr("Type") to o.str("otbType")?.let(::optionLabel), tr("Cores") to o.str("coreCapacity")?.let { "${o.str("coresUsed") ?: "?"} / $it" }, tr("Output ports") to o.str("capacityPorts"), tr("Splitter") to o.str("splitterConfig"),
            tr("Phone") to o.str("phone"), tr("ODP port") to o.str("odpPort"), "ONU" to o.str("onuIndex").takeIf { sees }?.let { i -> live.onus[oltId ?: ""]?.find { it.index == i }?.name ?: i },
            tr("Installation") to o.str("installationStatus")?.let(::optionLabel), tr("Service") to o.str("serviceStatus")?.let(::optionLabel), tr("Installed on") to o.str("installedOn")?.let(Format::day),
            tr("Description") to o.str("description"), tr("Notes") to (o.str("notes") ?: o.str("technicianNotes"))))

        if (a == Asset.ODP) {
            val size = o.num("splitterPorts")?.toInt()
            if (size != null) {
                val used = d.ports?.optInt("usedPorts") ?: o.optInt("usedPorts")
                heading(tr("Ports"))
                add(ui.card(ui.row(ui.text(tr("%d of %d ports used", used, size), 15f, bold = true)), ui.meter(used.toDouble() / size, if (used >= size) colors.danger else colors.primary)))
            }
        }
        val children = n.children(a, id)
        if (children.isNotEmpty()) {
            heading(if (a == Asset.ODP) tr("Clients") else tr("Connected here"))
            add(group(children.sortedWith(compareBy(NATURAL) { (it.second.str("odpPort") ?: "") + " " + n.name(it.first, it.second) }).map { (k, c) ->
                val s = n.state(k, c)
                Row(n.name(k, c), if (k == Asset.ODP) ports(c) ?: "" else listOfNotNull(c.str("odpPort")?.let { tr("Port %s", it) }, c.str("code") ?: c.str("customerCode")).joinToString(" · "), healthLabel(s), colors.health(s), icon = k.icon, pill = true) { openAsset(app, k, c.optLong("id"), n.name(k, c)) }
            }))
        }
        if (a == Asset.ODP && sees) {
            val onus = n.onus(light)
            onus.map { it.first }.distinct().filter { live.onus[it] == null }.forEach { live.send("get-olt-detail", "id" to it) }
            // An ODP of one OLT gets ONUs of that OLT; otherwise the user says which.
            val one = light.optJSONArray("oltIds").strings().singleOrNull()
            heading("ONU", if (n.canEdit) ui.chip(tr("Assign ONUs"), true) { v -> withOlt(app, v, n, one) { app.push(AssignScreen(app, it, id, n.name(a, o))) } } else null)
            add(if (onus.isEmpty()) ui.text(tr("No ONU is assigned."), 14f, colors.muted) else group(onus.map { (olt, i) ->
                val onu = live.onus[olt]?.find { it.index == i }
                Row(onu?.name ?: i, onu?.pon?.let { "PON $it" } ?: "", onu?.let { statusLabel(it.status) } ?: "", onu?.let { colors.status(it.status) }, icon = R.drawable.ic_onu) { app.push(OnuScreen(app, olt, i, onu?.name ?: i)) }
            }))
        }

        d.trace?.let { t ->
            heading(tr("Way to the OLT"))
            t.optJSONArray("warnings").map { it }.forEach { add(ui.note(it.optString("message"), colors.warning, R.drawable.ic_alert)) }
            add(group(t.optJSONArray("hops").map { h ->
                val kind = h.optString("kind")
                val ok = h.optString("state") == "linked"
                val icon = when (kind) { "onu" -> R.drawable.ic_onu; "olt" -> R.drawable.ic_olt; else -> Asset.valueOf(kind.uppercase()).icon }
                val name = h.str("name") ?: h.str("code") ?: h.str("onuIndex") ?: tr("Not linked")
                val sub = if (!ok) h.str("reason") ?: "" else listOfNotNull(if (kind == "customer") tr("Client") else kind.uppercase(), h.str("port")?.let { tr("Port %s", it) }, h.optJSONObject("pon")?.str("label")?.let { "PON $it" }, h.num("rxPowerDbm")?.let { Format.number(it, "dBm") }).joinToString(" · ")
                Row(if (ok) name else tr("Not linked") + " · " + kind.uppercase(), sub, h.str("health")?.let(::healthLabel) ?: "", h.str("health")?.let { colors.health(it) } ?: if (ok) colors.primary else colors.muted, icon = icon)
            }))
            t.optJSONArray("notes").map { it }.forEach { add(ui.text(it.optString("message"), 13f, colors.muted)) }
        }
    }
}

/** Opens the form of a place; the light record from the list is completed first. */
fun editAsset(app: MainActivity, a: Asset, o: JSONObject) {
    val id = o.optLong("id")
    when (a) {
        Asset.CUSTOMER -> clientForm(app, id)
        Asset.ODP, Asset.POINT -> assetForm(app, a, o)
        else -> app.background({ Api.call(app.session!!, "GET", assetUrl(a, id)).getJSONObject(a.kind) }) { assetForm(app, a, it) }
    }
}

/** Opens the form to add (`old` without id) or change anything but a client. No OLT is asked: the clients decide it. */
fun assetForm(app: MainActivity, a: Asset, old: JSONObject) {
    val s = app.session ?: return
    app.background({ Network.load(s) }) { n ->
        val id = if (old.has("id")) old.optLong("id") else null
        fun v(key: String, other: String = "") = old.str(key) ?: other
        fun choose(kind: Asset) = listOf(Option("", tr("None"))) + n.all(kind).map { Option(it.optString("id"), n.name(kind, it), listOfNotNull(it.str("code"), it.str("areaName"), if (kind == Asset.ODP) ports(it) else null).joinToString(" · ")) }
        fun pick(key: String, label: String, first: String, vararg options: String) = Field(key, label, Kind.SELECT, v(key, first), options.map { Option(it, optionLabel(it)) })
        val status = pick("status", tr("Status"), "active", "planned", "active", "maintenance", "decommissioned")
        val number = setOf("coreCapacity", "coresUsed", "capacityPorts", "splitterPorts", "otbId", "odcId", "areaId")
        val place = Field("place", tr("Place on the map"), Kind.PLACE, placeText(old.place()))
        val areas = n.areas.map { Option(it.optString("id"), it.optString("name"), n.oltName(it.optString("oltId")) ?: "") }
        val area = Field("areaId", tr("Area"), Kind.SELECT, v("areaId"), listOf(Option("", tr("None"))) + areas)
        val owner = Field("oltId", "OLT", Kind.SELECT, v("oltId"), listOf(Option("", tr("Follows the clients"))) + n.olts.map { Option(it.optString("id"), it.str("name") ?: it.optString("id")) }, help = tr("The clients on its ODPs decide the OLT. Choose one only to fix it."))
        val fields: List<Field> = when (a) {
            Asset.OTB -> listOf(Field("code", tr("Code"), value = v("code"), required = true), Field("name", tr("Name"), value = v("name"), required = true), place,
                area, owner, pick("otbType", tr("Type"), "other", "odpd", "rack_mount", "wall_mount", "pole_mount", "outdoor_cabinet", "joint_closure", "other"), status, Field("coreCapacity", tr("Number of cores"), Kind.NUMBER, v("coreCapacity")), Field("coresUsed", tr("Cores used"), Kind.NUMBER, v("coresUsed")),
                Field("address", tr("Address"), value = v("address")), Field("description", tr("Description"), value = v("description")), Field("notes", tr("Notes"), Kind.LINES, v("notes")))
            Asset.ODC -> listOf(Field("code", tr("Code"), value = v("code"), required = true), Field("name", tr("Name"), value = v("name"), required = true), place, area, owner, Field("otbId", "OTB / ODPD", Kind.SELECT, v("otbId"), choose(Asset.OTB)), status,
                Field("capacityPorts", tr("Output ports"), Kind.NUMBER, v("capacityPorts")), Field("splitterConfig", tr("Splitter"), value = v("splitterConfig"), hint = "1:8"), Field("address", tr("Address"), value = v("address")), Field("description", tr("Description"), value = v("description")), Field("notes", tr("Notes"), Kind.LINES, v("notes")))
            Asset.POINT -> listOf(pick("kind", tr("Type"), "closure", "closure", "pole", "pop", "slack", "other"), Field("typeLabel", tr("What is it?"), value = v("typeLabel"), max = 64, visible = { it["kind"] == "other" }),
                Field("name", tr("Name"), value = v("name"), required = true, max = 128), Field("place", tr("Place on the map"), Kind.PLACE, placeText(old.place()), required = true), area, Field("notes", tr("Notes"), Kind.LINES, v("notes")))
            else -> listOfNotNull(Field("name", tr("Name"), value = v("name"), required = true), place,
                Field("areaId", tr("Area"), Kind.SELECT, areas.firstOrNull()?.value ?: "new", areas + Option("new", tr("New area…")), required = true).takeIf { id == null },
                Field("newArea", tr("Name of the new area"), max = 128, required = true, visible = { it["areaId"] == "new" }).takeIf { id == null },
                Field("splitterPorts", tr("Ports"), Kind.SELECT, v("splitterPorts", "4"), listOf("2", "4", "8", "16", "32", "64").map { Option(it) }), Field("odcId", "ODC", Kind.SELECT, v("odcId"), choose(Asset.ODC)).takeIf { n.installed }, Field("description", tr("Description"), value = v("description")).takeIf { id == null || old.has("description") })
        }
        app.push(FormScreen(app, if (id == null) (if (a == Asset.POINT) tr("Add to the map") else tr("Add %s", a.label)) else tr("Edit %s", n.name(a, old)), fields) { f ->
            val body = JSONObject()
            f.forEach { (k, value) -> if (k != "newArea" && k != "place" && !(k == "areaId" && a == Asset.ODP)) body.put(k, if (value.isEmpty()) JSONObject.NULL else if (k in number) value.toLongOrNull() ?: value else value) }
            placeOf(f["place"]!!).let { p -> body.put("latitude", p?.first ?: JSONObject.NULL).put("longitude", p?.second ?: JSONObject.NULL) }
            if (id != null) Api.call(s, "PATCH", assetUrl(a, id), body)
            else if (a == Asset.ODP) {
                val into = if (f["areaId"] == "new") Api.call(s, "POST", "/api/topology/areas", json("name" to f["newArea"])).getJSONObject("area").optString("id") else f["areaId"]
                Api.call(s, "POST", "/api/topology/areas/$into/odps", body)
            } else Api.call(s, "POST", "/api/ftth/${a.path}", body)
        })
    }
}

/** The ODPs with a free port around a point: for a new client. */
class NearestScreen(app: MainActivity, private val olts: List<String>, private val lat: Double, private val lng: Double) : PageScreen(app, tr("ODPs nearby")) {
    private var radius = 250
    private val found = Data { olts.flatMap { api("GET", "/api/ftth/olts/${enc(it)}/nearest-odps?lat=$lat&lng=$lng&radius=$radius").optJSONArray("candidates").map { o -> o } }.distinctBy { it.optLong("id") }.sortedBy { it.optDouble("distanceMeters") } }
    override fun refresh() = found.load()
    override fun state() = listOf(found.state, radius)
    override fun build() {
        add(ui.chips(listOf(100, 250, 500, 1000).map { r -> ui.chip("$r m", r == radius) { radius = r; found.load(); update() } }))
        val list = found.value ?: return add(found.placeholder())
        if (list.isEmpty()) return add(ui.empty(tr("No ODP in this distance"), icon = Asset.ODP.icon))
        add(ui.text(tr("Straight distance, not the length of the cable."), 13f, colors.muted))
        add(group(list.map { o ->
            val full = o.optString("capacity") == "full"
            Row(o.optString("name"), listOfNotNull(Format.number(o.optDouble("distanceMeters"), "m"), o.str("areaName")).joinToString(" · "), if (full) tr("Full") else o.str("freePorts")?.let { tr("%s free", it) } ?: "", if (full) colors.danger else colors.success, icon = Asset.ODP.icon, pill = true) { app.push(AssetScreen(app, Asset.ODP, o.optLong("id"))) }
        }))
    }
}

private val CSV = Asset.entries - Asset.POINT

/** Export and import as CSV files. An import is checked first and saved only as a whole. */
class CsvScreen(app: MainActivity, private val oltId: String, private val canEdit: Boolean, private val canEditClients: Boolean = canEdit) : PageScreen(app, "CSV") {
    private val base = "/api/ftth/olts/${enc(oltId)}"
    private var preview: JSONObject? = null
    /** Administrators bring in clients only. */
    private val kinds = CSV.filter { if (it == Asset.CUSTOMER) canEditClients else canEdit }
    private var kind = kinds.firstOrNull() ?: Asset.OTB
    private var working = false
    override fun state() = listOf(preview, kind, working)

    override fun build() {
        if (working) return add(busy(tr("Checking the file…")))
        preview?.let { return showPreview(it) }
        heading(tr("Export"))
        add(group(CSV.filter { it != Asset.CUSTOMER || canEditClients }.map { a -> Row(a.label, icon = a.icon) { app.download("$base/export?kind=${a.kind}", "${a.kind}.csv", "text/csv") } }))
        if (kinds.isEmpty()) return
        heading(tr("Import"))
        add(ui.text(tr("Import in this order: OTB, ODC, ODP, clients. Existing records are never changed."), 14f, colors.muted))
        add(ui.surface(ui.row(ui.text(tr("The file contains"), 15f), ui.select(kind.label) { v -> ui.menu(v, kinds.map { a -> Item(a.label, a.icon, selected = a == kind) { kind = a; update() } }) }, grow = setOf(0), gap = 10), 14))
        add(ui.row(ui.button(tr("Empty template"), icon = R.drawable.ic_download) { app.download("$base/import/template?kind=${kind.kind}", "template-${kind.kind}.csv", "text/csv") },
            ui.button(tr("Choose a file"), Style.PRIMARY, R.drawable.ic_upload) { app.pickFile(onPick = ::check) }, grow = setOf(0, 1), gap = 10))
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

/** The whole network, of all OLTs or of one: by area, or by cable from OTB to ODP. */
class TopologyScreen(app: MainActivity, private var oltId: String?) : PageScreen(app, tr("Topology")) {
    private val all = Data { Network.load(session) }
    private val linked = Data { oltId?.let { id -> api("GET", "/api/topology/olts/${enc(id)}/routers").optJSONArray("routerIds").strings() }.orEmpty() }
    private var byCable = false
    /** Next to the boxes of the chosen OLT also those that belong to none yet. */
    private var showFree = false
    private var query = ""
    private val list by lazy { FrameLayout(app) }

    override val subtitle get() = oltId?.let { live.olt(it)?.name } ?: tr("All OLTs")
    override val poll = true
    override fun refresh() { all.load(); if (superAdmin && oltId != null) linked.load() }
    override fun state() = listOf(all.state, linked.value, oltId, byCable, showFree)
    override fun actions() = listOf(
        Action(R.drawable.ic_map_pin, tr("Map")) { app.push(MapScreen(app, oltId)) },
        Action(R.drawable.ic_plus, tr("Add")) { v ->
            val n = all.value ?: return@Action
            showFree = true          // what is added has no client and so no OLT yet
            ui.menu(v, listOf(Item(tr("Area"), R.drawable.ic_map_pin) { area(n, null) }) + listOf(Asset.ODP, Asset.ODC, Asset.OTB).filter { it == Asset.ODP || n.installed }.map { a -> Item(a.label, a.icon) { assetForm(app, a, JSONObject()) } })
        })

    override fun build() {
        val n = all.value ?: return add(all.placeholder())
        fun mine(o: JSONObject) = mine(n, o)
        val odps = n.all(Asset.ODP).filter(::mine)
        val used = odps.sumOf { it.optInt("usedPorts") }
        val size = odps.sumOf { it.optInt("splitterPorts") }
        if (n.olts.size > 1) add(ui.chips(listOf(ui.chip(tr("All OLTs"), oltId == null) { choose(null) }) + n.olts.map { o -> ui.chip(o.optString("name"), oltId == o.optString("id")) { choose(o.optString("id")) } }))
        fun fact(label: String, value: String) = ui.surface(ui.column(ui.text(value, 20f, bold = true), ui.text(label, 13f, colors.muted), gap = 3), 14)
        fun count(a: Asset) = "${n.all(a).count(::mine)}"
        add(ui.grid(listOf(fact("OTB", count(Asset.OTB)), fact("ODC", count(Asset.ODC)), fact("ODP", count(Asset.ODP)), fact(tr("Clients"), count(Asset.CUSTOMER)), fact(tr("Areas"), "${areasOf(n).size}"), fact(tr("Ports used"), if (size == 0) "–" else "${used * 100 / size}%")), 3, 10))
        if (oltId == null && n.withoutOdp > 0) add(group(listOf(Row(tr("%d ONUs without ODP", n.withoutOdp), tr("Open an ODP to assign them."), icon = R.drawable.ic_onu, tone = colors.warning))))
        if (superAdmin && oltId != null) add(group(listOf(Row(tr("Linked routers"), linked.value?.let { ids -> ids.mapNotNull { live.router(it)?.name }.joinToString().ifEmpty { tr("None") } } ?: tr("Loading…"), icon = R.drawable.ic_router) { routers() })))
        add(ui.search(tr("Search…")) { query = it; drawList(n) }.apply { if (query.isNotEmpty()) setText(query) })
        add(ui.chips(listOf(ui.chip(tr("By area"), !byCable) { byCable = false; update() }, ui.chip(tr("By cable (OTB, ODC, ODP)"), byCable) { byCable = true; update() }) +
            listOfNotNull(if (oltId == null) null else ui.chip(tr("Also without an OLT"), showFree) { showFree = !showFree; update() })))
        (list.parent as? android.view.ViewGroup)?.removeView(list)
        add(list)
        drawList(n)
    }

    private fun mine(n: Network, o: JSONObject) = oltId.let { it == null || n.serves(o, it) || (showFree && n.free(o)) }
    private fun areasOf(n: Network) = n.areas.filter { a -> mine(n, a) || n.all(Asset.ODP).any { it.optLong("areaId") == a.optLong("id") && mine(n, it) } }

    private fun choose(id: String?) { oltId = id; if (superAdmin && id != null) linked.load(); app.showBar(); update() }

    private fun drawList(n: Network) {
        val box = ui.column()
        fun put(v: View, gap: Int = 12) = box.addView(v, android.widget.LinearLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = if (box.childCount == 0) 0 else ui.dp(gap) })
        fun mine(o: JSONObject) = mine(n, o)
        fun hit(a: Asset, o: JSONObject) = query.isEmpty() || listOfNotNull(n.name(a, o), o.str("code"), o.str("areaName")).any { it.lowercase().contains(query) }
        fun row(a: Asset, o: JSONObject): Row { val s = n.state(a, o); return Row(n.name(a, o), if (a == Asset.ODP) ports(o) ?: "" else listOfNotNull(o.str("code"), tr("%d connected", n.children(a, o.optLong("id")).size)).joinToString(" · "), healthLabel(s), colors.health(s), icon = a.icon, pill = true) { openAsset(app, a, o.optLong("id"), "") } }
        val odps = n.all(Asset.ODP).filter { mine(it) && hit(Asset.ODP, it) }.sortedWith(compareBy(NATURAL) { it.optString("name") })
        val several = oltId == null && n.olts.size > 1
        if (byCable) {
            val odcs = n.all(Asset.ODC).filter(::mine)
            fun branch(title: String, odc: JSONObject?, children: List<JSONObject>) { put(ui.heading(title), 18); put(group(listOfNotNull(odc?.let { row(Asset.ODC, it) }) + children.map { row(Asset.ODP, it) })) }
            val otbs = n.all(Asset.OTB).filter(::mine)
            for (t in otbs + listOf(null)) for (c in odcs.filter { x -> if (t == null) n.parent(Asset.ODC, x) == null else x.optLong("otbId", -1) == t.optLong("id") }) {
                val below = odps.filter { it.optLong("odcId", -1) == c.optLong("id") }
                if (below.isNotEmpty() || hit(Asset.ODC, c)) branch((t?.let { n.name(Asset.OTB, it) } ?: tr("No OTB")) + " › " + n.name(Asset.ODC, c), c, below)
            }
            otbs.filter { t -> hit(Asset.OTB, t) }.takeIf { it.isNotEmpty() }?.let { put(ui.heading("OTB"), 18); put(group(it.map { t -> row(Asset.OTB, t) })) }
            odps.filter { n.parent(Asset.ODP, it) == null }.takeIf { it.isNotEmpty() }?.let { branch(tr("ODPs without an ODC"), null, it) }
        } else for (a in areasOf(n).sortedBy { it.optString("name") }) {
            val here = odps.filter { it.optLong("areaId") == a.optLong("id") }
            if (query.isNotEmpty() && here.isEmpty()) continue
            put(ui.heading(listOfNotNull(a.optString("name"), n.oltName(a.optString("oltId")).takeIf { several }).joinToString(" · "), ui.iconButton(R.drawable.ic_edit, tr("Edit"), colors.muted) { area(n, a) }), 18)
            put(if (here.isEmpty()) ui.text(tr("No ODP yet."), 14f, colors.muted) else group(here.map { row(Asset.ODP, it) }))
        }
        if (box.childCount == 0) put(if (query.isNotEmpty()) ui.empty(tr("Nothing found"), icon = R.drawable.ic_topology) else if (byCable) ui.empty(tr("Nothing here yet"), icon = R.drawable.ic_topology) else ui.empty(tr("No areas yet"), tr("An area groups the ODPs of a village or street. Start with “Add”."), R.drawable.ic_map_pin))
        list.removeAllViews()
        list.addView(box)
    }

    private fun routers() {
        val olt = oltId ?: return
        val now = linked.value ?: return
        app.push(FormScreen(app, tr("Linked routers"), listOf(Field("routerIds", tr("Routers"), Kind.MANY, now.joinToString("\n"), live.routers.orEmpty().map { Option(it.id, it.name) })), intro = tr("The PPPoE sessions of these routers are matched with the ONUs of this OLT.")) { v ->
            Api.call(app.session!!, "PUT", "/api/topology/olts/${enc(olt)}/routers", json("routerIds" to JSONArray(v["routerIds"]!!.split("\n").filter { it.isNotEmpty() })))
        })
    }

    private fun area(n: Network, a: JSONObject?) = app.push(object : FormScreen(app, a?.optString("name") ?: tr("Add area"), listOf(Field("name", tr("Name"), value = a?.str("name") ?: "", required = true), Field("description", tr("Description"), Kind.LINES, a?.str("description") ?: ""),
        Field("oltId", tr("Its ODPs belong to"), Kind.SELECT, a?.str("oltId") ?: "", listOf(Option("", tr("The OLT of their clients"))) + n.olts.map { Option(it.optString("id"), it.str("name") ?: it.optString("id")) })), save = { v ->
        val olt = v["oltId"]!!
        val body = json("name" to v["name"], "description" to v["description"], "oltId" to olt.ifEmpty { JSONObject.NULL })
        if (a == null) Api.call(app.session!!, "POST", if (olt.isEmpty()) "/api/topology/areas" else "/api/topology/olts/${enc(olt)}/areas", body) else Api.call(app.session!!, "PATCH", "/api/topology/areas/${a.optLong("id")}", body)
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
