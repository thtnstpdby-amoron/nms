package id.nms.mobile

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import org.json.JSONObject

// New installations: the place of the client and the ONU, set by the team of
// the job; the registration profiles behind them; and the work done at a client.

val JOB_TYPES = listOf("installation", "repair", "other")
fun jobType(t: String) = when (t) { "installation" -> tr("New installation"); "other" -> tr("Other work"); else -> tr("Repair") }
fun jobTypeIcon(t: String) = when (t) { "installation" -> R.drawable.ic_onu; "other" -> R.drawable.ic_list; else -> R.drawable.ic_zap }

private fun missingText(what: String) = when (what) {
    "plan" -> tr("The client has no service plan.")
    "profile" -> tr("The plan of the client has no registration profile.")
    else -> tr("The client has no PPPoE login. A ZTE ONU needs it.")
}

/** The installation part of a job page: `d` as /api/jobs/:id answers it. `add` puts a view on the page. */
fun Screen.installation(d: JSONObject, add: (View) -> Unit, done: () -> Unit) {
    val ui = app.ui
    val colors = ui.colors
    val j = d.getJSONObject("job")
    val i = d.optJSONObject("installation")
    val onu = j.optJSONObject("onu")
    val works = j.optBoolean("canWork")
    val missing = i?.optJSONArray("missing").strings()
    when {
        onu != null -> add(ui.note(tr("ONU %s was registered by %s.", onu.optString("serial"), onu.str("by") ?: "–") + "\n" +
            if (i?.optBoolean("hasDevice") == false) tr("It is not linked to the client. Tell SA(HAL).") else tr("The signal is shown a few minutes later."), colors.success, R.drawable.ic_check_circle))
        i == null -> return
        i.optBoolean("hasDevice") -> add(ui.text(tr("This client already has an ONU."), 14f, colors.muted))
        i.optBoolean("automatic") -> add(ui.text(tr("The OLT of this client registers an ONU by itself. Connect the ONU and wait until it is online."), 14f, colors.muted))
        missing.isNotEmpty() -> add(ui.note((listOf(tr("SA(HAL) still has to prepare this:")) + missing.map(::missingText)).joinToString("\n"), colors.warning, R.drawable.ic_alert_circle))
        else -> add(ui.text(tr("Connect the ONU to the fibre and switch it on. Then register it."), 14f, colors.muted))
    }
    if (!works || i == null) return
    val c = d.optJSONObject("client") ?: return
    val id = j.optLong("id")
    // The login is only needed for a ZTE ONU: without it the others still work.
    if (onu == null && !i.optBoolean("hasDevice") && !i.optBoolean("automatic") && missing.all { it == "pppoe" })
        add(ui.button(tr("Register ONU"), Style.PRIMARY, R.drawable.ic_onu) { app.push(InstallOnuScreen(app, id, c.optString("name"))) })
    add(ui.button(if (c.place() == null) tr("Set the client's place") else tr("Correct the client's place"), icon = R.drawable.ic_map_pin) {
        val near = c.optJSONObject("way")?.let { w -> w.num("odpLatitude")?.let { a -> w.num("odpLongitude")?.let { b -> a to b } } }
        // Without an old place the pin starts where the technician stands; else at the ODP.
        app.push(PickPlaceScreen(app, c.place()) { lat, lng ->
            app.background({ Api.call(app.session!!, "POST", "/api/jobs/$id/location", json("latitude" to lat, "longitude" to lng)) }) { app.toast(tr("Place saved")); app.back(); done() }
        }.also { it.otherwise = near })
    })
}

/** Search the new ONUs, choose by the sticker, register. */
class InstallOnuScreen(app: MainActivity, private val jobId: Long, private val client: String) : PageScreen(app, tr("Register ONU")) {
    private val found = Data { Api.slow(session, "POST", "/api/jobs/$jobId/onu/search").optJSONArray("onus").map { it } }
    private var sending: String? = null
    private var result: JSONObject? = null
    private var failure: String? = null

    override val subtitle get() = client
    override val rebuildsOffline = false
    override fun refresh() { if (found.value == null && sending == null && result == null) found.load() }
    override fun state() = listOf(found.state, sending, result?.toString(), failure)

    private fun again() { failure = null; found.load(); update() }

    override fun build() {
        result?.let { r ->
            add(ui.note(tr("ONU %s is registered.", r.optString("serial")), colors.success, R.drawable.ic_check_circle))
            add(ui.text(if (r.optBoolean("manualLogin")) tr("This ONU does not get its PPPoE login from the OLT. Set the login on the ONU itself; ask SA(HAL) for it.") else tr("It connects by itself in a few minutes."), 15f))
            if (!r.optBoolean("linked")) add(ui.note(tr("It is not linked to the client. Tell SA(HAL)."), colors.warning))
            return add(ui.button(tr("Back to the job"), Style.PRIMARY) { app.back() })
        }
        sending?.let { return add(busy(tr("Registering %s. This can take a minute…", it))) }
        failure?.let { add(ui.note(it, colors.danger, R.drawable.ic_alert_circle)) }
        val onus = found.value ?: return add(found.placeholder())
        if (found.error != null) add(ui.note(found.error!!, colors.warning))
        if (onus.isEmpty()) add(ui.empty(tr("No new ONU found"), tr("Check the cable and the power of the ONU, wait a minute and search again."), R.drawable.ic_radar)) else {
            add(ui.text(tr("Compare the serial number with the sticker on the ONU, then tap it."), 14f, colors.muted))
            add(group(onus.map { o ->
                val serial = o.optString("serial")
                Row(serial, listOfNotNull(o.str("vendor"), if (o.optBoolean("likely")) tr("On the line of this ODP") else null).joinToString(" · "), icon = R.drawable.ic_onu, strong = o.optBoolean("likely")) {
                    app.confirm(tr("Register %s?", serial), tr("For %s. Is this the number on the sticker?", client), tr("Register")) { register(serial) }
                }
            }))
        }
        add(ui.button(tr("Search again"), icon = R.drawable.ic_refresh) { again() })
    }

    private fun register(serial: String) {
        if (sending != null) return
        sending = serial
        failure = null
        update()
        app.background({ Api.slow(session, "POST", "/api/jobs/$jobId/onu", json("serial" to serial)) }, onError = { failure = it.message; it.status != 401 }, onDone = { sending = null }, onEnd = { update() }) { result = it }
    }
}

// ---- what was done at a client

private val PICTURES = object : android.util.LruCache<String, Bitmap>(24 * 1024 * 1024) { override fun sizeOf(key: String, value: Bitmap) = value.byteCount }

/** The picture, at most about `side` pixels: a photo of a phone is far larger than needed. */
fun decodePicture(data: ByteArray, side: Int): Bitmap? {
    val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(data, 0, data.size, o)
    o.inJustDecodeBounds = false
    o.inSampleSize = 1
    while (maxOf(o.outWidth, o.outHeight) / (o.inSampleSize * 2) >= side) o.inSampleSize *= 2
    return BitmapFactory.decodeByteArray(data, 0, data.size, o)
}

/** A small photo of a job that opens large. `f`: id, uploader, createdAt. */
fun Screen.photoView(path: String, f: JSONObject, onDelete: (() -> Unit)? = null): View {
    val ui = app.ui
    val s = app.session!!
    val key = "${s.server} ${f.optLong("id")}"
    val view = ImageView(app).apply { scaleType = ImageView.ScaleType.CENTER_CROP; background = ui.round(ui.colors.field, 12); clipToOutline = true; contentDescription = tr("Photo from %s", f.optString("uploader")); minimumHeight = ui.dp(104) }
    val now = PICTURES.get(key)
    if (now != null) view.setImageBitmap(now) else app.background({ decodePicture(Api.bytes(s, path), 1000) ?: throw ApiException(-1, "") }, onError = { true }) { PICTURES.put(key, it); view.setImageBitmap(it) }
    view.setOnClickListener {
        val big = PICTURES.get(key) ?: return@setOnClickListener
        lateinit var dialog: android.app.Dialog
        dialog = ui.dialog(tr("Photo from %s", f.optString("uploader")), ui.column(ImageView(app).apply { setImageBitmap(big); adjustViewBounds = true }, ui.text(Format.time(f.str("createdAt")), 13f, ui.colors.muted), gap = 8),
            *listOfNotNull(onDelete?.let { ui.button(tr("Delete"), Style.DANGER) { _ -> dialog.dismiss(); it() } }, ui.button(tr("Close")) { dialog.dismiss() }).toTypedArray())
        dialog.show()
    }
    return FrameLayout(app).apply { addView(view, FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, ui.dp(104))) }
}

/** One finished job on the page of a client: the report and the photos. */
fun Screen.workCard(clientId: Long, w: JSONObject): View {
    val ui = app.ui
    val colors = ui.colors
    val files = w.optJSONArray("files").map { it }
    return ui.card(*listOfNotNull(
        ui.row(ui.badge(jobTypeIcon(w.optString("type")), colors.primary, 36), ui.column(ui.text(w.optString("title"), 16f, bold = true),
            ui.text(listOfNotNull(jobType(w.optString("type")), w.str("finishedAt")?.let { Format.day(it.take(10)) }, w.optJSONArray("team").strings().joinToString().ifEmpty { null }).joinToString(" · "), 13f, colors.muted), gap = 2), grow = setOf(1), gap = 12),
        w.str("description")?.let { ui.text(it, 14f, colors.muted) },
        ui.text(w.str("report") ?: tr("No report"), 15f),
        w.optJSONObject("onu")?.let { ui.text(tr("ONU registered: %s", it.optString("serial")), 14f, colors.muted) },
        if (files.isEmpty()) null else ui.grid(files.map { f -> photoView("/api/customers/$clientId/work/${w.optLong("id")}/files/${f.optLong("id")}", f) }, 3, 8)).toTypedArray())
}

// ---- registration profiles, SA(HAL) only

/** Add (`p` null) or change one. The names offered are read from a ZTE OLT. */
fun registrationProfileForm(app: MainActivity, p: JSONObject?) {
    val s = app.session ?: return
    val live = app.live ?: return
    val id = p?.optLong("id")
    fun v(key: String, other: String = "") = p?.str(key) ?: other
    fun field(key: String, label: String, value: String, help: String = "") = Field(key, label, value = value, required = key != "vlanProfile", max = 32, help = help)
    val olt = live.olts?.firstOrNull { it.vendor == Roles.ZTE && it.status == "connected" } ?: live.olts?.firstOrNull { it.vendor == Roles.ZTE }
    fun open(names: JSONObject) {
        fun options(key: String, now: String) = (listOf(now).filter { it.isNotEmpty() } + (if (key == "vlans") names.optJSONArray(key).strings() else names.optJSONArray(key).map { it.optString("name") })).distinct().map { Option(it) }
        /** A list when the OLT told its names, else a text to type. */
        fun choice(key: String, list: String, label: String, first: String, help: String = ""): Field {
            val now = v(key, first)
            val all = options(list, now)
            return if (names.length() == 0) field(key, label, now, help)
            else Field(key, label, Kind.SELECT, now, (if (key == "vlanProfile") listOf(Option("", tr("None"))) else emptyList()) + all, required = key != "vlanProfile", help = help)
        }
        app.push(object : FormScreen(app, p?.optString("name") ?: tr("Add registration profile"), listOf(
            Field("name", tr("Name"), value = v("name"), required = true, max = 64),
            choice("tcontProfile", "tconts", tr("Upload profile (T-CONT)"), "NO-LIMIT-UP"),
            choice("downProfile", "traffic", tr("Download profile"), ""),
            choice("vlan", "vlans", "VLAN", "255"),
            choice("vlanProfile", "vlanProfiles", tr("VLAN profile"), "", tr("For ZTE ONUs. They get the PPPoE login from the OLT.")),
            choice("onuType", "onuTypes", tr("ONU type"), "ALL"),
            Field("lanPort", tr("LAN port"), Kind.SELECT, v("lanPort", "veip_1"), listOf(Option("veip_1", "VEIP 1"), Option("eth_0/1", "ETH 0/1"), Option("none", tr("None"))), help = tr("For ONUs of other makes, like Huawei and FiberHome."))),
            intro = if (names.length() == 0) tr("The names could not be read from a ZTE OLT. Type them exactly as on the OLT.") else tr("The lists show the names of %s.", olt?.name ?: "OLT"),
            save = { f -> Api.call(s, if (id == null) "POST" else "PATCH", "/api/billing/registration-profiles" + if (id == null) "" else "/$id", JSONObject(f)) }) {
            override fun actions() = if (id == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Delete")) {
                app.confirm(tr("Delete %s?", p.optString("name")), tr("This works only when no plan uses it. ONUs that are registered already stay as they are."), tr("Delete"), danger = true) {
                    app.background({ Api.call(s, "DELETE", "/api/billing/registration-profiles/$id") }) { app.back() }
                }
            })
        })
    }
    if (olt == null) return open(JSONObject())
    app.toast(tr("Reading the names from %s…", olt.name))
    app.background({ live.ask("olt-get-profiles", 90, "oltId" to olt.id).optJSONObject("data") ?: JSONObject() }, onError = { open(JSONObject()); true }) { open(it) }
}
