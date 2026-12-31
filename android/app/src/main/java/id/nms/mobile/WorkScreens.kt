package id.nms.mobile

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.time.LocalDate

// ---- problems

/** The kinds of problems, the worst first, as the server names them. */
enum class Problem(val key: String, val icon: Int) {
    LOS("los", R.drawable.ic_alert_circle), WEAK("weak", R.drawable.ic_signal), OFFLINE("offline", R.drawable.ic_wifi_off), POWER("power", R.drawable.ic_zap);

    val label get() = deviceLabel(key)
    fun color(c: Colors) = c.device(key)
}

fun Screen.problemRow(o: JSONObject): Row {
    val kind = Problem.entries.first { it.key == o.optString("kind") }
    val rx = o.num("rxPowerDbm").takeIf { kind == Problem.WEAK }?.let { Format.number(it, "dBm") }
    val client = o.num("customerId")?.toLong()
    val name = o.str("customer") ?: o.optString("name")
    return Row(name, listOfNotNull(o.str("odp")?.let(::odpLabel), o.str("oltName"), o.str("pon")?.let { "PON $it" }, o.str("since")?.let(Format::ago), tr("no client").takeIf { client == null }).joinToString(" · "),
        rx ?: kind.label, kind.color(app.ui.colors), icon = kind.icon, pill = true) { app.push(if (client != null) ClientScreen(app, client, name) else OnuScreen(app, o.optString("oltId"), o.optString("index"), name)) }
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

// ---- jobs (beta)

fun workStatus(s: String) = when (s) {
    "requested" -> tr("Requested"); "assigned" -> tr("New"); "in_progress" -> tr("In progress"); "done" -> tr("Done"); "cancelled" -> tr("Cancelled"); "rejected" -> tr("Not approved"); else -> s
}
fun Colors.job(s: String) = when (s) { "requested", "assigned" -> primary; "in_progress" -> warning; "done" -> success; else -> muted }
fun priorityLabel(p: String) = when (p) { "urgent" -> tr("Urgent"); "low" -> tr("Low"); else -> tr("Normal") }
fun jobOpen(j: JSONObject) = j.optString("status") in listOf("assigned", "in_progress")
private fun requested(j: JSONObject) = j.optString("status") == "requested"
private fun waits(j: JSONObject) = jobOpen(j) && !j.isNull("delay")
/** Something for SA(HAL) to decide. */
fun needsAnswer(j: JSONObject) = requested(j) || waits(j)
private fun late(j: JSONObject) = jobOpen(j) && j.str("dueOn")?.let { it < LocalDate.now().toString() } == true
private fun team(j: JSONObject) = j.optJSONArray("members").map { it.optString("username") }.joinToString()

fun Screen.jobRow(j: JSONObject): Row {
    val colors = app.ui.colors
    val s = j.optString("status")
    return Row(j.optString("title"), listOfNotNull(j.str("customer"), team(j).takeIf { it.isNotEmpty() } ?: tr("Asked by %s", j.optString("creator")),
        priorityLabel("urgent").takeIf { (jobOpen(j) || requested(j)) && j.optString("priority") == "urgent" }, tr("Asks for another day").takeIf { waits(j) },
        j.str("dueOn")?.let { if (late(j)) tr("Late: %s", Format.day(it)) else tr("Until %s", Format.day(it)) }).joinToString(" · "),
        workStatus(s), if (late(j)) colors.danger else colors.job(s), icon = R.drawable.ic_list, pill = true, strong = s == "assigned" || needsAnswer(j)) { app.push(JobScreen(app, j.optLong("id"), j.optString("title"))) }
}

/** "New job" or "Request a job", for the roles that can. */
fun jobAction(app: MainActivity): Action? {
    val role = app.session!!.role
    return if (!Roles.canAssignJobs(role) && !Roles.canRequestJobs(role)) null
    else Action(R.drawable.ic_plus, if (Roles.canAssignJobs(role)) tr("New job") else tr("Request a job")) { jobForm(app) }
}

class WorkJobsScreen(app: MainActivity) : ListScreen(app, tr("Jobs")) {
    private enum class Show { OPEN, ANSWER, CLOSED }
    private val jobs = Data { api("GET", "/api/jobs") }
    private var show = Show.OPEN
    private val chips by lazy { FrameLayout(app) }
    override val subtitle get() = tr("Beta: new, may still change")
    override val poll = true
    override fun refresh() = jobs.load()
    override fun actions() = listOfNotNull(jobAction(app), refreshAction())
    override fun header(): View = ui.column(chips).also { drawChips() }
    private fun all() = jobs.value?.optJSONArray("jobs").map { it }
    private fun matches(j: JSONObject, s: Show) = when (s) { Show.OPEN -> jobOpen(j); Show.ANSWER -> needsAnswer(j); Show.CLOSED -> !jobOpen(j) && !requested(j) }
    private fun drawChips() {
        chips.removeAllViews()
        chips.addView(ui.chips(Show.entries.map { s ->
            val name = when (s) { Show.OPEN -> tr("Open"); Show.ANSWER -> tr("Wait for an answer"); Show.CLOSED -> tr("Closed") }
            ui.chip(name + if (jobs.value == null) "" else " ${all().count { matches(it, s) }}", s == show) { show = s; drawChips(); update() }
        }))
    }
    private var chipsFor: Any? = null
    override fun update() { if (chipsFor !== jobs.value) { chipsFor = jobs.value; drawChips() }; super.update() }
    override fun statusKey() = listOf(jobs.state, show)
    override fun placeholder() = jobs.placeholder() ?: if (rows().isEmpty()) ui.empty(tr("No jobs here"), icon = R.drawable.ic_check_circle) else null
    override fun rows() = all().filter { matches(it, show) }.map { jobRow(it) }
}

/** One job: the client, what to do and until when, photos and the report. */
class JobScreen(app: MainActivity, val id: Long, title: String) : PageScreen(app, title) {
    private val data = Data { api("GET", "/api/jobs/$id") }
    private var sending = 0
    private val pending get() = PhotoProvider.file(app, id).takeIf { it.length() > 0 }

    override val poll = true
    override fun refresh() { data.load(); AlertService.dismissJob(app, id) }
    override fun state() = listOf(data.value?.toString(), data.error, sending, pending?.length())

    private var barFor: Any? = null
    override fun update() { super.update(); if (barFor !== data.value && app.top === this) { barFor = data.value; app.showBar() } }

    override fun actions(): List<Action> {
        val j = data.value?.optJSONObject("job") ?: return emptyList()
        val manage = j.optBoolean("canManage")
        val s = j.optString("status")
        val items = listOfNotNull(
            Item(tr("Edit"), R.drawable.ic_edit) { jobForm(app, j) }.takeIf { manage && jobOpen(j) },
            Item(tr("Finish"), R.drawable.ic_check) { finish() }.takeIf { manage && jobOpen(j) && !j.optBoolean("canWork") },
            Item(tr("Cancel this job"), R.drawable.ic_trash, danger = true) { app.confirm(tr("Cancel this job?"), tr("The team is told about it."), tr("Cancel this job"), danger = true) { status("cancelled") } }.takeIf { manage && jobOpen(j) },
            Item(tr("Open again"), R.drawable.ic_rotate) { status("assigned") }.takeIf { manage && s in listOf("done", "cancelled") && (j.optJSONArray("members")?.length() ?: 0) > 0 })
        return if (items.isEmpty()) listOf(refreshAction()) else listOf(Action(R.drawable.ic_more, tr("Actions")) { v -> ui.menu(v, items) })
    }

    private fun post(path: String, body: JSONObject, done: String? = null) = app.background({ api("POST", "/api/jobs/$id/$path", body) }, onEnd = { refresh() }) { if (done != null) app.toast(done) }
    private fun status(s: String) = post("status", json("status" to s))

    private fun finish() = app.push(FormScreen(app, tr("Finish"), listOf(Field("report", tr("Report: what was wrong, and what was done"), Kind.LINES, required = true, max = 4000)), submit = tr("Send the report"),
        intro = if (data.value?.optJSONArray("files")?.length() == 0) tr("There are no photos yet. Add them before you finish, if you have some.") else "",
        save = { v -> api("POST", "/api/jobs/$id/status", json("status" to "done", "report" to v["report"])) }))

    private fun askDelay() = app.push(FormScreen(app, tr("Ask for another day"), listOf(
        Field("to", tr("New day"), Kind.DATE, LocalDate.now().plusDays(1).toString(), required = true), Field("reason", tr("Why"), Kind.LINES, required = true, max = 500)), submit = tr("Send"),
        intro = tr("SA(HAL) answers your request. Until then the old deadline stays."), save = { v -> api("POST", "/api/jobs/$id/delay", JSONObject(v)) }))

    override fun build() {
        val d = data.value ?: return add(data.placeholder())
        if (data.error != null) add(ui.note(tr("This may be old: %s", data.error), colors.warning))
        val j = d.getJSONObject("job")
        val s = j.optString("status")
        val works = j.optBoolean("canWork")
        val manages = j.optBoolean("canManage")
        val urgent = j.optString("priority") == "urgent"
        add(ui.card(ui.row(ui.text(j.optString("title"), 19f, bold = true), ui.pill(workStatus(s), colors.job(s)), grow = setOf(0), gap = 10), ui.text(j.str("description") ?: tr("No description"), 15f, if (j.str("description") == null) colors.muted else colors.text),
            ui.row(ui.icon(R.drawable.ic_calendar, if (late(j)) colors.danger else colors.muted, 18), ui.text(j.str("dueOn")?.let { if (late(j)) tr("Late: %s", Format.day(it)) else tr("Until %s", Format.day(it)) } ?: tr("No deadline"), 14f, if (late(j)) colors.danger else colors.text, bold = true),
                ui.pill(priorityLabel(j.optString("priority")), if (urgent) colors.danger else colors.muted), grow = setOf(1), gap = 8)))

        j.optJSONObject("delay")?.takeIf { jobOpen(j) }?.let { w ->
            add(ui.note(tr("%s asks to do this on %s:", w.str("by") ?: tr("The team"), Format.day(w.str("to"))) + "\n" + w.optString("reason"), colors.warning, R.drawable.ic_calendar))
            if (manages) add(ui.row(ui.button(tr("Refuse")) { post("delay/answer", json("accept" to false), tr("The deadline stays")) }, ui.button(tr("Accept"), Style.PRIMARY) { post("delay/answer", json("accept" to true), tr("New deadline saved")) }, grow = setOf(0, 1), gap = 10), 8)
        }
        if (manages && requested(j)) add(ui.row(ui.button(tr("Refuse")) { app.confirm(tr("Refuse this request?"), tr("%s is told about it.", j.optString("creator")), tr("Refuse"), danger = true) { status("rejected") } }, ui.button(tr("Approve…"), Style.PRIMARY, R.drawable.ic_check) { jobForm(app, j) }, grow = setOf(0, 1), gap = 10))
        if (j.optBoolean("canWithdraw")) add(ui.button(tr("Take the request back"), Style.DANGER) { app.confirm(tr("Take the request back?"), "", tr("Take the request back"), danger = true) { status("cancelled") } })
        if (works) {
            if (s == "assigned") add(ui.button(tr("Start"), Style.PRIMARY, R.drawable.ic_play) { status("in_progress") })
            add(ui.row(*listOfNotNull(ui.button(tr("Finish"), if (s == "assigned") Style.TONAL else Style.PRIMARY, R.drawable.ic_check) { finish() }, if (waits(j)) null else ui.button(tr("Another day"), icon = R.drawable.ic_calendar) { askDelay() }).toTypedArray(), grow = if (waits(j)) setOf(0) else setOf(0, 1), gap = 10), 8)
        }

        val c = d.optJSONObject("client")
        heading(tr("Client"))
        if (c == null) add(ui.text(j.str("customer")?.let { tr("%s was deleted.", it) } ?: tr("No client"), 14f, colors.muted)) else {
            val dev = c.optJSONObject("device") ?: JSONObject()
            add(contactButtons(c))
            add(group(listOfNotNull(
                Row(c.optString("name"), c.optString("code"), deviceLabel(c.deviceState), colors.device(c.deviceState), icon = R.drawable.ic_user, pill = true) { app.push(ClientScreen(app, c.optLong("id"), c.optString("name"))) },
                c.str("address")?.let { Row(tr("Address"), it) }, c.str("phone")?.let { Row(tr("Phone"), end = it) }, dev.num("rxPowerDbm")?.let { Row(tr("RX power"), end = Format.number(it, "dBm")) }, dev.str("serial")?.let { Row(tr("Serial number"), end = it) },
                c.str("odp")?.let { o -> Row("ODP", end = o + (c.str("odpPort")?.let { " · " + tr("Port %s", it) } ?: "")) }, c.optJSONObject("way")?.str("odc")?.let { Row("ODC", end = it) }, c.optJSONObject("plan")?.str("name")?.let { Row(tr("Plan"), end = it) }, c.str("notes")?.let { Row(tr("Notes"), it) })))
        }

        photos(d, j, works)
        if (j.str("report") != null || !jobOpen(j)) { heading(tr("Report")); add(ui.surface(ui.text(j.str("report") ?: tr("No report"), 15f), 14)) }
        heading(tr("Details"))
        add(values(tr("Team") to team(j).ifEmpty { null }, tr("From") to j.str("creator"), tr("Created") to Format.time(j.str("createdAt")), tr("Started") to j.str("startedAt")?.let(Format::time), tr("Finished") to j.str("finishedAt")?.let(Format::time)))
    }

    // ---- photos

    private fun photos(d: JSONObject, j: JSONObject, works: Boolean) {
        val files = d.optJSONArray("files").map { it }
        heading(tr("Photos"), if (files.isEmpty()) null else ui.text("${files.size}", 14f, colors.muted))
        if (files.isEmpty() && !works) add(ui.text(tr("No photos"), 14f, colors.muted))
        if (files.isNotEmpty()) add(ui.grid(files.map { f -> photo(f, j.optBoolean("canManage") || (works && f.optString("uploader") == session.username)) }, 3, 8))
        if (!works) return
        if (sending > 0) return add(ui.text(tr("Sending…"), 14f, colors.muted))
        if (pending != null) {
            add(ui.note(tr("A photo was not sent yet."), colors.warning, R.drawable.ic_camera))
            return add(ui.row(ui.button(tr("Delete")) { pending?.delete(); update() }, ui.button(tr("Send it"), Style.PRIMARY, R.drawable.ic_upload) { sendTaken() }, grow = setOf(0, 1), gap = 10), 8)
        }
        add(ui.row(ui.button(tr("Camera"), icon = R.drawable.ic_camera) { app.takePhoto(id) { if (pending != null) sendTaken() } },
            ui.button(tr("Gallery"), icon = R.drawable.ic_image) { app.pickFile("image/*") { uri -> send({ app.contentResolver.openInputStream(uri)!!.use { it.readBytes() } }) {} } }, grow = setOf(0, 1), gap = 10))
    }

    private fun sendTaken() { val file = PhotoProvider.file(app, id); send({ file.readBytes() }) { file.delete() } }

    private fun send(read: () -> ByteArray, sent: () -> Unit) {
        sending++
        update()
        app.background({ val small = smaller(read()); Api.upload(session, "/api/jobs/$id/files", "image/jpeg") { ByteArrayInputStream(small) } }, onDone = { sending-- }, onEnd = { update(); refresh() }) { sent() }
    }

    private fun photo(f: JSONObject, canDelete: Boolean): View {
        val key = "$id/${f.optLong("id")}"
        val view = ImageView(app).apply { scaleType = ImageView.ScaleType.CENTER_CROP; background = ui.round(colors.field, 12); clipToOutline = true; contentDescription = tr("Photo from %s", f.optString("uploader")); minimumHeight = ui.dp(104) }
        val now = PHOTOS.get(key)
        if (now != null) view.setImageBitmap(now) else app.background({ decode(Api.bytes(session, "/api/jobs/$id/files/${f.optLong("id")}"), 1000) ?: throw ApiException(-1, "") }, onError = { true }) { PHOTOS.put(key, it); view.setImageBitmap(it) }
        view.setOnClickListener {
            val big = PHOTOS.get(key) ?: return@setOnClickListener
            lateinit var dialog: android.app.Dialog
            dialog = ui.dialog(tr("Photo from %s", f.optString("uploader")), ui.column(ImageView(app).apply { setImageBitmap(big); adjustViewBounds = true }, ui.text(Format.time(f.str("createdAt")), 13f, colors.muted), gap = 8),
                *listOfNotNull(if (canDelete) ui.button(tr("Delete"), Style.DANGER) { dialog.dismiss(); app.background({ api("DELETE", "/api/jobs/$id/files/${f.optLong("id")}") }, onEnd = { refresh() }) {} } else null, ui.button(tr("Close")) { dialog.dismiss() }).toTypedArray())
            dialog.show()
        }
        return FrameLayout(app).apply { addView(view, FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, ui.dp(104))) }
    }

    companion object {
        private val PHOTOS = object : android.util.LruCache<String, Bitmap>(24 * 1024 * 1024) { override fun sizeOf(key: String, value: Bitmap) = value.byteCount }

        /** The picture, at most about `side` pixels: a photo of a phone is far larger than needed. */
        private fun decode(data: ByteArray, side: Int): Bitmap? {
            val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(data, 0, data.size, o)
            o.inJustDecodeBounds = false
            o.inSampleSize = 1
            while (maxOf(o.outWidth, o.outHeight) / (o.inSampleSize * 2) >= side) o.inSampleSize *= 2
            return BitmapFactory.decodeByteArray(data, 0, data.size, o)
        }

        /** A JPEG of at most 1600 pixels, turned the right way up. */
        internal fun smaller(data: ByteArray): ByteArray {
            val picture = decode(data, 1600) ?: throw ApiException(-1, tr("This file is not a picture the phone can read."))
            val turn = try { when (ExifInterface(ByteArrayInputStream(data)).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1)) { 3 -> 180f; 6 -> 90f; 8 -> 270f; else -> 0f } } catch (_: Exception) { 0f }
            val scale = minOf(1f, 1600f / maxOf(picture.width, picture.height))
            val right = Bitmap.createBitmap(picture, 0, 0, picture.width, picture.height, Matrix().apply { postScale(scale, scale); postRotate(turn) }, true)
            return ByteArrayOutputStream().also { right.compress(Bitmap.CompressFormat.JPEG, 82, it) }.toByteArray()
        }
    }
}

/**
 * New job, or change one. `job` may also hold only the first values, like the
 * client. SA(HAL) gives a job to a team; a lead technician asks for one.
 */
fun jobForm(app: MainActivity, job: JSONObject = JSONObject()) {
    val s = app.session ?: return
    val assign = Roles.canAssignJobs(s.role)
    val id = job.num("id")?.toLong()
    val approve = requested(job)
    // The client is chosen first: a job is always about a person.
    if (id == null && job.str("customerId") == null) return app.push(PickClientScreen(app) { c -> jobForm(app, json("customerId" to c.optLong("id"), "customer" to c.optString("name"), "title" to if (troubled(c)) deviceLabel(c.deviceState) else null)) })
    val members = job.optJSONArray("members").map { it }
    val now = members.map { Option(it.optString("id"), it.optString("username")) }
    app.push(FormScreen(app, if (approve) tr("Approve the request") else if (id != null) tr("Edit") else if (assign) tr("New job") else tr("Request a job"), listOfNotNull(
        Field("title", tr("Title"), value = job.str("title") ?: "", required = true, max = 120, hint = tr("For example: no signal")),
        Field("members", tr("Who does it (one or more)"), Kind.MANY, now.joinToString("\n") { it.value }, now, required = true).takeIf { assign },
        Field("description", tr("What to do"), Kind.LINES, job.str("description") ?: "", max = 2000),
        Field("dueOn", tr("Deadline"), Kind.DATE, job.str("dueOn") ?: ""),
        Field("priority", tr("Priority"), Kind.SELECT, job.str("priority") ?: "normal", listOf("urgent", "normal", "low").map { Option(it, priorityLabel(it)) })),
        submit = if (approve) tr("Approve and give") else if (id != null) tr("Save") else if (assign) tr("Give the job") else tr("Send the request"),
        intro = tr("Client: %s", job.str("customer") ?: "–") + if (assign) "" else "\n" + tr("SA(HAL) reads your request and decides who does it."),
        load = if (!assign) null else ({
            app.background({ Api.call(s, "GET", "/api/jobs/assignees").optJSONArray("users").map { it } }) { users ->
                val list = users.map { Option(it.optString("id"), it.optString("username"), Roles.label(it.optString("role")) + " · " + tr("%d open jobs", it.optInt("openJobs"))) }
                form.options("members", now.filter { o -> list.none { it.value == o.value } } + list)
                if (list.isEmpty()) form.error("members", tr("There are no technicians yet."))
            }
        })) { v ->
        val body = JSONObject(v.filterKeys { it != "members" })
        if (job.str("customerId") != null) body.put("customerId", job.optLong("customerId"))
        if (assign) body.put("members", JSONArray(v["members"]!!.split("\n").filter { it.isNotEmpty() }.map { it.toLong() }))
        Api.call(s, if (id == null) "POST" else "PATCH", if (id != null) "/api/jobs/$id" else if (assign) "/api/jobs" else "/api/jobs/requests", body)
    })
}
