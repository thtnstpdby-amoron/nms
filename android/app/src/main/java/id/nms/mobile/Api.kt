package id.nms.mobile

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import okio.source
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.TimeUnit

/** status 0: the server could not be reached. */
class ApiException(val status: Int, message: String, val body: JSONObject = JSONObject()) : Exception(message)

/** Calls to the NMS REST API. Blocking: never call these on the main thread. */
object Api {
    const val COOKIE = "nms_session"

    // Redirects are not followed: the session cookie must stay with this server.
    val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .followRedirects(false).build()

    /** "nms.example.com" -> "https://nms.example.com"; null when it is not an address. */
    fun normalizeServer(input: String): String? {
        val text = input.trim().trimEnd('/')
        if (text.isEmpty()) return null
        val url = (if (text.contains("://")) text else "https://$text").toHttpUrlOrNull() ?: return null
        val port = if (url.port == okhttp3.HttpUrl.defaultPort(url.scheme)) "" else ":${url.port}"
        val host = if (url.host.contains(':')) "[${url.host}]" else url.host
        return "${url.scheme}://$host$port"
    }

    fun login(server: String, username: String, password: String): Session {
        val body = JSONObject().put("username", username).put("password", password)
            .put("client", "android").put("device", android.os.Build.MODEL)
        val request = Request.Builder().url("$server/api/login").post(body.toString().toRequestBody(JSON)).build()
        try {
            http.newCall(request).execute().use { res ->
                val json = parse(res.body?.string())
                if (!res.isSuccessful) throw ApiException(res.code, json.str("error") ?: tr("This address did not answer like an NMS server."))
                val token = res.headers("Set-Cookie").firstNotNullOfOrNull { c ->
                    c.substringBefore(';').takeIf { it.startsWith("$COOKIE=") }?.substringAfter('=')?.takeIf { it.isNotEmpty() }
                } ?: throw ApiException(res.code, tr("This address did not answer like an NMS server."))
                return session(server, token, json)
            }
        } catch (e: IOException) {
            throw unreachable(e)
        }
    }

    /** The signed-in user as the server knows it now, or null when the session has ended. */
    fun currentSession(old: Session): Session? {
        val json = call(old, "GET", "/api/session")
        return if (json.optBoolean("authenticated")) session(old.server, old.token, json) else null
    }

    fun call(s: Session, method: String, path: String, body: JSONObject? = null) = send(http, s, method, path, body)

    /** For work that takes the server minutes, like a backup. */
    fun slow(s: Session, method: String, path: String, body: JSONObject? = null) = send(files, s, method, path, body)

    private fun send(client: OkHttpClient, s: Session, method: String, path: String, body: JSONObject?): JSONObject {
        val payload = if (method == "GET") null else (body ?: JSONObject()).toString().toRequestBody(JSON)
        val request = Request.Builder().url(s.server + path).header("Cookie", "$COOKIE=${s.token}").method(method, payload).build()
        try {
            client.newCall(request).execute().use { res ->
                val json = parse(res.body?.string())
                if (!res.isSuccessful) throw ApiException(res.code, json.str("error") ?: "Request failed (${res.code}).", json)
                return json
            }
        } catch (e: IOException) {
            throw unreachable(e)
        }
    }

    // Files can take longer than a normal request.
    private val files by lazy { http.newBuilder().readTimeout(10, TimeUnit.MINUTES).writeTimeout(2, TimeUnit.MINUTES).build() }

    fun download(s: Session, path: String, to: OutputStream) = fileCall(Request.Builder().url(s.server + path).header("Cookie", "$COOKIE=${s.token}").build()) { res ->
        to.use { out -> res.body!!.byteStream().copyTo(out) }
        JSONObject()
    }

    /** A picture of a job. */
    fun bytes(s: Session, path: String): ByteArray = java.io.ByteArrayOutputStream().also { download(s, path, it) }.toByteArray()

    fun upload(s: Session, path: String, type: String, from: () -> InputStream): JSONObject {
        val body = object : RequestBody() {
            override fun contentType() = type.toMediaType()
            override fun writeTo(sink: BufferedSink) { from().source().use { sink.writeAll(it) } }
        }
        return fileCall(Request.Builder().url(s.server + path).header("Cookie", "$COOKIE=${s.token}").post(body).build()) { parse(it.body?.string()) }
    }

    private fun fileCall(request: Request, read: (Response) -> JSONObject): JSONObject = try {
        files.newCall(request).execute().use { res ->
            if (!res.isSuccessful) parse(res.body?.string()).let { throw ApiException(res.code, it.str("error") ?: "Request failed (${res.code}).", it) }
            read(res)
        }
    } catch (e: IOException) { throw unreachable(e) }

    private fun session(server: String, token: String, json: JSONObject): Session {
        val areas = json.optJSONArray("areas")
        return Session(server, token, json.optString("username"), json.str("role") ?: Roles.VIEWER,
            if (areas == null) emptyList() else (0 until areas.length()).map { areas.optString(it) })
    }

    private fun parse(text: String?): JSONObject = try { JSONObject(text ?: "") } catch (_: Exception) { JSONObject() }

    private fun unreachable(e: IOException) = ApiException(0, tr("The server could not be reached: %s", e.message ?: e.javaClass.simpleName))

    private val JSON = "application/json".toMediaType()
}
