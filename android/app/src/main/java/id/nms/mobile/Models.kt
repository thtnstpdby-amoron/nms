package id.nms.mobile

import org.json.JSONArray
import org.json.JSONObject

data class Session(val server: String, val token: String, val username: String, val role: String, val areas: List<String>)

data class Olt(
    val id: String, val name: String, val ip: String, val area: String?, val vendor: String?, val status: String,
    val total: Int, val online: Int, val offline: Int, val unknown: Int, val weak: Int, val hasSummary: Boolean,
    val rebootAlert: Boolean
)

data class Router(
    val id: String, val name: String, val ip: String, val area: String?, val status: String,
    val rx: Double, val tx: Double, val cpu: Int, val mem: Int
)

data class Onu(val index: String, val name: String, val status: String, val rxDbm: Double?, val json: JSONObject) {
    val weak get() = status == "online" && rxDbm != null && rxDbm < WEAK_DBM
    fun text(key: String): String? = json.str(key)
    fun number(key: String): Double? = json.num(key)

    companion object { const val WEAK_DBM = -27.0 }
}

data class Alert(
    val id: Long, val category: String, val deviceType: String?, val deviceId: String?, val device: String?,
    val message: String, val at: String?, val read: Boolean, val resolved: Boolean, val customerId: Long? = null,
    /** The ONU it is about; for a PPPoE user the one linked to the account. */
    val onuOltId: String? = null, val onuIndex: String? = null, val pppoeUser: String? = null, val customer: String? = null
)

fun isUp(status: String) = status == "connected" || status == "degraded"

fun statusLabel(status: String): String = when (status) {
    "connected", "online" -> tr("Online")
    "disconnected", "offline" -> tr("Offline")
    "los" -> "LOS"
    "unknown" -> tr("Unknown")
    else -> status.replace('_', ' ').replaceFirstChar { it.uppercase() }
}

fun categoryLabel(category: String): String = when (category) {
    "PPPOE_DISCONNECT" -> tr("PPPoE disconnect")
    "ONU_DELETED" -> tr("Client without an ONU")
    "ONU_OFFLINE" -> tr("ONU offline")
    "ONU_WEAK_SIGNAL" -> tr("Weak signal")
    "ROUTER_DISCONNECT" -> tr("Router disconnected")
    "OLT_DISCONNECT" -> tr("OLT disconnected")
    else -> category
}

// JSON null and a missing key are both "not known".
fun JSONObject.str(key: String): String? = if (isNull(key)) null else optString(key).takeIf { it.isNotBlank() }
fun JSONObject.num(key: String): Double? = if (isNull(key)) null else optDouble(key).takeIf { !it.isNaN() }

fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { optString(it) }
fun json(vararg fields: Pair<String, Any?>) = JSONObject().apply { fields.forEach { (k, v) -> put(k, v ?: JSONObject.NULL) } }

fun <T> JSONArray?.map(read: (JSONObject) -> T): List<T> =
    if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }.map(read)

fun parseOlt(o: JSONObject): Olt {
    val s = o.optJSONObject("summary")
    return Olt(
        o.optString("id"), o.optString("name"), o.str("ip") ?: "", o.str("area"), o.str("vendorProfile"),
        o.optString("status", "disconnected"),
        s?.optInt("totalOnus") ?: 0, s?.optInt("onlineOnus") ?: 0, s?.optInt("offlineOnus") ?: 0,
        s?.optInt("unknownOnus") ?: 0, s?.optInt("weakSignalOnus") ?: 0, s != null, o.optBoolean("rebootAlert")
    )
}

fun parseRouter(o: JSONObject): Router {
    val s = o.optJSONObject("stats") ?: JSONObject()
    return Router(
        o.optString("id"), o.optString("name"), o.str("ip") ?: "", o.str("area"), o.optString("status", "disconnected"),
        s.num("rx") ?: 0.0, s.num("tx") ?: 0.0, s.optInt("cpu"), s.optInt("mem")
    )
}

fun parseOnu(o: JSONObject): Onu {
    val index = o.optString("index")
    return Onu(index, o.str("name") ?: o.str("displaySerial") ?: o.str("serial") ?: index,
        (o.str("status") ?: "unknown").lowercase(), o.num("rxPowerDbm"), o)
}

fun parseAlert(o: JSONObject): Alert {
    val device = o.str("device_id")
    val onu = device?.takeIf { o.str("device_type") == "olt" && ':' in it && o.optString("category") != "ONU_DELETED" }     // that ONU is gone
    return Alert(
        o.optLong("id"), o.optString("category"), o.str("device_type"), device, o.str("device_name"),
        o.str("message") ?: "", o.str("occurred_at") ?: o.str("created_at"), o.optBoolean("read"), o.str("resolved_at") != null, o.num("customer_id")?.toLong(),
        o.str("onu_olt_id") ?: onu?.substringBefore(':'), o.str("onu_index") ?: onu?.substringAfter(':'), o.str("pppoe_user"), o.str("customer_name"))
}

/** What a notification takes along, so that the page opens before the list of alerts is loaded. */
fun Alert.pack() = json("id" to id, "category" to category, "device_type" to deviceType, "device_id" to deviceId, "device_name" to device, "message" to message, "occurred_at" to at,
    "read" to read, "resolved_at" to if (resolved) at ?: "yes" else null, "customer_id" to customerId, "onu_olt_id" to onuOltId, "onu_index" to onuIndex, "pppoe_user" to pppoeUser, "customer_name" to customer).toString()
