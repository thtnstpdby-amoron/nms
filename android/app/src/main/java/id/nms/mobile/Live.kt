package id.nms.mobile

import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicLong

/** What the owner of a connection is told. Always called on the main thread. */
interface LiveListener {
    fun onChange() {}
    fun onNewAlert(alert: Alert) {}
    /** A job of this user is new or was changed. */
    fun onJob(job: JSONObject) {}
    fun onError(message: String) {}
    fun onSessionEnded() {}
}

/**
 * Live data over the same WebSocket the web client uses. The server sends each
 * session only the devices of its role and areas.
 *
 * `post` runs a block on the main thread, `later` after a delay; all fields and
 * callbacks belong to the main thread, except `ask` and `command`, which wait
 * for an answer and are called from a worker thread.
 */
class Live(
    private val session: Session,
    private val post: (() -> Unit) -> Unit,
    private val later: (Long, () -> Unit) -> Unit,
    private val listener: LiveListener,
    /** Only the notification messages: for the background service. */
    private val alertsOnly: Boolean = false
) {
    var connected = false; private set
    var olts: List<Olt>? = null; private set         // null = not received yet
    var routers: List<Router>? = null; private set
    var alerts: List<Alert> = emptyList(); private set
    var alertsLoaded = false; private set
    val onus = HashMap<String, List<Onu>>()
    /** Lists of one device, by message type and device id: PPPoE, IP, ARP, interfaces… */
    private val lists = HashMap<String, List<JSONObject>>()
    /** Lines of a running ping. */
    var onPing: ((JSONObject) -> Unit)? = null

    val unread get() = alerts.count { !it.read && !it.resolved }
    fun list(type: String, id: String): List<JSONObject>? = lists["$type|$id"]
    fun olt(id: String) = olts?.find { it.id == id }
    fun router(id: String) = routers?.find { it.id == id }

    private var socket: WebSocket? = null
    private var running = false
    private var attempts = 0
    private val pending = HashMap<String, CompletableFuture<JSONObject>>()

    fun start() {
        if (running) return
        running = true
        attempts = 0
        open()
    }

    fun stop() {
        running = false
        connected = false
        socket?.close(1000, null)
        socket = null
        failPending()
    }

    /** The network is back: do not wait for the next attempt. */
    fun retryNow() {
        if (!running || socket != null) return
        attempts = 0
        open()
    }

    /** False when not connected: nothing was sent, and nothing is sent later. */
    fun send(action: String, vararg fields: Pair<String, Any?>): Boolean =
        connected && (socket?.send(json("action" to action, *fields).toString()) ?: false)

    /** Sends a request to the OLT and waits for its answer. */
    fun ask(action: String, seconds: Long, vararg fields: Pair<String, Any?>): JSONObject {
        val id = "a${NUMBER.incrementAndGet()}"
        return await(id, seconds, NO_ANSWER) { send(action, "reqId" to id, *fields) }
    }

    /**
     * Sends a command the server answers only when it refuses it. Returns when no
     * refusal came within a short time.
     */
    fun command(action: String, vararg fields: Pair<String, Any?>) {
        await("!$action", 3, null) { send(action, *fields) }
    }

    private fun await(id: String, seconds: Long, onTimeout: String?, send: () -> Boolean): JSONObject {
        val answer = CompletableFuture<JSONObject>()
        post {
            pending[id] = answer
            if (!send()) {
                pending.remove(id)
                answer.completeExceptionally(ApiException(0, tr("Not connected. Nothing was sent.")))
            }
        }
        try {
            return answer.get(seconds, TimeUnit.SECONDS)
        } catch (_: TimeoutException) {
            post { pending.remove(id) }
            if (onTimeout == null) return JSONObject()
            throw ApiException(-1, tr(onTimeout))
        } catch (e: ExecutionException) {
            throw e.cause as? ApiException ?: ApiException(-1, e.message ?: "Failed")
        }
    }

    private fun failPending() {
        pending.values.toList().forEach { it.completeExceptionally(ApiException(-1, tr(LOST))) }
        pending.clear()
    }

    fun markRead(alert: Alert) {
        if (alert.read || !send("mark-notification-read", "id" to alert.id)) return
        alerts = alerts.map { if (it.id == alert.id) it.copy(read = true) else it }
        listener.onChange()
    }

    private fun open() {
        if (!running) return
        val request = Request.Builder().url(session.server + if (alertsOnly) "/ws?mode=alerts" else "/ws")
            .header("Cookie", "${Api.COOKIE}=${session.token}").build()
        socket = Api.http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = on(webSocket) {
                connected = true
                attempts = 0
                send("get-notifications")
                listener.onChange()
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val msg = parse(text) ?: return            // big lists are read off the main thread
                on(webSocket) { receive(msg) }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                on(webSocket) { lost(sessionEnded = code == 1008) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                on(webSocket) { lost(sessionEnded = response?.code == 401) }
        })
    }

    // Events of a socket that was stopped or replaced are ignored.
    private fun on(from: WebSocket, block: () -> Unit) = post { if (running && from === socket) block() }

    private fun lost(sessionEnded: Boolean) {
        connected = false
        socket = null
        failPending()
        if (sessionEnded) {
            running = false
            listener.onSessionEnded()
            return
        }
        listener.onChange()
        attempts += 1
        val longest = if (alertsOnly) 60000L else 15000L
        later(minOf(1000L shl minOf(attempts, 6), longest)) { if (socket == null) open() }
    }

    private fun parse(text: String) = try { JSONObject(text) } catch (_: Exception) { null }

    internal fun receive(text: String) { parse(text)?.let(::receive) }

    private fun receive(msg: JSONObject) {
        val type = msg.optString("type")
        val list = msg.optJSONArray("data")
        val item = msg.optJSONObject("data")
        when (type) {
            "olt-list" -> olts = list.map(::parseOlt).sortedBy { it.name.lowercase() }
            "router-list" -> routers = list.map(::parseRouter).sortedBy { it.name.lowercase() }
            "olt-detail" -> onus[msg.optString("id")] = item?.optJSONArray("onus").map(::parseOnu)
            "router-detail" -> lists["$type|${msg.optString("id")}"] = item?.optJSONArray("interfaces").map { it }
            "pppoe-list", "ppp-active", "ppp-profiles", "ip-list", "arp-list" -> lists["$type|${msg.optString("routerId")}"] = list.map { it }
            "interface-history" -> lists["$type|${msg.optString("routerId")}|${msg.optString("interface")}"] = list.map { it }
            "router-credentials", "olt-credentials" -> lists["$type|${msg.optString("id")}"] = listOfNotNull(item)
            "notification-list" -> { alerts = list.map(::parseAlert); alertsLoaded = true }
            "notification-job" -> { listener.onJob(item ?: return); return }
            "notification-new" -> {
                val alert = parseAlert(item ?: return)
                alerts = (listOf(alert) + alerts).take(MAX_ALERTS)
                listener.onNewAlert(alert)
            }
            "notification-resolved" -> {
                val id = item?.optLong("id") ?: return
                alerts = alerts.map { if (it.id == id) it.copy(resolved = true) else it }
            }
            "olt-ssh" -> {
                val answer = pending.remove(msg.optString("reqId")) ?: return
                if (msg.optBoolean("ok")) answer.complete(msg)
                else answer.completeExceptionally(ApiException(-1, msg.str("error") ?: "The OLT request failed.", msg))
                return
            }
            "ping-result", "ping-data" -> { onPing?.invoke(msg); return }
            "error" -> {
                val text = msg.str("error") ?: "The server refused the request."
                val asked = msg.str("reqId")?.let { pending.remove(it) }
                    ?: pending.remove("!${msg.optString("action")}")
                    ?: pending.keys.singleOrNull { it.startsWith("!") }?.takeIf { msg.str("action") == null }?.let { pending.remove(it) }
                if (asked != null) asked.completeExceptionally(ApiException(-1, text, msg)) else listener.onError(text)
                return
            }
            else -> return
        }
        listener.onChange()
    }

    private companion object {
        const val MAX_ALERTS = 50
        const val NO_ANSWER = "No answer from the server in time. The result is not known: check before you try again."
        const val LOST = "The connection was lost before the answer came. The result is not known: check before you try again."
        val NUMBER = AtomicLong(System.currentTimeMillis())
    }
}
