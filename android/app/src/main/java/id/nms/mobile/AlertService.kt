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

    fun clear(c: Context) = prefs(c).edit().remove("session").remove("lastAlert").remove("lastNotice").apply()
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
        createChannels(this)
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
        if (live?.connected == true && !caughtUp) missedJobs()
        nextCheck()
    }

    private fun alarm() = PendingIntent.getBroadcast(this, 0, Intent(this, AlertReceiver::class.java), PendingIntent.FLAG_IMMUTABLE)
    private fun nextCheck() = getSystemService(AlarmManager::class.java)
        .setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_MS, alarm())

    // ---- from the connection

    override fun onChange() {
        val live = live ?: return
        notifications.notify(STATUS_ID, status())
        if (!live.connected) caughtUp = false
        else if (!wasConnected) missedJobs()
        wasConnected = live.connected
        if (!live.alertsLoaded) return
        val known = getSharedPreferences("nms", MODE_PRIVATE).getLong("lastAlert", -1)
        val newest = live.alerts.maxOfOrNull { it.id } ?: 0
        if (known >= 0) {
            val missed = live.alerts.filter { it.id > known && !it.read && !it.resolved }
            if (missed.size > MAX_SINGLE) notifications.notify(MISSED_ID, build(DEVICES, tr("%d new alerts", missed.size), missed.take(5).joinToString("\n") { it.message }, null, open(0, OPEN_ALERT, "")))
            else missed.forEach(::show)
        }
        remember(newest)
        live.alerts.filter { it.resolved && it.id in shown }.forEach { shown -= it.id; dismiss(this, it) }
    }

    override fun onNewAlert(alert: Alert) {
        show(alert)
        remember(alert.id)
    }

    // Every message about a job has a number. The server keeps them, so what
    // came while the phone slept or had no network is asked for afterwards.
    private val notices = HashSet<Long>()
    private var caughtUp = false

    override fun onJob(job: JSONObject) {
        val number = job.num("notice")?.toLong()
        if (number != null && !notices.add(number)) return
        if (number != null && caughtUp) rememberNotice(number)
        showJob(job)
    }

    private fun showJob(job: JSONObject) {
        val id = job.optLong("id")
        val page = if (job.optString("event") == "removed") "" else "$id"
        notifications.notify("job", id.toInt(), build(JOBS, job.optString("message"), job.optString("title"), job.str("at"), open(FIRST_JOB_CODE + id.toInt(), OPEN_JOB, page)))
    }

    private fun lastNotice() = getSharedPreferences("nms", MODE_PRIVATE).getLong("lastNotice", -1)
    private fun rememberNotice(number: Long) {
        if (number > lastNotice()) getSharedPreferences("nms", MODE_PRIVATE).edit().putLong("lastNotice", number).apply()
    }

    private fun missedJobs() {
        val s = session?.takeIf { Roles.canSeeJobs(it.role) } ?: return
        val last = lastNotice()
        Thread {
            val answer = try { Api.call(s, "GET", "/api/jobs/notices" + if (last >= 0) "?after=$last" else "") } catch (_: Exception) { return@Thread }
            main.post { if (running === this && s == session) missedJobs(answer) }
        }.start()
    }

    internal fun missedJobs(answer: JSONObject) {
        answer.optJSONArray("notices").map { it }.filter { notices.add(it.optLong("notice")) }.forEach(::showJob)
        rememberNotice(maxOf(answer.optLong("last"), notices.maxOrNull() ?: 0))
        caughtUp = true
    }

    override fun onSessionEnded() {
        notifications.notify(MISSED_ID, build(DEVICES, tr("Please sign in again"), tr("Alerts are paused until you sign in."), null, open(0, OPEN_ALERT, "")))
        stopSelf()
    }

    private fun remember(id: Long) {
        val prefs = getSharedPreferences("nms", MODE_PRIVATE)
        if (id > prefs.getLong("lastAlert", -1)) prefs.edit().putLong("lastAlert", id).apply()
    }

    private fun show(a: Alert) {
        shown += a.id
        // When a whole street goes down, one sound is enough.
        val now = SystemClock.elapsedRealtime()
        val quiet = channel(a) != DEVICES && now - lastSound < SOUND_PAUSE_MS
        if (!quiet) lastSound = now
        notifications.notify(alertCode(a), build(channel(a), listOfNotNull(categoryLabel(a.category), a.device).joinToString(" · "), a.message, a.at, open(alertCode(a), OPEN_ALERT, a.pack()), quiet))
    }
    private var lastSound = -SOUND_PAUSE_MS

    // ---- notifications

    private fun channel(a: Alert) = when (a.category) {
        "PPPOE_DISCONNECT" -> PPPOE
        "ONU_DELETED", "ONU_OFFLINE", "ONU_WEAK_SIGNAL" -> ONUS
        else -> DEVICES
    }

    /** The page behind a notification; every one needs its own `code`. */
    private fun open(code: Int, key: String, value: String): PendingIntent = PendingIntent.getActivity(this, code, Intent(this, MainActivity::class.java).putExtra(key, value),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    private fun openHome() = if (session?.role?.let(Roles::canSeeAlerts) == true) open(0, OPEN_ALERT, "") else open(1, OPEN_JOB, "")

    private fun build(channel: String, title: String, message: String, at: String?, page: PendingIntent, quiet: Boolean = false): Notification = Notification.Builder(texts, channel)
        .setSmallIcon(R.drawable.ic_bell).setColor(0xFF2563EB.toInt()).setContentTitle(title).setContentText(message)
        .setCategory(if (channel == JOBS) Notification.CATEGORY_EVENT else Notification.CATEGORY_ERROR)
        .setStyle(Notification.BigTextStyle().bigText(message)).setContentIntent(page).setAutoCancel(true)
        // Only the summary of a group may ring, and there is none: no sound for this one.
        .apply { if (quiet) setGroup("burst").setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY) }
        .apply { try { setWhen(java.time.Instant.parse(at).toEpochMilli()).setShowWhen(true) } catch (_: Exception) { /* no time known */ } }
        .build()

    private fun status(): Notification = Notification.Builder(texts, STATUS).setSmallIcon(R.drawable.ic_brand).setColor(0xFF2563EB.toInt())
        .setContentTitle(if (live?.connected == true) tr("Watching your network") else tr("Connecting to the server…"))
        .setContentIntent(openHome()).setOngoing(true).setShowWhen(false).setOnlyAlertOnce(true).build()

    companion object {
        /** The alert (see Alert.pack), or empty for the list. */
        const val OPEN_ALERT = "openAlert"
        /** The number of the job, or empty for the list. */
        const val OPEN_JOB = "openJob"
        // Android keeps the first importance of a channel for good, also after it
        // is deleted. Louder channels therefore need new names.
        private const val JOBS = "loud-jobs"
        private const val DEVICES = "loud-devices"
        private const val ONUS = "loud-onus"
        private const val PPPOE = "loud-pppoe"
        private val OLD = listOf("jobs", "devices", "onus", "pppoe")
        private const val STATUS = "status"
        private const val STATUS_ID = 1
        private const val MISSED_ID = 2
        private const val TEST_ID = 3
        private const val FIRST_ALERT_ID = 100
        private const val FIRST_JOB_CODE = 1_000_000_000
        private const val SOUND_PAUSE_MS = 3000L
        private const val MAX_SINGLE = 5
        private const val CHECK_MS = 15 * 60_000L

        internal var running: AlertService? = null

        private fun alertCode(a: Alert) = a.id.toInt() + FIRST_ALERT_ID
        private fun manager(c: Context) = c.getSystemService(NotificationManager::class.java)
        /** It was opened in the app: the notification is not needed any more. */
        fun dismiss(c: Context, a: Alert) = manager(c).cancel(alertCode(a))
        fun dismissJob(c: Context, id: Long) = manager(c).cancel("job", id.toInt())

        /** Android shows and sounds the alerts, so the open app does not have to. */
        fun announces(c: Context) = running?.live?.connected == true && manager(c).areNotificationsEnabled()

        fun createChannels(c: Context) {
            val m = manager(c)
            OLD.forEach(m::deleteNotificationChannel)
            fun add(id: String, name: String, importance: Int) = m.createNotificationChannel(NotificationChannel(id, name, importance).apply { if (importance == NotificationManager.IMPORTANCE_HIGH) enableVibration(true) })
            add(DEVICES, tr("OLT and router down"), NotificationManager.IMPORTANCE_HIGH)
            add(ONUS, tr("Client device offline or weak signal"), NotificationManager.IMPORTANCE_HIGH)
            add(PPPOE, tr("PPPoE disconnect"), NotificationManager.IMPORTANCE_HIGH)
            add(JOBS, tr("Jobs"), NotificationManager.IMPORTANCE_HIGH)
            add(STATUS, tr("Connection to the server"), NotificationManager.IMPORTANCE_MIN)
        }

        /** The user, or the phone, made one of the alert channels silent. */
        fun muted(c: Context) = manager(c).notificationChannels.any { it.id in listOf(JOBS, DEVICES, ONUS, PPPOE) && it.importance < NotificationManager.IMPORTANCE_DEFAULT }

        fun test(c: Context) {
            createChannels(c)
            manager(c).notify(TEST_ID, Notification.Builder(c, PPPOE).setSmallIcon(R.drawable.ic_bell).setColor(0xFF2563EB.toInt()).setContentTitle(tr("Test alert"))
                .setContentText(tr("Alerts of NMS look and sound like this.")).setAutoCancel(true).build())
        }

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
