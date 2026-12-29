package id.nms.mobile

import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.ProgressBar
import android.widget.ScrollView

/** A button in the bar at the top. */
class Action(val icon: Int, val label: String, val onClick: (View) -> Unit)

/** One page of the app. `update` runs when live data changes, only while shown. */
abstract class Screen(val app: MainActivity, val title: String) {
    protected val ui get() = app.ui
    protected val colors get() = app.ui.colors
    protected val session get() = app.session!!
    protected val live get() = app.live!!
    protected val role get() = session.role
    protected val superAdmin get() = Roles.isSuperAdmin(session.role)
    val view: View by lazy { create() }

    open val subtitle: String get() = ""
    open fun actions(): List<Action> = emptyList()
    protected abstract fun create(): View
    abstract fun update()
    /** Shown (again), or the connection came back: ask the server for fresh data. */
    open fun refresh() {}
    /** Read again every 30 seconds while shown. */
    open val poll: Boolean get() = false
    /** Not visible any more. */
    open fun hidden() {}
    /** The phone shows another app, or this one again. */
    open fun paused() {}
    open fun resumed() {}

    protected fun refreshAction() = Action(R.drawable.ic_refresh, tr("Refresh")) { refresh() }

    protected fun api(method: String, path: String, body: org.json.JSONObject? = null) = Api.call(session, method, path, body)

    /** Data of this page, loaded off the main thread, with its loading and error state. */
    inner class Data<T>(private val work: () -> T) {
        var value: T? = null; private set
        var error: String? = null; private set
        private var loading = false
        val state get() = listOf(value, error, loading && value == null)

        fun load() {
            if (loading) return
            loading = true
            update()
            app.background(work, onError = { error = it.message; it.status != 401 }, onDone = { loading = false }, onEnd = { update() }) { value = it; error = null }
        }

        /** What to show in place of the data; null when there is data. */
        fun placeholder(): View? = when {
            error != null && value == null -> ui.column(ui.empty(tr("Could not load"), error!!, R.drawable.ic_alert_circle),
                ui.button(tr("Try again"), icon = R.drawable.ic_refresh) { error = null; load() })
            value == null -> busy()
            else -> null
        }
    }

    protected fun busy(label: String = tr("Loading…")): View = ui.column(
        FrameLayout(app).apply { addView(ProgressBar(app), FrameLayout.LayoutParams(ui.dp(36), ui.dp(36), android.view.Gravity.CENTER)) },
        ui.text(label, 14f, colors.muted).apply { gravity = android.view.Gravity.CENTER }, gap = 12).apply { setPadding(0, ui.dp(48), 0, ui.dp(48)) }

    protected fun offlineNote(): View? = if (live.connected) null else ui.note(tr("Not connected. Trying to reach the server…"), colors.warning, R.drawable.ic_wifi_off)

    /** Rows in one card, separated by thin lines. */
    protected fun group(rows: List<Row>): View = ui.surface(ui.column(), 0).also { box ->
        box as LinearLayout
        rows.forEachIndexed { i, r ->
            if (i > 0) box.addView(View(app).apply { setBackgroundColor(colors.border) }, LinearLayout.LayoutParams(MATCH_PARENT, maxOf(1, ui.dp(1) / 2)).apply { marginStart = ui.dp(if (r.icon != 0) 66 else 14) })
            box.addView(RowView(ui).bind(r).apply {
                r.onClick?.let { click -> background = ui.ripple(null, 0); setOnClickListener { click() } }
            })
        }
    }

    protected fun values(vararg pairs: Pair<String, String?>) = group(pairs.filter { it.second != null }.map { Row(it.first, end = it.second!!) })
}

/** A scrolling page, built again only when `state` changes. */
abstract class PageScreen(app: MainActivity, title: String) : Screen(app, title) {
    private var shown: Any? = this
    protected lateinit var box: LinearLayout; private set

    override fun create(): View {
        box = ui.column()
        box.setPadding(ui.dp(16), ui.dp(8), ui.dp(16), ui.dp(28))
        return ScrollView(app).apply { isVerticalScrollBarEnabled = false; clipToPadding = false; addView(box) }
    }

    protected abstract fun state(): Any?
    protected abstract fun build()
    protected open val rebuildsOffline = true

    protected fun add(v: View?, gap: Int = 12) {
        if (v == null) return
        box.addView(v, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = if (box.childCount == 0) ui.dp(4) else ui.dp(gap) })
    }

    protected fun heading(text: String, end: View? = null) = add(ui.heading(text, end), 18)

    override fun update() {
        view
        val now = listOf(live.connected || !rebuildsOffline, state())
        if (now == shown) return
        shown = now
        box.removeAllViews()
        add(offlineNote())
        build()
    }

    protected fun rebuild() { shown = this; update() }
}

/** A long list. `header` stays above it. */
abstract class ListScreen(app: MainActivity, title: String) : Screen(app, title) {
    private val adapter by lazy { RowAdapter(ui) }
    private val status by lazy { FrameLayout(app) }
    protected open fun header(): View? = null
    protected abstract fun rows(): List<Row>
    /** Shown in place of the list, e.g. while it loads. */
    protected open fun placeholder(): View? = null
    private var shownStatus: Any? = null

    override fun create(): View {
        val list = ListView(app).apply {
            divider = null
            clipToPadding = false
            isVerticalScrollBarEnabled = false
            setPadding(ui.dp(14), ui.dp(4), ui.dp(14), ui.dp(24))
            this.adapter = this@ListScreen.adapter
            setOnItemClickListener { _, _, p, _ -> this@ListScreen.adapter.rows.getOrNull(p)?.onClick?.invoke() }
        }
        return ui.column().apply {
            header()?.let { addView(it.apply { setPadding(ui.dp(16), ui.dp(8), ui.dp(16), ui.dp(6)) }) }
            addView(status)
            addView(list, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }
    }

    protected open fun statusKey(): Any? = null

    override fun update() {
        view
        val key = listOf(live.connected, statusKey())
        if (key != shownStatus) {
            shownStatus = key
            status.removeAllViews()
            val v = placeholder() ?: offlineNote()
            if (v != null) status.addView(ui.column(v).apply { setPadding(ui.dp(16), ui.dp(6), ui.dp(16), ui.dp(6)) })
        }
        adapter.rows = rows()
    }
}
