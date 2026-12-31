package id.nms.mobile

import android.view.View
import org.json.JSONArray
import org.json.JSONObject

/**
 * Any change on the OLT: the server first returns the exact commands and its
 * checks (dry run), the user confirms, and only then they are sent.
 */
class ChangeScreen(
    app: MainActivity, private val oltId: String, title: String, private val action: String, private val fields: Array<Pair<String, Any?>>, private val impacts: List<String> = emptyList(),
    private val typed: String? = null, private val pagesBack: Int = 1, private val onApplied: (JSONObject) -> Unit = {}
) : PageScreen(app, title) {
    private val preview = Data { live.askOk(action, 120, "oltId" to oltId, *fields, "dryRun" to true) }
    private var sending = false
    private var result: JSONObject? = null
    private var failure: String? = null

    override val rebuildsOffline = false       // typed values stay
    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override fun refresh() { if (preview.value == null && result == null && failure == null) preview.load() }
    override fun state() = listOf(preview.state, sending, result, failure)

    override fun build() {
        if (sending) return add(busy(tr("Sending the commands to the OLT. Do not close the app…")))
        failure?.let { return failed(it) }
        result?.let { return result(it) }
        val p = preview.value ?: return add(preview.placeholder())
        val commands = p.optJSONArray("preview").strings()
        val checks = p.optJSONObject("preflight")
        val errors = checks?.optJSONArray("errors").strings()
        impacts.forEach { add(ui.note(it, colors.warning, R.drawable.ic_alert)) }
        if (p.optBoolean("reprovision")) add(ui.note(tr("The ONU is set up again: the customer is offline for about a minute."), colors.warning, R.drawable.ic_alert))
        p.str("warning")?.let { add(ui.note(it, colors.warning, R.drawable.ic_alert)) }
        checks?.optJSONArray("warnings").strings().forEach { add(ui.note(it, colors.warning, R.drawable.ic_alert)) }
        errors.forEach { add(ui.note(it, colors.danger, R.drawable.ic_alert_circle)) }
        if (commands.isEmpty()) return add(ui.empty(tr("Nothing to change"), icon = R.drawable.ic_check_circle))
        heading(tr("These commands are sent to the OLT"))
        add(ui.mono(commands.joinToString("\n")))
        val name = typed?.let { ui.input(it, android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS) }
        val send = ui.button(tr("Apply to the OLT"), if (typed != null) Style.DANGER else Style.PRIMARY, R.drawable.ic_play) { apply(p) }
        ui.enable(send, errors.isEmpty() && typed == null)
        if (name != null) {
            add(ui.text(tr("Type the name to confirm:"), 14f, colors.muted))
            add(name, 6)
            name.onText { ui.enable(send, errors.isEmpty() && it.trim() == typed) }
        }
        add(send, 16)
    }

    private fun apply(p: JSONObject) {
        sending = true
        update()
        val token = p.str("planToken")
        app.background({ live.askOk(action, 260, "oltId" to oltId, *fields, *(if (token == null) emptyArray() else arrayOf<Pair<String, Any?>>("planToken" to token))) },
            onError = { failure = it.message; true }, onDone = { sending = false }, onEnd = { update() }) { r ->
            result = r
            if (r.optBoolean("applied")) onApplied(r)
        }
    }

    private fun failed(message: String) {
        add(ui.note(message, colors.danger, R.drawable.ic_alert_circle))
        add(ui.text(tr("Look at the change history before you try again."), 14f, colors.muted))
        add(ui.button(tr("Change history"), icon = R.drawable.ic_history) { app.replace(JobsScreen(app, oltId, null)) })
    }

    private fun result(r: JSONObject) {
        val job = r.optJSONObject("result")
        val status = job?.optString("status") ?: if (r.optBoolean("applied")) "success" else "failed"
        val good = status == "success" || status == "applied_unsaved"
        r.str("notice")?.let { add(ui.note(it, colors.warning, R.drawable.ic_alert)) }
        add(ui.empty(jobStatus(status), job?.optJSONObject("failure")?.let { listOfNotNull(it.str("step"), it.str("error")).joinToString(": ") } ?: "", if (good) R.drawable.ic_check_circle else R.drawable.ic_alert_circle, if (good) colors.success else colors.danger))
        if (good) {
            add(ui.note(tr("The change works now, but it is lost when the OLT restarts, until you save it to flash."), colors.warning, R.drawable.ic_save))
            add(ui.button(tr("Save to flash"), Style.PRIMARY, R.drawable.ic_save) { saveToFlash(app, oltId) { app.back(pagesBack) } })
        }
        add(ui.button(tr("Done")) { app.back(if (good) pagesBack else 1) })
        job?.optJSONArray("log")?.let { heading(tr("Commands")); add(log(it)) }
    }

    private fun log(a: JSONArray) = commandLog(this, a)
}

fun commandLog(s: Screen, a: JSONArray): View = s.app.ui.mono(a.map { it }.joinToString("\n") { c -> (if (c.optBoolean("ok", true)) "✓ " else "✗ ") + c.optString("command") + (c.str("output")?.trim()?.takeIf { it.isNotEmpty() }?.let { "\n    " + it.replace("\n", "\n    ") } ?: "") })

fun jobStatus(s: String) = when (s) {
    "success", "applied_unsaved" -> tr("Applied")
    "rolled_back" -> tr("Failed; everything was undone")
    "rollback_failed" -> tr("Failed; undoing it failed too")
    "failed" -> tr("Failed")
    "running" -> tr("Running")
    else -> tr("Result not known")
}

/** What was changed on the OLT, by whom, with every command. */
class JobsScreen(app: MainActivity, private val oltId: String, private val index: String?) : PageScreen(app, tr("Change history")) {
    private val jobs = Data { live.ask("olt-get-config-jobs", 30, "oltId" to oltId, "onuIndex" to index, "limit" to 100).optJSONArray("data").map { it } }
    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override fun refresh() = jobs.load()
    override fun actions() = listOf(refreshAction())
    override fun state() = jobs.state

    private fun onu(index: String) = live.onus[oltId]?.find { it.index == index }?.name ?: index

    private fun kind(k: String) = when (k) {
        "register", "register-template" -> tr("ONU registered")
        "edit" -> tr("ONU changed")
        "remove" -> tr("ONU deleted")
        "reboot" -> tr("ONU restarted")
        "write-flash" -> tr("Saved to flash")
        else -> k.replace('-', ' ').replace('_', ' ').replaceFirstChar { it.uppercase() }
    }

    override fun build() {
        val list = jobs.value ?: return add(jobs.placeholder())
        if (list.isEmpty()) return add(ui.empty(tr("No changes yet"), icon = R.drawable.ic_history))
        add(group(list.map { j ->
            val status = j.optString("status")
            val color = when (status) { "success", "applied_unsaved" -> colors.success; "running" -> colors.muted; else -> colors.danger }
            Row(kind(j.optString("kind")), listOfNotNull(Format.time(j.str("started_at")), j.str("requested_by"), j.str("onu_index")?.let(::onu)).joinToString(" · "), jobStatus(status), color, pill = true) {
                app.push(object : PageScreen(app, this@JobsScreen.kind(j.optString("kind"))) {
                    override fun state() = null
                    override fun build() {
                        add(values(tr("Result") to jobStatus(status), tr("Time") to Format.time(j.str("started_at")), tr("User") to j.str("requested_by"), "ONU" to j.str("onu_index")?.let(this@JobsScreen::onu), tr("Failed step") to j.str("failed_step"),
                            tr("In flash") to if (j.optBoolean("saved")) tr("Yes") else tr("No")))
                        j.str("error")?.let { add(ui.note(it, colors.danger, R.drawable.ic_alert_circle)) }
                        j.optJSONArray("commands")?.takeIf { it.length() > 0 }?.let { heading(tr("Commands")); add(commandLog(this, it)) }
                    }
                })
            }
        }))
    }
}

/** ONUs that are connected but not registered yet. */
class DiscoveryScreen(app: MainActivity, private val oltId: String) : PageScreen(app, tr("New ONUs")) {
    private val found = Data { live.ask("olt-get-uncfg", 60, "oltId" to oltId).optJSONObject("data") ?: JSONObject() }
    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override val poll = true
    override fun refresh() = found.load()
    override fun actions() = listOf(refreshAction())
    override fun state() = found.value?.toString() to found.error

    override fun build() {
        val d = found.value ?: return add(found.placeholder())
        val onus = d.optJSONArray("onus").map { it }
        d.str("raw")?.let { add(ui.note(tr("The answer of the OLT was not understood:"), colors.warning)); add(ui.mono(it)) }
        if (onus.isEmpty()) return add(ui.empty(tr("No new ONUs"), tr("Connect the ONU to the fibre. The list is read again every 30 seconds."), R.drawable.ic_radar))
        add(ui.text(tr("%d ONUs wait for registration", onus.size), 14f, colors.muted))
        onus.forEach { o ->
            add(ui.surface(ui.row(ui.badge(R.drawable.ic_radar, colors.primary), ui.column(ui.text(o.optString("serial"), 16f, bold = true), ui.text(listOfNotNull("PON ${o.optInt("slot")}/${o.optInt("pon")}", o.str("state")).joinToString(" · "), 13f, colors.muted), gap = 2),
                ui.button(tr("Register"), Style.PRIMARY) { RegisterStart.open(app, oltId, o).let(app::push) }, grow = setOf(1), gap = 12), 14))
        }
    }
}

/** The simple registration: a template with only the values that differ per customer. */
object RegisterStart {
    fun open(app: MainActivity, oltId: String, found: JSONObject? = null): Screen = RegisterScreen(app, oltId, found)
}

class RegisterScreen(app: MainActivity, private val oltId: String, private val found: JSONObject?) : PageScreen(app, tr("Register ONU")) {
    private class Lists(val templates: List<JSONObject>, val profiles: JSONObject)
    private val lists = Data {
        val templates = live.ask("olt-get-register-templates", 20, "oltId" to oltId).optJSONArray("data").map { it }
        Lists(templates, live.ask("olt-get-profiles", 90, "oltId" to oltId).optJSONObject("data") ?: JSONObject())
    }
    private var form: Form? = null
    private var hint: android.widget.TextView? = null
    private val prefs by lazy { app.getSharedPreferences("register", android.content.Context.MODE_PRIVATE) }

    override val rebuildsOffline = false       // typed values stay
    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override fun refresh() { if (lists.value == null) lists.load() }
    override fun state() = lists.state
    override fun actions() = listOf(Action(R.drawable.ic_more, tr("Actions")) { v -> ui.menu(v, listOf(
        Item(tr("New ONUs"), R.drawable.ic_radar) { app.push(DiscoveryScreen(app, oltId)) },
        Item(tr("Form with all settings"), R.drawable.ic_sliders) { app.push(ConfigScreen(app, oltId, null, tr("Register ONU"), found)) })) })

    private fun names(p: JSONObject, key: String) = p.optJSONArray(key).map { Option(it.optString("name"), sub = it.str("description") ?: "") }
    /** The saved choice, or a default when the OLT has it, or nothing. */
    private fun pick(key: String, options: List<Option>, vararg defaults: String): String =
        (listOf(prefs.getString("$oltId.$key", "")!!) + defaults).firstOrNull { d -> options.any { it.value == d } } ?: ""

    override fun build() {
        val l = lists.value ?: return add(lists.placeholder())
        val p = l.profiles
        val types = names(p, "onuTypes"); val tconts = names(p, "tconts"); val traffic = names(p, "traffic"); val vlanProfiles = names(p, "vlanProfiles")
        val vlans = p.optJSONArray("vlans").strings().map { Option(it) }
        fun can(what: String): (Map<String, String>) -> Boolean = { v -> l.templates.find { it.optString("id") == v["template"] }?.optJSONObject("capabilities")?.optBoolean(what) == true }
        val serial = found?.str("serial") ?: ""
        val f = Form(ui, listOf(
            Field("serial", tr("Serial number"), value = serial, required = true, hint = "ZTEGC1234567"),
            Field("slot", "Slot", Kind.NUMBER, found?.str("slot") ?: "", required = true),
            Field("pon", "PON", Kind.NUMBER, found?.str("pon") ?: "", required = true),
            Field("onuId", "ONU ID", Kind.NUMBER, required = true),
            Field("template", tr("Template"), Kind.SELECT, template(l.templates, serial), l.templates.map { Option(it.optString("id"), it.optString("label")) }, required = true, help = tr("Chosen by the serial number.")),
            Field("name", tr("Name"), required = true, hint = tr("Without spaces")),
            Field("description", tr("Description")),
            Field("onuType", tr("ONU type"), Kind.SELECT, pick("onuType", types, "ALL"), types, required = true),
            Field("tcontProfile", tr("Upload profile (T-CONT)"), Kind.SELECT, pick("tcontProfile", tconts, "NO-LIMIT-UP"), tconts, required = true),
            Field("downProfile", tr("Download profile"), Kind.SELECT, pick("downProfile", traffic), traffic),
            Field("vlan", "VLAN", Kind.SELECT, pick("vlan", vlans, "255"), vlans, required = true),
            Field("vlanProfile", tr("VLAN profile"), Kind.SELECT, pick("vlanProfile", vlanProfiles), vlanProfiles, visible = can("pppoe")),
            Field("pppoeUsername", tr("PPPoE username"), visible = can("pppoe")),
            Field("pppoePassword", tr("PPPoE password"), Kind.PASSWORD, visible = can("pppoe")),
            Field("lanPort", tr("LAN port"), Kind.SELECT, "veip_1", listOf(Option("veip_1", "VEIP 1"), Option("eth_0/1", "ETH 0/1"), Option("none", tr("None"))), visible = can("lanVlan")))) { key ->
            if (key == "serial") form?.let { it.set("template", template(l.templates, it.values()["serial"]!!)) }
            if (key == "slot" || key == "pon") nextId()
        }
        form = f
        val h = ui.text("", 13f, colors.muted)
        hint = h
        add(ui.card(f.view, h))
        add(ui.button(tr("Check and show the commands"), Style.PRIMARY, R.drawable.ic_eye) { send(f, can("pppoe"), can("lanVlan")) })
        if (found != null) nextId()
    }

    private fun template(templates: List<JSONObject>, serial: String): String =
        (templates.find { t -> t.str("serialPrefix")?.let { serial.uppercase().startsWith(it.uppercase()) } == true } ?: templates.firstOrNull())?.optString("id") ?: ""

    private var asked = 0
    private fun nextId() {
        val v = form?.values() ?: return
        val slot = v["slot"]!!.toIntOrNull() ?: return
        val pon = v["pon"]!!.toIntOrNull() ?: return
        val run = ++asked
        hint?.text = tr("Looking for a free ONU ID…")
        app.background({ live.ask("olt-get-pon-onus", 60, "oltId" to oltId, "slot" to slot, "pon" to pon).optJSONObject("data") ?: JSONObject() }, onError = { hint?.text = it.message; true }) { d ->
            if (run != asked) return@background
            d.str("nextFreeId")?.let { form?.set("onuId", it) }
            hint?.text = tr("Used on this port: %s", d.optJSONArray("usedIds").strings().joinToString().ifEmpty { "–" })
        }
    }

    private fun send(f: Form, pppoe: (Map<String, String>) -> Boolean, lan: (Map<String, String>) -> Boolean) {
        if (!f.check()) return
        val v = f.values()
        val out = JSONObject()
        listOf("serial", "template", "name", "description", "onuType", "tcontProfile", "downProfile").forEach { out.put(it, v[it]) }
        listOf("slot", "pon", "onuId", "vlan").forEach { out.put(it, v[it]!!.toIntOrNull() ?: v[it]) }
        if (pppoe(v)) listOf("pppoeUsername", "pppoePassword", "vlanProfile").forEach { out.put(it, v[it]) }
        if (lan(v)) out.put("lanPort", v["lanPort"])
        app.push(ChangeScreen(app, oltId, tr("Register ONU"), "olt-register-onu-template", arrayOf("form" to out), pagesBack = 2) {
            val e = prefs.edit()
            listOf("onuType", "tcontProfile", "downProfile", "vlan", "vlanProfile").forEach { k -> e.putString("$oltId.$k", v[k]) }
            e.apply()
        })
    }
}

/** The full configuration of an ONU: read, change, or (without `index`) register. */
class ConfigScreen(app: MainActivity, private val oltId: String, private val index: String?, name: String, private val found: JSONObject? = null) : PageScreen(app, name) {
    private class Read(val config: JSONObject?, val profiles: JSONObject)
    private val read = Data {
        val config = index?.let { live.ask("olt-get-onu-config", 90, "oltId" to oltId, "onuIndex" to it).optJSONObject("data") }
        Read(config, live.ask("olt-get-profiles", 90, "oltId" to oltId).optJSONObject("data") ?: JSONObject())
    }
    override val rebuildsOffline = false       // typed values stay
    override val subtitle get() = tr("Configuration") + " · " + (live.olt(oltId)?.name ?: "")
    override fun refresh() { if (read.value == null) read.load() }
    override fun state() = read.state
    override fun actions() = if (index == null) emptyList() else listOf(Action(R.drawable.ic_refresh, tr("Refresh")) { read.load() })

    override fun build() {
        val r = read.value ?: return add(read.placeholder())
        if (index != null && r.config?.optBoolean("exists") != true) return add(ui.empty(tr("This ONU has no configuration on the OLT."), icon = R.drawable.ic_file_text))
        val o = r.config?.optJSONObject("form") ?: JSONObject()
        fun v(key: String, other: String = "") = o.str(key) ?: other
        fun options(key: String, now: String) = (r.profiles.optJSONArray(key).map { Option(it.optString("name"), sub = it.str("description") ?: "") } + Option(now)).filter { it.value.isNotEmpty() }.distinctBy { it.value }
        val vlans = (r.profiles.optJSONArray("vlans").strings() + v("vlan")).filter { it.isNotEmpty() }.distinct().map { Option(it) }
        val service: (Map<String, String>) -> Boolean = { it["style"] == "service" }
        val fields = ArrayList<Field>()
        if (index == null) {
            fields += Field("slot", "Slot", Kind.NUMBER, found?.str("slot") ?: "", required = true)
            fields += Field("pon", "PON", Kind.NUMBER, found?.str("pon") ?: "", required = true)
            fields += Field("onuId", "ONU ID", Kind.NUMBER, required = true)
        }
        fields += Field("serial", tr("Serial number"), value = v("serial", found?.str("serial") ?: ""), required = true)
        fields += Field("onuType", tr("ONU type"), Kind.SELECT, v("onuType"), options("onuTypes", v("onuType")), required = true)
        fields += Field("name", tr("Name"), value = v("name"), hint = tr("Without spaces"))
        fields += Field("description", tr("Description"), value = v("description"))
        fields += Field("tcontName", tr("T-CONT name"), value = v("tcontName"))
        fields += Field("tcontProfile", tr("Upload profile (T-CONT)"), Kind.SELECT, v("tcontProfile"), options("tconts", v("tcontProfile")), required = true)
        fields += Field("downProfile", tr("Download profile"), Kind.SELECT, v("downProfile"), listOf(Option("", tr("None"))) + options("traffic", v("downProfile")))
        fields += Field("vlan", "VLAN", Kind.SELECT, v("vlan"), vlans, required = true)
        fields += Field("style", tr("Kind of configuration"), Kind.SELECT, v("style", "service"), listOf(Option("service", tr("Newer: service and wan-ip")), Option("flow", tr("Older: flow mode and pppoe"))))
        fields += Field("pppoeUsername", tr("PPPoE username"), value = v("pppoeUsername"))
        fields += Field("pppoePassword", tr("PPPoE password"), Kind.PASSWORD, help = if (o.optBoolean("pppoePasswordSet")) tr("Leave empty to keep the current one.") else "")
        fields += Field("vlanProfile", tr("VLAN profile"), Kind.SELECT, v("vlanProfile"), options("vlanProfiles", v("vlanProfile")), visible = service)
        fields += Field("securityMgmt", tr("Standard security settings"), Kind.SWITCH, o.optBoolean("securityMgmt", index == null).toString(), visible = { !service(it) })
        r.config?.optJSONObject("location")?.let { add(ui.text("PON ${it.optInt("slot")}/${it.optInt("pon")} · ONU ID ${it.optInt("onuId")}", 14f, colors.muted)) }
        val form = Form(ui, fields)
        add(ui.card(form.view))
        if (index != null && o.optBoolean("pppoePasswordSet")) add(ui.button(tr("Show the PPPoE password"), icon = R.drawable.ic_eye) {
            app.confirm(tr("Show the PPPoE password?"), tr("This is recorded in the activity log."), tr("Show")) {
                app.background({ live.ask("olt-reveal-onu-pppoe", 90, "oltId" to oltId, "onuIndex" to index).optJSONObject("data")?.str("password") }) { password ->
                    lateinit var d: android.app.Dialog
                    d = ui.dialog(tr("PPPoE password"), ui.mono(password ?: "–"), ui.button(tr("Close")) { d.dismiss() })
                    d.show()
                }
            }
        })
        add(ui.button(tr("Check and show the commands"), Style.PRIMARY, R.drawable.ic_eye) {
            if (form.check()) {
                val out = JSONObject()
                form.values().forEach { (k, value) -> out.put(k, when (k) { "slot", "pon", "onuId", "vlan" -> value.toIntOrNull() ?: ""; "securityMgmt" -> value == "true"; else -> value }) }
                if (index == null) app.push(ChangeScreen(app, oltId, tr("Register ONU"), "olt-register-onu", arrayOf("form" to out), pagesBack = 2))
                else app.push(ChangeScreen(app, oltId, tr("Change ONU"), "olt-edit-onu", arrayOf("onuIndex" to index, "form" to out), pagesBack = 2))
            }
        })
        r.config?.optJSONObject("sections")?.let { s ->
            heading(tr("On the OLT now"))
            s.keys().forEach { k -> s.optJSONArray(k).strings().takeIf { it.isNotEmpty() }?.let { add(ui.mono(it.joinToString("\n"))) } }
        }
    }
}

/** Speed profiles, ONU types and VLANs of the OLT, and the names kept for the VLANs. */
class ProfilesScreen(app: MainActivity, private val oltId: String) : PageScreen(app, tr("Profiles & VLAN")) {
    private enum class Part { TCONT, TRAFFIC, TYPES, VLAN_PROFILES, VLANS, VLAN_NAMES }
    private var part = Part.TCONT
    private val profiles = Data { live.ask("olt-get-profiles", 90, "oltId" to oltId).optJSONObject("data") ?: JSONObject() }
    private val vlans = Data { live.ask("vlan-list", 60, "oltId" to oltId).optJSONObject("data") ?: JSONObject() }

    override val subtitle get() = live.olt(oltId)?.name ?: ""
    override fun refresh() { if (part == Part.VLAN_NAMES) vlans.load() else profiles.load() }
    override fun state() = listOf(part, profiles.state, vlans.state)
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add")) { add() }, refreshAction())

    private fun label(p: Part) = when (p) { Part.TCONT -> "T-CONT"; Part.TRAFFIC -> tr("Traffic"); Part.TYPES -> tr("ONU types"); Part.VLAN_PROFILES -> tr("VLAN profiles"); Part.VLANS -> "VLAN"; Part.VLAN_NAMES -> tr("VLAN names") }
    private fun speed(o: JSONObject, key: String, name: String) = o.num(key)?.takeIf { it > 0 }?.let { "$name ${Format.number(it / 1024, "Mbps")}" }

    override fun build() {
        add(ui.chips(Part.entries.map { p -> ui.chip(label(p), p == part) { part = p; if ((if (p == Part.VLAN_NAMES) vlans.value else profiles.value) == null) refresh(); update() } }))
        if (part == Part.VLAN_NAMES) return names()
        val d = profiles.value ?: return add(profiles.placeholder())
        fun rows(key: String, target: String, sub: (JSONObject) -> String) = d.optJSONArray(key).map { o -> Row(o.optString("name"), sub(o)) { remove(target, o.optString("name")) } }
        val rows = when (part) {
            Part.TCONT -> rows("tconts", "tcont") { o -> listOfNotNull(tr("Type %s", o.optString("type")), speed(o, "fbw", tr("fixed")), speed(o, "abw", tr("assured")), speed(o, "mbw", tr("maximum"))).joinToString(" · ") }
            Part.TRAFFIC -> rows("traffic", "traffic") { o -> listOfNotNull(speed(o, "sir", "SIR"), speed(o, "pir", "PIR")).joinToString(" · ") }
            Part.TYPES -> rows("onuTypes", "onu-type") { it.str("description") ?: "" }
            Part.VLAN_PROFILES -> rows("vlanProfiles", "vlan-profile") { o -> listOfNotNull(o.str("tagMode"), o.str("cvlan")?.let { "VLAN $it" }).joinToString(" · ") }
            else -> d.optJSONArray("vlans").strings().map { id -> Row("VLAN $id") { remove("vlan", id) } }
        }
        add(if (rows.isEmpty()) ui.empty(tr("Nothing found")) else group(rows))
    }

    private fun names() {
        val d = vlans.value ?: return add(vlans.placeholder())
        add(ui.text(tr("Names and notes for VLANs, kept in the NMS only."), 14f, colors.muted))
        val list = d.optJSONArray("vlans").map { it }
        if (list.isEmpty()) add(ui.empty(tr("Nothing found"))) else add(group(list.map { v -> Row("${v.optInt("vlan_id")} · ${v.optString("name")}", listOfNotNull(vlanType(v.optString("vlan_type")), v.str("description"), tr("%d ONUs", v.optInt("onu_count"))).joinToString(" · ")) { editName(v, null) } }))
        val rest = d.optJSONArray("undocumented").map { it }
        if (rest.isNotEmpty()) { heading(tr("VLANs without a name")); add(group(rest.map { v -> Row("VLAN ${v.optInt("vlan_id")}", tr("%d ONUs", v.optInt("onu_count"))) { editName(null, v.optString("vlan_id")) } })) }
    }

    private fun vlanType(t: String) = when (t) { "internet" -> "Internet"; "iptv" -> "IPTV"; "voip" -> "VoIP"; "management" -> tr("Management"); else -> tr("Other") }

    private fun editName(old: JSONObject?, id: String?) = app.push(object : FormScreen(app, old?.let { "VLAN ${it.optInt("vlan_id")}" } ?: tr("Add"), listOfNotNull(
        Field("vlanId", "VLAN ID", Kind.NUMBER, id ?: "", required = true).takeIf { old == null },
        Field("name", tr("Name"), value = old?.str("name") ?: "", required = true),
        Field("vlanType", tr("Used for"), Kind.SELECT, old?.str("vlan_type") ?: "internet", listOf("internet", "iptv", "voip", "management", "other").map { Option(it, vlanType(it)) }),
        Field("description", tr("Description"), Kind.LINES, old?.str("description") ?: "")), save = { v ->
        app.live!!.askOk(if (old == null) "vlan-create" else "vlan-update", 30, "oltId" to oltId, "vlanId" to (old?.optInt("vlan_id") ?: v["vlanId"]!!.toInt()), "name" to v["name"], "vlanType" to v["vlanType"], "description" to v["description"])
    }) {
        override fun actions() = if (old == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Delete")) {
            app.confirm(tr("Delete %s?", old.optString("name")), tr("Only the name is deleted. The VLAN on the OLT is not changed."), tr("Delete"), danger = true) { app.background({ app.live!!.askOk("vlan-delete", 30, "oltId" to oltId, "vlanId" to old.optInt("vlan_id")) }) { app.back() } }
        })
    })

    private fun remove(target: String, name: String) = app.confirm(tr("Delete %s?", name), tr("You see the commands first. Do not delete a profile that ONUs still use."), tr("Continue"), danger = true) {
        app.push(ChangeScreen(app, oltId, tr("Delete %s", name), "olt-remove-profile", arrayOf("target" to target, "nameOrId" to name)) { profiles.load() })
    }

    private fun add() {
        val mbps = tr("in Mbps")
        val (target, fields) = when (part) {
            Part.TCONT -> "tcont" to listOf(
                Field("name", tr("Name"), required = true), Field("type", tr("Type"), Kind.SELECT, "4", listOf(Option("1", tr("1: fixed")), Option("2", tr("2: assured")), Option("3", tr("3: assured and maximum")), Option("4", tr("4: maximum")), Option("5", tr("5: all three")))),
                Field("fixed", tr("Fixed speed"), Kind.DECIMAL, help = mbps, visible = { it["type"] in listOf("1", "5") }), Field("assured", tr("Assured speed"), Kind.DECIMAL, help = mbps, visible = { it["type"] in listOf("2", "3", "5") }),
                Field("maximum", tr("Maximum speed"), Kind.DECIMAL, help = mbps, visible = { it["type"] in listOf("3", "4", "5") }))
            Part.TRAFFIC -> "traffic" to listOf(Field("name", tr("Name"), required = true), Field("sir", "SIR", Kind.DECIMAL, help = mbps, required = true), Field("pir", "PIR", Kind.DECIMAL, help = mbps, required = true))
            Part.TYPES -> "onu-type" to listOf(Field("name", tr("Name"), required = true), Field("description", tr("Description")), Field("maxTcont", "Max T-CONT", Kind.NUMBER, "8"), Field("maxGemport", "Max GEM port", Kind.NUMBER, "32"), Field("maxSwitch", "Max switch", Kind.NUMBER, "8"), Field("maxFlow", "Max flow", Kind.NUMBER, "8"), Field("maxIphost", "Max IP host", Kind.NUMBER, "2"))
            Part.VLAN_PROFILES -> "vlan-profile" to listOf(Field("name", tr("Name"), required = true), Field("vlan", "VLAN", Kind.NUMBER, required = true))
            Part.VLANS -> "vlan" to listOf(Field("id", "VLAN ID", Kind.NUMBER, required = true))
            Part.VLAN_NAMES -> return editName(null, null)
        }
        app.push(FormScreen(app, tr("Add") + " · " + label(part), fields, submit = tr("Check and show the commands"), done = { data -> push(ChangeScreen(this, oltId, title(target), "olt-add-profile", arrayOf("target" to target, "data" to data), pagesBack = 2) { profiles.load() }) }) { v ->
            val shown = fields.filter { it.visible(v) }.map { it.key }
            JSONObject().apply { v.filterKeys { it in shown }.forEach { (k, value) -> put(k, when (k) { "fixed", "assured", "maximum", "sir", "pir" -> Math.round((value.replace(',', '.').toDoubleOrNull() ?: 0.0) * 1024); "name", "description" -> value; else -> value.toIntOrNull() ?: value }) } }
        })
    }
    private fun title(target: String) = tr("Add") + " · " + target
}
