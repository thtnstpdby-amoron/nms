package id.nms.mobile

import android.view.View
import android.widget.FrameLayout
import org.json.JSONArray
import org.json.JSONObject
import java.text.NumberFormat
import java.time.LocalDate
import java.util.Currency
import java.util.Locale

// ---- problems

/** The kinds of problems, the worst first, as the server names them. */
enum class Problem(val key: String, val icon: Int) {
    LOS("los", R.drawable.ic_alert_circle), WEAK("weak", R.drawable.ic_signal), OFFLINE("offline", R.drawable.ic_wifi_off), POWER("power", R.drawable.ic_zap);

    val label get() = when (this) { LOS -> tr("No light (LOS)"); WEAK -> tr("Weak signal"); OFFLINE -> tr("Offline"); POWER -> tr("Power off") }
    fun color(c: Colors) = when (this) { LOS, OFFLINE -> c.danger; WEAK -> c.warning; POWER -> c.muted }
}

fun Screen.problemRow(o: JSONObject): Row {
    val kind = Problem.entries.first { it.key == o.optString("kind") }
    val rx = o.num("rxPowerDbm").takeIf { kind == Problem.WEAK }?.let { Format.number(it, "dBm") }
    return Row(o.optString("name"), listOfNotNull(o.str("oltName"), o.str("pon")?.let { "PON $it" }, o.str("odp"), o.str("since")?.let(Format::ago)).joinToString(" · "),
        rx ?: kind.label, kind.color(app.ui.colors), icon = kind.icon, pill = true) { app.push(OnuScreen(app, o.optString("oltId"), o.optString("index"), o.optString("name"))) }
}

class ProblemsScreen(app: MainActivity, private var kind: Problem?) : ListScreen(app, tr("Problems")) {
    private val problems = Data { api("GET", "/api/problems") }
    private val chips by lazy { FrameLayout(app) }
    override val poll = true
    override fun refresh() = problems.load()
    override fun actions() = listOf(refreshAction())
    override fun header(): View = ui.column(chips).also { drawChips() }
    private fun drawChips() {
        fun chip(k: Problem?, label: String) = ui.chip(label, kind == k) { kind = k; drawChips(); update() }
        chips.removeAllViews()
        chips.addView(ui.chips(listOf(chip(null, tr("All"))) + Problem.entries.map { chip(it, it.label) }))
    }
    override fun statusKey() = listOf(problems.state, kind)
    override fun placeholder() = problems.placeholder() ?: if (rows().isEmpty()) ui.empty(tr("No problems"), icon = R.drawable.ic_check_circle, tone = colors.success) else null
    override fun rows() = problems.value?.optJSONArray("onus").map { it }.filter { kind == null || it.optString("kind") == kind!!.key }.map { problemRow(it) }
}

// ---- service plans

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

/** Choose a plan for some ONUs. `onus`: OLT id and ONU index. */
fun choosePlan(app: MainActivity, anchor: View, onus: List<Pair<String, String>>, now: Long?, done: () -> Unit) = app.background({ Api.call(app.session!!, "GET", "/api/billing/plans") }) { answer ->
    val currency = answer.str("currency")
    val plans = answer.optJSONArray("plans").map { it }.filter { it.optBoolean("active") }
    if (plans.isEmpty()) return@background app.toast(tr("There are no service plans yet."))
    fun save(id: Long?) = app.background({ Api.call(app.session!!, "POST", "/api/billing/assign", json("planId" to id, "onus" to JSONArray(onus.map { json("oltId" to it.first, "index" to it.second) }))) }) { app.toast(tr("Saved")); done() }
    fun ask(id: Long?, name: String) = if (onus.size == 1) save(id) else app.confirm(name, tr("%d ONUs get this setting. A plan they already have is replaced.", onus.size), tr("Save")) { save(id) }
    app.ui.menu(anchor, plans.map { p -> Item(p.optString("name"), R.drawable.ic_tag, selected = p.optLong("id") == now, sub = planLine(p, currency)) { ask(p.optLong("id"), p.optString("name")) } }
        + Item(tr("No plan"), R.drawable.ic_trash) { ask(null, tr("No plan")) })
}

class PlansScreen(app: MainActivity) : PageScreen(app, tr("Service plans")) {
    private val plans = Data { api("GET", "/api/billing/plans") }
    private val onus = Data { api("GET", "/api/billing/onus").getJSONObject("summary") }
    private val currency get() = plans.value?.str("currency")

    override fun refresh() { plans.load(); onus.load() }
    override fun state() = listOf(plans.state, onus.state)
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add plan")) { edit(null) })

    override fun build() {
        val list = plans.value?.optJSONArray("plans")?.map { it } ?: return add(plans.placeholder())
        onus.value?.let { s ->
            add(ui.surface(ui.column(ui.text(tr("Total per month"), 13f, colors.muted), ui.text(money(s.optDouble("monthly"), currency), 26f, bold = true),
                ui.text(tr("%d of %d ONUs have a plan", s.optInt("withPlan"), s.optInt("onus")), 14f, colors.muted), gap = 4), 18))
        }
        add(ui.button(tr("Set the plan of ONUs"), Style.PRIMARY, R.drawable.ic_check) { app.push(PlanOnusScreen(app)) })
        heading(tr("Plans and prices"))
        if (list.isEmpty()) return add(ui.empty(tr("No plans yet"), tr("Add your first plan with its speed and price per month."), R.drawable.ic_tag))
        add(group(list.map { p ->
            Row(p.optString("name"), listOfNotNull(planSpeed(p), tr("%d ONUs", p.optInt("onuCount")), if (p.optBoolean("active")) null else tr("Not offered")).joinToString(" · "),
                money(p.optDouble("price"), currency), icon = R.drawable.ic_tag) { edit(p) }
        }))
    }

    private fun edit(p: JSONObject?) {
        val id = p?.optLong("id")
        fun n(key: String) = p?.num(key)?.let { java.math.BigDecimal.valueOf(it).stripTrailingZeros().toPlainString() } ?: ""
        val inUse = p?.optInt("onuCount") ?: 0
        app.push(object : FormScreen(app, p?.optString("name") ?: tr("Add plan"), listOf(
            Field("name", tr("Name"), value = p?.str("name") ?: "", required = true, max = 64),
            Field("price", tr("Price per month (%s)", currency ?: "IDR"), Kind.DECIMAL, n("price"), required = true, help = if (inUse > 0) tr("A new price applies to all %d ONUs with this plan.", inUse) else ""),
            Field("downloadMbps", tr("Download in Mbps"), Kind.DECIMAL, n("downloadMbps")),
            Field("uploadMbps", tr("Upload in Mbps"), Kind.DECIMAL, n("uploadMbps")),
            Field("description", tr("Description"), Kind.LINES, p?.str("description") ?: "", max = 500),
            Field("active", tr("Offered to new customers"), Kind.SWITCH, (p?.optBoolean("active") ?: true).toString())),
            save = { v ->
                val body = JSONObject(v).put("active", v["active"] == "true")
                Api.call(app.session!!, if (id == null) "POST" else "PATCH", "/api/billing/plans" + if (id == null) "" else "/$id", body)
            }) {
            override fun actions() = if (id == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Delete")) {
                app.confirm(tr("Delete %s?", p.optString("name")), tr("This works only when no ONU has this plan."), tr("Delete"), danger = true) {
                    app.background({ Api.call(app.session!!, "DELETE", "/api/billing/plans/$id") }) { app.back() }
                }
            })
        })
    }
}

/** All ONUs with their plan; choose many and give them one plan. */
class PlanOnusScreen(app: MainActivity) : ListScreen(app, tr("Set the plan of ONUs")) {
    private val data = Data { api("GET", "/api/billing/onus") }
    private val chosen = HashSet<Pair<String, String>>()
    private var query = ""
    private var olt: Pair<String, String>? = null
    private var without = false
    private val chips by lazy { FrameLayout(app) }
    private val save by lazy { ui.button("", Style.PRIMARY, R.drawable.ic_tag) { v -> choosePlan(app, v, chosen.toList(), null) { chosen.clear(); data.load() } } }

    override fun refresh() = data.load()
    override fun header(): View = ui.column(ui.search(tr("Name, serial, ODP, PPPoE…")) { query = it; update() }, chips, save, gap = 10).also { drawChips() }
    override fun actions() = listOf(Action(R.drawable.ic_check_circle, tr("Choose all shown")) {
        val shown = shown().map(::key)
        if (chosen.containsAll(shown)) chosen.removeAll(shown.toSet()) else chosen += shown
        update()
    })

    private fun key(o: JSONObject) = o.optString("oltId") to o.optString("index")
    private fun all() = data.value?.optJSONArray("onus").map { it }
    private fun shown() = all().filter { o ->
        (olt == null || o.optString("oltId") == olt!!.first) && (!without || o.isNull("plan")) &&
            (query.isEmpty() || SEARCH.any { o.str(it)?.lowercase()?.contains(query) == true })
    }

    private fun drawChips() {
        chips.removeAllViews()
        chips.addView(ui.chips(listOf(
            ui.chip(olt?.second ?: tr("All OLTs"), olt != null, chevron = true) { v ->
                ui.menu(v, listOf(Item(tr("All OLTs"), selected = olt == null) { olt = null; drawChips(); update() }) + all().map { it.optString("oltId") to it.optString("oltName") }.distinct().map { o -> Item(o.second, selected = o == olt) { olt = o; drawChips(); update() } })
            },
            ui.chip(tr("Without a plan"), without) { without = !without; drawChips(); update() })))
    }

    override fun update() {
        save.text = tr("Choose the plan for %d ONUs", chosen.size)
        ui.enable(save, chosen.isNotEmpty())
        super.update()
    }

    override fun statusKey() = data.state
    override fun placeholder() = data.placeholder()
    override fun rows() = shown().map { o ->
        val plan = o.optJSONObject("plan")
        val k = key(o)
        Row(o.str("name") ?: o.str("serial") ?: k.second, listOfNotNull(o.str("customer"), o.str("oltName"), o.str("pon")?.let { "PON $it" }, o.str("pppoeUsername"), o.str("router")).joinToString(" · "),
            plan?.let { it.optString("name") + "\n" + money(it.optDouble("price"), it.str("currency")) } ?: tr("No plan"), if (plan == null) colors.muted else null, checked = k in chosen, choose = true) { if (!chosen.remove(k)) chosen += k; update() }
    }

    private companion object { val SEARCH = listOf("name", "serial", "customer", "customerCode", "pppoeUsername", "router", "odp", "area", "pon", "index") }
}

// ---- jobs (beta)

fun workStatus(s: String) = when (s) { "assigned" -> tr("New"); "in_progress" -> tr("In progress"); "done" -> tr("Done"); "cancelled" -> tr("Cancelled"); else -> s }
fun Colors.job(s: String) = when (s) { "assigned" -> primary; "in_progress" -> warning; "done" -> success; else -> muted }
fun priorityLabel(p: String) = when (p) { "urgent" -> tr("Urgent"); "low" -> tr("Low"); else -> tr("Normal") }
fun jobOpen(j: JSONObject) = j.optString("status") in listOf("assigned", "in_progress")
private fun late(j: JSONObject) = jobOpen(j) && j.str("dueOn")?.let { it < LocalDate.now().toString() } == true

fun Screen.jobRow(j: JSONObject, who: Boolean): Row {
    val colors = app.ui.colors
    val s = j.optString("status")
    return Row(j.optString("title"), listOfNotNull(priorityLabel("urgent").takeIf { jobOpen(j) && j.optString("priority") == "urgent" }, j.str("assignee").takeIf { who }, j.str("onuName") ?: j.str("oltName"),
        j.str("dueOn")?.let { if (late(j)) tr("Late: %s", it) else tr("Due %s", it) }).joinToString(" · "),
        workStatus(s), if (late(j)) colors.danger else colors.job(s), icon = R.drawable.ic_list, pill = true, strong = s == "assigned") { app.push(JobScreen(app, j)) }
}

class WorkJobsScreen(app: MainActivity) : ListScreen(app, tr("Jobs")) {
    private enum class Show { OPEN, MINE, CLOSED }
    private val jobs = Data { api("GET", "/api/jobs") }
    private var show = Show.OPEN
    private val chips by lazy { FrameLayout(app) }
    override val subtitle get() = tr("Beta: new, may still change")
    override val poll = true
    override fun refresh() = jobs.load()
    override fun actions() = listOfNotNull(Action(R.drawable.ic_plus, tr("New job")) { jobForm(app, null) }.takeIf { Roles.canAssignJobs(role) }, refreshAction())
    override fun header(): View = ui.column(chips).also { drawChips() }
    private fun drawChips() {
        chips.removeAllViews()
        chips.addView(ui.chips(Show.entries.map { s -> ui.chip(when (s) { Show.OPEN -> tr("Open"); Show.MINE -> tr("For me"); Show.CLOSED -> tr("Closed") }, s == show) { show = s; drawChips(); update() } }))
    }
    override fun statusKey() = listOf(jobs.state, show)
    override fun placeholder() = jobs.placeholder() ?: if (rows().isEmpty()) ui.empty(tr("No jobs here"), icon = R.drawable.ic_check_circle) else null
    override fun rows() = jobs.value?.optJSONArray("jobs").map { it }.filter { when (show) { Show.OPEN -> jobOpen(it); Show.MINE -> it.optBoolean("canWork"); Show.CLOSED -> !jobOpen(it) } }.map { jobRow(it, who = true) }
}

class JobScreen(app: MainActivity, private var job: JSONObject) : PageScreen(app, tr("Job")) {
    private val id = job.optLong("id")
    override val subtitle get() = tr("From %s", job.optString("creator"))
    override val poll = true
    override fun state() = job.toString()
    override fun refresh() = app.background({ api("GET", "/api/jobs").optJSONArray("jobs").map { it }.find { it.optLong("id") == id } }) { now ->
        if (now == null) { app.toast(tr("This job is not yours any more.")); app.back() } else { job = now; update(); app.showBar() }
    }

    override fun actions(): List<Action> {
        if (!job.optBoolean("canManage")) return emptyList()
        return listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
            ui.menu(v, if (jobOpen(job)) listOf(
                Item(tr("Edit"), R.drawable.ic_edit) { jobForm(app, job) },
                Item(tr("Cancel this job"), R.drawable.ic_trash, danger = true) { app.confirm(tr("Cancel this job?"), tr("%s is told about it.", job.optString("assignee")), tr("Cancel this job"), danger = true) { status("cancelled") } })
            else listOf(Item(tr("Open again"), R.drawable.ic_rotate) { status("assigned") }))
        })
    }

    private fun status(s: String) = app.background({ api("POST", "/api/jobs/$id/status", json("status" to s)).getJSONObject("job") }) { job = it; update(); app.showBar() }

    override fun build() {
        val s = job.optString("status")
        add(ui.card(ui.row(ui.text(job.optString("title"), 19f, bold = true), ui.pill(workStatus(s), colors.job(s)), grow = setOf(0), gap = 10), job.str("description")?.let { ui.text(it, 15f) } ?: ui.text(tr("No description"), 14f, colors.muted)))
        add(values(tr("Priority") to priorityLabel(job.optString("priority")), tr("Due date") to job.str("dueOn"), tr("Who") to job.str("assignee"), "OLT" to job.str("oltName"),
            tr("Started") to job.str("startedAt")?.let(Format::time), tr("Finished") to job.str("finishedAt")?.let(Format::time)))
        job.str("resultNote")?.let { heading(tr("Result")); add(ui.surface(ui.text(it, 15f), 14)) }
        val olt = job.str("oltId")
        val onu = job.str("onuIndex")
        if (olt != null && onu != null) add(group(listOf(Row(job.str("onuName") ?: onu, tr("Open the ONU"), icon = R.drawable.ic_onu) { app.push(OnuScreen(app, olt, onu, job.str("onuName") ?: onu)) })))
        if (!job.optBoolean("canWork")) return
        if (s == "assigned") add(ui.button(tr("Start"), Style.PRIMARY, R.drawable.ic_play) { status("in_progress") })
        add(ui.button(tr("Finish"), if (s == "assigned") Style.TONAL else Style.PRIMARY, R.drawable.ic_check) {
            app.push(FormScreen(app, tr("Finish"), listOf(Field("note", tr("What was done"), Kind.LINES, max = 2000)), submit = tr("Finish"),
                save = { v -> Api.call(app.session!!, "POST", "/api/jobs/$id/status", json("status" to "done", "note" to v["note"])) }))
        })
    }
}

/** New job, or change one. With `oltId` and `onu` the job is about that ONU. */
fun jobForm(app: MainActivity, old: JSONObject?, oltId: String? = null, onu: Onu? = null) {
    val live = app.live!!
    val startOlt = old?.str("oltId") ?: oltId ?: ""
    val startOnu = old?.str("onuIndex") ?: onu?.index ?: ""
    val none = Option("", tr("None"))
    fun onus(olt: String): List<Option> {
        val list = live.onus[olt].orEmpty().map { Option(it.index, it.name, it.pon?.let { p -> "PON $p" } ?: "") }.sortedBy { it.label.lowercase() }
        val missing = startOnu.takeIf { olt == startOlt && it.isNotEmpty() && list.none { o -> o.value == startOnu } }?.let { Option(it, old?.str("onuName") ?: onu?.name ?: it) }
        return listOfNotNull(none, missing) + list
    }
    app.push(object : FormScreen(app, if (old == null) tr("New job") else tr("Edit"), listOf(
        Field("title", tr("Title"), value = old?.str("title") ?: "", required = true, max = 120),
        Field("assignedTo", tr("Who"), Kind.SELECT, old?.str("assignedTo") ?: "", listOfNotNull(old?.str("assignedTo")?.let { Option(it, old.optString("assignee")) }), required = true),
        Field("description", tr("What to do"), Kind.LINES, old?.str("description") ?: "", max = 2000),
        Field("priority", tr("Priority"), Kind.SELECT, old?.str("priority") ?: "normal", listOf("urgent", "normal", "low").map { Option(it, priorityLabel(it)) }),
        Field("dueOn", tr("Due date"), Kind.DATE, old?.str("dueOn") ?: ""),
        Field("oltId", "OLT", Kind.SELECT, startOlt, listOf(none) + live.olts.orEmpty().map { Option(it.id, it.name) }),
        Field("onuIndex", "ONU", Kind.SELECT, startOnu, onus(startOlt), visible = { it["oltId"] != "" })),
        onChange = { key -> if (key == "oltId") { val olt = form.values()["oltId"]!!; form.set("onuIndex", ""); form.options("onuIndex", onus(olt)); live.send("get-olt-detail", "id" to olt) } },
        load = {
            app.background({ Api.call(app.session!!, "GET", "/api/jobs/assignees").optJSONArray("users").map { it } }) { users ->
                val list = users.map { Option(it.optString("id"), it.optString("username"), Roles.label(it.optString("role"))) }
                val now = old?.str("assignedTo")?.takeIf { a -> list.none { it.value == a } }?.let { Option(it, old.optString("assignee")) }
                form.options("assignedTo", listOfNotNull(now) + list)
                if (list.isEmpty()) form.error("assignedTo", tr("There is no technician in your areas."))
            }
            if (startOlt.isNotEmpty()) live.send("get-olt-detail", "id" to startOlt)
        },
        save = { v -> Api.call(app.session!!, if (old == null) "POST" else "PATCH", "/api/jobs" + (old?.let { "/" + it.optLong("id") } ?: ""), JSONObject(v).put("assignedTo", v["assignedTo"]!!.toLong())) }) {
        // The ONUs of the chosen OLT arrive over the live connection.
        override fun update() { super.update(); form.options("onuIndex", onus(form.values()["oltId"]!!)) }
    })
}

// ---- the map tab

/** The map of the OLT that was shown last, else of the first one. */
fun mapTab(app: MainActivity): Screen {
    val olts = app.live?.olts.orEmpty()
    val last = app.getSharedPreferences("map", android.content.Context.MODE_PRIVATE).getString("olt", null)
    val olt = olts.find { it.id == last } ?: olts.firstOrNull() ?: return NoMapScreen(app)
    return MapScreen(app, olt.id)
}

class NoMapScreen(app: MainActivity) : PageScreen(app, tr("FTTH map")) {
    override fun state() = live.olts?.size
    override fun build() {
        val olts = live.olts ?: return add(busy())
        if (olts.isEmpty()) add(ui.empty(tr("No OLTs"), tr("Each map belongs to an OLT. Add an OLT first."), R.drawable.ic_map_pin))
        else app.later(0) { if (app.top === this) app.select(Tab.MAP) }
    }
}
