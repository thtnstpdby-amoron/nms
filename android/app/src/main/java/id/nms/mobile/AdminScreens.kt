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
            Row(u.optString("username"), listOf(Roles.label(r), if (r == Roles.SUPER_ADMIN) tr("All areas") else u.optJSONArray("areas").strings().joinToString().ifEmpty { tr("No areas") }).joinToString("\n"),
                icon = if (Roles.isAdmin(r)) R.drawable.ic_shield else R.drawable.ic_user) { edit(u) }
        }))
    }

    private fun edit(u: JSONObject?) {
        val old = u?.optString("role")
        val superAdmin = role == Roles.SUPER_ADMIN
        val self = u?.optString("username").equals(session.username, ignoreCase = true)
        val roles = listOfNotNull(Roles.ADMIN.takeIf { superAdmin || old == it }, Roles.LEAD_TECHNICIAN, Roles.TECHNICIAN, Roles.BILLING, Roles.VIEWER)
        val id = u?.optLong("id")
        val fields = ArrayList<Field>()
        fields += Field("username", tr("Username"), value = u?.optString("username") ?: "", required = true)
        fields += Field("password", tr("Password"), Kind.PASSWORD, required = u == null, help = if (u == null) tr("At least 6 characters.") else tr("Leave empty to keep the current one."))
        if (old != Roles.SUPER_ADMIN && !self) {
            fields += Field("role", tr("Role"), Kind.SELECT, old ?: Roles.TECHNICIAN, roles.map { Option(it, Roles.label(it)) })
            fields += Field("areas", tr("Areas"), Kind.MANY, u?.optJSONArray("areas").strings().joinToString("\n"), (areas.value.orEmpty() + u?.optJSONArray("areas").strings()).distinct().map { Option(it) })
        }
        app.push(object : FormScreen(app, if (u == null) tr("Add user") else u.optString("username"), fields, save = { v ->
            val body = json("username" to v["username"])
            if (!v["password"].isNullOrEmpty()) body.put("password", v["password"])
            v["role"]?.let { body.put("role", it).put("areas", JSONArray(v["areas"]!!.split("\n").filter { a -> a.isNotEmpty() })) }
            if (id == null) Api.call(app.session!!, "POST", "/api/users", body) else Api.call(app.session!!, "PATCH", if (self) "/api/users/me" else "/api/users/$id", body)
        }) {
            override fun actions() = if (u == null || self || old == Roles.SUPER_ADMIN) emptyList() else listOf(Action(R.drawable.ic_more, tr("Actions")) { v ->
                ui.menu(v, listOfNotNull(
                    Item(tr("Make super admin"), R.drawable.ic_shield) {
                        app.confirm(tr("Hand over the super admin seat?"), tr("%s becomes the only super admin and you become a normal administrator.", u.optString("username")), tr("Hand over"), danger = true) {
                            app.background({ Api.call(app.session!!, "POST", "/api/users/$id/promote-super-admin") }) { app.toast(tr("Saved")); app.signOut() }
                        }
                    }.takeIf { superAdmin && old == Roles.ADMIN },
                    Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
                        app.confirm(tr("Delete %s?", u.optString("username")), tr("This user is signed out everywhere and cannot sign in again."), tr("Delete"), danger = true) {
                            app.background({ Api.call(app.session!!, "DELETE", "/api/users/$id") }) { app.back() }
                        }
                    }))
            })
        })
    }
}

class AreasScreen(app: MainActivity) : PageScreen(app, tr("Areas")) {
    private val areas = Data { api("GET", "/api/areas/manage").optJSONArray("areas").map { it } }

    override fun refresh() = areas.load()
    override fun actions() = listOf(Action(R.drawable.ic_plus, tr("Add area")) { edit(null) })
    override fun state() = areas.state

    override fun build() {
        val list = areas.value ?: return add(areas.placeholder())
        if (list.isEmpty()) return add(ui.empty(tr("No areas"), tr("Areas decide which devices a user can see."), R.drawable.ic_map_pin))
        add(group(list.map { a -> Row(a.optString("name"), usage(a), icon = R.drawable.ic_map_pin) { edit(a) } }))
    }

    private fun usage(a: JSONObject) = tr("%d OLT · %d routers · %d users", a.optInt("oltCount"), a.optInt("routerCount"), a.optInt("userCount"))

    private fun edit(a: JSONObject?) = app.push(object : FormScreen(app, a?.optString("name") ?: tr("Add area"), listOf(Field("name", tr("Name"), value = a?.optString("name") ?: "", required = true)), save = { v ->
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
