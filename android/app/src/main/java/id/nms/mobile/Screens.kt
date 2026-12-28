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
    /** Technicians see first what needs them. */
    private val technician get() = Roles.isTechnician(role)
    private val problems = Data { api("GET", "/api/problems") }
    private val jobs = Data { api("GET", "/api/jobs?mine=1").optJSONArray("jobs").map { it }.filter(::jobOpen) }
    override val poll get() = technician
    override fun refresh() { if (technician) { problems.load(); jobs.load() } }

    override val subtitle get() = when (LocalTime.now().hour) {
        in 4..10 -> tr("Good morning, %s", session.username)
        in 11..17 -> tr("Good afternoon, %s", session.username)
        else -> tr("Good evening, %s", session.username)
    }
    override fun actions() = listOf(Action(R.drawable.ic_settings, tr("Settings")) { app.push(SettingsScreen(app)) })

    private val routers get() = if (Roles.canSeeRouters(role)) live.routers else null

    override fun state() = listOf(live.olts, routers?.map { it.id to it.status }, live.alerts, problems.state, jobs.state)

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
        val olts = live.olts ?: return add(busy())
        if (technician) return buildForTechnician(olts)
        val total = olts.sumOf { it.total }
        val online = olts.sumOf { it.online }
        val offline = olts.sumOf { it.offline }
        val unknown = maxOf(olts.sumOf { it.unknown }, total - online - offline)

        val ring = Ring(ui, listOf(online to colors.success, offline to colors.danger, unknown to colors.muted), if (total == 0) "–" else "${online * 100 / total}%", tr("online"))
        ring.animateIn()
        fun legend(color: Int, label: String, n: Int) = ui.row(ui.dot(color), ui.text(label, 14f, colors.muted), ui.text("$n", 16f, bold = true), grow = setOf(1), gap = 8)
        val hero = ui.row(FrameLayout(app).apply { addView(ring, FrameLayout.LayoutParams(ui.dp(132), ui.dp(132))) },
            ui.column(ui.text(tr("Customers (ONU)"), 13f, colors.muted), ui.text("$total", 28f, bold = true),
                legend(colors.success, tr("Online"), online), legend(colors.danger, tr("Offline"), offline), legend(colors.muted, tr("Unknown"), unknown), gap = 5),
            grow = setOf(1), gap = 20)
        add(ui.surface(hero, 18).apply { setOnClickListener { app.select(Tab.OLTS) } })

        val upOlts = olts.count { isUp(it.status) }
        val active = live.alerts.count { !it.resolved }
        val weak = olts.sumOf { it.weak }
        val tiles = arrayListOf(
            tile(R.drawable.ic_olt, "$upOlts/${olts.size}", tr("OLTs online"), if (upOlts == olts.size) colors.success else colors.danger) { app.select(Tab.OLTS) },
            tile(R.drawable.ic_signal, "$weak", tr("Weak signal"), if (weak > 0) colors.warning else colors.success) { app.select(Tab.OLTS) },
            tile(R.drawable.ic_bell, "$active", tr("Active alerts"), if (active > 0) colors.danger else colors.success) { app.select(Tab.ALERTS) })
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

        heading("OLT")
        if (olts.isEmpty()) add(ui.empty(tr("No OLTs"), tr("No OLTs are assigned to your areas."), R.drawable.ic_olt))
        olts.sortedBy { isUp(it.status) }.take(6).forEach { add(oltCard(it), 10) }
        if (olts.size > 6) add(ui.button(tr("Show all %d", olts.size)) { app.select(Tab.OLTS) })

        if (live.alerts.isNotEmpty()) {
            heading(tr("Latest alerts"))
            add(group(live.alerts.take(4).map { alertRow(it) }))
        }
    }

    private fun buildForTechnician(olts: List<Olt>) {
        val mine = jobs.value.orEmpty()
        if (mine.isNotEmpty()) {
            heading(tr("My jobs"), ui.pill("Beta", colors.primary))
            add(group(mine.take(3).map { jobRow(it, who = false) }))
            if (mine.size > 3) add(ui.button(tr("Show all %d", mine.size)) { app.push(WorkJobsScreen(app)) })
        }

        heading(tr("Problems now"))
        val p = problems.value
        if (p == null) add(problems.placeholder()) else {
            if (problems.error != null) add(ui.note(tr("This list may be old: %s", problems.error), colors.warning))
            p.optJSONArray("olts").map { it }.forEach { o -> add(ui.note(tr("%s does not answer. Its ONUs are not known.", o.optString("name")), colors.danger, R.drawable.ic_olt)) }
            val counts = p.optJSONObject("counts") ?: JSONObject()
            add(ui.grid(Problem.entries.map { k ->
                val n = counts.optInt(k.key)
                tile(k.icon, "$n", k.label, if (n > 0) k.color(colors) else colors.success) { app.push(ProblemsScreen(app, k)) }
            }, 2))
            val list = p.optJSONArray("onus").map { it }
            if (list.isNotEmpty()) {
                add(group(list.take(8).map { problemRow(it) }))
                if (list.size > 8) add(ui.button(tr("Show all %d", Problem.entries.sumOf { counts.optInt(it.key) })) { app.push(ProblemsScreen(app, null)) })
            } else if (olts.isNotEmpty() && p.optJSONArray("olts").map { it }.isEmpty()) add(ui.empty(tr("No problems"), tr("Everything looks fine."), R.drawable.ic_check_circle, colors.success))
        }

        heading("OLT")
        if (olts.isEmpty()) add(ui.empty(tr("No OLTs"), tr("No OLTs are assigned to your areas."), R.drawable.ic_olt))
        olts.sortedBy { isUp(it.status) }.take(6).forEach { add(oltCard(it), 10) }
        if (olts.size > 6) add(ui.button(tr("Show all %d", olts.size)) { app.select(Tab.OLTS) })
    }

    private fun tile(icon: Int, value: String, label: String, color: Int, onClick: () -> Unit): View =
        ui.surface(ui.column(ui.row(ui.badge(icon, color, 36)), ui.text(value, 22f, bold = true), ui.text(label, 13f, colors.muted), gap = 6), 14).apply {
            foreground = ui.ripple(null, 18)
            setOnClickListener { onClick() }
        }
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
    val icon = when (a.category) { "PPPOE_DISCONNECT" -> R.drawable.ic_user_x; "ONU_OFFLINE" -> R.drawable.ic_onu; "ROUTER_DISCONNECT" -> R.drawable.ic_router; else -> R.drawable.ic_olt }
    return Row(listOfNotNull(categoryLabel(a.category), a.device).joinToString(" · "), a.message + "\n" + Format.ago(a.at) + if (a.resolved) " · " + tr("Resolved") else "",
        tone = if (a.resolved) colors.success else colors.danger, icon = icon, strong = !a.read) {
        app.live?.markRead(a)
        val olt = app.live?.olts?.find { it.id == a.deviceId }.takeIf { a.deviceType == "olt" }
        val router = app.live?.routers?.find { it.id == a.deviceId }.takeIf { a.deviceType == "router" }
        if (olt != null) app.push(OltScreen(app, olt.id, olt.name)) else if (router != null) app.push(RouterScreen(app, router.id, router.name))
    }
}

class AlertsScreen(app: MainActivity) : ListScreen(app, tr("Alerts")) {
    private var activeOnly = false
    private val chips by lazy { FrameLayout(app) }

    override fun refresh() { live.send("get-notifications") }
    override fun actions() = listOf(Action(R.drawable.ic_check_circle, tr("Mark all as read")) {
        app.background({ api("POST", "/api/device-notifications/mark-all-read") }) { refresh() }
    })
    override fun header(): View = ui.column(chips).also { drawChips() }
    private fun drawChips() {
        chips.removeAllViews()
        chips.addView(ui.chips(listOf(ui.chip(tr("All"), !activeOnly) { activeOnly = false; drawChips(); update() }, ui.chip(tr("Active"), activeOnly) { activeOnly = true; drawChips(); update() })))
    }

    private fun shown() = live.alerts.filter { !activeOnly || !it.resolved }
    override fun statusKey() = shown().isEmpty()
    override fun placeholder() = if (shown().isEmpty()) ui.empty(tr("No alerts"), tr("Everything looks fine."), R.drawable.ic_check_circle) else null
    override fun rows() = shown().map { alertRow(it) }
}

class MoreScreen(app: MainActivity) : PageScreen(app, tr("More")) {
    override fun state() = session

    override fun build() {
        val areas = if (role == Roles.SUPER_ADMIN) tr("All areas") else session.areas.joinToString().ifEmpty { tr("No areas") }
        add(ui.surface(ui.row(ui.badge(R.drawable.ic_user, colors.primary, 52), ui.column(ui.text(session.username, 18f, bold = true), ui.text(Roles.label(role), 14f, colors.muted), ui.text(areas, 13f, colors.muted), gap = 2), grow = setOf(1), gap = 14)))
        val work = listOfNotNull(
            Row(tr("Jobs"), tr("Beta: new, may still change"), icon = R.drawable.ic_list) { app.push(WorkJobsScreen(app)) }.takeIf { Roles.canSeeJobs(role) },
            Row(tr("Service plans"), tr("Plans, prices and which ONU has which"), icon = R.drawable.ic_tag) { app.push(PlansScreen(app)) }.takeIf { Roles.canManagePlans(role) })
        if (work.isNotEmpty()) {
            heading(tr("Work"))
            add(group(work))
        }
        if (admin) {
            heading(tr("Administration"))
            add(group(listOf(
                Row(tr("Users"), icon = R.drawable.ic_users) { app.push(UsersScreen(app)) },
                Row(tr("Areas"), icon = R.drawable.ic_map_pin) { app.push(AreasScreen(app)) },
                Row(tr("Backup & Restore"), icon = R.drawable.ic_database) { app.push(BackupScreen(app)) },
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

    override fun state() = listOf(Settings.notifications(app), notificationsAllowed, unrestricted)

    private fun choice(icon: Int, label: String, key: String, current: String, options: List<Option>): View = ui.surface(ui.row(
        ui.badge(icon, colors.primary), ui.text(label, 15f, bold = true),
        ui.select(options.first { it.value == current }.label) { v ->
            ui.menu(v, options.map { o -> Item(o.label, selected = o.value == current) { if (o.value != current) { Settings.set(app, key, o.value); app.applySettings() } } })
        }, grow = setOf(1), gap = 12), 14)

    override fun build() {
        add(choice(R.drawable.ic_sun, tr("Theme"), "theme", Settings.theme(app), listOf(Option(Settings.SYSTEM, tr("Same as the phone")), Option("light", tr("Light")), Option("dark", tr("Dark")))))
        add(choice(R.drawable.ic_language, tr("Language"), "language", Settings.language(app), listOf(Option(Settings.SYSTEM, tr("Same as the phone")), Option("en", "English"), Option("id", "Bahasa Indonesia"))))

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
