package id.nms.mobile

import android.view.View
import android.widget.FrameLayout
import org.json.JSONObject

private val VENDORS = listOf("cdata" to "C-Data", "hsgq" to "HSGQ", "hsairpo" to "HSAirpo", "hioso" to "Hioso", Roles.ZTE to "ZTE C300/C320")

class OltsScreen(app: MainActivity) : PageScreen(app, "OLT") {
    private var query = ""
    override fun state() = listOf(live.olts, query)
    override fun actions() = if (superAdmin) listOf(Action(R.drawable.ic_plus, tr("Add OLT")) { app.push(oltForm(app, null)) }) else emptyList()

    override fun build() {
        val olts = live.olts ?: return add(busy())
        if (olts.isEmpty()) return add(ui.empty(tr("No OLTs"), tr("No OLTs are assigned to your areas."), R.drawable.ic_olt))
        add(connectedSummary(olts.count { isUp(it.status) }, olts.size, tr("ONUs online") to "${olts.sumOf { it.online }} / ${olts.sumOf { it.total }}", tr("Weak signal") to "${olts.sumOf { it.weak }}"))
        olts.sortedBy { isUp(it.status) }.forEach { add(oltCard(it)) }
    }
}

fun oltForm(app: MainActivity, old: JSONObject?): FormScreen {
    val keep = tr("Leave empty to keep the current one.")
    fun v(key: String, other: String = "") = old?.str(key) ?: other
    val zte: (Map<String, String>) -> Boolean = { it["vendorProfile"] == Roles.ZTE }
    return FormScreen(app, if (old == null) tr("Add OLT") else tr("Edit OLT"), listOf(
        Field("name", tr("Name"), value = v("name"), required = true),
        Field("ip", tr("IP address"), value = v("ip"), required = true),
        areaField(v("area"), emptyList()),
        Field("vendorProfile", tr("Brand"), Kind.SELECT, v("vendorProfile", "cdata"), VENDORS.map { Option(it.first, it.second) }),
        Field("snmpVersion", "SNMP", Kind.SELECT, v("snmpVersion", "2c"), listOf(Option("2c", "SNMPv2c"), Option("1", "SNMPv1"))),
        Field("port", tr("SNMP port"), Kind.NUMBER, v("port", "161"), required = true),
        Field("community", "Community", Kind.PASSWORD, required = old == null, help = if (old == null) "" else keep),
        Field("sshUsername", tr("SSH username"), value = v("sshUsername"), visible = zte, help = tr("Needed for registration and configuration.")),
        Field("sshPassword", tr("SSH password"), Kind.PASSWORD, visible = zte, help = if (old?.optBoolean("hasSshPassword") == true) keep else ""),
        Field("enablePassword", tr("Enable password"), Kind.PASSWORD, visible = zte, help = if (old?.optBoolean("hasEnablePassword") == true) keep else ""),
        Field("sshPort", tr("SSH port"), Kind.NUMBER, v("sshPort", "22"), visible = zte)),
        load = { app.background({ Api.call(app.session!!, "GET", "/api/areas").optJSONArray("areas").strings() }) { form.options("area", it.map { a -> Option(a) }) } }) { f ->
        val data = json("name" to f["name"], "ip" to f["ip"], "area" to f["area"], "vendorProfile" to f["vendorProfile"], "snmpVersion" to f["snmpVersion"], "port" to f["port"]!!.toInt(), "community" to f["community"],
            "sshUsername" to f["sshUsername"], "sshPassword" to f["sshPassword"], "enablePassword" to f["enablePassword"], "sshPort" to (f["sshPort"]?.toIntOrNull() ?: 22))
        if (old == null) app.live!!.command("add-olt", "data" to data) else app.live!!.command("edit-olt", "id" to old.str("id"), "data" to data)
    }
}

/** One OLT: its state and the way to all its pages. */
class OltScreen(app: MainActivity, private val id: String, name: String) : PageScreen(app, name) {
    private val zteAdmin get() = superAdmin && live.olt(id)?.vendor == Roles.ZTE
    private val unsaved = Data { live.ask("olt-get-unsaved", 30, "oltId" to id).optJSONArray("data").map { it } }

    override val subtitle get() = live.olt(id)?.let { listOfNotNull(it.ip, it.area).joinToString(" · ") } ?: ""
    override val poll = true
    override fun state() = listOf(live.olt(id), live.onus[id]?.size, unsaved.value?.size)
    override fun refresh() {
        live.send("get-olt-detail", "id" to id)
        if (zteAdmin && live.connected) unsaved.load()
    }

    override fun actions() = listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
        val olt = live.olt(id) ?: return@Action
        val up = isUp(olt.status)
        ui.menu(v, listOfNotNull(
            Item("Ping", R.drawable.ic_activity) { app.push(PingScreen(app, "olt", id, olt.name, olt.ip)) },
            Item(tr("Save to flash"), R.drawable.ic_save) { saveToFlash(app, id) { refresh() } }.takeIf { zteAdmin },
            Item(tr("Test SSH"), R.drawable.ic_terminal) { testSsh() }.takeIf { zteAdmin },
            Item(if (up) tr("Disconnect") else tr("Connect"), if (up) R.drawable.ic_unplug else R.drawable.ic_plug) {
                app.confirm(if (up) tr("Disconnect %s?", olt.name) else tr("Connect %s?", olt.name), if (up) tr("Monitoring stops until it is connected again. The device itself is not changed.") else tr("The server connects to this device again."), if (up) tr("Disconnect") else tr("Connect")) {
                    app.command(if (up) "disconnect-olt" else "connect-olt", "id" to id)
                }
            }.takeIf { superAdmin },
            Item(tr("Edit"), R.drawable.ic_edit) { credentials(app, "olt", id) { app.push(oltForm(app, it)) } }.takeIf { superAdmin },
            Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
                app.confirm(tr("Delete %s?", olt.name), tr("It is removed from the NMS. The device itself is not changed."), tr("Delete"), danger = true) { app.command("delete-olt", "id" to id, success = tr("Deleted")) { app.back() } }
            }.takeIf { superAdmin }))
    })

    private fun testSsh() {
        app.toast(tr("Testing the SSH connection…"))
        app.background({ live.ask("olt-ssh-test", 60, "oltId" to id) }) { app.toast(tr("SSH works.")) }
    }

    override fun build() {
        val olt = live.olt(id) ?: return add(if (live.olts == null) busy() else ui.empty(tr("This OLT is not available"), tr("It was deleted, or it is outside your areas."), R.drawable.ic_olt))
        val ring = Ring(ui, listOf(olt.online to colors.success, olt.offline to colors.danger, maxOf(0, olt.total - olt.online - olt.offline) to colors.muted), "${olt.online}", tr("of %d online", olt.total))
        val facts = ui.column(ui.row(ui.pill(statusLabel(olt.status), colors.status(olt.status))), fact(R.drawable.ic_wifi_off, tr("Offline"), olt.offline, colors.danger), fact(R.drawable.ic_signal, tr("Weak signal"), olt.weak, colors.warning),
            fact(R.drawable.ic_info, tr("Unknown"), olt.unknown, colors.muted), gap = 8)
        add(ui.surface(ui.row(FrameLayout(app).apply { addView(ring, FrameLayout.LayoutParams(ui.dp(120), ui.dp(120))) }, facts, grow = setOf(1), gap = 20), 18))

        val waiting = unsaved.value.orEmpty().size
        if (zteAdmin && waiting > 0) {
            if (olt.rebootAlert) {
                add(ui.note(tr("The OLT restarted and lost %d changes that were not saved to flash.", waiting), colors.danger, R.drawable.ic_alert))
                add(ui.button(tr("Apply the lost changes again"), Style.PRIMARY, R.drawable.ic_rotate) { recover() }, 8)
            } else {
                add(ui.note(tr("%d changes are not saved to flash. They are lost when the OLT restarts.", waiting), colors.warning, R.drawable.ic_alert))
                add(ui.button(tr("Save to flash"), icon = R.drawable.ic_save) { saveToFlash(app, id) { refresh() } }, 8)
            }
        }

        val modules = Roles.oltModules(role, olt.vendor).map { m ->
            val (icon, label) = when (m) {
                Module.ONUS -> R.drawable.ic_onu to "ONU"
                Module.MAP -> R.drawable.ic_map_pin to tr("FTTH map")
                Module.TOPOLOGY -> R.drawable.ic_topology to tr("Topology")
                Module.PON -> R.drawable.ic_grid to tr("PON ports")
                Module.DISCOVERY -> R.drawable.ic_radar to tr("New ONUs")
                Module.REGISTER -> R.drawable.ic_plus_circle to tr("Register ONU")
                Module.PROFILES -> R.drawable.ic_sliders to tr("Profiles & VLAN")
                Module.HISTORY -> R.drawable.ic_history to tr("Change history")
            }
            ui.surface(ui.column(ui.row(ui.badge(icon, colors.primary, 42)), ui.text(label, 14f, bold = true), gap = 10), 14).apply {
                foreground = ui.ripple(null, 18)
                setOnClickListener { open(m) }
            }
        }
        add(ui.grid(modules, if (modules.size > 4) 3 else 2))
    }

    private fun fact(icon: Int, label: String, n: Int, color: Int) = ui.row(ui.icon(icon, if (n > 0) color else colors.muted, 18), ui.text(label, 14f, colors.muted), ui.text("$n", 16f, bold = true), grow = setOf(1), gap = 8)

    private fun open(m: Module) = app.push(when (m) {
        Module.ONUS -> OnusScreen(app, id)
        Module.MAP -> MapScreen(app, id)
        Module.TOPOLOGY -> TopologyScreen(app, id)
        Module.PON -> PonScreen(app, id)
        Module.DISCOVERY -> DiscoveryScreen(app, id)
        Module.REGISTER -> RegisterStart.open(app, id)
        Module.PROFILES -> ProfilesScreen(app, id)
        Module.HISTORY -> JobsScreen(app, id, null)
    })

    private fun recover() = app.confirm(tr("Apply the lost changes again?"), tr("%d changes are sent to the OLT again, one after another.", unsaved.value.orEmpty().size), tr("Apply")) {
        app.toast(tr("Please wait…"))
        app.background({ live.ask("olt-recover-unsaved", 300, "oltId" to id).optJSONObject("data") ?: JSONObject() }) {
            app.toast(tr("%d of %d changes applied.", it.optInt("recovered"), it.optInt("total")))
            refresh()
        }
    }
}

fun saveToFlash(app: MainActivity, oltId: String, then: () -> Unit) = app.confirm(tr("Save to flash?"), tr("The changes then survive a restart of the OLT. This takes up to a minute; the OLT keeps working."), tr("Save")) {
    app.toast(tr("Saving to flash…"))
    app.background({ app.live!!.ask("olt-write-flash", 120, "oltId" to oltId).optJSONObject("data") ?: JSONObject() }) {
        app.toast(if (it.optString("status") == "success") tr("Saved to flash.") else tr("Saving to flash failed: %s", it.optJSONObject("failure")?.str("error") ?: it.optString("status")))
        then()
    }
}

/** All ONUs of an OLT with search, filters and sorting. `pon` limits it to one port. */
class OnusScreen(app: MainActivity, private val oltId: String, private var pon: String? = null) : ListScreen(app, "ONU") {
    private enum class Show { ALL, ONLINE, OFFLINE, LOS, WEAK, NO_ODP }
    private enum class Sort { PON, NAME, SIGNAL }
    private var show = Show.ALL
    private var sort = Sort.PON
    private var query = ""
    private val chips by lazy { FrameLayout(app) }
    private val count by lazy { ui.text("", 13f, colors.muted) }

    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override val poll = true
    override fun refresh() { live.send("get-olt-detail", "id" to oltId) }
    override fun actions() = listOf(refreshAction())

    override fun header(): View = ui.column(ui.search(tr("Name, serial, ODP, PPPoE…")) { query = it; update() }, chips, count, gap = 10).also { drawChips() }

    private fun label(s: Show) = when (s) { Show.ALL -> tr("All states"); Show.ONLINE -> tr("Online"); Show.OFFLINE -> tr("Not online"); Show.LOS -> "LOS"; Show.WEAK -> tr("Weak signal"); Show.NO_ODP -> tr("Without ODP") }
    private fun label(s: Sort) = when (s) { Sort.PON -> tr("Sort: PON"); Sort.NAME -> tr("Sort: name"); Sort.SIGNAL -> tr("Sort: signal") }

    private fun drawChips() {
        fun changed() { drawChips(); update() }
        chips.removeAllViews()
        chips.addView(ui.chips(listOf(
            ui.chip(label(show), show != Show.ALL, chevron = true) { v -> ui.menu(v, Show.entries.map { s -> Item(label(s), selected = s == show) { show = s; changed() } }) },
            ui.chip(pon?.let { "PON $it" } ?: tr("All PON ports"), pon != null, chevron = true) { v ->
                val ports = live.onus[oltId].orEmpty().mapNotNull { it.pon }.distinct().sortedWith(NATURAL)
                ui.menu(v, listOf(Item(tr("All PON ports"), selected = pon == null) { pon = null; changed() }) + ports.map { p -> Item("PON $p", selected = p == pon) { pon = p; changed() } })
            },
            ui.chip(label(sort), false, chevron = true) { v -> ui.menu(v, Sort.entries.map { s -> Item(label(s), selected = s == sort) { sort = s; changed() } }) })))
    }

    private fun matches(o: Onu) = when (show) {
        Show.ALL -> true
        Show.ONLINE -> o.status == "online"
        Show.OFFLINE -> o.status != "online"
        Show.LOS -> o.status == "los"
        Show.WEAK -> o.weak
        Show.NO_ODP -> o.text("odpName") == null
    } && (pon == null || o.pon == pon) && (query.isEmpty() || o.name.lowercase().contains(query) || SEARCH.any { o.text(it)?.lowercase()?.contains(query) == true })

    override fun statusKey() = live.onus[oltId]?.isEmpty()
    override fun placeholder() = live.onus[oltId].let { if (it == null) busy() else if (it.isEmpty()) ui.empty(tr("No ONUs"), icon = R.drawable.ic_onu) else null }

    override fun rows(): List<Row> {
        val all = live.onus[oltId].orEmpty()
        val shown = all.filter(::matches).let { l ->
            when (sort) {
                Sort.PON -> l.sortedWith(compareBy(NATURAL) { (it.pon ?: "") + " " + it.index })
                Sort.NAME -> l.sortedBy { it.name.lowercase() }
                Sort.SIGNAL -> l.sortedBy { it.rxDbm ?: 0.0 }
            }
        }
        count.text = tr("%d of %d ONUs", shown.size, all.size)
        return shown.map { o ->
            Row(o.name, listOfNotNull(o.pon?.let { "PON $it" } ?: o.index, o.text("odpName"), o.text("pppoeUsername")).joinToString(" · "),
                statusLabel(o.status) + (o.rxDbm?.let { "\n" + Format.number(it, "dBm") } ?: ""), if (o.weak) colors.warning else colors.status(o.status), icon = R.drawable.ic_onu) { app.push(OnuScreen(app, oltId, o.index, o.name)) }
        }
    }

    private companion object { val SEARCH = listOf("index", "ponLabel", "serial", "displaySerial", "mac", "odpName", "areaName", "pppoeUsername", "arpIp", "description") }
}

val Onu.pon get() = text("ponLabel") ?: text("ponId")

/** "1/2" before "1/10". */
val NATURAL = Comparator<String> { a, b ->
    val x = NUMBERS.findAll(a).map { it.value.toLong() }.toList()
    val y = NUMBERS.findAll(b).map { it.value.toLong() }.toList()
    (0 until minOf(x.size, y.size)).map { x[it].compareTo(y[it]) }.firstOrNull { it != 0 } ?: a.compareTo(b)
}
private val NUMBERS = Regex("\\d{1,18}")

/** Every PON port as a tile, coloured by the state of its ONUs. */
class PonScreen(app: MainActivity, private val oltId: String) : PageScreen(app, tr("PON ports")) {
    private val zte get() = live.olt(oltId)?.vendor == Roles.ZTE
    private val cards = Data { live.ask("olt-get-cards", 60, "oltId" to oltId).optJSONObject("data")?.optJSONArray("cards").map { it } }
    private val labels = Data { live.ask("olt-pon-label-list", 20, "oltId" to oltId).optJSONObject("data")?.optJSONArray("labels").map { it } }

    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override val poll = true
    override fun refresh() {
        live.send("get-olt-detail", "id" to oltId)
        if (!live.connected) return
        labels.load()
        if (zte && cards.value == null) cards.load()
    }
    override fun state() = listOf(live.onus[oltId]?.map { listOf(it.pon, it.status, it.weak) }, cards.state, labels.value)

    override fun build() {
        val onus = live.onus[oltId] ?: return add(busy())
        val byPort = onus.groupBy { it.pon ?: "?" }
        val all = cards.value.orEmpty().filter { it.optBoolean("isPon") }.flatMap { c -> (1..c.optInt("ports")).map { "${c.optInt("slot")}/$it" } }
        val ports = (byPort.keys + all).distinct().sortedWith(NATURAL)
        if (cards.error != null) add(ui.note(tr("The cards could not be read. Only ports with ONUs are shown.") + "\n" + cards.error, colors.warning))
        if (ports.isEmpty()) return add(ui.empty(tr("No PON ports"), icon = R.drawable.ic_grid))
        add(ui.chips(listOf(ui.pill(tr("Online"), colors.success), ui.pill(tr("Partly down or weak"), colors.warning), ui.pill(tr("All down"), colors.danger), ui.pill(tr("Empty"), colors.muted))))
        ports.groupBy { it.substringBeforeLast('/', "") }.forEach { (slot, list) ->
            if (slot.isNotEmpty()) heading(tr("Slot %s", slot) + (cards.value?.find { it.optString("slot") == slot }?.str("realType")?.let { " · $it" } ?: ""))
            add(ui.grid(list.map { p -> tile(p, byPort[p].orEmpty()) }, 3, 10))
        }
    }

    private fun label(port: String) = labels.value.orEmpty().find { "${it.optInt("slot")}/${it.optInt("pon")}" == port }

    private fun tile(port: String, onus: List<Onu>): View {
        val on = onus.count { it.status == "online" }
        val color = when { onus.isEmpty() -> colors.muted; on == 0 -> colors.danger; on < onus.size || onus.any { it.weak } -> colors.warning; else -> colors.success }
        val views = listOfNotNull(ui.row(ui.text(port, 15f, bold = true), ui.dot(color), grow = setOf(0)), ui.text("$on/${onus.size}", 13f, colors.muted),
            if (onus.isEmpty()) null else ui.meter(on.toDouble() / onus.size, color), label(port)?.str("lineName")?.let { ui.text(it, 12f, colors.muted).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END } })
        return ui.surface(ui.column(*views.toTypedArray(), gap = 5), 12).apply {
            foreground = ui.ripple(null, 18)
            contentDescription = "PON $port, $on/${onus.size}"
            setOnClickListener { v -> ui.menu(v, listOf(
                Item(tr("Show the ONUs"), R.drawable.ic_onu) { app.push(OnusScreen(app, oltId, port)) },
                Item(tr("Line name and place"), R.drawable.ic_tag) { edit(port) })) }
        }
    }

    private fun edit(port: String) {
        val old = label(port)
        val at = port.split("/").mapNotNull { it.toIntOrNull() }
        if (at.size < 2) return app.toast(tr("This port has no slot number."))
        val key = arrayOf<Pair<String, Any?>>("oltId" to oltId, "frame" to (old?.optInt("frame") ?: 1), "slot" to at[at.size - 2], "pon" to at.last())
        app.push(object : FormScreen(app, "PON $port", listOf(
            Field("lineName", tr("Line name"), value = old?.str("lineName") ?: "", required = true, max = 64),
            Field("location", tr("Place"), value = old?.str("location") ?: "", max = 128),
            Field("note", tr("Note"), Kind.LINES, old?.str("note") ?: "", max = 256)), save = { v -> app.live!!.askOk(if (old == null) "olt-pon-label-create" else "olt-pon-label-update", 20, *key, *v.map { it.key to it.value }.toTypedArray()) }) {
            override fun actions() = if (old == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Delete")) {
                app.confirm(tr("Delete %s?", old.optString("lineName")), tr("Only the name is deleted. The port is not changed."), tr("Delete"), danger = true) { app.background({ app.live!!.askOk("olt-pon-label-delete", 20, *key) }) { app.back() } }
            })
        })
    }
}

/** Like `ask`, and turns a refused value ("validation") into an error. */
fun Live.askOk(action: String, seconds: Long, vararg fields: Pair<String, Any?>): JSONObject {
    val data = ask(action, seconds, *fields).optJSONObject("data") ?: return JSONObject()
    if (data.has("ok") && !data.optBoolean("ok")) throw ApiException(-1, data.optJSONObject("validation")?.str("message") ?: data.str("error") ?: tr("The server refused the request."), data)
    return data
}
