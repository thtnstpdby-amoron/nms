package id.nms.mobile

import android.view.View
import android.widget.FrameLayout
import org.json.JSONObject

class RoutersScreen(app: MainActivity) : PageScreen(app, tr("Routers")) {
    override fun state() = live.routers
    override fun actions() = if (superAdmin) listOf(Action(R.drawable.ic_plus, tr("Add router")) { app.push(routerForm(app, null)) }) else emptyList()

    override fun build() {
        val routers = live.routers ?: return add(busy())
        if (routers.isEmpty()) return add(ui.empty(tr("No routers"), tr("No routers are assigned to your areas."), R.drawable.ic_router))
        val on = routers.filter { isUp(it.status) }
        add(connectedSummary(on.size, routers.size, tr("Download") to Format.bits(on.sumOf { it.rx }), tr("Upload") to Format.bits(on.sumOf { it.tx })))
        routers.sortedBy { isUp(it.status) }.forEach { r ->
            val color = colors.status(r.status)
            val top = ui.row(ui.badge(R.drawable.ic_router, color), ui.column(ui.text(r.name, 16f, bold = true), ui.text(listOfNotNull(r.ip, r.area).joinToString(" · "), 13f, colors.muted), gap = 2),
                ui.pill(statusLabel(r.status), color), grow = setOf(1), gap = 12)
            val card = if (!isUp(r.status)) ui.card(top) else ui.card(top, ui.row(
                ui.text("↓ " + Format.bits(r.rx), 14f), ui.text("↑ " + Format.bits(r.tx), 14f), ui.text("CPU ${r.cpu}% · RAM ${r.mem}%", 12f, colors.muted), grow = setOf(0, 1)))
            add(card.apply { foreground = ui.ripple(null, 18); setOnClickListener { app.push(RouterScreen(app, r.id, r.name)) } })
        }
    }
}

fun areaField(value: String, areas: List<String>) = Field("area", tr("POP area"), Kind.SELECT, value, areas.map { Option(it) }, required = true)

private fun FormScreen.loadAreas() = app.background({ Api.call(app.session!!, "GET", "/api/areas").optJSONArray("areas").strings() }) { form.options("area", it.map { a -> Option(a) }) }

fun routerForm(app: MainActivity, old: JSONObject?) = FormScreen(app, if (old == null) tr("Add router") else tr("Edit router"), listOf(
    Field("name", tr("Name"), value = old?.str("name") ?: "", required = true),
    Field("ip", tr("IP address"), value = old?.str("ip") ?: "", required = true),
    Field("port", tr("API port"), Kind.NUMBER, old?.str("port") ?: "8728", required = true),
    Field("username", tr("Username"), value = old?.str("username") ?: "", required = true),
    Field("password", tr("Password"), Kind.PASSWORD, required = old == null, help = if (old == null) "" else tr("Leave empty to keep the current one.")),
    areaField(old?.str("area") ?: "", emptyList())), load = { loadAreas() }) { v ->
    val data = json("name" to v["name"], "ip" to v["ip"], "port" to v["port"]!!.toInt(), "username" to v["username"], "password" to v["password"], "area" to v["area"])
    if (old == null) app.live!!.command("add-router", "data" to data) else app.live!!.command("edit-router", "id" to old.str("id"), "data" to data)
}

class RouterScreen(app: MainActivity, private val id: String, name: String) : PageScreen(app, name) {
    private var wanted = false
    private var window = "1 Hour"
    private var chart: FrameLayout? = null
    private var chartOf: Any? = null
    private var chosen: String? = null

    private val router get() = live.router(id)
    private val interfaces get() = live.list("router-detail", id)
    private val main get() = chosen ?: interfaces?.let { l -> (l.filter { it.optString("type") == "ether" }.ifEmpty { l }).maxByOrNull { it.optDouble("rxSpeed", 0.0) + it.optDouble("txSpeed", 0.0) }?.optString("name") }

    override val subtitle get() = router?.let { listOfNotNull(it.ip, it.area).joinToString(" · ") } ?: ""
    override val poll = true
    override fun state() = listOf(router, interfaces?.map { listOf(it.optString("name"), it.optBoolean("running"), it.optBoolean("disabled"), it.optDouble("rxSpeed"), it.optDouble("txSpeed")) }, chosen, window)
    override fun refresh() { live.send("get-router-detail", "id" to id); history() }
    private fun history() { main?.let { live.send("get-interface-history", "routerId" to id, "interface" to it, "window" to window) } }

    override fun actions() = listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
        val r = router ?: return@Action
        val up = isUp(r.status)
        ui.menu(v, listOfNotNull(
            Item("Ping", R.drawable.ic_activity) { app.push(PingScreen(app, "router", id, r.name, r.ip)) },
            Item(tr("Ping from the router"), R.drawable.ic_terminal) { app.push(PingScreen(app, "router", id, r.name, null)) },
            Item(if (up) tr("Disconnect") else tr("Connect"), if (up) R.drawable.ic_unplug else R.drawable.ic_plug) {
                app.confirm(if (up) tr("Disconnect %s?", r.name) else tr("Connect %s?", r.name), if (up) tr("Monitoring stops until it is connected again. The device itself is not changed.") else tr("The server connects to this device again."), if (up) tr("Disconnect") else tr("Connect")) {
                    app.command(if (up) "disconnect-router" else "connect-router", "id" to id)
                }
            }.takeIf { superAdmin },
            Item(tr("Edit"), R.drawable.ic_edit) { credentials(app, "router", id) { app.push(routerForm(app, it)) } }.takeIf { superAdmin },
            Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
                app.confirm(tr("Delete %s?", r.name), tr("It is removed from the NMS. The device itself is not changed."), tr("Delete"), danger = true) { app.command("delete-router", "id" to id, success = tr("Deleted")) { app.back() } }
            }.takeIf { superAdmin }))
    })

    override fun build() {
        chart = null
        chartOf = null
        val r = router ?: return add(ui.empty(tr("This router is not available"), tr("It was deleted, or it is outside your areas."), R.drawable.ic_router))
        add(ui.grid(listOf(
            stat(tr("Status"), statusLabel(r.status), colors.status(r.status)), stat("CPU", "${r.cpu}%", if (r.cpu > 85) colors.danger else colors.text), stat("RAM", "${r.mem}%", if (r.mem > 90) colors.danger else colors.text),
            stat(tr("Download"), Format.bits(r.rx), colors.text), stat(tr("Upload"), Format.bits(r.tx), colors.text), stat("Interface", "${interfaces?.size ?: "–"}", colors.text)), 3, 10))
        add(group(listOf(
            Row(tr("PPPoE accounts"), live.list("ppp-active", id)?.let { tr("%d online", it.size) } ?: "", icon = R.drawable.ic_users) { app.push(PppoeScreen(app, id)) },
            Row(tr("IP addresses"), icon = R.drawable.ic_globe) { app.push(IpScreen(app, id)) },
            Row(tr("ARP table"), icon = R.drawable.ic_list) { app.push(ArpScreen(app, id)) })))
        val list = interfaces ?: return add(busy())
        val name = main
        if (name != null) {
            if (!wanted) { wanted = true; history() }
            heading(tr("Traffic"))
            chart = FrameLayout(app).apply { minimumHeight = ui.dp(216) }
            val pickName = ui.chip(name, true, chevron = true) { v -> ui.menu(v, list.map { i -> Item(i.optString("name"), selected = i.optString("name") == name) { chosen = i.optString("name"); history(); update() } }) }
            val pickTime = ui.chip(windowLabel(window), false, chevron = true) { v -> ui.menu(v, WINDOWS.map { w -> Item(windowLabel(w), selected = w == window) { window = w; history(); update() } }) }
            add(ui.card(ui.chips(listOf(pickName, pickTime)), chart!!))
            drawChart()
        }
        heading("Interface")
        add(group(list.map { i ->
            val on = i.optBoolean("running")
            Row(i.optString("name"), i.optString("type") + if (on) "\n↓ ${Format.bits(i.optDouble("rxSpeed", 0.0))}   ↑ ${Format.bits(i.optDouble("txSpeed", 0.0))}" else "",
                if (i.optBoolean("disabled")) tr("Disabled") else if (on) tr("Up") else tr("Down"), if (on) colors.success else colors.muted, pill = true) { chosen = i.optString("name"); history(); update() }
        }))
    }

    private fun stat(label: String, value: String, color: Int): View = ui.surface(ui.column(ui.text(label, 12f, colors.muted), ui.text(value, 16f, color, bold = true), gap = 3), 12)

    private fun drawChart() {
        val frame = chart ?: return
        val data = main?.let { live.list("interface-history", "$id|$it") }
        if (data === chartOf && frame.childCount > 0) return
        chartOf = data
        frame.removeAllViews()
        frame.addView(if (data == null) busy() else ui.chart(listOf(Line(tr("Download"), colors.primary), Line(tr("Upload"), colors.upload)),
            data.map { Point(timeOf(it.opt("t")), it.num("rx"), it.num("tx")) }, true, Format::bits))
    }

    override fun update() { super.update(); drawChart() }

    private companion object { val WINDOWS = listOf("1 Hour", "12 Hours", "2 Weeks") }
    private fun windowLabel(w: String) = when (w) { "1 Hour" -> tr("1 hour"); "12 Hours" -> tr("12 hours"); else -> tr("2 weeks") }
}

/** A time as the server sends it: milliseconds or text. */
fun timeOf(v: Any?): Long = when (v) {
    is Number -> v.toLong()
    else -> try { java.time.Instant.parse(v.toString()).toEpochMilli() } catch (_: Exception) { 0L }
}

/** Reads the saved connection data of a device; passwords are never part of it. */
fun credentials(app: MainActivity, type: String, id: String, then: (JSONObject) -> Unit) {
    val live = app.live ?: return
    val before = live.list("$type-credentials", id)
    if (!live.send("get-$type-credentials", "id" to id)) return app.toast(tr("Not connected. Nothing was sent."))
    fun wait(left: Int) {
        val now = live.list("$type-credentials", id)
        if (now != null && now !== before) then(now[0]) else if (left > 0) app.later(100) { wait(left - 1) } else app.toast(tr("The server did not answer."))
    }
    wait(50)
}

/** Search and filter chips above a list of one router. */
abstract class RouterList(app: MainActivity, protected val id: String, title: String, private val type: String, private vararg val requests: String) : ListScreen(app, title) {
    protected var query = ""
    override val subtitle get() = live.router(id)?.name ?: ""
    override val poll = true
    override fun refresh() { requests.forEach { live.send(it, "routerId" to id) } }
    override fun header(): View = ui.column(ui.search(tr("Search…"), query) { query = it; update() })
    protected val items get() = live.list(type, id)
    protected val up get() = live.router(id)?.let { isUp(it.status) } == true
    override fun statusKey() = listOf(up, items?.isEmpty())
    override fun placeholder(): View? = when {
        !up -> ui.empty(tr("The router is not connected"), icon = R.drawable.ic_unplug)
        items == null -> busy()
        items!!.isEmpty() -> ui.empty(tr("Nothing found"))
        else -> null
    }
    protected fun match(vararg texts: String?) = query.isEmpty() || texts.any { it?.lowercase()?.contains(query) == true }
}

class PppoeScreen(app: MainActivity, id: String, find: String = "") : RouterList(app, id, tr("PPPoE accounts"), "pppoe-list", "get-pppoe", "get-ppp-profiles", "get-ppp-active") {
    init { query = find.lowercase() }
    private var filter = 0
    private val chips by lazy { FrameLayout(app) }
    override fun actions() = if (superAdmin) listOf(Action(R.drawable.ic_plus, tr("Add account")) { edit(null) }) else emptyList()

    override fun header(): View = ui.column(super.header(), chips, gap = 10).also { drawChips() }
    private fun drawChips() {
        chips.removeAllViews()
        chips.addView(ui.chips(listOf(tr("All"), tr("Online"), tr("Offline"), tr("Disabled")).mapIndexed { i, l -> ui.chip(l, i == filter) { filter = i; drawChips(); update() } }))
    }

    override fun rows(): List<Row> {
        val active = live.list("ppp-active", id).orEmpty().associateBy { it.optString("name") }
        return items.orEmpty().filter { a ->
            val on = a.optString("name") in active
            val off = a.optString("disabled") == "true"
            match(a.str("name"), a.str("comment"), a.str("profile"), a.str("remote-address"), active[a.optString("name")]?.str("address")) && when (filter) { 1 -> on; 2 -> !on && !off; 3 -> off; else -> true }
        }.sortedBy { it.optString("name").lowercase() }.map { a ->
            val s = active[a.optString("name")]
            val off = a.optString("disabled") == "true"
            Row(a.optString("name"), listOfNotNull(a.str("profile"), s?.str("address"), s?.str("uptime"), a.str("comment")).joinToString(" · "),
                if (off) tr("Disabled") else if (s != null) tr("Online") else tr("Offline"), if (off) colors.warning else if (s != null) colors.success else colors.muted, icon = R.drawable.ic_user, pill = true) { open(a, s) }
        }
    }

    private fun open(a: JSONObject, s: JSONObject?) {
        val name = a.optString("name")
        val off = a.optString("disabled") == "true"
        app.push(object : PageScreen(app, name) {
            override fun state() = null
            override fun build() {
                add(values(tr("Status") to if (off) tr("Disabled") else if (s != null) tr("Online") else tr("Offline"), tr("Profile") to a.str("profile"), tr("Service") to a.str("service"),
                    tr("IP address") to (s?.str("address") ?: a.str("remote-address")), "MAC" to s?.str("caller-id"), tr("Online for") to s?.str("uptime"), tr("Comment") to a.str("comment")))
                if (!superAdmin) return
                val rid = this@PppoeScreen.id
                val pid = a.optString(".id")
                fun act(action: String, title: String, message: String, label: String, danger: Boolean) = app.confirm(title, message, label, danger) { app.command(action, "routerId" to rid, "id" to pid) { app.back() } }
                heading(tr("Actions"))
                add(group(listOfNotNull(
                    Row(tr("Edit"), icon = R.drawable.ic_edit) { edit(a) },
                    if (off) Row(tr("Enable"), icon = R.drawable.ic_unlock) { act("enable-pppoe", tr("Enable %s?", name), tr("The customer can connect again."), tr("Enable"), false) }
                    else Row(tr("Disable"), icon = R.drawable.ic_lock, tone = colors.warning) { act("disable-pppoe", tr("Disable %s?", name), tr("New connections are refused. A running session stays until it is disconnected."), tr("Disable"), true) },
                    s?.let { Row(tr("Disconnect session"), tr("The customer's device connects again by itself."), icon = R.drawable.ic_unplug) {
                        app.confirm(tr("Disconnect %s?", name), tr("The customer's device connects again by itself."), tr("Disconnect")) { app.command("kick-pppoe", "routerId" to rid, "id" to it.optString(".id")) { app.back() } } } },
                    Row(tr("Delete"), icon = R.drawable.ic_trash, tone = colors.danger) { act("remove-pppoe", tr("Delete %s?", name), tr("The account is deleted from the router."), tr("Delete"), true) })))
            }
        })
    }

    private fun edit(a: JSONObject?) {
        val profiles = live.list("ppp-profiles", id).orEmpty().map { it.optString("name") }.ifEmpty { listOf("default") }
        app.push(FormScreen(app, a?.optString("name") ?: tr("Add account"), listOf(
            Field("name", tr("Username"), value = a?.str("name") ?: "", required = true),
            Field("password", tr("Password"), Kind.PASSWORD, required = a == null, help = if (a == null) "" else tr("Leave empty to keep the current one.")),
            Field("profile", tr("Profile"), Kind.SELECT, a?.str("profile") ?: "default", profiles.map { Option(it) }),
            Field("service", tr("Service"), Kind.SELECT, a?.str("service") ?: "pppoe", listOf(Option("pppoe", "PPPoE"), Option("any", tr("Any")))),
            Field("remote-address", tr("Fixed IP address"), value = a?.str("remote-address") ?: "", help = tr("Empty: an address from the profile.")),
            Field("rate-limit", tr("Speed limit"), value = a?.str("rate-limit") ?: "", hint = "10M/20M"),
            Field("comment", tr("Comment"), value = a?.str("comment") ?: "")),
            done = { toast(tr("Request sent")); back(if (a == null) 1 else 2) }) { v ->
            val fields = ArrayList<Pair<String, Any?>>()
            fields += "routerId" to id
            a?.let { fields += "id" to it.optString(".id") }
            v.forEach { (k, value) -> if (value.isNotBlank() || k == "comment") fields += k to value }
            app.live!!.command(if (a == null) "add-pppoe" else "edit-pppoe", *fields.toTypedArray())
        })
    }
}

class IpScreen(app: MainActivity, id: String) : RouterList(app, id, tr("IP addresses"), "ip-list", "get-ip") {
    override fun actions() = if (superAdmin) listOf(Action(R.drawable.ic_plus, tr("Add address")) { edit(null) }) else emptyList()

    override fun rows() = items.orEmpty().filter { match(it.str("address"), it.str("interface"), it.str("comment")) }.map { a ->
        val off = a.optString("disabled") == "true"
        Row(a.optString("address"), listOfNotNull(a.str("interface"), a.str("comment")).joinToString(" · "), if (off) tr("Disabled") else "", if (off) colors.muted else null, icon = R.drawable.ic_globe, pill = true,
            onClick = if (superAdmin) ({ edit(a) }) else null)
    }

    private fun edit(a: JSONObject?) {
        val names = live.list("router-detail", id).orEmpty().map { it.optString("name") }
        val pid = a?.optString(".id")
        val current = a?.str("interface") ?: ""
        app.push(object : FormScreen(app, a?.optString("address") ?: tr("Add address"), listOf(
            Field("address", tr("Address with prefix"), value = a?.str("address") ?: "", hint = "192.168.1.1/24", required = true),
            if (names.isEmpty()) Field("interface", "Interface", value = current, hint = "ether1", required = true) else Field("interface", "Interface", Kind.SELECT, current, names.map { Option(it) }, required = true),
            Field("comment", tr("Comment"), value = a?.str("comment") ?: "")), done = { toast(tr("Request sent")); back() }, save = { v ->
            val base = arrayOf<Pair<String, Any?>>("routerId" to id, "address" to v["address"], "interface" to v["interface"], "comment" to v["comment"])
            if (pid == null) app.live!!.command("add-ip", *base) else app.live!!.command("edit-ip", "id" to pid, *base)
        }) {
            override fun actions() = if (a == null) emptyList() else listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
                val off = a.optString("disabled") == "true"
                fun act(action: String, title: String, danger: Boolean) = app.confirm(title, tr("Devices behind this address can lose their connection."), tr("Continue"), danger) { app.command(action, "routerId" to this@IpScreen.id, "id" to pid) { app.back() } }
                ui.menu(v, listOf(if (off) Item(tr("Enable"), R.drawable.ic_unlock) { act("enable-ip", tr("Enable %s?", a.optString("address")), false) } else Item(tr("Disable"), R.drawable.ic_lock) { act("disable-ip", tr("Disable %s?", a.optString("address")), true) },
                    Item(tr("Delete"), R.drawable.ic_trash, danger = true) { act("remove-ip", tr("Delete %s?", a.optString("address")), true) }))
            })
        })
    }
}

class ArpScreen(app: MainActivity, id: String) : RouterList(app, id, tr("ARP table"), "arp-list") {
    override fun rows() = items.orEmpty().filter { match(it.str("address"), it.str("mac-address"), it.str("interface"), it.str("comment")) }
        .map { Row(it.optString("address"), listOfNotNull(it.str("mac-address"), it.str("interface"), it.str("comment")).joinToString(" · ")) }
}
