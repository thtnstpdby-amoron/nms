package id.nms.mobile

import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.FrameLayout
import org.json.JSONArray
import org.json.JSONObject
import java.text.NumberFormat
import java.time.LocalDate
import java.util.Currency
import java.util.Locale

// The people behind the devices. The state of the device comes from the
// monitoring and is only shown, never changed here.

/** "ODP Mawar", but not "ODP ODP-01". */
fun odpLabel(name: String) = if (Regex("^odp\\b", RegexOption.IGNORE_CASE).containsMatchIn(name)) name else "ODP $name"

fun deviceLabel(state: String?): String = when (state) {
    "online" -> tr("Online"); "weak" -> tr("Weak signal"); "los" -> tr("No light (LOS)"); "offline" -> tr("Offline")
    "power" -> tr("Power off"); "none" -> tr("No device"); else -> tr("Not known")
}
fun Colors.device(state: String?) = when (state) { "online" -> success; "weak", "power" -> warning; "los", "offline" -> danger; else -> muted }
val JSONObject.deviceState get() = optJSONObject("device")?.str("state") ?: "unknown"
fun troubled(c: JSONObject) = c.deviceState in listOf("los", "offline", "power", "weak")

enum class Due { LATE, SOON, OK }
fun dueState(c: JSONObject): Due? {
    val on = c.str("dueOn") ?: return null
    if (c.optString("serviceStatus") == "terminated") return null
    val today = LocalDate.now()
    return if (on < today.toString()) Due.LATE else if (on <= today.plusDays(7).toString()) Due.SOON else Due.OK
}
fun Colors.due(d: Due?) = when (d) { Due.LATE -> danger; Due.SOON -> warning; else -> null }

fun money(amount: Double, currency: String?): String = NumberFormat.getCurrencyInstance(if (currency == null || currency == "IDR") Locale("id", "ID") else Lang.locale).apply {
    try { this.currency = Currency.getInstance(currency ?: "IDR") } catch (_: IllegalArgumentException) { /* not known on this phone */ }
    val digits = if (amount % 1.0 == 0.0) 0 else 2
    minimumFractionDigits = digits
    maximumFractionDigits = digits
}.format(amount).replace('\u00A0', ' ')

fun planSpeed(p: JSONObject): String? {
    fun n(key: String) = p.num(key)?.let { Format.number(it, "").trim() } ?: "–"
    return if (p.num("downloadMbps") == null && p.num("uploadMbps") == null) null else "${n("downloadMbps")} / ${n("uploadMbps")} Mbps"
}
private fun planLine(p: JSONObject, currency: String?) = listOfNotNull(planSpeed(p), money(p.optDouble("price"), currency)).joinToString(" · ")

fun call(app: MainActivity, phone: String) = app.open(Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(phone))))
fun whatsApp(app: MainActivity, phone: String) {
    val digits = phone.filter { it.isDigit() }
    app.open(Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + if (digits.startsWith("0")) "62" + digits.drop(1) else digits)))
}

/** What the list shows of a client: the place, and what matters for this user. */
fun Screen.clientRow(c: JSONObject, due: Boolean = false, choose: Boolean? = null, onClick: (() -> Unit)? = null): Row {
    val colors = app.ui.colors
    val sub = listOfNotNull(c.str("code"), c.str("odp")?.let { odpLabel(it) + (c.str("odpPort")?.let { p -> ":$p" } ?: "") }, c.str("address")).joinToString(" · ")
    val state = c.deviceState
    val rx = c.optJSONObject("device")?.num("rxPowerDbm")?.let { Format.number(it, "dBm") }
    val end = if (due) Format.day(c.str("dueOn")) else if (state == "weak" && rx != null) rx else deviceLabel(state)
    return Row(c.optString("name"), sub, end, if (due) colors.due(dueState(c)) else colors.device(state), icon = R.drawable.ic_user, pill = true,
        checked = choose == true, choose = choose != null, onClick = onClick ?: { app.push(ClientScreen(app, c.optLong("id"), c.optString("name"))) })
}

class ClientsScreen(app: MainActivity, private var show: Show = Show.ALL, choosing: Boolean = false) : ListScreen(app, tr("Clients")) {
    enum class Show { ALL, PROBLEM, LATE, SOON, NO_PLAN, SUSPENDED, NO_DEVICE }
    private enum class Group { AREA, ODP, PLAN, DEVICE, SERVICE, NONE }

    private val data = Data { api("GET", "/api/customers") }
    private var group = Group.AREA
    private var query = ""
    private var chosen: HashSet<Long>? = if (choosing) HashSet() else null
    private val chips by lazy { FrameLayout(app) }
    private val change by lazy { ui.button("", Style.PRIMARY, R.drawable.ic_edit) { v -> bulk(v) }.apply { visibility = View.GONE } }

    private val canEdit get() = data.value?.optBoolean("canEdit") == true
    private val canBill get() = data.value?.optBoolean("canBill") == true
    private fun all() = data.value?.optJSONArray("customers").map { it }

    override val subtitle get() = data.value?.let { val a = all(); tr("%d clients · %d with a problem", a.size, a.count(::troubled)) } ?: ""
    override val poll get() = chosen == null
    override fun refresh() = data.load()

    override fun actions(): List<Action> = if (chosen != null) listOf(
        Action(R.drawable.ic_check_circle, tr("Choose all shown")) {
            val ids = shown().map { it.optLong("id") }.toSet()
            chosen?.let { if (it.containsAll(ids)) it.removeAll(ids) else it += ids }
            update()
        },
        Action(R.drawable.ic_unplug, tr("Stop choosing")) { chosen = null; app.showBar(); update() })
    else listOfNotNull(
        Action(R.drawable.ic_check_circle, tr("Change several clients")) { chosen = HashSet(); app.showBar(); update() }.takeIf { canBill },
        Action(R.drawable.ic_plus, tr("Add client")) { clientForm(app, null) }.takeIf { canEdit })

    override fun header(): View = ui.column(ui.search(tr("Name, number, phone, address, ODP…")) { query = it; update() }, chips, change, gap = 10).also { drawChips() }

    private fun matches(c: JSONObject, s: Show) = when (s) {
        Show.ALL -> true
        Show.PROBLEM -> troubled(c)
        Show.LATE -> dueState(c) == Due.LATE
        Show.SOON -> dueState(c) == Due.SOON
        Show.NO_PLAN -> c.isNull("plan")
        Show.SUSPENDED -> c.optString("serviceStatus") == "suspended"
        Show.NO_DEVICE -> c.deviceState == "none"
    }
    private fun label(s: Show) = when (s) { Show.ALL -> tr("All"); Show.PROBLEM -> tr("With a problem"); Show.LATE -> tr("Overdue"); Show.SOON -> tr("Due in 7 days"); Show.NO_PLAN -> tr("Without a plan"); Show.SUSPENDED -> tr("Suspended"); Show.NO_DEVICE -> tr("No device") }
    private fun label(g: Group) = when (g) { Group.AREA -> tr("Area"); Group.ODP -> "ODP"; Group.PLAN -> tr("Plan"); Group.DEVICE -> tr("Device state"); Group.SERVICE -> tr("Service"); Group.NONE -> tr("No groups") }
    private fun groupOf(c: JSONObject) = when (group) {
        Group.AREA -> c.str("area") ?: tr("No area")
        Group.ODP -> c.str("odp")?.let(::odpLabel) ?: tr("No ODP")
        Group.PLAN -> c.optJSONObject("plan")?.str("name") ?: tr("No plan")
        Group.DEVICE -> deviceLabel(c.deviceState)
        Group.SERVICE -> optionLabel(c.optString("serviceStatus"))
        Group.NONE -> ""
    }

    private fun drawChips() {
        chips.removeAllViews()
        val a = all()
        chips.addView(ui.chips(listOf(ui.chip(tr("Groups: %s", label(group)), true, chevron = true) { v -> ui.menu(v, Group.entries.map { g -> Item(label(g), selected = g == group) { group = g; drawChips(); update() } }) })
            + Show.entries.map { s -> ui.chip(label(s) + if (data.value == null) "" else " ${a.count { matches(it, s) }}", s == show) { show = s; drawChips(); update() } }))
    }

    private fun shown(): List<JSONObject> {
        val words = query.split(' ').filter { it.isNotEmpty() }
        return all().filter { c -> matches(c, show) && words.all { w -> TEXT.any { c.str(it)?.lowercase()?.contains(w) == true } || c.optJSONObject("plan")?.str("name")?.lowercase()?.contains(w) == true } }
    }

    private var chipsFor: Any? = null
    override fun update() {
        val n = chosen?.size ?: 0
        change.visibility = if (chosen == null) View.GONE else View.VISIBLE
        change.text = tr("Change %d clients…", n)
        ui.enable(change, n > 0)
        if (chipsFor !== data.value) { chipsFor = data.value; drawChips(); if (app.top === this) app.showBar() }
        super.update()
    }

    override fun statusKey() = listOf(data.state, show, query, group)
    override fun placeholder(): View? = data.placeholder() ?: when {
        all().isEmpty() -> ui.column(*listOfNotNull(ui.empty(tr("No clients yet"), if (canEdit) tr("Add one, or make a client for every device.") else "", R.drawable.ic_users), fromDevices()).toTypedArray())
        shown().isEmpty() -> ui.empty(tr("Nothing found"), icon = R.drawable.ic_users)
        else -> fromDevices()
    }

    private fun fromDevices(): View? {
        val n = data.value?.optInt("devicesWithoutClient") ?: 0
        if (n == 0 || !canEdit) return null
        return ui.button(tr("%d devices have no client: add them", n), icon = R.drawable.ic_plus) {
            app.confirm(tr("Add %d clients?", n), tr("Each device without a client gets one, named like the device. You can fill in the rest later."), tr("Add")) {
                app.background({ api("POST", "/api/customers/from-devices") }) { app.toast(tr("%d clients were added.", it.optInt("created"))); refresh() }
            }
        }
    }

    override fun rows(): List<Row> {
        val rows = ArrayList<Row>()
        val due = show == Show.LATE || show == Show.SOON
        fun row(c: JSONObject): Row {
            val on = chosen ?: return clientRow(c, due)
            val id = c.optLong("id")
            return clientRow(c, due || canBill, id in on) { if (!on.remove(id)) on += id; update() }
        }
        if (group == Group.NONE) return shown().map(::row)
        shown().groupBy(::groupOf).toSortedMap(NATURAL).forEach { (name, list) ->
            rows += Row("$name · ${list.size}", heading = true)
            list.mapTo(rows, ::row)
        }
        return rows
    }

    private fun bulk(v: View) {
        val on = chosen ?: return
        changeClients(app, v, all().filter { it.optLong("id") in on }) { chosen = HashSet(); refresh() }
    }

    private companion object { val TEXT = listOf("name", "code", "phone", "phone2", "email", "address", "odp", "area", "pppoeUsername") }
}

/** Plan, due date, payment or service status of one or many clients. */
fun changeClients(app: MainActivity, anchor: View, clients: List<JSONObject>, done: () -> Unit) {
    val s = app.session!!
    val who = if (clients.size == 1) clients[0].optString("name") else tr("%d clients", clients.size)
    fun save(action: String, value: Any?) = app.background({ Api.call(s, "POST", "/api/customers/bulk", json("ids" to JSONArray(clients.map { it.optLong("id") }), "action" to action, "value" to value)) }) { app.toast(tr("Saved")); done() }
    fun sure(title: String, text: String, action: String, value: Any?) = if (clients.size == 1) save(action, value) else app.confirm("$title: $who", text, tr("Save")) { save(action, value) }
    app.ui.menu(anchor, listOf(
        Item(tr("Paid"), R.drawable.ic_check_circle, sub = tr("The next payment moves one month ahead")) {
            app.confirm(tr("Paid: %s", who), listOfNotNull(clients.singleOrNull()?.str("dueOn")?.let { tr("Next payment now: %s", Format.day(it)) }, tr("The next payment moves one month ahead, and today is saved as the last payment.")).joinToString("\n"), tr("Paid")) { save("paid", null) }
        },
        Item(tr("Next payment…"), R.drawable.ic_calendar) { pickDay(app, clients[0].str("dueOn")) { sure(tr("Next payment"), Format.day(it), "due", it) } },
        Item(tr("Plan…"), R.drawable.ic_tag) {
            app.background({ Api.call(s, "GET", "/api/billing/plans") }) { answer ->
                val plans = answer.optJSONArray("plans").map { it }.filter { it.optBoolean("active") }
                val now = clients.singleOrNull()?.optJSONObject("plan")?.optLong("id")
                val text = tr("A plan the client already has is replaced.")
                if (plans.isEmpty()) app.toast(tr("There are no service plans yet."))
                else app.ui.menu(anchor, plans.map { p -> Item(p.optString("name"), R.drawable.ic_tag, selected = p.optLong("id") == now, sub = planLine(p, answer.str("currency"))) { sure(p.optString("name"), text, "plan", p.optLong("id")) } }
                    + Item(tr("No plan"), R.drawable.ic_trash) { sure(tr("No plan"), text, "plan", null) })
            }
        },
        Item(tr("Service status…"), R.drawable.ic_sliders) { app.ui.menu(anchor, SERVICE.map { v -> Item(optionLabel(v), selected = clients.all { it.optString("serviceStatus") == v }) { sure(optionLabel(v), tr("This changes only the record, not the connection."), "status", v) } }) }))
}

fun pickDay(app: MainActivity, old: String?, onDay: (String) -> Unit) {
    val at = try { LocalDate.parse(old) } catch (_: Exception) { LocalDate.now() }
    android.app.DatePickerDialog(app, { _, y, m, d -> onDay("%04d-%02d-%02d".format(Locale.ROOT, y, m + 1, d)) }, at.year, at.monthValue - 1, at.dayOfMonth).show()
}

val SERVICE = listOf("not_started", "active", "suspended", "terminated")
private val INSTALLATION = listOf("survey", "waiting_installation", "ready_to_install", "installed", "active", "inactive")

/** One client: the person, the plan, the device with its signal, the way there and the jobs. */
class ClientScreen(app: MainActivity, private val id: Long, name: String) : PageScreen(app, name) {
    private val data = Data { api("GET", "/api/customers/$id") }
    private val jobs = Data { api("GET", "/api/jobs?customer=$id").optJSONArray("jobs").map { it }.filter { it.optString("status") != "done" } }
    private val work = Data { api("GET", "/api/customers/$id/work").optJSONArray("work").map { it } }
    private var workType: String? = null
    private var range = "24h"
    private val history = Data { api("GET", "/api/customers/$id/history?range=$range") }

    override val poll = true
    override val subtitle get() = data.value?.optJSONObject("customer")?.let { c -> listOfNotNull(c.str("code"), c.str("area")).joinToString(" · ") } ?: ""
    private val house = HousePhotos(app, id, ::update, ::refresh)
    override fun state() = listOf(house.state(), data.value?.toString(), data.state.drop(1), jobs.value?.toString(), work.value?.toString(), work.error, workType, history.state, range)
    override fun refresh() {
        data.load()
        work.load()
        if (Roles.canSeeJobs(role)) jobs.load()
        if (data.value?.getJSONObject("customer")?.deviceState != "none") history.load()
    }

    private var barFor: Any? = null
    override fun update() { super.update(); if (barFor !== data.value && app.top === this) { barFor = data.value; app.showBar() } }

    override fun actions() = listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
        val d = data.value ?: return@Action
        val c = d.getJSONObject("customer")
        val net = c.optJSONObject("network")
        ui.menu(v, listOfNotNull(
            Item(tr("Edit"), R.drawable.ic_edit) { clientForm(app, id) }.takeIf { d.optBoolean("canEdit") },
            Item(if (c.str("odpId") == null) tr("Assign to ODP") else tr("Change the ODP"), Asset.ODP.icon) { assignOdp(app, c) }.takeIf { places(d, c) },
            Item(if (c.isNull("dropCore")) tr("Draw the drop core") else tr("Change the way of the drop core"), R.drawable.ic_topology) { app.push(dropScreen(app, id, c.optString("name"))) }.takeIf { canRoute(c) },
            Item(tr("Take off the ODP"), R.drawable.ic_unplug) { takeOffOdp(app, id, c.optString("name")) { refresh() } }.takeIf { d.optBoolean("canEdit") && c.str("odpId") != null },
            Item(if (Roles.canAssignJobs(role)) tr("New job") else tr("Request a job"), R.drawable.ic_list) { jobFor(c) }.takeIf { Roles.canAssignJobs(role) || Roles.canRequestJobs(role) },
            Item(tr("Show on the map"), R.drawable.ic_map_pin) { app.push(MapScreen(app, null, Asset.CUSTOMER to id)) }.takeIf { c.place() != null },
            Item(tr("Open the ONU"), R.drawable.ic_onu) { app.push(OnuScreen(app, net!!.optString("oltId"), net.optString("onuIndex"), c.optString("name"))) }.takeIf { net?.str("onuIndex") != null },
            Item(tr("Way to the OLT"), R.drawable.ic_topology) { app.push(AssetScreen(app, Asset.CUSTOMER, id)) }.takeIf { Roles.hasOltAccess(role) },
            Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
                app.confirm(tr("Delete %s?", c.optString("name")), tr("The contact data, the plan and the payment dates are deleted. The device itself is not changed."), tr("Delete"), danger = true) { app.background({ api("DELETE", "/api/ftth/customers/$id") }) { app.toast(tr("Deleted")); app.back() } }
            }.takeIf { d.optBoolean("canEdit") }).ifEmpty { listOf(Item(tr("Refresh"), R.drawable.ic_refresh) { refresh() }) })
    })

    /** May choose the ODP: who edits clients, and the team of an open job here. */
    private fun places(d: JSONObject, c: JSONObject) = d.optBoolean("canEdit") || c.optJSONObject("can")?.optBoolean("place") == true

    private fun jobFor(c: JSONObject) = jobForm(app, json("customerId" to id, "customer" to c.optString("name"), "type" to if (c.deviceState == "none") "installation" else null, "title" to if (troubled(c)) deviceLabel(c.deviceState) else null, "priority" to if (c.deviceState == "los") "urgent" else "normal"))

    override fun build() {
        val d = data.value ?: return add(data.placeholder())
        if (data.error != null) add(ui.note(tr("This may be old: %s", data.error), colors.warning))
        val c = d.getJSONObject("customer")
        val dev = c.optJSONObject("device") ?: JSONObject()
        val state = c.deviceState
        val service = c.optString("serviceStatus")
        add(ui.surface(ui.row(ui.badge(R.drawable.ic_user, colors.device(state), 52), ui.column(ui.text(c.optString("name"), 18f, bold = true), ui.text(listOfNotNull(c.str("odp")?.let(::odpLabel), dev.str("since")?.let(Format::ago)).joinToString(" · "), 13f, colors.muted), gap = 2),
            ui.column(ui.pill(deviceLabel(state), colors.device(state)), ui.pill(optionLabel(service), if (service == "active") colors.success else if (service == "suspended") colors.warning else colors.muted), gap = 4), grow = setOf(1), gap = 12)))
        add(house.view(this, c))
        add(contactButtons(c))
        if (troubled(c) && (Roles.canAssignJobs(role) || Roles.canRequestJobs(role))) add(ui.button(if (Roles.canAssignJobs(role)) tr("New job") else tr("Request a job"), Style.PRIMARY, R.drawable.ic_list) { jobFor(c) })

        heading(tr("Person"))
        add(values(tr("Phone") to c.str("phone"), tr("Second phone") to c.str("phone2"), tr("E-mail") to c.str("email"), tr("Address") to c.str("address"), tr("Position") to if (c.place() == null) tr("Not chosen yet") else null, tr("Notes") to c.str("notes")))

        val plan = c.optJSONObject("plan")
        heading(tr("Plan and payment"), if (d.optBoolean("canBill")) ui.chip(tr("Change…"), true) { v -> changeClients(app, v, listOf(c)) { refresh() } } else null)
        add(group(listOfNotNull(
            Row(tr("Plan"), end = plan?.str("name") ?: tr("No plan")), plan?.let { Row(tr("Price per month"), end = money(it.optDouble("price"), it.str("currency"))) }, plan?.let(::planSpeed)?.let { Row(tr("Speed (down / up)"), end = it) },
            Row(tr("Next payment"), c.str("lastPaidOn")?.let { tr("Last paid: %s", Format.day(it)) } ?: "", Format.day(c.str("dueOn")), colors.due(dueState(c))), c.str("billingNotes")?.let { Row(tr("Payment notes"), it) })))

        heading(tr("Device"))
        if (state == "none") add(ui.text(tr("No device yet."), 14f, colors.muted)) else {
            fun n(key: String, unit: String) = dev.num(key)?.let { Format.number(it, unit) }
            fun fact(icon: Int, label: String, value: String?, color: Int = colors.text): View = ui.surface(ui.row(ui.badge(icon, colors.primary, 36), ui.column(ui.text(label, 12f, colors.muted), ui.text(value ?: "–", 15f, color, bold = true), gap = 2), grow = setOf(1), gap = 10), 12)
            add(ui.grid(listOf(fact(R.drawable.ic_signal, tr("RX power"), n("rxPowerDbm", "dBm"), if (state == "weak") colors.warning else colors.text), fact(R.drawable.ic_zap, tr("TX power"), n("txPowerDbm", "dBm")),
                fact(R.drawable.ic_ruler, tr("Distance"), n("distanceMeters", "m")), fact(R.drawable.ic_thermometer, tr("Temperature"), n("temperatureC", "°C"))), 2, 10))
            add(values(tr("Voltage") to n("voltageV", "V"), tr("Bias current") to n("biasCurrentMa", "mA"), tr("Name") to dev.str("name"), tr("Serial number") to dev.str("serial"), tr("Model") to dev.str("model"),
                tr("Last online") to dev.str("lastOnline")?.let(Format::time), tr("Last offline") to dev.str("lastOffline")?.let(Format::time), tr("Offline reason") to dev.str("lastOfflineReason")))
            heading(tr("Signal history"), ui.chip(rangeLabel(range), true, chevron = true) { v -> ui.menu(v, RANGES.map { r -> Item(rangeLabel(r), selected = r == range) { range = r; history.load(); update() } }) })
            add(history.value?.let { signalChart(it) } ?: history.placeholder())
        }

        heading(tr("Connection"), if (places(d, c)) ui.chip(if (c.str("odpId") == null) tr("Assign to ODP") else tr("Change the ODP"), true) { assignOdp(app, c) } else null)
        val way = c.optJSONObject("way")
        val net = c.optJSONObject("network")
        add(values(tr("Area") to c.str("area"), "ODP" to c.str("odp"), tr("ODP port") to c.str("odpPort"), tr("Drop core") to if (c.str("odpId") == null || !c.has("dropCore")) null else c.optJSONObject("dropCore")?.let { it.num("lengthM")?.let(::length) ?: tr("Drawn") } ?: tr("Not drawn yet"), tr("Behind ODP") to way?.str("throughOdp"), "ODC" to way?.str("odc"), "OTB" to way?.str("otb"), "OLT" to net?.str("oltName"), "PON" to net?.str("pon"),
            tr("PPPoE account") to (c.str("pppoeUsername") ?: c.str("pppoeLogin")), "Router" to c.str("router"), tr("Installation") to optionLabel(c.optString("installationStatus")), tr("Installed on") to c.str("installedOn")?.let(Format::day)))

        if (canRoute(c) && c.isNull("dropCore")) add(ui.button(tr("Draw the drop core"), icon = R.drawable.ic_topology) { app.push(dropScreen(app, id, c.optString("name"))) })

        jobs.value?.takeIf { it.isNotEmpty() }?.let { heading(tr("Jobs")); add(group(it.map { j -> jobRow(j) })) }

        val done = work.value
        val types = JOB_TYPES.filter { t -> done.orEmpty().any { it.optString("type") == t } }
        heading(tr("Work history"), if (types.size < 2) null else ui.chip(workType?.let(::jobType) ?: tr("All"), workType != null, chevron = true) { v ->
            ui.menu(v, (listOf(null) + types).map { t -> Item(t?.let(::jobType) ?: tr("All"), selected = t == workType) { workType = t; update() } })
        })
        if (done == null) add(work.placeholder())
        else if (done.isEmpty()) add(ui.text(tr("No finished work yet. Installations, repairs and other jobs appear here with the report and the photos."), 14f, colors.muted))
        else done.filter { workType == null || it.optString("type") == workType }.forEach { add(workCard(id, it)) }
    }
}

/** Call, WhatsApp and the way there, as far as they are known. */
fun Screen.contactButtons(c: JSONObject): View? {
    val phone = c.str("phone")
    val at = c.place() ?: c.optJSONObject("way")?.let { w -> w.num("odpLatitude")?.let { a -> w.num("odpLongitude")?.let { b -> a to b } } }
    val list = listOfNotNull(phone?.let { app.ui.button(tr("Call"), icon = R.drawable.ic_phone) { _ -> call(app, it) } }, phone?.let { app.ui.button("WhatsApp", icon = R.drawable.ic_chat) { _ -> whatsApp(app, it) } },
        at?.let { app.ui.button(tr("Go there"), icon = R.drawable.ic_navigation) { _ -> navigate(app, it) } })
    return if (list.isEmpty()) null else app.ui.row(*list.onEach { it.setPadding(app.ui.dp(10), 0, app.ui.dp(10), 0); it.textSize = 14f; it.maxLines = 1 }.toTypedArray(), grow = list.indices.toSet(), gap = 8)
}

val RANGES = listOf("1h", "6h", "24h", "7d", "30d")
fun rangeLabel(r: String) = when (r) { "1h" -> tr("1 hour"); "6h" -> tr("6 hours"); "24h" -> tr("24 hours"); "7d" -> tr("7 days"); else -> tr("30 days") }

/** The received signal over time, as /history answers it. */
fun Screen.signalChart(h: JSONObject): View = app.ui.surface(app.ui.chart(listOf(Line(tr("RX power"), app.ui.colors.primary)), h.optJSONObject("rx")?.optJSONArray("points").map { Point(timeOf(it.opt("t")), it.num("avg")) }, false) { Format.number(it, "dBm") }, 14)

/** Add (`id` null) or change a client. `at`: a place chosen before; `odp`: the ODP of a new client. */
fun clientForm(app: MainActivity, id: Long?, at: Pair<Double, Double>? = null, odp: JSONObject? = null) {
    val s = app.session ?: return
    val bills = Roles.canManagePlans(s.role)
    app.background({
        Triple(if (id == null) JSONObject() else Api.call(s, "GET", "/api/ftth/customers/$id").getJSONObject("customer"), Api.call(s, "GET", "/api/customers/options"), if (bills) Api.call(s, "GET", "/api/billing/plans") else JSONObject())
    }) { (old, choices, billing) ->
        val networks = choices.optJSONArray("networks").map { it }
        if (networks.isEmpty()) return@background app.toast(tr("A client belongs to an OLT. There is no OLT in your areas."))
        val odps = choices.optJSONArray("odps").map { it }
        val devices = choices.optJSONArray("devices").map { it }
        fun v(key: String, other: String = "") = old.str(key) ?: other
        val none = Option("", tr("None"))
        val oldOdp = old.str("odpId")
        // ODPs of this OLT and those without an OLT yet, then those of the other OLTs.
        fun oltsOf(o: JSONObject) = o.optJSONArray("oltIds").strings()
        fun mine(o: JSONObject, olt: String) = oltsOf(o).let { it.isEmpty() || olt in it }
        fun odpsOn(olt: String) = listOf(none, Option("map", tr("Choose on the map…"))) + odps.sortedBy { !mine(it, olt) }.filter { it.str("splitterPorts") == null || it.optInt("usedPorts") < it.optInt("splitterPorts") || it.optString("id") == oldOdp }
            .map { Option(it.optString("id"), it.optString("name"), listOfNotNull(it.str("area"), ports(it), if (mine(it, olt)) null else networks.find { x -> x.optString("id") in oltsOf(it) }?.str("name")).joinToString(" · ")) }
        fun portsOf(odp: String): List<Option> {
            val o = odps.find { it.optString("id") == odp } ?: return listOf(none)
            val taken = o.optJSONArray("takenPorts").strings().toSet() - if (odp == oldOdp) setOf(v("odpPort")) else emptySet()
            return listOf(none) + (1..(o.num("splitterPorts")?.toInt() ?: 64)).map { "$it" }.filter { it !in taken }.map { Option(it, tr("Port %s", it)) }
        }
        fun devicesOn(olt: String) = listOfNotNull(none, old.str("onuIndex")?.let { Option(it, old.str("onuSerialSnapshot") ?: it, tr("The device of this client")) }) +
            devices.filter { it.optString("oltId") == olt }.map { Option(it.optString("index"), it.str("name") ?: it.str("serial") ?: it.optString("index"), it.str("serial") ?: "") }
        val olt = odp?.optJSONArray("oltIds").strings().firstOrNull { x -> networks.any { it.optString("id") == x } } ?: v("oltId", networks[0].optString("id"))
        val firstOdp = odp?.optString("id") ?: v("odpId")
        var chosenOdp = firstOdp
        val plans = billing.optJSONArray("plans").map { it }.filter { it.optBoolean("active") || it.str("id") == old.str("servicePlanId") }
        fun choice(key: String, label: String, first: String, values: List<String>) = Field(key, label, Kind.SELECT, v(key, first), values.map { Option(it, optionLabel(it)) })
        val billFields = if (!bills) emptyList() else listOf(
            Field("servicePlanId", tr("Plan"), Kind.SELECT, v("servicePlanId"), listOf(Option("", tr("No plan"))) + plans.map { Option(it.optString("id"), it.optString("name"), planLine(it, billing.str("currency"))) }),
            Field("dueOn", tr("Next payment"), Kind.DATE, v("dueOn")), Field("billingNotes", tr("Payment notes"), Kind.LINES, v("billingNotes"), max = 1000))
        val fields = listOf(
            Field("name", tr("Name"), value = v("name"), required = true, max = 128), Field("customerCode", tr("Client number"), value = v("customerCode"), max = 64, hint = if (id == null) tr("Empty: next number") else ""),
            Field("phone", tr("Phone"), Kind.PHONE, v("phone"), max = 32), Field("phone2", tr("Second phone"), Kind.PHONE, v("phone2"), max = 32), Field("email", tr("E-mail"), value = v("email"), max = 128), Field("address", tr("Address"), Kind.LINES, v("address"), max = 500),
            Field("place", tr("Place on the map"), Kind.PLACE, placeText(at ?: old.place()))) + billFields + listOf(
            choice("serviceStatus", tr("Service"), "not_started", SERVICE), choice("installationStatus", tr("Installation"), "survey", INSTALLATION), Field("installedOn", tr("Installed on"), Kind.DATE, v("installedOn")),
            Field("oltId", tr("Network (OLT)"), Kind.SELECT, olt, networks.map { Option(it.optString("id"), it.optString("name")) }, visible = { id == null && networks.size > 1 }),
            Field("odpId", "ODP", Kind.SELECT, firstOdp, odpsOn(olt)), Field("odpPort", tr("ODP port"), Kind.SELECT, v("odpPort"), portsOf(firstOdp), visible = { !it["odpId"].isNullOrEmpty() }),
            Field("onuIndex", tr("Device"), Kind.SELECT, v("onuIndex"), devicesOn(olt)), Field("technicianNotes", tr("Notes for the technician"), Kind.LINES, v("technicianNotes"), max = 4000)) + if (!Roles.isSuperAdmin(s.role)) emptyList() else listOf(
            Field("pppoeLogin", tr("PPPoE username"), value = v("pppoeLogin"), max = 64, help = tr("Given to a ZTE ONU when it is registered from an installation job. An ONU that is registered already does not change.")),
            Field("pppoePassword", tr("PPPoE password"), Kind.PASSWORD, hint = if (old.optBoolean("pppoePasswordSet")) tr("Saved. Empty: keep it") else "", max = 64))
        app.push(FormScreen(app, if (id == null) tr("Add client") else tr("Edit %s", v("name")), fields, onChange = { key ->
            val now = form.values()
            fun takeOdp(value: String, port: String) { chosenOdp = value; form.set("odpId", value); form.options("odpPort", portsOf(value)); form.set("odpPort", port) }
            if (key == "oltId") { if (odps.find { it.optString("id") == chosenOdp }?.let { mine(it, now["oltId"]!!) } != true) takeOdp("", ""); form.set("onuIndex", ""); form.options("odpId", odpsOn(now["oltId"]!!)); form.options("onuIndex", devicesOn(now["oltId"]!!)) }
            if (key == "odpId" && now["odpId"] == "map") {
                form.set("odpId", chosenOdp)
                val at2 = placeOf(now["place"]!!)
                app.push(PickOdpScreen(app, json("name" to now["name"], "latitude" to at2?.first, "longitude" to at2?.second, "odpId" to chosenOdp.toLongOrNull(), "odpPort" to now["odpPort"]?.toIntOrNull()), tr("Use this ODP")) { o, p -> app.back(); takeOdp("$o", p?.toString() ?: "") })
            } else if (key == "odpId") takeOdp(now["odpId"]!!, "")
        }) { f ->
            val body = JSONObject()
            fun put(key: String, value: String, number: Boolean = false) { if (value != v(key)) body.put(key, if (value.isEmpty()) JSONObject.NULL else if (number) value.toLongOrNull() ?: value else value) }
            f.forEach { (k, value) -> if (k != "oltId" && k != "place") put(k, value, k in listOf("servicePlanId", "odpId", "odpPort")) }
            if (id == null) for (k in listOf("serviceStatus", "installationStatus")) body.put(k, f[k])
            if (f["place"] != placeText(old.place())) placeOf(f["place"]!!).let { p -> body.put("latitude", p?.first ?: JSONObject.NULL).put("longitude", p?.second ?: JSONObject.NULL) }
            if (id == null) Api.call(s, "POST", "/api/ftth/olts/${enc(f["oltId"]!!)}/customers", body) else if (body.length() > 0) Api.call(s, "PATCH", "/api/ftth/customers/$id", body) else null
        })
    }
}

/** Search and choose one client for a job. */
class PickClientScreen(app: MainActivity, private val onPick: (JSONObject) -> Unit) : ListScreen(app, tr("Choose the client")) {
    private val data = Data { api("GET", "/api/customers").optJSONArray("customers").map { it } }
    private var query = ""
    override fun refresh() = data.load()
    override fun header(): View = ui.search(tr("Name, number, phone, address, ODP…")) { query = it; update() }.let { ui.column(it) }
    private fun shown() = data.value.orEmpty().filter { c -> query.split(' ').all { w -> listOf("name", "code", "phone", "address", "odp", "area").any { c.str(it)?.lowercase()?.contains(w) == true } } }.sortedBy { !troubled(it) }
    override fun statusKey() = listOf(data.state, shown().isEmpty())
    override fun placeholder() = data.placeholder() ?: if (shown().isEmpty()) ui.empty(tr("Nothing found"), icon = R.drawable.ic_users) else null
    override fun rows() = shown().map { c -> clientRow(c) { app.back(); onPick(c) } }
}

// ---- plans

class PlansScreen(app: MainActivity) : PageScreen(app, tr("Service plans")) {
    private val plans = Data { api("GET", "/api/billing/plans") }
    private val clients = Data { api("GET", "/api/customers").optJSONArray("customers").map { it } }
    private val profiles = Data { api("GET", "/api/billing/registration-profiles").optJSONArray("profiles").map { it } }
    private val currency get() = plans.value?.str("currency")

    override fun refresh() { plans.load(); clients.load(); if (superAdmin) profiles.load() }
    override fun state() = listOf(plans.state, profiles.state, clients.value?.map { listOf(it.optString("serviceStatus"), it.optJSONObject("plan")?.toString()) })
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add plan")) { edit(null) })

    override fun build() {
        val list = plans.value?.optJSONArray("plans")?.map { it } ?: return add(plans.placeholder())
        clients.value?.let { all ->
            add(ui.surface(ui.column(ui.text(tr("Total per month"), 13f, colors.muted), ui.text(money(monthly(all), currency), 26f, bold = true),
                ui.text(tr("%d of %d clients have a plan", all.count { !it.isNull("plan") }, all.size), 14f, colors.muted), gap = 4), 18))
        }
        add(ui.button(tr("Give clients a plan"), Style.PRIMARY, R.drawable.ic_check) { app.push(ClientsScreen(app, choosing = true)) })
        heading(tr("Plans and prices"))
        if (list.isEmpty()) add(ui.empty(tr("No plans yet"), tr("Add your first plan with its speed and price per month."), R.drawable.ic_tag))
        else add(group(list.map { p ->
            Row(p.optString("name"), listOfNotNull(planSpeed(p), tr("%d clients", p.optInt("clientCount")), if (p.optBoolean("active")) null else tr("Not offered"), if (superAdmin && p.str("registrationProfileId") == null) tr("No registration profile") else null).joinToString(" · "),
                money(p.optDouble("price"), currency), icon = R.drawable.ic_tag) { edit(p) }
        }))
        if (!superAdmin) return
        heading(tr("Registration profiles"), ui.chip(tr("Add"), true) { registrationProfileForm(app, null) })
        add(ui.text(tr("Only for ZTE OLTs. A plan uses one of these, so that a technician can register the ONU of a new client with one button."), 14f, colors.muted))
        val all = profiles.value ?: return add(profiles.placeholder())
        if (all.isNotEmpty()) add(group(all.map { p -> Row(p.optString("name"), listOf(p.optString("tcontProfile"), p.optString("downProfile"), "VLAN ${p.optInt("vlan")}").joinToString(" · "), icon = R.drawable.ic_sliders) { registrationProfileForm(app, p) } }))
    }

    private fun edit(p: JSONObject?) {
        val id = p?.optLong("id")
        fun n(key: String) = p?.num(key)?.let { java.math.BigDecimal.valueOf(it).stripTrailingZeros().toPlainString() } ?: ""
        val inUse = p?.optInt("clientCount") ?: 0
        val ways = profiles.value.orEmpty().map { Option(it.optString("id"), it.optString("name")) }
        app.push(object : FormScreen(app, p?.optString("name") ?: tr("Add plan"), listOfNotNull(
            Field("name", tr("Name"), value = p?.str("name") ?: "", required = true, max = 64),
            Field("price", tr("Price per month (%s)", currency ?: "IDR"), Kind.DECIMAL, n("price"), required = true, help = if (inUse > 0) tr("A new price applies to all %d clients with this plan.", inUse) else ""),
            Field("downloadMbps", tr("Download in Mbps"), Kind.DECIMAL, n("downloadMbps")),
            Field("uploadMbps", tr("Upload in Mbps"), Kind.DECIMAL, n("uploadMbps")),
            Field("description", tr("Description"), Kind.LINES, p?.str("description") ?: "", max = 500),
            if (superAdmin && profiles.value != null) Field("registrationProfileId", tr("Registration profile (ZTE OLT)"), Kind.SELECT, p?.str("registrationProfileId") ?: "", listOf(Option("", tr("None"))) + ways) else null,
            Field("active", tr("Offered to new clients"), Kind.SWITCH, (p?.optBoolean("active") ?: true).toString())),
            save = { v ->
                val body = JSONObject(v).put("active", v["active"] == "true")
                v["registrationProfileId"]?.let { body.put("registrationProfileId", it.toLongOrNull() ?: JSONObject.NULL) }
                Api.call(app.session!!, if (id == null) "POST" else "PATCH", "/api/billing/plans" + if (id == null) "" else "/$id", body)
            }) {
            override fun actions() = if (id == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Delete")) {
                app.confirm(tr("Delete %s?", p.optString("name")), tr("This works only when no client has this plan."), tr("Delete"), danger = true) {
                    app.background({ Api.call(app.session!!, "DELETE", "/api/billing/plans/$id") }) { app.back() }
                }
            })
        })
    }
}

/** The plans of all active clients together. */
fun monthly(clients: List<JSONObject>) = clients.filter { it.optString("serviceStatus") == "active" }.sumOf { it.optJSONObject("plan")?.num("price") ?: 0.0 }
