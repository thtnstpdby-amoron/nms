package id.nms.mobile

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/** The signed-in user. Only the session token is kept, never the password. */
object SessionStore {
    private fun prefs(c: Context) = c.getSharedPreferences("nms", Context.MODE_PRIVATE)

    fun load(c: Context): Session? = try {
        prefs(c).getString("session", null)?.let { text ->
            val o = JSONObject(text)
            Session(o.getString("server"), o.getString("token"), o.getString("username"), o.getString("role"), o.getJSONArray("areas").strings())
        }
    } catch (_: Exception) { null }

    fun save(c: Context, s: Session) {
        val o = json("server" to s.server, "token" to s.token, "username" to s.username, "role" to s.role, "areas" to JSONArray(s.areas))
        prefs(c).edit().putString("session", o.toString()).putString("server", s.server).putString("username", s.username).apply()
    }

    fun clear(c: Context) = prefs(c).edit().remove("session").remove("lastAlert").remove("lastJob").apply()
}

/**
 * Keeps one quiet connection to the NMS server and shows its alerts as Android
 * notifications, also when the app is closed. Works without Google services. The
 * server sends only alerts of the user's areas and role.
 */
class AlertService : Service(), LiveListener {
    private val main = Handler(Looper.getMainLooper())
    private var live: Live? = null
    private var session: Session? = null
    private var texts: Context = this
    private val notifications by lazy { getSystemService(NotificationManager::class.java) }
    private val shown = HashSet<Long>()
    private var wasConnected = false

    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { main.post { check() } }
    }

    override fun onBind(intent: Intent?) = null

    override fun onCreate() {
        super.onCreate()
        running = this
        texts = Settings.wrap(this)
        createChannels()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (Build.VERSION.SDK_INT >= 34) startForeground(STATUS_ID, status(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(STATUS_ID, status())
        val now = SessionStore.load(this)
        if (now == null || !wanted(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (now != session) {
            live?.stop()
            session = now
            wasConnected = false
            live = Live(now, { main.post(it) }, { ms, block -> main.postDelayed(block, ms) }, this, alertsOnly = true).also { it.start() }
        }
        nextCheck()
        return START_STICKY
    }

    override fun onDestroy() {
        running = null
        live?.stop()
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        getSystemService(AlarmManager::class.java).cancel(alarm())
        super.onDestroy()
    }

    // A sleeping phone delays timers, so an alarm looks after the connection too.
    fun check() {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nms:alerts").acquire(10_000)
        live?.retryNow()
        nextCheck()
    }

    private fun alarm() = PendingIntent.getBroadcast(this, 0, Intent(this, AlertReceiver::class.java), PendingIntent.FLAG_IMMUTABLE)
    private fun nextCheck() = getSystemService(AlarmManager::class.java)
        .setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_MS, alarm())

    // ---- from the connection

    override fun onChange() {
        val live = live ?: return
        notifications.notify(STATUS_ID, status())
        if (live.connected && !wasConnected) missedJobs()
        wasConnected = live.connected
        if (!live.alertsLoaded) return
        val known = getSharedPreferences("nms", MODE_PRIVATE).getLong("lastAlert", -1)
        val newest = live.alerts.maxOfOrNull { it.id } ?: 0
        if (known >= 0) {
            val missed = live.alerts.filter { it.id > known && !it.read && !it.resolved }
            if (missed.size > MAX_SINGLE) notifications.notify(MISSED_ID, build(channel(missed[0]), tr("%d new alerts", missed.size), missed.take(5).joinToString("\n") { it.message }, null))
            else missed.forEach(::show)
        }
        remember(newest)
        live.alerts.filter { it.resolved && it.id in shown }.forEach { shown -= it.id; notifications.cancel(it.id.toInt() + FIRST_ALERT_ID) }
    }

    override fun onNewAlert(alert: Alert) {
        show(alert)
        remember(alert.id)
    }

    override fun onJob(job: JSONObject) {
        if (job.optString("event") == "assigned") rememberJob(job.str("assignedAt") ?: "0")
        showJob(job.optLong("id"), job.optString("message"), job.optString("title"))
    }

    private fun showJob(id: Long, title: String, message: String) {
        if (MainActivity.visible) return
        notifications.notify("job", id.toInt(), build(JOBS, title, message, null, OPEN_JOBS))
    }

    // Jobs that were given while the phone had no connection.
    private fun missedJobs() {
        val s = session?.takeIf { Roles.canSeeJobs(it.role) } ?: return
        Thread {
            val jobs = try { Api.call(s, "GET", "/api/jobs?mine=1").optJSONArray("jobs").map { it } } catch (_: Exception) { return@Thread }
            main.post { if (running === this && s == session) newJobs(jobs) }
        }.start()
    }

    internal fun newJobs(jobs: List<JSONObject>) {
        val last = getSharedPreferences("nms", MODE_PRIVATE).getString("lastJob", null)
        if (last != null) jobs.filter { it.optString("status") == "assigned" && (it.str("assignedAt") ?: "") > last }.forEach { showJob(it.optLong("id"), tr("New job from %s", it.optString("creator")), it.optString("title")) }
        rememberJob(jobs.maxOfOrNull { it.str("assignedAt") ?: "0" } ?: "0")
    }

    private fun rememberJob(at: String) {
        val prefs = getSharedPreferences("nms", MODE_PRIVATE)
        if (at > (prefs.getString("lastJob", null) ?: "")) prefs.edit().putString("lastJob", at).apply()
    }

    override fun onSessionEnded() {
        notifications.notify(MISSED_ID, build(DEVICES, tr("Please sign in again"), tr("Alerts are paused until you sign in."), null))
        stopSelf()
    }

    private fun remember(id: Long) {
        val prefs = getSharedPreferences("nms", MODE_PRIVATE)
        if (id > prefs.getLong("lastAlert", -1)) prefs.edit().putLong("lastAlert", id).apply()
    }

    private fun show(a: Alert) {
        if (MainActivity.visible) return           // the open app shows it itself
        shown += a.id
        notifications.notify(a.id.toInt() + FIRST_ALERT_ID, build(channel(a), listOfNotNull(categoryLabel(a.category), a.device).joinToString(" · "), a.message, a.at))
    }

    // ---- notifications

    private fun channel(a: Alert) = when (a.category) {
        "PPPOE_DISCONNECT" -> PPPOE
        "ONU_OFFLINE", "ONU_WEAK_SIGNAL" -> ONUS
        else -> DEVICES
    }

    private fun createChannels() {
        fun add(id: String, name: String, importance: Int) = notifications.createNotificationChannel(NotificationChannel(id, name, importance))
        add(DEVICES, tr("OLT and router down"), NotificationManager.IMPORTANCE_HIGH)
        add(ONUS, tr("Client device offline or weak signal"), NotificationManager.IMPORTANCE_DEFAULT)
        add(PPPOE, tr("PPPoE disconnect"), NotificationManager.IMPORTANCE_LOW)
        add(JOBS, tr("Jobs"), NotificationManager.IMPORTANCE_HIGH)
        add(STATUS, tr("Connection to the server"), NotificationManager.IMPORTANCE_MIN)
    }

    private val home get() = if (session?.role?.let(Roles::canSeeAlerts) == true) OPEN_ALERTS else OPEN_JOBS
    private fun open(page: String = home) = PendingIntent.getActivity(this, if (page == OPEN_JOBS) 1 else 0, Intent(this, MainActivity::class.java).putExtra(page, true),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun build(channel: String, title: String, message: String, at: String?, page: String = home): Notification = Notification.Builder(texts, channel)
        .setSmallIcon(R.drawable.ic_bell).setColor(0xFF2563EB.toInt()).setContentTitle(title).setContentText(message)
        .setStyle(Notification.BigTextStyle().bigText(message)).setContentIntent(open(page)).setAutoCancel(true)
        .apply { try { setWhen(java.time.Instant.parse(at).toEpochMilli()).setShowWhen(true) } catch (_: Exception) { /* no time known */ } }
        .build()

    private fun status(): Notification = Notification.Builder(texts, STATUS).setSmallIcon(R.drawable.ic_brand).setColor(0xFF2563EB.toInt())
        .setContentTitle(if (live?.connected == true) tr("Watching your network") else tr("Connecting to the server…"))
        .setContentIntent(open()).setOngoing(true).setShowWhen(false).setOnlyAlertOnce(true).build()

    companion object {
        const val OPEN_ALERTS = "openAlerts"
        const val OPEN_JOBS = "openJobs"
        private const val JOBS = "jobs"
        private const val DEVICES = "devices"
        private const val ONUS = "onus"
        private const val PPPOE = "pppoe"
        private const val STATUS = "status"
        private const val STATUS_ID = 1
        private const val MISSED_ID = 2
        private const val FIRST_ALERT_ID = 100
        private const val MAX_SINGLE = 5
        private const val CHECK_MS = 15 * 60_000L

        internal var running: AlertService? = null

        /** Administrators and viewers get no alerts and no jobs. */
        fun useful(role: String) = Roles.canSeeAlerts(role) || Roles.canSeeJobs(role)
        private fun wanted(c: Context) = SessionStore.load(c)?.let { useful(it.role) } == true && Settings.notifications(c)

        /** Starts or stops the service according to the settings and the session. */
        fun sync(c: Context) {
            val intent = Intent(c, AlertService::class.java)
            if (!wanted(c)) {
                c.stopService(intent)
                return
            }
            // Android may refuse a start from the background; opening the app starts it again.
            try { c.startForegroundService(intent) } catch (e: Exception) { Log.w("NMS", "Alerts could not be started", e) }
        }
    }
}

/** After a restart or an update of the app, and for the regular connection check. */
class AlertReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = AlertService.running?.check() ?: AlertService.sync(context)
}
