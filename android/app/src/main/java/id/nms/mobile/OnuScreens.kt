package id.nms.mobile

import android.view.View
import android.widget.FrameLayout
import org.json.JSONObject

class OnuScreen(app: MainActivity, private val oltId: String, private val index: String, name: String) : PageScreen(app, name) {
    private var range = "24h"
    private val path = "/api/topology/olts/${enc(oltId)}/onus/${enc(index)}"
    private val history = Data { api("GET", "$path/history?range=$range") }
    private var trafficBox: FrameLayout? = null
    private var traffic: JSONObject? = null
    private var visibleRun = 0

    private val onu get() = live.onus[oltId]?.find { it.index == index }
    private val zteAdmin get() = admin && live.olt(oltId)?.vendor == Roles.ZTE
    private val linked get() = onu?.text("pppoeUsername") != null && onu?.text("pppoeRouterId") != null
    /** Not every role has access to router data. */
    private val seesTraffic get() = linked && Roles.canSeeRouters(role)

    override val subtitle get() = listOfNotNull(live.olt(oltId)?.name, onu?.pon?.let { "PON $it" }).joinToString(" · ")
    override val poll = true
    override fun state() = listOf(onu?.json?.toString(), history.state, range, account()?.optString("disabled"))

    override fun refresh() {
        live.send("get-olt-detail", "id" to oltId)
        history.load()
        if (Roles.canSeeRouters(role)) onu?.text("pppoeRouterId")?.let { live.send("get-pppoe", "routerId" to it); live.send("get-ppp-active", "routerId" to it) }
        watch(++visibleRun)
    }
    override fun hidden() { visibleRun++ }

    // The speed is read every three seconds while this page is open.
    private fun watch(run: Int) {
        if (run != visibleRun || app.top !== this) return
        if (seesTraffic) app.background({ api("GET", "$path/traffic?range=5m") }, onError = { true }) { traffic = it; drawTraffic() }
        app.later(3000) { watch(run) }
    }

    private fun account(): JSONObject? = onu?.let { o -> live.list("pppoe-list", o.text("pppoeRouterId") ?: "")?.find { it.optString("name") == o.text("pppoeUsername") } }

    override fun actions() = listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
        val o = onu ?: return@Action
        val locked = account()?.optString("disabled") == "true"
        val one = arrayOf<Pair<String, Any?>>("onuIndex" to index)
        ui.menu(v, listOfNotNull(
            Item(tr("Open the web page"), R.drawable.ic_globe) { openWeb() }.takeIf { Roles.canOpenOnuWeb(role) },
            Item(tr("Set the service plan"), R.drawable.ic_tag) { choosePlan(app, v, listOf(oltId to index), o.json.optJSONObject("servicePlan")?.optLong("id")) { refresh() } }.takeIf { Roles.canManagePlans(role) },
            Item(tr("New job"), R.drawable.ic_list) { jobForm(app, null, oltId, o) }.takeIf { Roles.canAssignJobs(role) },
            Item(tr("Choose the ODP"), R.drawable.ic_topology) { chooseOdp(v) }.takeIf { Roles.canEditTopology(role) },
            Item(tr("Link a PPPoE account"), R.drawable.ic_link) { link(o) }.takeIf { admin },
            Item(if (locked) tr("Unlock the customer") else tr("Lock the customer"), if (locked) R.drawable.ic_unlock else R.drawable.ic_lock) { app.push(isolateForm(app, oltId, o, account(), locked)) }.takeIf { admin && linked },
            Item(tr("Edit configuration"), R.drawable.ic_edit) { app.push(ConfigScreen(app, oltId, index, o.name)) }.takeIf { zteAdmin },
            Item(tr("LAN ports"), R.drawable.ic_plug) { app.push(LanScreen(app, oltId, index)) }.takeIf { zteAdmin },
            Item(tr("Change history"), R.drawable.ic_history) { app.push(JobsScreen(app, oltId, index)) }.takeIf { zteAdmin },
            Item(tr("Restart ONU"), R.drawable.ic_rotate) { reboot(o) }.takeIf { zteAdmin },
            Item(tr("Remove the WAN address"), R.drawable.ic_globe, danger = true) { app.push(ChangeScreen(app, oltId, tr("Remove the WAN address"), "olt-remove-wan-ip", one, listOf(tr("The customer loses the internet connection of this ONU.")))) }.takeIf { zteAdmin },
            Item(tr("Delete ONU"), R.drawable.ic_trash, danger = true) { app.push(ChangeScreen(app, oltId, tr("Delete ONU"), "olt-remove-onu", one, listOf(tr("The registration and all settings of this ONU are deleted from the OLT.")), typed = o.name, pagesBack = 2)) }.takeIf { zteAdmin })
            .ifEmpty { listOf(Item(tr("Refresh"), R.drawable.ic_refresh) { refresh() }) })
    })

    // In the browser of the phone: the page belongs to the ONU, not to this app.
    private fun openWeb() {
        app.toast(tr("Connecting to the ONU…"))
        app.background({ api("POST", "$path/web").getString("url") }) { app.open(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(it))) }
    }

    private fun chooseOdp(anchor: View) = app.background({ odpsOf(app, oltId) }) { odps ->
        val now = onu?.json?.opt("odpId")?.toString()
        if (odps.isEmpty()) app.toast(tr("There are no ODPs yet. Add them under Topology."))
        else ui.menu(anchor, listOf(Item(tr("No ODP"), selected = onu?.text("odpId") == null) { setOdp(null) }) + odps.map { o ->
            Item(o.optString("name"), sub = listOfNotNull(o.str("areaName"), ports(o)).joinToString(" · "), selected = o.opt("id")?.toString() == now) { setOdp(o.optLong("id")) }
        })
    }

    private fun setOdp(id: Long?) = app.background({ api("PATCH", path, json("odpId" to id)) }) { app.toast(tr("Saved")); refresh() }

    private fun link(o: Onu) {
        val routers = live.routers.orEmpty()
        fun accounts(router: String) = live.list("pppoe-list", router).orEmpty().map { a -> Option(a.optString("name"), sub = a.str("comment") ?: "") }.sortedBy { it.value }
        val start = o.text("pppoeRouterId") ?: routers.singleOrNull()?.id ?: ""
        app.push(object : FormScreen(app, tr("Link a PPPoE account"), listOf(
            Field("routerId", "Router", Kind.SELECT, start, routers.map { Option(it.id, it.name) }, required = true),
            Field("username", tr("PPPoE username"), Kind.SELECT, o.text("pppoeUsername") ?: "", accounts(start), required = true)),
            intro = tr("The session and the speed of this customer are then shown with the ONU."),
            onChange = { key -> if (key == "routerId") { form.set("username", ""); app.live!!.send("get-pppoe", "routerId" to form.values()["routerId"]); app.later(2500) { form.options("username", accounts(form.values()["routerId"]!!)) } } },
            save = { v -> Api.call(app.session!!, "PUT", "$path/pppoe", json("routerId" to v["routerId"], "username" to v["username"])) }) {
            override fun refresh() { if (start.isNotEmpty()) { live.send("get-pppoe", "routerId" to start); app.later(2500) { form.options("username", accounts(form.values()["routerId"]!!)) } } }
            override fun actions() = if (o.text("pppoeUsername") == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Remove the link")) {
                app.confirm(tr("Remove the link?"), tr("The PPPoE account itself is not changed."), tr("Remove"), danger = true) { app.background({ Api.call(app.session!!, "PUT", "$path/pppoe") }) { app.back() } }
            })
        })
    }

    private fun reboot(o: Onu) = app.confirm(tr("Restart %s?", o.name), tr("The customer is offline for one to three minutes."), tr("Restart"), danger = true) {
        app.toast(tr("Restarting. This can take three minutes…"))
        app.background({ live.askOk("olt-reboot-onu", 220, "oltId" to oltId, "onuIndex" to index) }) { d ->
            val r = d.optJSONObject("result") ?: d
            app.toast(r.str("message") ?: tr("Result: %s", r.optString("state")))
            refresh()
        }
    }

    override fun build() {
        val o = onu ?: return add(if (live.onus[oltId] == null) busy() else ui.empty(tr("This ONU is not in the latest list of the OLT"), icon = R.drawable.ic_onu))
        val color = colors.status(o.status)
        val locked = account()?.optString("disabled") == "true"
        add(ui.surface(ui.row(ui.badge(R.drawable.ic_onu, color, 52), ui.column(ui.text(o.name, 17f, bold = true), ui.text(o.text("description") ?: o.text("displaySerial") ?: o.text("serial") ?: o.index, 13f, colors.muted), gap = 2),
            ui.column(*listOfNotNull(ui.pill(statusLabel(o.status), color), if (locked) ui.pill(tr("Locked"), colors.warning) else null).toTypedArray(), gap = 4), grow = setOf(1), gap = 12)))
        val rxColor = if (o.weak) colors.warning else colors.text
        add(ui.grid(listOf(
            fact(R.drawable.ic_signal, tr("RX power"), o.rxDbm?.let { Format.number(it, "dBm") }, rxColor), fact(R.drawable.ic_zap, tr("TX power"), o.number("txPowerDbm")?.let { Format.number(it, "dBm") }),
            fact(R.drawable.ic_ruler, tr("Distance"), o.number("distanceMeters")?.let { Format.number(it, "m") }), fact(R.drawable.ic_thermometer, tr("Temperature"), o.number("temperatureC")?.let { Format.number(it, "°C") })), 2, 10))

        trafficBox = null
        if (seesTraffic) {
            heading(tr("Speed now"))
            trafficBox = FrameLayout(app).apply { minimumHeight = ui.dp(216) }
            add(ui.surface(trafficBox!!, 14))
            drawTraffic()
        }

        heading(tr("Signal history"), ui.chip(rangeLabel(range), true, chevron = true) { v -> ui.menu(v, listOf("1h", "6h", "24h", "7d", "30d").map { r -> Item(rangeLabel(r), selected = r == range) { range = r; history.load(); update() } }) })
        val h = history.value
        if (h == null) add(history.placeholder()) else {
            val points = h.optJSONObject("rx")?.optJSONArray("points").map { Point(timeOf(it.opt("t")), it.num("avg")) }
            add(ui.surface(ui.chart(listOf(Line(tr("RX power"), colors.primary)), points, false) { Format.number(it, "dBm") }, 14))
            val events = h.optJSONObject("status")?.optJSONArray("events").map { it }.filter { !it.optBoolean("first") && it.str("previous") != it.str("status") }.takeLast(8).reversed()
            if (events.isNotEmpty()) add(group(events.map { e -> Row(statusLabel(e.optString("status")), listOfNotNull(Format.time(e.str("at")), e.str("reason")).joinToString(" · "), tone = colors.status(e.optString("status")), icon = if (e.optString("status") == "online") R.drawable.ic_check_circle else R.drawable.ic_alert_circle) }))
        }

        heading(tr("Details"))
        add(values("PON" to o.pon, "ONU ID" to o.text("onuId"), tr("Serial number") to (o.text("displaySerial") ?: o.text("serial")), "MAC" to o.text("mac"), tr("Model") to o.text("model"),
            tr("Last online") to o.text("lastOnline")?.let(Format::time), tr("Last offline") to o.text("lastOffline")?.let(Format::time), tr("Offline reason") to o.text("lastOfflineReason")))
        heading(tr("Place and service"))
        add(values("ODP" to (o.text("odpName") ?: tr("Not assigned")), tr("Area") to o.text("areaName"), tr("PPPoE account") to o.text("pppoeUsername"), tr("IP address") to o.text("arpIp")))
        if (Roles.canSeePlans(role)) {
            val plan = o.json.optJSONObject("servicePlan")
            heading(tr("Service plan"))
            add(values(tr("Plan") to (plan?.str("name") ?: tr("No plan")), tr("Price per month") to plan?.let { money(it.optDouble("price"), it.str("currency")) }, tr("Speed (down / up)") to plan?.let(::planSpeed)))
        }
    }

    private fun rangeLabel(r: String) = when (r) { "1h" -> tr("1 hour"); "6h" -> tr("6 hours"); "24h" -> tr("24 hours"); "7d" -> tr("7 days"); else -> tr("30 days") }

    private fun fact(icon: Int, label: String, value: String?, color: Int = colors.text): View =
        ui.surface(ui.row(ui.badge(icon, colors.primary, 36), ui.column(ui.text(label, 12f, colors.muted), ui.text(value ?: "–", 15f, color, bold = true), gap = 2), grow = setOf(1), gap = 10), 12)

    private fun drawTraffic() {
        val frame = trafficBox ?: return
        val t = traffic
        frame.removeAllViews()
        frame.addView(when {
            t == null -> busy()
            !t.optBoolean("available") -> ui.empty(tr("No live session"), t.str("reason") ?: "", R.drawable.ic_wifi_off)
            else -> ui.chart(listOf(Line(tr("Download"), colors.primary), Line(tr("Upload"), colors.upload)),
                t.optJSONArray("points").map { p -> if (p.optBoolean("gap")) Point(timeOf(p.opt("t"))) else Point(timeOf(p.opt("t")), p.num("down"), p.num("up")) }, true, Format::bits)
        })
    }
}

fun ports(odp: JSONObject): String? = odp.num("splitterPorts")?.let { tr("%d of %d ports used", (odp.num("usedPorts") ?: odp.num("assigned_count") ?: 0.0).toInt(), it.toInt()) }

/** All ODPs of an OLT, with their area. Call off the main thread. */
fun odpsOf(app: MainActivity, oltId: String): List<JSONObject> =
    Api.call(app.session!!, "GET", "/api/ftth/olts/${enc(oltId)}/map").optJSONArray("odps").map { it }.sortedWith(compareBy(NATURAL) { it.optString("name") })

/** Lock or unlock a customer: the PPPoE account on the router is disabled or enabled. */
private fun isolateForm(app: MainActivity, oltId: String, o: Onu, account: JSONObject?, unlock: Boolean): FormScreen {
    val reasons = listOf(Option("payment", tr("Payment")), Option("customer", tr("Asked by the customer")), Option("technical", tr("Technical")), Option("other", tr("Other")))
    val router = o.text("pppoeRouterId")!!
    return FormScreen(app, if (unlock) tr("Unlock the customer") else tr("Lock the customer"), if (unlock) emptyList() else listOf(
        Field("reason", tr("Reason"), Kind.SELECT, "payment", reasons), Field("note", tr("Note"), Kind.LINES, max = 300)),
        submit = if (unlock) tr("Unlock") else tr("Lock"),
        intro = (if (unlock) tr("The PPPoE account %s is enabled again.", o.text("pppoeUsername")) else tr("The PPPoE account %s is disabled on the router and the running session is ended. The customer has no internet until you unlock it. Nothing changes on the OLT.", o.text("pppoeUsername"))),
        done = { toast(if (unlock) tr("The customer is unlocked.") else tr("The customer is locked.")); back() }) { v ->
        val live = app.live!!
        val id = account?.optString(".id") ?: throw ApiException(-1, tr("The PPPoE account was not found on the router."))
        val isolation = json("op" to if (unlock) "activate" else "isolate", "reason" to v["reason"], "reasonLabel" to reasons.find { it.value == v["reason"] }?.label, "note" to v["note"]?.ifEmpty { null },
            "oltId" to oltId, "oltName" to live.olt(oltId)?.name, "onuIndex" to o.index, "onuName" to o.name, "serial" to (o.text("displaySerial") ?: o.text("serial")))
        live.command(if (unlock) "enable-pppoe" else "disable-pppoe", "routerId" to router, "id" to id, "isolation" to isolation)
        if (!unlock) live.list("ppp-active", router)?.find { it.optString("name") == o.text("pppoeUsername") }?.let { live.command("kick-pppoe", "routerId" to router, "id" to it.optString(".id"), "isolation" to isolation) }
        // Done only when the router itself reports the new state.
        repeat(6) {
            live.send("get-pppoe", "routerId" to router)
            Thread.sleep(2000)
            val now = live.list("pppoe-list", router)?.find { it.optString(".id") == id }
            if (now != null && (now.optString("disabled") == "true") != unlock) return@FormScreen null
        }
        throw ApiException(-1, tr("The command was sent, but the router did not confirm it. Check the PPPoE account before you try again."))
    }
}

/** The LAN ports of an ONU, as far as the OLT can read them. */
class LanScreen(app: MainActivity, private val oltId: String, private val index: String) : PageScreen(app, tr("LAN ports")) {
    private val lan = Data { live.ask("olt-get-onu-lan", 60, "oltId" to oltId, "onuIndex" to index).optJSONObject("data") ?: JSONObject() }
    override fun refresh() = lan.load()
    override fun actions() = listOf(refreshAction())
    override fun state() = lan.state
    override fun build() {
        val d = lan.value ?: return add(lan.placeholder())
        if (!d.optBoolean("supported")) return add(ui.empty(tr("Not available on this ONU"), d.str("reason") ?: "", R.drawable.ic_plug))
        d.str("warning")?.let { add(ui.note(it, colors.warning)) }
        add(group(d.optJSONArray("ports").map { p ->
            val on = p.optString("link") == "up"
            Row("LAN ${p.optString("port")}", listOfNotNull(p.str("speed"), p.str("duplex"), p.str("mac")).joinToString(" · "), if (on) tr("Up") else tr("Down"), if (on) colors.success else colors.muted, icon = R.drawable.ic_plug, pill = true)
        }))
    }
}
