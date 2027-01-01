package id.nms.mobile

import org.json.JSONArray
import org.json.JSONObject
import android.view.View

class UsersScreen(app: MainActivity) : PageScreen(app, tr("Users")) {
    private val users = Data { api("GET", "/api/users").optJSONArray("users").map { it } }
    private val areas = Data { api("GET", "/api/areas").optJSONArray("areas").strings() }

    override fun refresh() { users.load(); areas.load() }
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add user")) { edit(null) })
    override fun state() = users.state

    override fun build() {
        val list = users.value ?: return add(users.placeholder())
        add(group(list.map { u ->
            val r = u.optString("role")
            Row(u.optString("username"), listOf(Roles.label(r), if (r == Roles.SUPER_ADMIN) tr("All POP areas") else u.optJSONArray("areas").strings().joinToString().ifEmpty { tr("No POP areas") }).joinToString("\n"),
                icon = if (Roles.isSuperAdmin(r)) R.drawable.ic_shield else R.drawable.ic_user) { edit(u) }
        }))
    }

    private fun edit(u: JSONObject?) {
        val old = u?.optString("role")
        val self = u?.optString("username").equals(session.username, ignoreCase = true)
        val roles = listOf(Roles.TECHNICIAN, Roles.LEAD_TECHNICIAN, Roles.ADMIN, Roles.VIEWER, Roles.SUPER_ADMIN)
        val id = u?.optLong("id")
        val fields = ArrayList<Field>()
        fields += Field("username", tr("Username"), value = u?.optString("username") ?: "", required = true)
        fields += Field("password", tr("Password"), Kind.PASSWORD, required = u == null, help = if (u == null) tr("At least 6 characters.") else tr("Leave empty to keep the current one."))
        if (!self) {
            fields += Field("role", tr("Role"), Kind.SELECT, old ?: Roles.TECHNICIAN, roles.map { Option(it, Roles.label(it), Roles.hint(it)) }, help = tr("There can be several SA(HAL) users."))
            fields += Field("areas", tr("POP areas"), Kind.MANY, u?.optJSONArray("areas").strings().joinToString("\n"), (areas.value.orEmpty() + u?.optJSONArray("areas").strings()).distinct().map { Option(it) }, visible = { it["role"] != Roles.SUPER_ADMIN })
        }
        app.push(object : FormScreen(app, if (u == null) tr("Add user") else u.optString("username"), fields, save = { v ->
            val body = json("username" to v["username"])
            if (!v["password"].isNullOrEmpty()) body.put("password", v["password"])
            v["role"]?.let { body.put("role", it).put("areas", JSONArray(if (it == Roles.SUPER_ADMIN) emptyList<String>() else v["areas"]!!.split("\n").filter { a -> a.isNotEmpty() })) }
            if (id == null) Api.call(app.session!!, "POST", "/api/users", body) else Api.call(app.session!!, "PATCH", if (self) "/api/users/me" else "/api/users/$id", body)
        }) {
            override fun actions() = if (u == null || self) emptyList() else listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
                ui.menu(v, listOf(
                    Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
                        app.confirm(tr("Delete %s?", u.optString("username")), tr("This user is signed out everywhere and cannot sign in again."), tr("Delete"), danger = true) {
                            app.background({ Api.call(app.session!!, "DELETE", "/api/users/$id") }) { app.back() }
                        }
                    }))
            })
        })
    }
}

class AreasScreen(app: MainActivity) : PageScreen(app, tr("POP areas")) {
    private val areas = Data { api("GET", "/api/areas/manage").optJSONArray("areas").map { it } }

    override fun refresh() = areas.load()
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add POP area")) { edit(null) })
    override fun state() = areas.state

    override fun build() {
        val list = areas.value ?: return add(areas.placeholder())
        if (list.isEmpty()) return add(ui.empty(tr("No POP areas"), tr("POP areas decide which devices and which part of the map a user can see."), R.drawable.ic_map_pin))
        add(group(list.map { a -> Row(a.optString("name"), usage(a) + "\n" + tr("%d areas of the map", a.optInt("mapAreaCount")), icon = R.drawable.ic_map_pin) { edit(a) } }))
        add(ui.text(tr("Which area of the map belongs to which POP area: edit the area on the map, or open POP areas on the web for all at once."), 13f, colors.muted))
    }

    private fun usage(a: JSONObject) = tr("%d OLT · %d routers · %d users", a.optInt("oltCount"), a.optInt("routerCount"), a.optInt("userCount"))

    private fun edit(a: JSONObject?) = app.push(object : FormScreen(app, a?.optString("name") ?: tr("Add POP area"), listOf(Field("name", tr("Name"), value = a?.optString("name") ?: "", required = true)), save = { v ->
        if (a == null) Api.call(app.session!!, "POST", "/api/areas/manage", json("name" to v["name"])) else Api.call(app.session!!, "PATCH", "/api/areas/manage/${a.optLong("id")}", json("name" to v["name"]))
    }) {
        override fun actions() = if (a == null) emptyList() else listOf(Action(R.drawable.ic_trash, tr("Delete")) {
            app.confirm(tr("Delete %s?", a.optString("name")), tr("It is removed from: %s", usage(a)), tr("Delete"), danger = true) {
                app.background({ Api.call(app.session!!, "DELETE", "/api/areas/manage/${a.optLong("id")}") }) { app.back() }
            }
        })
    })
}

class BackupScreen(app: MainActivity) : PageScreen(app, tr("Backup & Restore")) {
    private val backups = Data { api("GET", "/api/backup").optJSONArray("backups").map { it } }
    private var working = ""

    override fun refresh() = backups.load()
    override fun state() = backups.state + working
    override fun actions() = listOf(Action(R.drawable.ic_upload, tr("Upload a backup file")) { upload() })

    private fun kind(k: String) = when (k) {
        "manual" -> tr("Manual")
        "scheduled" -> tr("Scheduled")
        "pre-restore-safety" -> tr("Before a restore")
        "pre-update" -> tr("Before an update")
        "uploaded" -> tr("Uploaded")
        else -> k
    }

    private fun work(label: String, path: String, success: String) {
        working = label
        update()
        app.background({ Api.slow(session, "POST", path) }, onDone = { working = "" }, onEnd = { update() }) { app.toast(success); refresh() }
    }

    override fun build() {
        if (working.isNotEmpty()) return add(busy(working))
        add(ui.button(tr("Create a backup now"), Style.PRIMARY, R.drawable.ic_database) { work(tr("Creating the backup…"), "/api/backup", tr("Backup created")) })
        val list = backups.value ?: return add(backups.placeholder())
        add(ui.note(tr("A backup holds the whole database and the device lists. Keep downloaded files in a safe place."), colors.muted, R.drawable.ic_shield))
        if (list.isEmpty()) return add(ui.empty(tr("No backups yet"), icon = R.drawable.ic_database))
        list.forEach { b ->
            val file = b.optString("filename")
            val menu = ui.iconButton(R.drawable.ic_more, tr("Actions"), colors.muted) { v -> menu(v, b, file) }
            add(ui.surface(ui.row(ui.badge(R.drawable.ic_archive, colors.primary), ui.column(ui.text(Format.time(b.str("createdAt") ?: b.str("mtime")), 15f, bold = true),
                ui.text(kind(b.optString("kind")) + " · " + Format.size(b.optDouble("sizeBytes", 0.0)), 13f, colors.muted), gap = 2), menu, grow = setOf(1), gap = 12), 12), 8)
        }
    }

    private fun menu(anchor: View, b: JSONObject, file: String) = ui.menu(anchor, listOf(
        Item(tr("Download"), R.drawable.ic_download) { app.download("/api/backup/${enc(file)}/download", file, "application/x-tar") },
        Item(tr("Restore…"), R.drawable.ic_rotate) {
            app.confirm(tr("Restore this backup?"), tr("The current database and device lists are replaced with the state of %s. A safety backup of the current state is made first.", Format.time(b.str("createdAt") ?: b.str("mtime"))), tr("Restore"), danger = true) {
                work(tr("Restoring. Do not close the app…"), "/api/backup/${enc(file)}/restore", tr("The backup was restored."))
            }
        },
        Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
            app.confirm(tr("Delete this backup?"), file, tr("Delete"), danger = true) { app.background({ api("DELETE", "/api/backup/${enc(file)}") }) { refresh() } }
        }))

    private fun upload() = app.pickFile { uri ->
        working = tr("Uploading…")
        update()
        app.background({ Api.upload(session, "/api/backup/upload", "application/octet-stream") { app.contentResolver.openInputStream(uri)!! } }, onDone = { working = "" }, onEnd = { update() }) {
            app.toast(tr("The file was checked and added to the list."))
            refresh()
        }
    }
}

/** The version of the server, and its update. The server does the work itself; this page asks for it and looks how far it is. */
class ServerScreen(app: MainActivity) : PageScreen(app, tr("Server update")) {
    private val server = Data { api("GET", "/api/server") }
    private val releases = Data { api("GET", "/api/server/releases" + if (again) "?fresh=1" else "").optJSONArray("releases").map { it } }
    private var again = false
    private var asked: String? = null
    private var waiting = false
    private val busy get() = server.value?.optBoolean("busy") == true

    override fun state() = listOf(server.value?.toString(), server.error, releases.state)
    override fun refresh() { server.load(); if (releases.value == null && releases.error == null) releases.load() }
    override fun actions() = listOf(Action(R.drawable.ic_refresh, tr("Look for new versions")) { again = true; server.load(); releases.load() })
    // The server is off for a moment during the update; this page says so itself.
    override val rebuildsOffline = false

    override fun update() {
        super.update()
        val run = server.value?.optJSONObject("run")
        if (!busy && asked != null && run?.str("tag") == asked) { if (run?.str("state") == "done") { again = true; releases.load() }; asked = null }
        if (!busy || waiting) return
        waiting = true
        view.postDelayed({ waiting = false; if (app.top === this) server.load() }, 3000)
    }

    override fun build() {
        val s = server.value ?: return add(server.placeholder())
        val run = s.optJSONObject("run")
        val on = s.optBoolean("enabled")
        add(ui.surface(ui.row(ui.badge(R.drawable.ic_server, colors.primary, 52), ui.column(ui.text(tr("Version in use"), 13f, colors.muted), ui.text(s.optString("version"), 20f, bold = true), gap = 2), grow = setOf(1), gap = 14)))
        if (busy) {
            add(busy(if (server.error != null) tr("The server is restarting…") else step(run?.str("step"))))
            return add(ui.text(tr("This takes a few minutes. You can leave this page; the update goes on."), 14f, colors.muted))
        }
        when (run?.str("state")) {
            "done" -> add(ui.note(tr("The server was updated to %s.", run.optString("tag")), colors.success, R.drawable.ic_check_circle))
            "failed" -> add(ui.note(tr("The update did not run.") + " " + (run.str("message") ?: ""), colors.danger, R.drawable.ic_alert_circle))
            "rolled_back" -> add(ui.note(tr("The update failed. The old version runs again."), colors.warning, R.drawable.ic_rotate))
            "broken" -> add(ui.note(tr("The update failed and the server needs help.") + " " + (run.str("message") ?: ""), colors.danger, R.drawable.ic_alert_circle))
        }
        s.str("log")?.let { log -> add(ui.button(tr("Last lines of the update"), icon = R.drawable.ic_file_text) { app.push(TextScreen(app, tr("Server update"), log)) }) }
        if (!on) add(ui.note(tr("Updating from here is not turned on. Run this once on the server, as root: %s", "nms web-update on"), colors.warning, R.drawable.ic_lock))
        heading(tr("New versions"))
        val list = releases.value ?: return add(releases.placeholder())
        if (list.isEmpty()) return add(ui.empty(tr("This is the newest version"), icon = R.drawable.ic_check_circle))
        add(group(list.map { r -> Row(r.optString("tag"), listOfNotNull(r.str("publishedAt")?.let(Format::time), r.str("notes")?.lineSequence()?.firstOrNull { it.isNotBlank() }?.take(120)).joinToString(" · "), if (on) tr("Update") else "", colors.primary, icon = R.drawable.ic_download, pill = true, onClick = if (on) ({ ask(r) }) else null) }))
        add(ui.text(tr("A backup is made before every update. If the new version does not start, the server goes back to the old one by itself."), 13f, colors.muted))
    }

    /** The steps as installer/bin/nms names them. */
    private fun step(name: String?) = when {
        name == null -> tr("Waiting for the server…")
        name.startsWith("Looking") -> tr("Looking for the version…")
        name.startsWith("Downloading") -> tr("Downloading…")
        name.contains("backup") -> tr("Making a backup…")
        name.startsWith("Keeping") -> tr("Keeping a copy of the version in use…")
        name.startsWith("Updating the database") -> tr("Updating the database…")
        name.contains("did not work") -> tr("The new version did not work. Going back to the old one…")
        name.startsWith("Installing") -> tr("Installing…")
        name.startsWith("Starting") -> tr("Starting the new version…")
        else -> "$name…"
    }

    private fun ask(r: JSONObject) {
        val tag = r.optString("tag")
        app.confirm(tr("Update the server to %s?", tag), tr("The server is off for about a minute. Nobody can use NMS then, and no alerts are sent."), tr("Update now")) {
            app.background({ api("POST", "/api/server/update", json("tag" to tag)) }, onEnd = { server.load() }) { asked = tag }
        }
    }
}

/** Plain text, for logs. */
class TextScreen(app: MainActivity, title: String, private val text: String) : PageScreen(app, title) {
    override fun state() = text
    override fun build() = add(ui.surface(ui.mono(text), 14))
}
