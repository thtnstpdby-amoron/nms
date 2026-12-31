package id.nms.mobile

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.inputmethod.InputMethodManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import java.util.concurrent.Executors

/** Sign-in, the tabs and the pages opened from them. */
class MainActivity : Activity(), LiveListener {
    lateinit var ui: Ui; private set
    var session: Session? = null; private set
    var live: Live? = null; private set

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newCachedThreadPool()       // some answers of an OLT take minutes
    private val prefs by lazy { getSharedPreferences("nms", Context.MODE_PRIVATE) }

    private val stack = ArrayList<Screen>()
    private var tab = Tab.HOME
    private var started = false
    private var wasConnected = false
    private var content: FrameLayout? = null
    private lateinit var bar: FrameLayout
    private val tabViews = HashMap<Tab, View>()
    private var onFile: ((Uri) -> Unit)? = null
    private var onPermission: ((Boolean) -> Unit)? = null

    override fun attachBaseContext(base: Context) = super.attachBaseContext(Settings.wrap(base))

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ui = Ui(this)
        window.statusBarColor = ui.colors.bg
        window.navigationBarColor = ui.colors.surface
        if (!ui.colors.dark) {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        }
        val saved = SessionStore.load(this)
        if (saved == null) return showSignIn()
        enter(saved)
        if (reopenSettings) { select(Tab.MORE); push(SettingsScreen(this)) }
        reopenSettings = false
        openFrom(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openFrom(intent)
    }

    /** A pressed notification: the page of what it is about. */
    private fun openFrom(intent: Intent?) {
        val role = session?.role ?: return
        fun take(key: String) = intent?.getStringExtra(key)?.also { intent.removeExtra(key) }
        take(AlertService.OPEN_JOB)?.let { id ->
            if (!Roles.canSeeJobs(role)) return
            select(Tab.HOME)
            id.toLongOrNull()?.let { push(JobScreen(this, it, tr("Job"))) } ?: openJobs()
            return
        }
        val alert = take(AlertService.OPEN_ALERT) ?: return
        if (!Roles.canSeeAlerts(role)) return
        select(Tab.HOME)
        val a = try { parseAlert(JSONObject(alert)) } catch (_: org.json.JSONException) { null } ?: return push(AlertsScreen(this))
        push(alertPage(this, a))
        if (live?.connected == true) live?.markRead(a) else readLater = a
    }
    /** Opened from a notification before the connection was there. */
    private var readLater: Alert? = null

    /** The jobs page: a tab for technicians, else a page of its own. */
    fun openJobs() = if (Tab.JOBS in tabViews) select(Tab.JOBS) else push(WorkJobsScreen(this))

    override fun onStart() {
        super.onStart()
        started = true
        live?.start()
        checkSession()
        AlertService.sync(this)
        top?.resumed()
        tick()
    }

    override fun onStop() {
        started = false
        top?.paused()
        live?.stop()
        main.removeCallbacks(ticker)
        super.onStop()
    }

    override fun onDestroy() {
        stack.lastOrNull()?.hidden()
        live?.stop()
        worker.shutdownNow()
        super.onDestroy()
    }

    // Pages with values that are not pushed by the server are read again regularly.
    private val ticker = Runnable { stack.lastOrNull()?.takeIf { it.poll && live?.connected == true }?.refresh(); tick() }
    private fun tick() {
        main.removeCallbacks(ticker)
        if (started) main.postDelayed(ticker, 30_000)
    }

    // ---- session

    fun enter(s: Session) {
        SessionStore.save(this, s)
        session = s
        live?.stop()
        live = Live(s, { main.post(it) }, { ms, block -> main.postDelayed(block, ms) }, this)
        wasConnected = false
        showTabs()
        if (started) { live?.start(); AlertService.sync(this) }
    }

    // The role or areas may have been changed by an administrator meanwhile.
    private fun checkSession() {
        val s = session ?: return
        background({ Api.currentSession(s) }, onError = { true }) { now ->
            when {
                now == null -> onSessionEnded()
                now != s -> { live?.stop(); enter(now) }
            }
        }
    }

    fun signOut() {
        val s = session ?: return
        worker.execute { try { Api.call(s, "POST", "/api/logout") } catch (_: Exception) { /* it expires by itself */ } }
        endSession(null)
    }

    private fun endSession(message: String?) {
        stack.lastOrNull()?.hidden()
        live?.stop()
        live = null
        session = null
        SessionStore.clear(this)
        AlertService.sync(this)
        showSignIn(message)
    }

    override fun onSessionEnded() = endSession(tr("Your session has ended. Please sign in again."))
    override fun onError(message: String) = toast(message)
    override fun onNewAlert(alert: Alert) { if (!AlertService.announces(this)) toast(categoryLabel(alert.category) + ": " + alert.message) }
    override fun onJob(job: JSONObject) {
        if (!AlertService.announces(this)) toast(job.optString("message") + ": " + job.optString("title"))
        top?.takeIf { it is WorkJobsScreen || (it is JobScreen && it.id == job.optLong("id")) || it is HomeScreen }?.refresh()
    }

    // ---- sign-in page

    private fun showSignIn(message: String? = null) {
        stack.clear()
        content = null
        val c = ui.colors
        val server = ui.input("nms.example.com", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        val username = ui.input(tr("Username"), InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
        val password = ui.input(tr("Password"), InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        server.setText(prefs.getString("server", "")!!.removePrefix("https://"))
        username.setText(prefs.getString("username", ""))
        val note = ui.text(message ?: "", 14f, c.danger)
        val submit = ui.button(tr("Sign in"), Style.PRIMARY) {}

        fun signIn(address: String) {
            ui.enable(submit, false)
            note.text = tr("Signing in…")
            note.setTextColor(c.muted)
            background({ Api.login(address, username.text.toString().trim(), password.text.toString()) },
                onError = { note.text = it.message; note.setTextColor(c.danger); true }, onDone = { ui.enable(submit, true) }) {
                password.setText("")
                hideKeyboard()
                enter(it)
                askForNotifications()
            }
        }
        submit.setOnClickListener {
            val address = Api.normalizeServer(server.text.toString())
            when {
                address == null -> { note.text = tr("Enter the address of your NMS server."); note.setTextColor(c.danger) }
                address.startsWith("http://") -> confirm(tr("Connection without encryption"),
                    tr("With http:// your password can be read by others on the same network. Use it only on a network you trust."), tr("Continue")) { signIn(address) }
                else -> signIn(address)
            }
        }

        fun label(t: String) = ui.text(t, 13f, c.muted)
        val logo = ui.icon(R.drawable.ic_brand, android.graphics.Color.WHITE, 64).apply { background = ui.round(c.primary, 20); val p = ui.dp(15); setPadding(p, p, p, p) }
        val form = ui.column(
            ui.row(logo), ui.column(ui.text("NMS", 30f, bold = true), ui.text("Network Management System", 15f, c.muted)),
            ui.card(ui.column(label(tr("Server address")), server, gap = 6), ui.column(label(tr("Username")), username, gap = 6),
                ui.column(label(tr("Password")), password, gap = 6), note, submit, gap = 14), gap = 20
        ).apply { setPadding(ui.dp(22), ui.dp(48), ui.dp(22), ui.dp(24)) }
        setContentView(ScrollView(this).apply { setBackgroundColor(c.bg); isFillViewport = true; addView(form) })
    }

    // ---- tabs and pages

    private fun tabLook(t: Tab): Pair<Int, String> = when (t) {
        Tab.HOME -> R.drawable.ic_home to tr("Home")
        Tab.OLTS -> R.drawable.ic_olt to "OLT"
        Tab.MAP -> R.drawable.ic_map_pin to tr("Map")
        Tab.ROUTERS -> R.drawable.ic_router to tr("Routers")
        Tab.CLIENTS -> R.drawable.ic_users to tr("Clients")
        Tab.JOBS -> R.drawable.ic_list to tr("Jobs")
        Tab.PLANS -> R.drawable.ic_tag to tr("Plans")
        Tab.MORE -> R.drawable.ic_dashboard to tr("More")
    }

    private fun showTabs() {
        val frame = FrameLayout(this)
        content = frame
        bar = FrameLayout(this)
        val tabs = LinearLayout(this).apply { setBackgroundColor(ui.colors.surface); elevation = ui.dp(10).toFloat(); setPadding(ui.dp(4), ui.dp(6), ui.dp(4), ui.dp(6)) }
        tabViews.clear()
        for (t in Roles.tabs(session!!.role)) {
            val (icon, label) = tabLook(t)
            val v = ui.column(ui.icon(icon, size = 32).apply { setPadding(ui.dp(5), ui.dp(5), ui.dp(5), ui.dp(5)) },
                    ui.text(label, 11f).apply { gravity = Gravity.CENTER; maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }).apply {
                contentDescription = label
                background = ui.ripple(null, 14)
                setOnClickListener { select(t) }
            }
            tabViews[t] = v
            tabs.addView(v, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        }
        setContentView(ui.column(bar).apply {
            setBackgroundColor(ui.colors.bg)
            addView(frame, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(tabs, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        })
        select(Tab.HOME)
    }

    fun select(t: Tab) {
        if (t !in tabViews) return
        tab = t
        away = false
        stack.lastOrNull()?.hidden()
        stack.clear()
        push(when (t) {
            Tab.HOME -> HomeScreen(this)
            Tab.OLTS -> OltsScreen(this)
            Tab.ROUTERS -> RoutersScreen(this)
            Tab.CLIENTS -> ClientsScreen(this)
            Tab.JOBS -> WorkJobsScreen(this)
            Tab.PLANS -> PlansScreen(this)
            Tab.MAP -> MapScreen(this, null)
            Tab.MORE -> MoreScreen(this)
        })
    }

    // An answer that comes after the user left the page must not open or close another one.
    private var away = false

    fun push(screen: Screen) {
        if (away) return
        stack.lastOrNull()?.hidden()
        stack.add(screen)
        show(screen)
    }

    /** Shows `screen` in place of the current page. */
    fun replace(screen: Screen) {
        if (away) return
        stack.removeLastOrNull()?.hidden()
        stack.add(screen)
        show(screen)
    }

    fun back(pages: Int = 1) {
        if (away) return
        repeat(pages) { if (stack.size > 1) stack.removeAt(stack.lastIndex).hidden() }
        show(stack.last())
    }

    fun open(t: Tab, page: () -> Screen) = if (t in tabViews) select(t) else push(page())

    val top: Screen? get() = stack.lastOrNull()

    private fun show(screen: Screen) {
        val frame = content ?: return
        hideKeyboard()
        frame.removeAllViews()
        frame.addView(screen.view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        showBar()
        updateTabs()
        screen.update()
        screen.refresh()
        screen.view.alpha = 0f
        screen.view.animate().alpha(1f).setDuration(140).start()
    }

    fun showBar() {
        val screen = stack.lastOrNull() ?: return
        val nested = stack.size > 1
        val titles = ui.column(ui.text(screen.title, if (nested) 19f else 24f, bold = true).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END })
        if (screen.subtitle.isNotEmpty()) titles.addView(ui.text(screen.subtitle, 13f, ui.colors.muted).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END })
        val views = ArrayList<View>()
        if (nested) views += ui.iconButton(R.drawable.ic_arrow_left, tr("Back")) { back() }
        views += titles
        screen.actions().forEach { a -> views += ui.iconButton(a.icon, a.label, onClick = a.onClick) }
        if (!nested && Roles.canSeeAlerts(session!!.role)) views += bell()
        bar.removeAllViews()
        bar.addView(ui.row(*views.toTypedArray(), grow = setOf(if (nested) 1 else 0)).apply {
            minimumHeight = ui.dp(60)
            setPadding(ui.dp(if (nested) 6 else 20), ui.dp(6), ui.dp(8), ui.dp(4))
        })
    }

    private var bellCount: TextView? = null
    /** The way to the alerts, with the number of new ones. */
    private fun bell(): View {
        val count = ui.text("", 10f, android.graphics.Color.WHITE, bold = true).apply { background = ui.round(ui.colors.danger, 10); setPadding(ui.dp(5), ui.dp(1), ui.dp(5), ui.dp(1)) }
        bellCount = count
        showUnread()
        return FrameLayout(this).apply {
            addView(ui.iconButton(R.drawable.ic_bell, tr("Alerts")) { push(AlertsScreen(this@MainActivity)) }, FrameLayout.LayoutParams(ui.dp(44), ui.dp(44)))
            addView(count, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.END).apply { topMargin = ui.dp(3) })
        }
    }

    private fun showUnread() = bellCount?.let {
        val unread = live?.unread ?: 0
        it.text = if (unread > 99) "99+" else "$unread"
        it.visibility = if (unread > 0) View.VISIBLE else View.GONE
    }

    private fun updateTabs() {
        showUnread()
        tabViews.forEach { (t, v) ->
            val color = if (t == tab) ui.colors.primary else ui.colors.muted
            val inner = v as LinearLayout
            (inner.getChildAt(0) as android.widget.ImageView).imageTintList = android.content.res.ColorStateList.valueOf(color)
            (inner.getChildAt(1) as TextView).setTextColor(color)
        }
    }

    override fun onChange() {
        val now = live?.connected == true
        val reconnected = now && !wasConnected
        wasConnected = now
        updateTabs()
        val top = stack.lastOrNull() ?: return
        top.update()
        if (reconnected) { readLater?.let { live?.markRead(it) }; readLater = null; top.refresh() }
    }

    @Deprecated("Used on every supported Android version")
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        when {
            content == null -> super.onBackPressed()
            stack.size > 1 -> back()
            tab != Tab.HOME -> select(Tab.HOME)
            else -> super.onBackPressed()
        }
    }

    // ---- helpers for the screens

    /**
     * Runs a call off the main thread and the callbacks on it. `onError` returns
     * true when it has shown the error itself.
     */
    fun <T> background(work: () -> T, onError: (ApiException) -> Boolean = { false }, onDone: () -> Unit = {}, onEnd: () -> Unit = {}, onResult: (T) -> Unit) {
        val from = session
        val page = top
        worker.execute {
            val result = try { Result.success(work()) } catch (e: ApiException) { Result.failure(e) } catch (e: Exception) { Result.failure(ApiException(-1, e.message ?: e.javaClass.simpleName)) }
            main.post {
                if (isDestroyed || session !== from) return@post
                away = top !== page
                try {
                    onDone()
                    result.onSuccess(onResult).onFailure { e ->
                        e as ApiException
                        if (!onError(e)) if (e.status == 401) onSessionEnded() else toast(e.message ?: tr("Failed"))
                    }
                    if (session === from) onEnd()
                } finally { away = false }
            }
        }
    }

    fun later(ms: Long, block: () -> Unit) { main.postDelayed({ if (!isDestroyed && session != null) block() }, ms) }

    /** Sends a command and says what happened. */
    fun command(action: String, vararg fields: Pair<String, Any?>, success: String = tr("Request sent"), then: () -> Unit = {}) {
        val live = live ?: return
        background({ live.command(action, *fields) }) { toast(success); then() }
    }

    fun confirm(title: String, message: String, action: String, danger: Boolean = false, onYes: () -> Unit) {
        lateinit var dialog: android.app.Dialog
        dialog = ui.dialog(title, ui.text(message, 15f, ui.colors.muted),
            ui.button(tr("Cancel")) { dialog.dismiss() },
            if (danger) ui.button(action, Style.DANGER) { dialog.dismiss(); onYes() } else ui.button(action, Style.PRIMARY) { dialog.dismiss(); onYes() })
        dialog.show()
    }

    fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()

    fun open(intent: Intent) = try { startActivity(intent) } catch (_: Exception) { toast(tr("No app on this phone can open this.")) }

    fun applySettings() {
        reopenSettings = true
        AlertService.running?.let { stopService(Intent(this, AlertService::class.java)) }
        recreate()
    }

    @Suppress("DEPRECATION")
    fun pickFile(type: String = "*/*", onPick: (Uri) -> Unit) {
        onFile = onPick
        try { startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(type), FILE) } catch (_: Exception) { toast(tr("No app on this phone can open this.")) }
    }

    /** Opens the camera; it writes the picture of this job (see PhotoProvider). */
    @Suppress("DEPRECATION")
    fun takePhoto(job: Long, onTaken: () -> Unit) {
        val uri = PhotoProvider.uri(this, job)
        val intent = Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE).putExtra(android.provider.MediaStore.EXTRA_OUTPUT, uri)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        intent.clipData = android.content.ClipData.newRawUri("", uri)
        onPhoto = onTaken
        try { startActivityForResult(intent, PHOTO) } catch (_: Exception) { toast(tr("No app on this phone can open this.")) }
    }
    private var onPhoto: (() -> Unit)? = null

    /** Asks where to save, then downloads into that file. */
    @Suppress("DEPRECATION")
    fun download(path: String, name: String, type: String) {
        onFile = { uri ->
            val s = session
            toast(tr("Downloading…"))
            if (s != null) background({ Api.download(s, path, contentResolver.openOutputStream(uri, "w")!!) }) { toast(tr("%s was saved.", name)) }
        }
        try { startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(type).putExtra(Intent.EXTRA_TITLE, name), FILE) } catch (_: Exception) { toast(tr("No app on this phone can open this.")) }
    }

    @Deprecated("Plain Activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == PHOTO) { val taken = onPhoto; onPhoto = null; taken?.invoke(); return }
        val block = onFile
        onFile = null
        if (requestCode == FILE && resultCode == RESULT_OK) data?.data?.let { block?.invoke(it) }
    }

    fun withPermission(vararg names: String, block: (Boolean) -> Unit) {
        if (names.any { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }) return block(true)
        onPermission = block
        requestPermissions(names, PERMISSION)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        val block = onPermission
        onPermission = null
        if (requestCode == PERMISSION) block?.invoke(results.any { it == PackageManager.PERMISSION_GRANTED })
    }

    fun askForNotifications() {
        if (Build.VERSION.SDK_INT >= 33 && Settings.notifications(this)) withPermission(Manifest.permission.POST_NOTIFICATIONS) { AlertService.sync(this); top?.update() }
    }

    private fun hideKeyboard() {
        val view = currentFocus ?: return
        (getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(view.windowToken, 0)
    }

    companion object {
        private const val FILE = 1
        private const val PERMISSION = 2
        private const val PHOTO = 3
        private var reopenSettings = false
    }
}
