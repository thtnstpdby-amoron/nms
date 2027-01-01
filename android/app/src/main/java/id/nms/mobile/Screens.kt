package id.nms.mobile

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.Switch
import org.json.JSONObject
import java.time.LocalTime

class HomeScreen(app: MainActivity) : PageScreen(app, "NMS") {
    private class Sample(val t: Long, val rx: Double, val tx: Double)
    private val samples = ArrayDeque<Sample>()
    private var traffic: FrameLayout? = null
    private val problems = Data { api("GET", "/api/problems") }
    private val jobs = Data { api("GET", if (role == Roles.TECHNICIAN) "/api/jobs?mine=1" else "/api/jobs").optJSONArray("jobs").map { it }.filter { jobOpen(it) || needsAnswer(it) } }
    private val clients = Data { api("GET", "/api/customers") }
    /** People without OLTs start with their clients. */
    private val seesOlts get() = Roles.hasOltAccess(role)
    override val poll get() = role != Roles.VIEWER
    override fun refresh() {
        if (Roles.canSeeAlerts(role)) problems.load()
        if (Roles.canSeeJobs(role)) jobs.load()
        if (!seesOlts) clients.load()
    }

    override val subtitle get() = when (LocalTime.now().hour) {
        in 4..10 -> tr("Good morning, %s", session.username)
        in 11..17 -> tr("Good afternoon, %s", session.username)
        else -> tr("Good evening, %s", session.username)
    }
    override fun actions() = listOf(Action(R.drawable.ic_settings, tr("Settings")) { app.push(SettingsScreen(app)) })

    private val routers get() = if (Roles.canSeeRouters(role)) live.routers else null

    override fun state() = listOf(live.olts, routers?.map { it.id to it.status }, live.alerts, problems.state, jobs.state, clients.state)

    override fun update() {
        super.update()
        // The traffic changes every second: only that card is drawn again.
        val up = routers.orEmpty().filter { isUp(it.status) }
        if (up.isEmpty()) return
        val now = System.currentTimeMillis()
        if (samples.isEmpty() || now - samples.last().t >= 900) samples.addLast(Sample(now, up.sumOf { it.rx }, up.sumOf { it.tx }))
        while (samples.size > 90) samples.removeFirst()
        traffic?.let { frame ->
            frame.removeAllViews()
            frame.addView(ui.chart(listOf(Line(tr("Download"), colors.primary), Line(tr("Upload"), colors.upload)), samples.map { Point(it.t, it.rx, it.tx) }, true, Format::bits))
        }
    }

    override fun build() {
        traffic = null
        if (Roles.canSeeJobs(role)) jobsPart()
        if (role == Roles.ADMIN) return billingPart()
        if (!seesOlts) return clientsPart()
        val olts = live.olts ?: return add(busy())
        if (role == Roles.LEAD_TECHNICIAN) { problemsPart(); return oltsPart(olts) }
        networkPart(olts)
        if (Roles.canSeeAlerts(role)) problemsPart()
        oltsPart(olts)
        if (Roles.canSeeAlerts(role) && live.alerts.isNotEmpty()) {
            heading(tr("Latest alerts"))
            add(group(live.alerts.take(4).map { alertRow(it) }))
        }
    }

    private fun jobsPart() {
        val action = jobAction(app)
        heading(if (role == Roles.TECHNICIAN) tr("My jobs") else tr("Active jobs"), if (action == null) ui.pill("Beta", colors.primary) else ui.chip("+ " + action.label, true) { action.onClick(it) })
        val list = jobs.value ?: return add(if (jobs.error != null) ui.text(tr("Could not load") + ": " + jobs.error, 14f, colors.muted) else ui.text(tr("Loading…"), 14f, colors.muted))
        if (list.isEmpty()) add(ui.surface(ui.row(ui.badge(R.drawable.ic_check_circle, colors.success, 36), ui.text(tr("No open jobs"), 14f, colors.muted), grow = setOf(1), gap = 12), 14))
        else add(group(list.sortedBy { !needsAnswer(it) }.take(4).map { jobRow(it) }))
        if (list.size > 4) add(ui.button(tr("Show all %d", list.size)) { app.openJobs() })
    }

    private fun networkPart(olts: List<Olt>) {
        val total = olts.sumOf { it.total }
        val online = olts.sumOf { it.online }
        val offline = olts.sumOf { it.offline }
        val unknown = maxOf(olts.sumOf { it.unknown }, total - online - offline)

        val ring = Ring(ui, listOf(online to colors.success, offline to colors.danger, unknown to colors.muted), if (total == 0) "–" else "${online * 100 / total}%", tr("online"))
        ring.animateIn()
        fun legend(color: Int, label: String, n: Int) = ui.row(ui.dot(color), ui.text(label, 14f, colors.muted), ui.text("$n", 16f, bold = true), grow = setOf(1), gap = 8)
        val hero = ui.row(FrameLayout(app).apply { addView(ring, FrameLayout.LayoutParams(ui.dp(132), ui.dp(132))) },
            ui.column(ui.text(tr("Client devices (ONU)"), 13f, colors.muted), ui.text("$total", 28f, bold = true),
                legend(colors.success, tr("Online"), online), legend(colors.danger, tr("Offline"), offline), legend(colors.muted, tr("Unknown"), unknown), gap = 5),
            grow = setOf(1), gap = 20)
        add(ui.surface(hero, 18).apply { setOnClickListener { app.select(Tab.OLTS) } }, 18)

        val upOlts = olts.count { isUp(it.status) }
        val weak = olts.sumOf { it.weak }
        val tiles = arrayListOf(
            tile(R.drawable.ic_olt, "$upOlts/${olts.size}", tr("OLTs online"), if (upOlts == olts.size) colors.success else colors.danger) { app.select(Tab.OLTS) },
            tile(R.drawable.ic_signal, "$weak", tr("Weak signal"), if (weak > 0) colors.warning else colors.success) { if (Roles.canSeeAlerts(role)) app.push(ProblemsScreen(app, Problem.WEAK)) else app.select(Tab.OLTS) })
        if (Roles.canSeeAlerts(role)) {
            val active = live.alerts.count { !it.resolved }
            tiles += tile(R.drawable.ic_bell, "$active", tr("Active alerts"), if (active > 0) colors.danger else colors.success) { app.push(AlertsScreen(app)) }
        }
        routers?.let { r ->
            val up = r.count { isUp(it.status) }
            tiles.add(1, tile(R.drawable.ic_router, "$up/${r.size}", tr("Routers online"), if (up == r.size) colors.success else colors.danger) { app.select(Tab.ROUTERS) })
        }
        add(ui.grid(tiles, if (tiles.size == 3) 3 else 2))

        if (routers.orEmpty().any { isUp(it.status) }) {
            heading(tr("Traffic of all routers"))
            traffic = FrameLayout(app).apply { minimumHeight = ui.dp(216) }
            add(ui.surface(traffic!!, 14))
        }
    }

    private fun oltsPart(olts: List<Olt>) {
        heading("OLT")
        if (olts.isEmpty()) add(ui.empty(tr("No OLTs"), tr("No OLTs are assigned to your areas."), R.drawable.ic_olt))
        olts.sortedBy { isUp(it.status) }.take(6).forEach { add(oltCard(it), 10) }
        if (olts.size > 6) add(ui.button(tr("Show all %d", olts.size)) { app.select(Tab.OLTS) })
    }

    private fun problemsPart() {
        heading(tr("Problems now"))
        val p = problems.value ?: return add(problems.placeholder())
        if (problems.error != null) add(ui.note(tr("This list may be old: %s", problems.error), colors.warning))
        val silent = p.optJSONArray("olts").map { it }
        silent.forEach { o -> add(ui.note(tr("%s does not answer. Its ONUs are not known.", o.optString("name")), colors.danger, R.drawable.ic_olt)) }
        val counts = p.optJSONObject("counts") ?: JSONObject()
        if (role == Roles.LEAD_TECHNICIAN) add(ui.grid(Problem.entries.map { k ->
            val n = counts.optInt(k.key)
            tile(k.icon, "$n", k.label, if (n > 0) k.color(colors) else colors.success) { app.push(ProblemsScreen(app, k)) }
        }, 2))
        val list = p.optJSONArray("onus").map { it }
        val shown = if (role == Roles.LEAD_TECHNICIAN) 8 else 4
        if (list.isNotEmpty()) {
            add(group(list.take(shown).map { problemRow(it) }))
            if (list.size > shown) add(ui.button(tr("Show all %d", Problem.entries.sumOf { counts.optInt(it.key) })) { app.push(ProblemsScreen(app, null)) })
        } else if (silent.isEmpty()) add(ui.empty(tr("No problems"), tr("Everything looks fine."), R.drawable.ic_check_circle, colors.success))
    }

    private fun clientsPart() {
        val all = clients.value?.optJSONArray("customers")?.map { it } ?: return add(clients.placeholder())
        fun n(vararg states: String) = all.count { it.deviceState in states }
        val down = n("los", "offline", "power")
        heading(tr("Clients"))
        add(ui.grid(listOf(
            tile(R.drawable.ic_users, "${all.size}", tr("In your areas"), colors.primary) { app.select(Tab.CLIENTS) },
            tile(R.drawable.ic_check_circle, "${n("online", "weak")}", tr("Online"), colors.success) { app.select(Tab.CLIENTS) },
            tile(R.drawable.ic_wifi_off, "$down", tr("Not connected"), if (down > 0) colors.danger else colors.success) { app.push(ClientsScreen(app, ClientsScreen.Show.PROBLEM)) },
            tile(R.drawable.ic_signal, "${n("weak")}", tr("Weak signal"), if (n("weak") > 0) colors.warning else colors.success) { app.push(ClientsScreen(app, ClientsScreen.Show.PROBLEM)) }), 2))
        val bad = all.filter(::troubled)
        if (bad.isEmpty()) return
        heading(tr("Clients with a problem"))
        add(group(bad.take(8).map { clientRow(it) }))
        if (bad.size > 8) add(ui.button(tr("Show all %d", bad.size)) { app.push(ClientsScreen(app, ClientsScreen.Show.PROBLEM)) })
    }

    private fun billingPart() {
        val all = clients.value?.optJSONArray("customers")?.map { it } ?: return add(clients.placeholder())
        val late = all.filter { dueState(it) == Due.LATE }.sortedBy { it.optString("dueOn") }
        val soon = all.filter { dueState(it) == Due.SOON }.sortedBy { it.optString("dueOn") }
        fun open(s: ClientsScreen.Show) = app.push(ClientsScreen(app, s))
        add(ui.surface(ui.column(ui.text(tr("Total per month"), 13f, colors.muted), ui.text(money(monthly(all), clients.value?.str("currency")), 28f, bold = true),
            ui.text(tr("%d clients, %d active", all.size, all.count { it.optString("serviceStatus") == "active" }), 14f, colors.muted), gap = 4), 18).apply { setOnClickListener { app.select(Tab.CLIENTS) } })
        val noPlan = all.count { it.isNull("plan") }
        val stopped = all.count { it.optString("serviceStatus") == "suspended" }
        add(ui.grid(listOf(
            tile(R.drawable.ic_alert, "${late.size}", tr("Overdue"), if (late.isEmpty()) colors.success else colors.danger) { open(ClientsScreen.Show.LATE) },
            tile(R.drawable.ic_calendar, "${soon.size}", tr("Due in 7 days"), if (soon.isEmpty()) colors.success else colors.warning) { open(ClientsScreen.Show.SOON) },
            tile(R.drawable.ic_tag, "$noPlan", tr("Without a plan"), if (noPlan == 0) colors.success else colors.warning) { open(ClientsScreen.Show.NO_PLAN) },
            tile(R.drawable.ic_lock, "$stopped", tr("Suspended"), colors.muted) { open(ClientsScreen.Show.SUSPENDED) }), 2))
        fun list(title: String, rows: List<JSONObject>, s: ClientsScreen.Show) {
            if (rows.isEmpty()) return
            heading(title)
            add(group(rows.take(6).map { clientRow(it, due = true) }))
            if (rows.size > 6) add(ui.button(tr("Show all %d", rows.size)) { open(s) })
        }
        list(tr("Overdue"), late, ClientsScreen.Show.LATE)
        list(tr("Due in 7 days"), soon, ClientsScreen.Show.SOON)
    }

    private fun tile(icon: Int, value: String, label: String, color: Int, onClick: () -> Unit): View =
        ui.surface(ui.column(ui.row(ui.badge(icon, color, 36)), ui.text(value, 22f, bold = true), ui.text(label, 13f, colors.muted), gap = 6), 14).apply {
            foreground = ui.ripple(null, 18)
            setOnClickListener { onClick() }
        }
}

/** How many devices are connected, above a list of OLTs or routers. */
fun Screen.connectedSummary(up: Int, all: Int, vararg more: Pair<String, String>): View {
    val ui = app.ui
    val c = ui.colors
    val ring = Ring(ui, listOf(up to c.success, all - up to c.danger), "$up/$all", tr("connected"))
    fun line(color: Int, label: String, n: Int) = ui.row(ui.dot(color), ui.text(label, 14f, c.muted), ui.text("$n", 17f, bold = true), grow = setOf(1), gap = 8)
    return ui.surface(ui.row(FrameLayout(app).apply { addView(ring, FrameLayout.LayoutParams(ui.dp(104), ui.dp(104))) },
        ui.column(*(listOf(line(c.success, tr("Connected"), up), line(if (all > up) c.danger else c.muted, tr("Not connected"), all - up)) + more.map { ui.row(ui.text(it.first, 13f, c.muted), ui.text(it.second, 13f, bold = true), grow = setOf(0), gap = 8) }).toTypedArray(), gap = 7), grow = setOf(1), gap = 20), 16)
}

/** Name, state and how many ONUs are online, as a card. */
fun Screen.oltCard(o: Olt): View {
    val ui = app.ui
    val color = ui.colors.status(o.status)
    val top = ui.row(ui.badge(R.drawable.ic_olt, color), ui.column(ui.text(o.name, 16f, bold = true), ui.text(listOfNotNull(o.ip, o.area).joinToString(" · "), 13f, ui.colors.muted), gap = 2),
        ui.pill(if (o.rebootAlert) tr("Reboot detected") else statusLabel(o.status), if (o.rebootAlert) ui.colors.warning else color), grow = setOf(1), gap = 12)
    val card = if (!o.hasSummary || o.total == 0) ui.card(top) else ui.card(top, ui.meter(o.online.toDouble() / o.total, ui.colors.success),
        ui.text(tr("%d of %d ONUs online", o.online, o.total) + if (o.weak > 0) " · " + tr("%d weak", o.weak) else "", 13f, ui.colors.muted))
    return card.apply { foreground = ui.ripple(null, 18); setOnClickListener { app.push(OltScreen(app, o.id, o.name)) } }
}

fun Screen.alertRow(a: Alert): Row {
    val colors = app.ui.colors
    val icon = when (a.category) { "PPPOE_DISCONNECT" -> R.drawable.ic_user_x; "ONU_DELETED" -> R.drawable.ic_unplug; "ONU_OFFLINE" -> R.drawable.ic_onu; "ONU_WEAK_SIGNAL" -> R.drawable.ic_signal; "ROUTER_DISCONNECT" -> R.drawable.ic_router; else -> R.drawable.ic_olt }
    return Row(listOfNotNull(categoryLabel(a.category), a.customer ?: a.device).joinToString(" · "), a.message + "\n" + Format.ago(a.at) + if (a.resolved) " · " + tr("Resolved") else "",
        tone = if (a.resolved) colors.success else if (a.category == "ONU_WEAK_SIGNAL") colors.warning else colors.danger, icon = icon, strong = !a.read) {
        app.live?.markRead(a)
        AlertService.dismiss(app, a)
        app.push(alertPage(app, a))
    }
}

/** The page of what an alert is about: the client, else the ONU, the PPPoE account, the OLT or the router. */
fun alertPage(app: MainActivity, a: Alert): Screen {
    val role = app.session!!.role
    val device = a.deviceId
    return when {
        a.customerId != null && Roles.canSeeClients(role) -> ClientScreen(app, a.customerId, tr("Client"))
        a.onuOltId != null && a.onuIndex != null && Roles.hasOltAccess(role) -> OnuScreen(app, a.onuOltId, a.onuIndex, "ONU")
        device != null && a.deviceType == "olt" && Roles.hasOltAccess(role) -> OltScreen(app, device.substringBefore(':'), a.device ?: "OLT")
        device != null && a.deviceType == "router" && Roles.canSeeRouters(role) -> if (a.pppoeUser != null) PppoeScreen(app, device, a.pppoeUser) else RouterScreen(app, device, a.device ?: "Router")
        else -> AlertScreen(app, a)
    }
}

/** One alert, for whoever cannot open the device itself. */
class AlertScreen(app: MainActivity, private val first: Alert) : PageScreen(app, categoryLabel(first.category)) {
    private val a get() = live.alerts.find { it.id == first.id } ?: first
    private val client = Data { a.customerId?.let { api("GET", "/api/customers/$it").getJSONObject("customer") } }
    override fun refresh() { if (a.customerId != null) client.load() }
    override fun state() = listOf(a, client.state)

    override fun build() {
        val c = client.value
        val color = if (a.resolved) colors.success else if (a.category == "ONU_WEAK_SIGNAL") colors.warning else colors.danger
        add(ui.card(ui.row(ui.text(a.device ?: categoryLabel(a.category), 17f, bold = true), ui.pill(if (a.resolved) tr("Resolved") else tr("Active"), color), grow = setOf(0), gap = 10), ui.text(a.message, 15f), ui.text(Format.time(a.at), 13f, colors.muted)))
        jobAction(app)?.let { job ->
            add(ui.button(job.label, Style.PRIMARY, R.drawable.ic_list) {
                val id = a.customerId ?: return@button job.onClick(it)
                jobForm(app, json("customerId" to id, "customer" to (c?.str("name") ?: a.device), "type" to if (a.category == "ONU_DELETED") "installation" else null, "title" to if (a.category == "ONU_DELETED") tr("New ONU") else categoryLabel(a.category), "description" to a.message, "priority" to if (c?.deviceState == "los") "urgent" else "normal"))
            })
        }
        val olt = live.olts?.find { a.deviceType == "olt" && (it.id == a.deviceId?.substringBefore(':')) }
        val onu = a.onuIndex.orEmpty()
        val router = live.routers?.find { it.id == a.deviceId }.takeIf { a.deviceType == "router" }
        val rows = listOfNotNull(
            a.customerId?.let { id -> if (c != null) clientRow(c) else Row(tr("Client"), icon = R.drawable.ic_user) { app.push(ClientScreen(app, id, tr("Client"))) } },
            olt?.takeIf { onu.isNotEmpty() }?.let { o -> Row(tr("Open the ONU"), icon = R.drawable.ic_onu) { app.push(OnuScreen(app, o.id, onu, "ONU")) } },
            olt?.let { o -> Row(o.name, "OLT", statusLabel(o.status), colors.status(o.status), icon = R.drawable.ic_olt, pill = true) { app.push(OltScreen(app, o.id, o.name)) } },
            router?.takeIf { Roles.canSeeRouters(role) }?.let { r -> Row(r.name, "Router", statusLabel(r.status), colors.status(r.status), icon = R.drawable.ic_router, pill = true) { app.push(RouterScreen(app, r.id, r.name)) } })
        if (rows.isNotEmpty()) add(group(rows))
        if (a.deviceType == "olt" && a.onuIndex != null && a.customerId == null) add(ui.note(tr("This device has no client yet. Add one on the Clients page, then a job can be about that client."), colors.muted))
    }
}

/** All alerts the server keeps. It does the filtering; the live list only tells when something changed. */
class AlertsScreen(app: MainActivity) : ListScreen(app, tr("Alerts")) {
    private var state = "open"
    private var kind: String? = null
    private var area: String? = null
    private var device: Pair<String, String>? = null      // "olt:<id>" to its name
    private var days = 0
    private var query = ""
    private var limit = PAGE
    private var version = 0
    private var seen: List<Alert> = live.alerts
    private val chips by lazy { FrameLayout(app) }
    private val data = Data { val wanted = path(); api("GET", wanted.substringBefore('#')).put("for", wanted) }

    private fun path() = "/api/alerts?" + listOfNotNull("state" to state, kind?.let { "category" to it }, area?.let { "area" to it }, device?.let { "device" to it.first },
        ("days" to "$days").takeIf { days > 0 }, ("q" to query.trim()).takeIf { query.isNotBlank() }, "limit" to "$limit").joinToString("&") { (k, v) -> k + "=" + java.net.URLEncoder.encode(v, "UTF-8") } + "#$version"

    override fun refresh() { live.send("get-notifications"); data.load() }
    override fun actions() = listOf(Action(R.drawable.ic_check_circle, tr("Mark all as read")) {
        app.background({ api("POST", "/api/device-notifications/mark-all-read") }) { refresh() }
    })
    override fun header(): View = ui.column(ui.search(tr("Client, ONU, message…")) { query = it; limit = PAGE; update() }, chips, gap = 10).also { drawChips() }

    private fun stateLabel(s: String) = when (s) { "open" -> tr("Open"); "closed" -> tr("Closed"); "unread" -> tr("Unread"); else -> tr("All") }
    private fun daysLabel(d: Int) = when (d) { 0 -> tr("Any time"); 1 -> tr("Last 24 hours"); else -> tr("Last %d days", d) }

    private fun drawChips() {
        fun choose(v: View, items: List<Item>) { ui.menu(v, items) }
        fun set(change: () -> Unit) { change(); limit = PAGE; drawChips(); update() }
        fun <T> items(all: List<T>, now: T, label: (T) -> String, pick: (T) -> Unit) = all.map { x -> Item(label(x), selected = x == now) { set { pick(x) } } }
        val value = data.value
        val counts = value?.optJSONObject("counts")
        val total = counts?.keys()?.asSequence()?.sumOf { counts.optInt(it) }
        val areas = listOf<String?>(null) + (value?.optJSONArray("areas").strings() + listOfNotNull(area)).distinct()
        val devices = listOf<Pair<String, String>?>(null) + live.olts.orEmpty().map { "olt:${it.id}" to it.name } + (if (Roles.canSeeRouters(role)) live.routers.orEmpty() else emptyList()).map { "router:${it.id}" to it.name }
        chips.removeAllViews()
        chips.addView(ui.column(
            ui.chips(listOf(
                ui.chip(stateLabel(state), true, chevron = true) { v -> choose(v, items(STATES, state, ::stateLabel) { state = it }) },
                ui.chip(area ?: tr("All POP areas"), area != null, chevron = true) { v -> choose(v, items(areas, area, { it ?: tr("All POP areas") }) { area = it }) },
                ui.chip(device?.second ?: tr("All devices"), device != null, chevron = true) { v -> choose(v, items(devices, device, { it?.second ?: tr("All devices") }) { device = it }) },
                ui.chip(daysLabel(days), days > 0, chevron = true) { v -> choose(v, items(listOf(0, 1, 7, 30), days, ::daysLabel) { days = it }) })),
            ui.chips((listOf<String?>(null) + KINDS).map { k ->
                val n = if (k == null) total else counts?.optInt(k)
                ui.chip((k?.let(::categoryLabel) ?: tr("All kinds")) + (n?.let { " $it" } ?: ""), kind == k) { set { kind = k } }
            }), gap = 8))
    }

    private var chipsFor: Any? = null
    override fun update() {
        if (live.alerts !== seen) { seen = live.alerts; version++ }
        val value = data.value
        // The filters or the alerts changed since this answer was asked for. After an error it waits for the next refresh.
        if (value != null && data.error == null && value.optString("for") != path()) data.load()
        if (chipsFor !== value) { chipsFor = value; drawChips() }
        super.update()
    }

    private val filtered get() = state != "open" || kind != null || area != null || device != null || days > 0 || query.isNotBlank()
    override fun statusKey() = listOf(data.state, filtered)
    override fun placeholder() = data.placeholder() ?: when {
        data.error != null -> ui.note(tr("This list may be old: %s", data.error), colors.warning)
        data.value?.optJSONArray("alerts")?.length() != 0 -> null
        filtered -> ui.empty(tr("Nothing found"), icon = R.drawable.ic_bell)
        else -> ui.empty(tr("No alerts"), tr("Everything looks fine."), R.drawable.ic_check_circle)
    }
    override fun rows() = data.value?.optJSONArray("alerts").map(::parseAlert).map { alertRow(it) } +
        listOfNotNull(Row(tr("Show more"), icon = R.drawable.ic_plus) { limit += PAGE; update() }.takeIf { data.value?.optBoolean("more") == true && limit < MOST })

    private companion object {
        const val PAGE = 50
        const val MOST = 500
        val STATES = listOf("open", "closed", "unread", "all")
        val KINDS = listOf("ONU_DELETED", "ONU_OFFLINE", "ONU_WEAK_SIGNAL", "OLT_DISCONNECT", "ROUTER_DISCONNECT", "PPPOE_DISCONNECT")
    }
}

class MoreScreen(app: MainActivity) : PageScreen(app, tr("More")) {
    override fun state() = session

    override fun build() {
        val areas = if (superAdmin) tr("All POP areas") else session.areas.joinToString().ifEmpty { tr("No POP areas") }
        add(ui.surface(ui.row(ui.badge(R.drawable.ic_user, colors.primary, 52), ui.column(ui.text(session.username, 18f, bold = true), ui.text(Roles.label(role), 14f, colors.muted), ui.text(areas, 13f, colors.muted), gap = 2), grow = setOf(1), gap = 14)))
        val work = listOfNotNull(
            Row(tr("Clients"), tr("People, plans, payments and their devices"), icon = R.drawable.ic_users) { app.push(ClientsScreen(app)) }.takeIf { Roles.canSeeClients(role) && Tab.CLIENTS !in Roles.tabs(role) },
            Row(tr("Jobs"), tr("Beta: new, may still change"), icon = R.drawable.ic_list) { app.push(WorkJobsScreen(app)) }.takeIf { Roles.canSeeJobs(role) && Tab.JOBS !in Roles.tabs(role) },
            Row(tr("Service plans"), tr("Speed and price per month"), icon = R.drawable.ic_tag) { app.push(PlansScreen(app)) }.takeIf { Roles.canManagePlans(role) && Tab.PLANS !in Roles.tabs(role) },
            Row(tr("Topology"), tr("Areas, ODPs and cables of all OLTs"), icon = R.drawable.ic_topology) { app.push(TopologyScreen(app, null)) }.takeIf { Roles.canEditTopology(role) })
        if (work.isNotEmpty()) {
            heading(tr("Work"))
            add(group(work))
        }
        if (superAdmin) {
            heading(tr("Administration"))
            add(group(listOf(
                Row(tr("Users"), icon = R.drawable.ic_users) { app.push(UsersScreen(app)) },
                Row(tr("POP areas"), icon = R.drawable.ic_map_pin) { app.push(AreasScreen(app)) },
                Row(tr("Backup & Restore"), icon = R.drawable.ic_database) { app.push(BackupScreen(app)) },
                Row(tr("Server update"), tr("Install a new version on the server"), icon = R.drawable.ic_download) { app.push(ServerScreen(app)) },
                Row(tr("Activity log"), icon = R.drawable.ic_history) { app.push(ActivityLogScreen(app)) })))
        }
        heading(tr("App"))
        add(group(listOf(
            Row(tr("Settings"), tr("Theme, language, notifications"), icon = R.drawable.ic_settings) { app.push(SettingsScreen(app)) },
            Row(tr("Change password"), icon = R.drawable.ic_lock) { app.push(passwordScreen(app)) },
            Row(tr("Sign out"), session.server, icon = R.drawable.ic_logout, tone = colors.danger) {
                app.confirm(tr("Sign out?"), tr("You need your password to sign in again. Alerts stop until then."), tr("Sign out"), danger = true) { app.signOut() }
            })))
        add(ui.text(tr("Version %s", BuildConfig.VERSION_NAME), 13f, colors.muted).apply { gravity = Gravity.CENTER })
    }
}

class SettingsScreen(app: MainActivity) : PageScreen(app, tr("Settings")) {
    private val notificationsAllowed get() = app.getSystemService(android.app.NotificationManager::class.java).areNotificationsEnabled()
    private val unrestricted get() = app.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(app.packageName)

    private val muted get() = AlertService.muted(app)
    private val noVolume get() = app.getSystemService(android.media.AudioManager::class.java).getStreamVolume(android.media.AudioManager.STREAM_NOTIFICATION) == 0
    override val poll = true
    override fun resumed() = update()

    override fun state() = listOf(Settings.notifications(app), notificationsAllowed, unrestricted, muted, noVolume)

    private fun choice(icon: Int, label: String, key: String, current: String, options: List<Option>): View = ui.surface(ui.row(
        ui.badge(icon, colors.primary), ui.text(label, 15f, bold = true),
        ui.select(options.first { it.value == current }.label) { v ->
            ui.menu(v, options.map { o -> Item(o.label, selected = o.value == current) { if (o.value != current) { Settings.set(app, key, o.value); app.applySettings() } } })
        }, grow = setOf(1), gap = 12), 14)

    override fun build() {
        add(choice(R.drawable.ic_sun, tr("Theme"), "theme", Settings.theme(app), listOf(Option(Settings.SYSTEM, tr("Same as the phone")), Option("light", tr("Light")), Option("dark", tr("Dark")))))
        add(choice(R.drawable.ic_language, tr("Language"), "language", Settings.language(app), listOf(Option(Settings.SYSTEM, tr("Same as the phone")), Option("en", "English"), Option("id", "Bahasa Indonesia"))))

        if (!AlertService.useful(role)) return
        heading(tr("Notifications"))
        val on = Settings.notifications(app)
        val toggle = Switch(app).apply {
            isChecked = on
            contentDescription = tr("Alerts in the background")
            setOnCheckedChangeListener { _, now -> Settings.setNotifications(app, now); if (now) app.askForNotifications(); AlertService.sync(app); update() }
        }
        add(ui.surface(ui.row(ui.badge(R.drawable.ic_bell, colors.primary), ui.column(ui.text(tr("Alerts in the background"), 15f, bold = true),
            ui.text(tr("Also when the app is closed. Android shows a small permanent notification while this is on."), 13f, colors.muted), gap = 2), toggle, grow = setOf(1), gap = 12), 14))
        if (!on) return
        val rows = ArrayList<Row>()
        if (!notificationsAllowed) rows += Row(tr("Notifications are blocked"), tr("Allow them in the Android settings."), icon = R.drawable.ic_alert, tone = colors.warning) { openChannels() }
        if (!unrestricted) rows += Row(tr("Let the app run in the background"), tr("Without this, Android delays alerts while the phone sleeps."), icon = R.drawable.ic_zap, tone = colors.warning) {
            app.open(Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${app.packageName}")))
        }
        if (notificationsAllowed && muted) rows += Row(tr("Some alerts make no sound"), tr("They are set to silent in the Android settings."), icon = R.drawable.ic_alert, tone = colors.warning) { openChannels() }
        if (noVolume) rows += Row(tr("The notification volume is off"), tr("Turn it up with the volume buttons of the phone."), icon = R.drawable.ic_alert, tone = colors.warning) {
            app.open(Intent(android.provider.Settings.ACTION_SOUND_SETTINGS))
        }
        if (notificationsAllowed) rows += Row(tr("Send a test alert"), tr("You should hear it and see it at the top of the screen."), icon = R.drawable.ic_bell) { AlertService.test(app) }
        rows += Row(tr("Sound and importance"), tr("For each kind of alert"), icon = R.drawable.ic_sliders) { openChannels() }
        add(group(rows))
        if (Build.MANUFACTURER.lowercase() in listOf("xiaomi", "oppo", "vivo", "realme", "huawei"))
            add(ui.note(tr("On this phone brand, also allow “Autostart” for NMS in the Android settings."), colors.muted))
    }

    private fun openChannels() = app.open(Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, app.packageName))
}

class ActivityLogScreen(app: MainActivity) : ListScreen(app, tr("Activity log")) {
    private var logs: List<JSONObject>? = null
    private var page = 0
    private var pages = 1
    private var loading = false
    private var category = ""
    private var status = ""
    private var query = ""
    private var run = 0
    private val chips by lazy { FrameLayout(app) }

    override fun refresh() { page = 0; loadMore() }
    override fun actions() = listOf(refreshAction())

    override fun header(): View = ui.column(ui.search(tr("Search…")) { query = it; val now = ++run; app.later(400) { if (now == run) refresh() } }, chips, gap = 10).also { drawChips() }

    private fun drawChips() {
        fun pick(label: String, options: List<String>, current: String, set: (String) -> Unit) = ui.chip(current.ifEmpty { label }, current.isNotEmpty(), chevron = true) { v ->
            ui.menu(v, (listOf("") + options).map { o -> Item(o.ifEmpty { tr("All") }, selected = o == current) { set(o); drawChips(); refresh() } })
        }
        chips.removeAllViews()
        chips.addView(ui.chips(listOf(
            pick(tr("Category"), listOf("AUTH", "USER", "ROUTER", "NETWORK", "PPPOE", "INTERFACE", "SYSTEM", "SECURITY", "DATABASE", "OLT", "ONU", "TOPOLOGY", "FTTH"), category) { category = it },
            pick(tr("Result"), listOf("SUCCESS", "FAILED", "INFO"), status) { status = it })))
    }

    private fun loadMore() {
        if (loading) return
        loading = true
        val next = page + 1
        val wanted = Triple(category, status, query)
        val path = "/api/activity-log?page=$next&limit=50&category=${enc(category)}&status=${enc(status)}&search=${enc(query)}"
        app.background({ api("GET", path) }, onDone = { loading = false }) { res ->
            if (wanted != Triple(category, status, query)) return@background loadMore()
            page = next
            pages = res.optInt("pages", 1)
            logs = (if (next == 1) emptyList() else logs.orEmpty()) + res.optJSONArray("logs").map { it }
            update()
        }
    }

    override fun statusKey() = logs?.isEmpty()
    override fun placeholder() = when { logs == null -> busy(); logs!!.isEmpty() -> ui.empty(tr("Nothing found")); else -> null }

    override fun rows(): List<Row> {
        val rows = logs.orEmpty().mapTo(ArrayList()) { l ->
            val color = when (l.str("status")) { "FAILED" -> colors.danger; "SUCCESS" -> colors.success; else -> colors.muted }
            Row((l.str("action") ?: "").replace('_', ' ').replace('-', ' ').lowercase().replaceFirstChar { it.uppercase() },
                "${l.str("actor_username") ?: "system"} · ${Format.time(l.str("created_at"))}", l.str("status") ?: "", color, pill = true) { details(l) }
        }
        if (page < pages) rows += Row(tr("Load more"), icon = R.drawable.ic_plus) { loadMore() }
        return rows
    }

    private fun details(l: JSONObject) {
        lateinit var dialog: android.app.Dialog
        val lines = l.keys().asSequence().filter { !l.isNull(it) }.joinToString("\n") { k -> "$k: " + (l.optJSONObject(k)?.toString(2) ?: l.optString(k)) }
        dialog = ui.dialog(tr("Details"), ui.mono(lines), ui.button(tr("Close")) { dialog.dismiss() })
        dialog.show()
    }
}

fun enc(s: String): String = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")

fun passwordScreen(app: MainActivity) = FormScreen(app, tr("Change password"), listOf(
    Field("current", tr("Current password"), Kind.PASSWORD, required = true),
    Field("new", tr("New password"), Kind.PASSWORD, required = true, help = tr("At least 6 characters.")),
    Field("again", tr("New password again"), Kind.PASSWORD, required = true)),
    intro = tr("Your other phones are signed out."), done = { toast(tr("Password changed")); back() }) { v ->
    if (v["new"]!!.length < 6) throw ApiException(-1, tr("The new password needs at least 6 characters."), json("field" to "new"))
    if (v["new"] != v["again"]) throw ApiException(-1, tr("The new passwords are not the same."), json("field" to "again"))
    Api.call(app.session!!, "POST", "/api/change-password", json("currentPassword" to v["current"], "newPassword" to v["new"]))
}

/** Ping from the server (`device`) or from a router to an address. */
class PingScreen(app: MainActivity, private val type: String, private val id: String, name: String, private val target: String?) : Screen(app, "Ping $name") {
    private val out by lazy { ui.mono(tr("Waiting for the first answer…")) }
    private val lines = ArrayDeque<String>()
    private var running = ""

    override fun create(): View {
        val box = ui.column(gap = 12).apply { setPadding(ui.dp(16), ui.dp(12), ui.dp(16), ui.dp(24)) }
        fun put(v: View) = box.addView(v, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(12) })
        if (target == null) {
            val input = ui.input("8.8.8.8", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
            put(ui.text(tr("The router pings this address:"), 14f, colors.muted))
            put(input)
            put(ui.button("Ping", Style.PRIMARY, R.drawable.ic_play) { if (input.text.isNotBlank()) start(input.text.toString().trim()) })
        }
        put(out)
        return android.widget.ScrollView(app).apply { addView(box) }
    }

    override fun update() { view }
    override fun refresh() { if (target != null && running.isEmpty()) start(target) }

    private fun start(address: String) {
        stop()
        lines.clear()
        running = address
        live.onPing = { msg ->
            val d = msg.optJSONObject("data")
            if (msg.str("targetIp") == running && d != null) {
                lines += d.str("line") ?: listOfNotNull(d.str("host") ?: running, d.str("time") ?: d.str("status"), d.str("ttl")?.let { "ttl $it" }).joinToString("  ")
                while (lines.size > 40) lines.removeFirst()
                out.text = lines.joinToString("\n")
            }
        }
        out.text = tr("Waiting for the first answer…")
        val ok = if (target != null) live.send("start-device-ping", "deviceType" to type, "id" to id) else live.send("start-ping", "routerId" to id, "target" to address)
        if (!ok) { running = ""; out.text = tr("Not connected. Nothing was sent.") }
    }

    private fun stop() {
        if (running.isEmpty()) return
        if (target != null) app.live?.send("stop-device-ping", "deviceType" to type, "id" to id) else app.live?.send("stop-ping", "routerId" to id, "target" to running)
        app.live?.onPing = null
        running = ""
    }

    override fun hidden() = stop()
}
