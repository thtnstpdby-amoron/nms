package id.nms.mobile

import android.graphics.Color
import android.text.InputType
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.LinearLayout
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.cos
import kotlin.math.hypot

// Cables and their cores, where an ODP gets its signal from, and the way of a
// new cable. A way is chosen from what the server suggests; moving it from pole
// to pole is done on the web.

/** The colours of the cores, in the order of the numbers 1 to 12. */
val CORE_COLORS = linkedMapOf("blue" to "#2563EB", "orange" to "#F97316", "green" to "#16A34A", "brown" to "#8B5A2B", "grey" to "#9CA3AF", "white" to "#FFFFFF",
    "red" to "#DC2626", "black" to "#111827", "yellow" to "#FACC15", "violet" to "#7C3AED", "pink" to "#F472B6", "aqua" to "#22D3EE")
fun colorName(c: String) = when (c) {
    "blue" -> tr("Blue"); "orange" -> tr("Orange"); "green" -> tr("Green"); "brown" -> tr("Brown"); "grey" -> tr("Grey"); "white" -> tr("White")
    "red" -> tr("Red"); "black" -> tr("Black"); "yellow" -> tr("Yellow"); "violet" -> tr("Violet"); "pink" -> tr("Pink"); "aqua" -> tr("Aqua"); else -> c
}
fun tubeOf(number: Int) = (number - 1) / 12 + 1
fun coreLabel(k: JSONObject) = tr("Core %d", k.optInt("number")) + " · " + colorName(k.optString("color")) + (k.str("tube")?.let { " · " + tr("Tube %s", it) } ?: "")
fun length(m: Double) = if (m >= 1000) Format.number(Math.round(m / 10) / 100.0, "km") else Format.number(Math.round(m).toDouble(), "m")

/** "ODP 12", but not "ODP ODP-12". */
private fun boxLabel(kind: String, name: String) = if (kind !in listOf("odp", "odc", "otb") || Regex("^(odp|odc|otb|odpd)\\b", RegexOption.IGNORE_CASE).containsMatchIn(name)) name else "${kind.uppercase()} $name"

/** Where a core starts or ends, in words. */
private fun coreEnd(e: JSONObject?): String {
    if (e == null) return "–"
    e.optJSONObject("core")?.let { k -> return tr("core %d (%s) of %s", k.optInt("number"), colorName(k.optString("color")).lowercase(), k.optString("cable")) + (e.str("name")?.let { " · $it" } ?: "") }
    return boxLabel(e.optString("kind"), e.str("name") ?: "?") + (e.str("port")?.let { " · " + tr("Port %s", it) } ?: "")
}

private fun Ui.coreDot(color: String, size: Int = 18) = dot(0, size).apply { background = round(Color.parseColor(CORE_COLORS[color] ?: "#999999"), size, colors.muted) }

/** One cable: what it is, and every core with its colour and both ends. */
class CableScreen(app: MainActivity, private val id: Long, name: String) : PageScreen(app, name) {
    private val data = Data { api("GET", "/api/ftth/cables/$id") }
    override val subtitle get() = tr("Cable")
    override fun refresh() = data.load()
    override fun state() = listOf(data.value?.toString(), data.error)
    private val cable get() = data.value?.getJSONObject("cable")
    private fun end(side: String) = cable?.str("${side}Kind")?.let { "$it:${cable!!.optLong("${side}Id")}" }
    /** Only who may change cables gets the boxes around it. */
    private val canEdit get() = data.value?.has("boxes") == true

    private var barFor: Any? = null
    override fun update() { super.update(); if (barFor !== data.value && app.top === this) { barFor = data.value; app.showBar() } }

    override fun actions() = listOf(if (!canEdit) refreshAction() else Action(R.drawable.ic_more, tr("Actions")) { v ->
        ui.menu(v, listOfNotNull(
            Item(tr("Edit"), R.drawable.ic_edit) { edit() },
            Item(tr("Choose another way"), R.drawable.ic_topology) { way() }.takeIf { end("from") != null && end("to") != null },
            Item(tr("Delete"), R.drawable.ic_trash, danger = true) {
                app.confirm(tr("Delete %s?", cable!!.optString("name")), tr("Its cores and their connections are deleted too. The boxes stay."), tr("Delete"), danger = true) { app.background({ api("DELETE", "/api/ftth/cables/$id") }) { app.toast(tr("Deleted")); app.back() } }
            }))
    })

    override fun build() {
        val d = data.value ?: return add(data.placeholder())
        if (data.error != null) add(ui.note(tr("This may be old: %s", data.error), colors.warning))
        val c = d.getJSONObject("cable")
        val cores = d.optJSONArray("cores").map { it }
        add(values(tr("Name") to c.str("name"), tr("Type") to c.str("cableType"), tr("Cores") to c.str("coreCount"), tr("Free") to if (cores.isEmpty()) null else "${cores.count { it.optBoolean("free") }}", tr("Length") to c.num("lengthM")?.let(::length), tr("Notes") to c.str("notes")))
        heading(tr("Cores"))
        if (cores.isEmpty()) return add(ui.text(tr("The number of cores is not known yet."), 14f, colors.muted))
        var tube: String? = null
        for (k in cores) {
            if (k.str("tube") != tube) { tube = k.str("tube"); tube?.let { add(ui.text(tr("Tube %s", it), 14f, colors.muted, bold = true)) } }
            val free = k.optBoolean("free")
            val row = ui.row(ui.coreDot(k.optString("color")), ui.column(ui.text(tr("Core %d", k.optInt("number")) + " · " + colorName(k.optString("color")), 15f, bold = true),
                ui.text(coreEnd(k.optJSONObject("from")) + "  →  " + coreEnd(k.optJSONObject("to")) + (k.str("notes")?.let { "\n$it" } ?: ""), 13f, colors.muted), gap = 2), ui.pill(if (free) tr("Free") else tr("In use"), if (free) colors.success else colors.primary), grow = setOf(1), gap = 12)
            add(ui.surface(row, 12).apply { if (canEdit) { isClickable = true; setOnClickListener { editCore(k) } } }, 8)
        }
    }

    private fun edit() {
        val c = cable ?: return
        app.push(FormScreen(app, tr("Edit %s", c.optString("name")), listOf(Field("name", tr("Name"), value = c.str("name") ?: "", required = true, max = 128), Field("cableType", tr("Type"), value = c.str("cableType") ?: "", max = 64, hint = "ADSS"),
            Field("coreCount", tr("Number of cores"), Kind.NUMBER, c.str("coreCount") ?: ""), Field("notes", tr("Notes"), Kind.LINES, c.str("notes") ?: "", max = 2000))) { v ->
            val body = JSONObject()
            for ((k, value) in v) if (value != (c.str(k) ?: "")) body.put(k, if (value.isEmpty()) JSONObject.NULL else if (k == "coreCount") value.toLongOrNull() ?: value else value)
            if (body.length() > 0) api("PATCH", "/api/ftth/cables/$id", body) else null
        })
    }

    private fun editCore(k: JSONObject) = app.push(FormScreen(app, coreLabel(k), listOf(Field("number", tr("Number"), Kind.NUMBER, k.optString("number"), required = true),
        Field("color", tr("Colour"), Kind.SELECT, k.optString("color"), CORE_COLORS.keys.map { Option(it, colorName(it)) }), Field("tube", tr("Tube"), Kind.NUMBER, k.str("tube") ?: ""), Field("notes", tr("Notes"), Kind.LINES, k.str("notes") ?: "", max = 500)),
        intro = tr("From: %s", coreEnd(k.optJSONObject("from"))) + "\n" + tr("To: %s", coreEnd(k.optJSONObject("to"))) + "\n" + tr("Where it starts and ends is changed on the web.")) { v ->
        val body = JSONObject()
        for ((key, value) in v) if (value != (k.str(key) ?: "")) body.put(key, if (value.isEmpty()) JSONObject.NULL else if (key == "number" || key == "tube") value.toLongOrNull() ?: value else value)
        if (body.length() > 0) api("PATCH", "/api/ftth/cores/${k.optLong("id")}", body) else null
    })

    private fun way() = app.push(RouteScreen(app, cable!!.optString("name"), { api("POST", "/api/ftth/routes", json("from" to end("from"), "to" to end("to"))).also { it.put("current", cable!!.optJSONArray("path")) } }, { api("PUT", "/api/ftth/cables/$id/path", json("path" to it)) }))
}

// ---- the way of a cable

/** Shows the ways the server suggests, on the map with the poles; the user confirms one. */
class RouteScreen(app: MainActivity, private val what: String, private val ask: () -> JSONObject, private val save: (JSONArray) -> Any?, private val done: () -> Unit = {}) : MapPage(app, tr("Way of the cable")) {
    private class Way(val label: String, val path: JSONArray) {
        val points = (0 until path.length()).map { i -> path.getJSONArray(i).let { it.getDouble(0) to it.getDouble(1) } }
        val length = points.zipWithNext { a, b -> metres(a, b) }.sum()
        val poles = (0 until path.length()).count { path.getJSONArray(it).length() > 2 }
    }
    private val data = Data { ask() }
    private val chips by lazy { FrameLayout(app) }
    private val panel by lazy { FrameLayout(app) }
    private var ways: List<Way> = emptyList()
    private var chosen = 0
    private var saving = false
    private var drawnFor: Any? = null

    override val subtitle get() = what
    override fun refresh() { super.refresh(); if (data.value == null) data.load() }

    override fun create(): View {
        val box = frame()
        box.addView(chips, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(8) })
        return ui.column().apply {
            addView(box, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(panel, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { setMargins(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(12)) })
        }
    }

    private fun paths(key: String) = data.value?.optJSONArray(key).let { all -> (0 until (all?.length() ?: 0)).map { all!!.getJSONArray(it) } }

    /** Pieces that are long and have no pole and no other cable beside them. */
    private fun gaps(w: Way): List<Boolean> {
        val span = data.value!!.optDouble("span", 120.0)
        val others = paths("cables").map { Way("", it).points }
        fun beside(p: Pair<Double, Double>) = others.any { c -> c.zipWithNext().any { (a, b) -> awayFrom(p, a, b) <= 8 } }
        return w.points.zipWithNext { a, b -> metres(a, b) > span && !listOf(a, (a.first + b.first) / 2 to (a.second + b.second) / 2, b).all(::beside) }
    }

    override fun update() {
        view
        val now = listOf(config.state, data.state, chosen, saving, map.basemap?.id)
        if (now == drawnFor) return
        drawnFor = now
        showBasemap()
        chips.removeAllViews()
        chips.addView(ui.chips(listOfNotNull(basemapChip { update() })).apply { setPadding(ui.dp(12), 0, ui.dp(12), 0) })
        panel.removeAllViews()
        val d = data.value ?: return panel.addView(ui.surface(data.placeholder() ?: busy(), 14))
        if (ways.isEmpty()) {
            val suggested = d.optJSONArray("routes").map { it.getJSONArray("path") }
            val current = d.optJSONArray("current")
            ways = (listOfNotNull(current?.let { tr("Now") to it }) + suggested.filter { it.toString() != current?.toString() }.mapIndexed { i, p -> tr("Way %d", i + 1) to p }).map { (l, p) -> Way(l, p) }
            if (ways.isEmpty()) return panel.addView(ui.text(tr("Nothing found"), 14f, colors.muted))
            map.post { map.fit(ways.flatMap { it.points }) }
        }
        val w = ways[chosen]
        val open = gaps(w)
        map.dots = d.optJSONArray("poles").map { it.getJSONArray("at") }.map { it.getDouble(0) to it.getDouble(1) }
        map.paths = ways.filter { it !== w }.map { MapPath("", it.points, 3f, 0xFF94A3B8.toInt()) } + w.points.zipWithNext().mapIndexed { i, (a, b) -> MapPath("", listOf(a, b), 4f, if (open[i]) 0xFFDC2626.toInt() else 0xFFEA580C.toInt()) }
        map.markers = listOf("from", "to").mapNotNull { side -> d.optJSONObject(side)?.let { e -> e.getJSONArray("at").let { Marker(side, it.getDouble(0), it.getDouble(1), Asset.entries.find { a -> a.kind == e.optString("kind") }?.icon ?: R.drawable.ic_map_pin, colors.primary, e.optString("name")) } } }
        val missing = open.count { it }
        panel.addView(ui.surface(ui.column(*listOfNotNull(
            ui.text(if (ways.size > 1) tr("Choose the way the cable goes.") else tr("Is this the way the cable goes?"), 15f, bold = true),
            if (ways.size > 1) ui.chips(ways.mapIndexed { i, x -> ui.chip(x.label + " · " + length(x.length), i == chosen) { if (!saving) { chosen = i; update() } } }) else null,
            ui.text(length(w.length) + " · " + tr("%d poles", w.poles), 14f, colors.muted),
            if (missing > 0) ui.note(tr("The red part has no pole on the map: %d places. Add the poles there, or keep the straight line.", missing), colors.warning, R.drawable.ic_alert) else null,
            ui.text(tr("To move the cable to another pole, open it on the web."), 13f, colors.muted),
            ui.row(ui.button(tr("Cancel")) { app.back() }, ui.button(if (saving) tr("Please wait…") else tr("Use this way"), Style.PRIMARY, R.drawable.ic_check) { store(w) }.also { ui.enable(it, !saving) }, grow = setOf(0, 1), gap = 10)).toTypedArray(), gap = 10), 14))
    }

    private fun store(w: Way) {
        if (saving) return
        saving = true
        update()
        app.background({ save(w.path) }, onDone = { saving = false }, onEnd = { update() }) { app.toast(tr("Saved")); app.back(); done() }
    }
}

/** How far `p` is from the piece a–b, in metres; exact enough for a few kilometres. */
internal fun awayFrom(p: Pair<Double, Double>, a: Pair<Double, Double>, b: Pair<Double, Double>): Double {
    val k = 111_320.0
    val kx = k * cos(Math.toRadians(p.first))
    val ax = (a.second - p.second) * kx; val ay = (a.first - p.first) * k
    val dx = (b.second - a.second) * kx; val dy = (b.first - a.first) * k
    val l = dx * dx + dy * dy
    val t = if (l == 0.0) 0.0 else (-(ax * dx + ay * dy) / l).coerceIn(0.0, 1.0)
    return hypot(ax + t * dx, ay + t * dy)
}

/** The drop core can be drawn: the client is on an ODP and both have a place. */
fun canRoute(c: JSONObject) = c.optJSONObject("can")?.optBoolean("route") == true && c.str("odpId") != null && c.place() != null && c.optJSONObject("way")?.num("odpLatitude") != null

/** Choose the way of the drop core of a client. */
fun dropScreen(app: MainActivity, id: Long, name: String, done: () -> Unit = {}) = RouteScreen(app, tr("Drop core of %s", name),
    { Api.call(app.session!!, "GET", "/api/customers/$id/drop") }, { Api.call(app.session!!, "PUT", "/api/customers/$id/drop", json("path" to it)) }, done)

// ---- where an ODP gets its signal from

/** The ODC (or ODP) before it, its port, and the cable with the colour of the core. */
class FeedScreen(app: MainActivity, private val odp: JSONObject, private val done: () -> Unit = {}) : PageScreen(app, tr("Gets its signal from")) {
    private class Start(val network: Network, val feed: JSONObject)
    private val id = odp.optLong("id")
    private val start = Data { Start(Network.load(session), api("GET", "/api/ftth/odps/$id/feed").getJSONObject("feed")) }
    private var options: JSONObject? = null
    private var problem: String? = null
    private var source: Pair<Asset, Long>? = null
    private var port: Int? = null
    /** "" = not known, "drop", "new", or the id of a cable. */
    private var pick = ""
    private var coreId: Long? = null
    private var tube = 1
    private var number = 1
    private var count = 12
    private var name = ""
    private var ready = false
    private var saving = false
    private var asked = 0
    private val colours by lazy { FrameLayout(app) }

    override val subtitle get() = odpLabel(odp.optString("name"))
    override val rebuildsOffline = false
    override fun refresh() { if (start.value == null) start.load() }
    override fun state() = listOf(start.state, options?.toString(), problem, source, port, pick, saving)

    private fun key(s: Pair<Asset, Long>) = "${s.first.kind}:${s.second}"
    private val own get() = start.value?.feed?.optJSONObject("core")
    private fun before(): Pair<Asset, Long>? = start.value!!.feed.let { f -> f.num("odcId")?.let { Asset.ODC to it.toLong() } ?: f.num("parentOdpId")?.let { Asset.ODP to it.toLong() } }

    override fun update() {
        val s = start.value
        if (s != null && !ready) {
            ready = true
            source = before()
            port = s.feed.num("port")?.toInt()
            own?.let { pick = it.optString("cableId"); coreId = it.optLong("id"); tube = tubeIn(it) }
            load()
        }
        super.update()
    }
    private fun tubeIn(k: JSONObject) = k.num("tube")?.toInt() ?: tubeOf(k.optInt("number"))

    private fun load() {
        options = null
        problem = null
        val s = source ?: return
        val my = ++asked
        val at = odp.place()?.let { "&lat=${it.first}&lng=${it.second}" } ?: ""
        app.background({ api("GET", "/api/ftth/feed-options?source=${key(s)}&odp=$id$at") }, onError = { if (my == asked) problem = it.message; it.status != 401 }, onEnd = { update() }) { if (my == asked) { options = it; keepWhatExists() } }
    }

    private fun cables(): List<JSONObject> {
        val near = options?.optJSONArray("cables").map { it }
        val k = own ?: return near
        // The cable of now stays in the list, also when it is not near.
        return if (near.any { it.optString("id") == k.optString("cableId") }) near else listOf(json("id" to k.optLong("cableId"), "name" to k.optString("cable"), "coreCount" to k.num("coreCount")?.toInt(), "cores" to JSONArray().put(k))) + near
    }
    private fun usable(k: JSONObject) = k.optBoolean("free") || k.optLong("id") == own?.optLong("id", -1)
    private fun ports(): List<Int> {
        val p = options?.optJSONObject("ports") ?: return emptyList()
        val taken = p.optJSONArray("taken").map { it }.filter { it.num("odpId")?.toLong() != id }.map { it.optInt("port") }.toSet()
        return (1..(p.num("size")?.toInt() ?: 64)).filter { it !in taken }
    }
    private fun keepWhatExists() {
        if (port != null && port !in ports()) port = null
        if (pick.toLongOrNull() != null && cables().none { it.optString("id") == pick }) { pick = ""; coreId = null }
    }

    private fun from(s: Pair<Asset, Long>?) { if (s == source) return; source = s; port = null; if (s == null) { pick = ""; coreId = null }; load(); update() }
    private fun take(what: String) {
        pick = what
        val c = cables().find { it.optString("id") == what }
        val cores = c?.optJSONArray("cores").map { it }
        val k = own?.takeIf { it.optString("cableId") == what } ?: cores.singleOrNull()?.takeIf { c?.optInt("coreCount") == 1 }
        coreId = k?.optLong("id")
        tube = (k ?: cores.firstOrNull(::usable))?.let(::tubeIn) ?: 1
        update()
    }

    override fun build() {
        val s = start.value ?: return add(start.placeholder())
        val n = s.network
        fun label(x: Pair<Asset, Long>) = n.find(x.first, x.second)?.let { boxLabel(x.first.kind, n.name(x.first, it)) } ?: "?"
        val place = source?.let { n.find(it.first, it.second)?.place() }
        val both = place != null && odp.place() != null
        add(ui.card(ui.text(tr("ODC or ODP"), 13f, colors.muted), ui.select(source?.let(::label) ?: tr("Not written down")) { v ->
            ui.menu(v, listOf(Item(tr("Not written down"), selected = source == null) { from(null) }) + listOf(Asset.ODC, Asset.ODP).flatMap { a ->
                n.all(a).filter { a != Asset.ODP || it.optLong("id") != id }.sortedWith(compareBy(NATURAL) { n.name(a, it) }).map { o -> (a to o.optLong("id")).let { x -> Item(label(x), a.icon, sub = listOfNotNull(if (a == Asset.ODP) tr("Behind another ODP") else o.str("code"), n.area(a, o)).joinToString(" · "), selected = x == source) { from(x) } } }
            })
        }, ui.text(tr("Choose an ODP only when the fibre goes through its splitter. When a cable just passes that ODP, choose the ODC and the cable."), 13f, colors.muted), gap = 8))
        if (source == null) return add(saveButton())
        problem?.let { add(ui.note(it, colors.danger, R.drawable.ic_alert_circle)); return add(ui.button(tr("Try again"), icon = R.drawable.ic_refresh) { load(); update() }) }
        val o = options ?: return add(busy())
        val size = o.optJSONObject("ports")?.num("size")?.toInt()
        add(ui.card(ui.text(tr("Splitter port"), 13f, colors.muted), ui.select(port?.let { tr("Port %s", it) } ?: tr("Not known")) { v ->
            ui.menu(v, listOf(Item(tr("Not known"), selected = port == null) { port = null; update() }) + ports().map { p -> Item(tr("Port %s", p), selected = p == port) { port = p; update() } })
        }, ui.text(if (size == null) tr("The number of ports of this box is not known.") else tr("%d of %d free", ports().size, size), 13f, colors.muted), gap = 8))

        heading(tr("Cable"))
        fun row(key: String, title: String, sub: String, on: Boolean = true) = Row(title, sub, choose = true, checked = pick == key, icon = if (key == "") 0 else if (key == "drop" || key == "new") R.drawable.ic_plus else R.drawable.ic_topology, tone = if (on) null else colors.muted) { if (on) take(key) else app.toast(sub) }
        val list = cables()
        val fresh = if (both) tr("You choose its way after saving.") else tr("Set the place of both boxes first.")
        add(group(listOf(row("", tr("Not written down"), tr("You can add it later."))) + list.map { c ->
            val cores = c.optJSONArray("cores").map { it }
            val free = cores.count(::usable)
            row(c.optString("id"), c.optString("name"), listOfNotNull(c.num("coreCount")?.toInt()?.let { tr("%d cores", it) + ", " + tr("%s free", free) } ?: tr("number of cores not known"), c.num("distanceM")?.let { tr("%s from this ODP", length(it)) }, if (c.optBoolean("reaches")) tr("passes the source too") else null).joinToString(" · "), free > 0)
        } + row("drop", tr("New drop core (one core)"), fresh, both) + row("new", tr("New cable with several cores"), fresh, both)))
        if (list.isEmpty()) add(ui.text(if (o.optBoolean("hasLocation")) tr("No cable passes within 30 m.") else tr("Set the place of the ODP to see the cables that pass it."), 13f, colors.muted), 8)

        val chosen = list.find { it.optString("id") == pick }
        if (pick == "new") add(ui.card(ui.text(tr("Number of cores"), 13f, colors.muted), ui.input("12", InputType.TYPE_CLASS_NUMBER).apply { setText("$count"); onText { count = it.toIntOrNull() ?: 0; tube = 1; number = 1; drawColours(null) } },
            ui.text(tr("Name (optional)"), 13f, colors.muted), ui.input("", InputType.TYPE_CLASS_TEXT).apply { setText(name); onText { name = it } }, gap = 8))
        if (pick == "new" || (chosen != null && chosen.optInt("coreCount") > 1)) {
            heading(tr("Colour of the core this ODP uses"))
            (colours.parent as? android.view.ViewGroup)?.removeView(colours)
            add(colours)
            drawColours(chosen)
        }
        add(saveButton(), 18)
    }

    private fun drawColours(cable: JSONObject?) {
        colours.removeAllViews()
        val cores = cable?.optJSONArray("cores").map { it }.ifEmpty { if (cable != null) emptyList() else (1..count.coerceIn(0, 1000)).map { json("id" to it, "number" to it, "color" to CORE_COLORS.keys.elementAt((it - 1) % 12), "free" to true) } }
        val now = if (cable == null) number.toLong() else coreId
        val tubes = cores.groupBy(::tubeIn).toSortedMap()
        val shown = tubes[tube] ?: cores.take(12)
        val parts = ArrayList<View>()
        if (tubes.size > 1) parts += ui.chips(tubes.keys.map { t -> ui.chip(tr("Tube %s", t), t == tube) { tube = t; drawColours(cable) } })
        parts += ui.grid(shown.map { k ->
            val ok = usable(k); val on = k.optLong("id") == now
            ui.surface(ui.row(ui.coreDot(k.optString("color"), 20), ui.column(ui.text(colorName(k.optString("color")), 14f, if (ok) colors.text else colors.muted, bold = on), ui.text(if (ok) "${k.optInt("number")}" else "${k.optInt("number")} · " + tr("In use"), 12f, colors.muted)), grow = setOf(1), gap = 8), 10).apply {
                if (on) background = ui.round(colors.tint(colors.primary), 18, colors.primary)
                if (!ok) alpha = .5f
                isSelected = on
                contentDescription = coreLabel(k)
                setOnClickListener { if (!ok) app.toast(coreEnd(k.optJSONObject("to"))) else { if (cable == null) number = k.optInt("number") else coreId = k.optLong("id"); drawColours(cable) } }
            }
        }, 3, 8)
        colours.addView(ui.column(*parts.toTypedArray(), gap = 10))
    }

    private fun saveButton() = ui.button(if (saving) tr("Please wait…") else tr("Save"), Style.PRIMARY, R.drawable.ic_check) { store() }.also { ui.enable(it, !saving) }

    private fun store() {
        if (saving) return
        val s = source
        val fresh = pick == "drop" || pick == "new"
        if (pick.toLongOrNull() != null && coreId == null) return app.toast(tr("Choose the colour of the core."))
        if (pick == "new" && count !in 2..1000) return app.toast(tr("A cable has 2 to 1000 cores."))
        val moved = s != before()
        val body = json("source" to s?.let(::key), "port" to port.takeIf { s != null })
        // With a new cable the old core stays until the new one is drawn.
        if (!fresh || moved || s == null) body.put("coreId", if (s == null || fresh || coreId == null) JSONObject.NULL else coreId)
        saving = true
        update()
        app.background({ api("PUT", "/api/ftth/odps/$id/feed", body) }, onDone = { saving = false }, onEnd = { update() }) { r ->
            val old = r.optJSONObject("leftover") ?: own?.takeIf { fresh && it.optInt("coreCount") == 1 }?.let { json("id" to it.optLong("cableId"), "name" to it.optString("cable")) }
            if (!fresh || s == null) { app.toast(tr("Saved")); app.back(); done(); return@background if (old != null) offerDelete(old) else Unit }
            val cable = json("from" to key(s), "to" to "odp:$id", "coreCount" to if (pick == "drop") 1 else count)
            if (pick == "new") { cable.put("coreNumber", number); if (name.isNotBlank()) cable.put("name", name.trim()) }
            app.replace(RouteScreen(app, subtitle, { Api.call(app.session!!, "POST", "/api/ftth/routes", json("from" to key(s), "to" to "odp:$id")) }, { Api.call(app.session!!, "POST", "/api/ftth/cables", cable.put("path", it)) }) { done(); old?.let(::offerDelete) })
        }
    }

    private fun offerDelete(c: JSONObject) = app.confirm(tr("Delete the old drop core too?"), tr("%s is not used any more.", c.optString("name")), tr("Delete"), danger = true) { app.background({ Api.call(app.session!!, "DELETE", "/api/ftth/cables/${c.optLong("id")}") }) { app.toast(tr("Deleted")); app.top?.refresh() } }
}

// ---- pictures of the house

/** At the top of a client, so that the team finds the house. Not more than three. */
class HousePhotos(private val app: MainActivity, private val clientId: Long, private val changed: () -> Unit, private val reload: () -> Unit) {
    private var sending = 0
    // Negative: the pictures of jobs use the number of the job.
    private val file get() = PhotoProvider.file(app, -clientId)
    private val pending get() = file.length() > 0
    fun state() = listOf(sending, file.length())

    /** c: the client, with `photos` and `can`. Null when there is nothing to show. */
    fun view(page: Screen, c: JSONObject): View? {
        val ui = app.ui
        val list = c.optJSONArray("photos").map { it }
        val can = c.optJSONObject("can")?.optBoolean("photos") == true
        if (list.isEmpty() && !can) return null
        val me = app.session!!
        val parts = ArrayList<View>()
        parts += ui.text(tr("House"), 16f, bold = true)
        if (list.isEmpty()) parts += ui.text(tr("No picture of the house yet. Up to 3 pictures help the team to find it."), 14f, ui.colors.muted)
        else parts += ui.grid(list.map { p ->
            val path = "/api/customers/$clientId/photos/${p.optLong("id")}"
            page.photoView(path, p, if (can && (Roles.canEditClients(me.role) || p.optString("uploader") == me.username)) ({ app.background({ Api.call(me, "DELETE", path) }, onEnd = reload) {} }) else null)
        }, 3, 8)
        if (can && sending > 0) parts += ui.text(tr("Sending…"), 14f, ui.colors.muted)
        else if (can && pending) {
            parts += ui.note(tr("A photo was not sent yet."), ui.colors.warning, R.drawable.ic_camera)
            parts += ui.row(ui.button(tr("Delete")) { file.delete(); changed() }, ui.button(tr("Send it"), Style.PRIMARY, R.drawable.ic_upload) { sendTaken() }, grow = setOf(0, 1), gap = 10)
        } else if (can && list.size < 3) parts += ui.row(ui.button(tr("Camera"), icon = R.drawable.ic_camera) { app.takePhoto(-clientId) { if (pending) sendTaken() } },
            ui.button(tr("Gallery"), icon = R.drawable.ic_image) { app.pickFile("image/*") { uri -> send({ app.contentResolver.openInputStream(uri)!!.use { it.readBytes() } }) {} } }, grow = setOf(0, 1), gap = 10)
        return ui.card(*parts.toTypedArray())
    }

    private fun sendTaken() { val f = file; send({ f.readBytes() }) { f.delete() } }
    private fun send(read: () -> ByteArray, sent: () -> Unit) {
        sending++
        changed()
        app.background({ val small = JobScreen.smaller(read()); Api.upload(app.session!!, "/api/customers/$clientId/photos", "image/jpeg") { small.inputStream() } }, onDone = { sending-- }, onEnd = { changed(); reload() }) { sent() }
    }
}
