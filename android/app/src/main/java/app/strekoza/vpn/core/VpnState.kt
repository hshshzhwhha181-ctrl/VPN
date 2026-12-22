package app.strekoza.vpn.core

import org.json.JSONArray
import org.json.JSONObject

enum class Status(val wire: String) {
    SETUP("setup"),
    PERMISSION("permission"),
    DISCONNECTED("disconnected"),
    CONNECTING("connecting"),
    CONNECTED("connected"),
    DISCONNECTING("disconnecting"),
    ERROR("error"),
}

/** @param retrying true when the client will try again by itself, false when it waits for the user */
data class VpnError(val code: String, val message: String, val retrying: Boolean = false)

data class ServerInfo(
    val url: String? = null,
    val name: String? = null,
    val location: String? = null,
    val endpoint: String? = null,
)

enum class ServerMode(val wire: String) {
    /** The client picks the fastest working server and switches when it stops working. */
    AUTO("auto"),

    /** The user pinned one server; the client never leaves it. */
    MANUAL("manual"),
}

enum class ServerStatus(val wire: String) {
    /** In use, or being tried right now. */
    ACTIVE("active"),

    /** Answered the last probe and is not being avoided. */
    AVAILABLE("available"),

    /** Did not answer, or failed recently and is being avoided for a while. */
    DOWN("down"),

    /** Not checked yet. */
    UNKNOWN("unknown"),
}

/** One known server as the server list of the UI shows it. */
data class ServerEntry(
    val url: String,
    val name: String? = null,
    val location: String? = null,
    val latencyMs: Long? = null,
    val status: ServerStatus = ServerStatus.UNKNOWN,
)

/** The state the UI renders; mirrors the `State` object of the UI <-> native contract. */
data class VpnState(
    val status: Status,
    val error: VpnError? = null,
    val autoConnect: Boolean = true,
    val connectedSince: Long? = null,
    val rxBytes: Long = 0,
    val txBytes: Long = 0,
    val lastHandshake: Long? = null,
    /** The active server: the one in use or being tried, otherwise the one a connection would start with. */
    val server: ServerInfo = ServerInfo(),
    val assignedIp: String? = null,
    /** Every known server; empty in the setup state. */
    val servers: List<ServerEntry> = emptyList(),
    val serverMode: ServerMode = ServerMode.AUTO,
) {
    val tunnelActive: Boolean get() = status == Status.CONNECTING || status == Status.CONNECTED

    /** The client is connected or keeps trying to be, without the user doing anything. */
    val tunnelWanted: Boolean get() = tunnelActive || (status == Status.ERROR && error?.retrying == true)

    /** Serialises to the contract shape. org.json escapes every string, so the result is a safe JS literal. */
    fun toJson(appVersion: String): JSONObject = JSONObject()
        .put("status", status.wire)
        .put(
            "error",
            error?.let { JSONObject().put("code", it.code).put("message", it.message).put("retrying", it.retrying) }
                ?: JSONObject.NULL,
        )
        .put("autoConnect", autoConnect)
        .put("connectedSince", connectedSince ?: JSONObject.NULL)
        .put("rxBytes", rxBytes)
        .put("txBytes", txBytes)
        .put("lastHandshake", lastHandshake ?: JSONObject.NULL)
        .put(
            "server",
            JSONObject()
                .put("url", server.url ?: JSONObject.NULL)
                .put("name", server.name ?: JSONObject.NULL)
                .put("location", server.location ?: JSONObject.NULL)
                .put("endpoint", server.endpoint ?: JSONObject.NULL),
        )
        .put("assignedIp", assignedIp ?: JSONObject.NULL)
        .put(
            "servers",
            JSONArray(
                servers.map {
                    JSONObject()
                        .put("url", it.url)
                        .put("name", it.name ?: JSONObject.NULL)
                        .put("location", it.location ?: JSONObject.NULL)
                        .put("latencyMs", it.latencyMs ?: JSONObject.NULL)
                        .put("status", it.status.wire)
                }
            ),
        )
        .put("serverMode", serverMode.wire)
        .put("appVersion", appVersion)
        .put("platform", "android")
}

/** Everything that can change [VpnState]. */
sealed interface Event {
    /** A server was configured, replaced or (url == null) removed: everything known about the old one is dropped. */
    data class ServerChanged(val url: String?) : Event
    /** Another of the known servers became the active one. */
    data class ActiveServer(val server: ServerInfo) : Event
    /** The server list (who is known, how fast, in what shape) or the selection mode changed. */
    data class Servers(val servers: List<ServerEntry>, val mode: ServerMode) : Event
    data class AutoConnectChanged(val enabled: Boolean) : Event
    /** User input was refused; the status does not change. */
    data class InputRejected(val error: VpnError) : Event
    /** A new session begins: counters start from zero. */
    data object SessionStarted : Event
    /** The OS VPN consent is missing; the session cannot continue without the user. */
    data object PermissionRequired : Event
    data class Enrolled(val enrollment: Enrollment) : Event
    data class Connected(val atMs: Long) : Event
    /** The tunnel lost its peer, or a failed attempt is being retried. */
    data object Reconnecting : Event
    data class Traffic(val rxBytes: Long, val txBytes: Long, val lastHandshake: Long?) : Event
    data object Disconnecting : Event
    data object Disconnected : Event
    data class Failed(val error: VpnError) : Event
}

/** Pure state transition function; the controller is the only caller. */
fun reduce(state: VpnState, event: Event): VpnState = when (event) {
    is Event.ServerChanged -> VpnState(
        status = if (event.url == null) Status.SETUP else Status.DISCONNECTED,
        autoConnect = state.autoConnect,
        server = ServerInfo(url = event.url),
    )

    is Event.ActiveServer ->
        if (state.status == Status.SETUP || state.server == event.server) state
        // The address belongs to the enrollment with the previous server.
        else state.copy(server = event.server, assignedIp = if (state.server.url == event.server.url) state.assignedIp else null)

    is Event.Servers ->
        if (state.status == Status.SETUP) state else state.copy(servers = event.servers, serverMode = event.mode)

    is Event.AutoConnectChanged -> state.copy(autoConnect = event.enabled)

    is Event.InputRejected -> state.copy(error = event.error)

    Event.SessionStarted ->
        if (state.status == Status.SETUP) state
        else state.idle(Status.CONNECTING).copy(rxBytes = 0, txBytes = 0)

    Event.PermissionRequired ->
        if (state.status == Status.SETUP) state else state.idle(Status.PERMISSION)

    is Event.Enrolled ->
        if (state.server.url != event.enrollment.serverUrl) state
        else state.copy(
            server = ServerInfo(
                url = event.enrollment.serverUrl,
                name = event.enrollment.serverName,
                location = event.enrollment.serverLocation,
                endpoint = event.enrollment.endpoint,
            ),
            assignedIp = event.enrollment.assignedIp,
        )

    is Event.Connected ->
        if (state.status != Status.CONNECTING) state
        else state.copy(status = Status.CONNECTED, error = null, connectedSince = event.atMs)

    Event.Reconnecting ->
        if (state.status != Status.CONNECTED && state.status != Status.ERROR) state
        else state.copy(status = Status.CONNECTING, error = null, connectedSince = null)

    is Event.Traffic ->
        if (!state.tunnelActive) state
        else state.copy(rxBytes = event.rxBytes, txBytes = event.txBytes, lastHandshake = event.lastHandshake)

    Event.Disconnecting ->
        if (state.tunnelActive || state.status == Status.ERROR) state.copy(status = Status.DISCONNECTING, error = null)
        else state

    Event.Disconnected ->
        if (state.status == Status.SETUP) state else state.idle(Status.DISCONNECTED)

    is Event.Failed ->
        if (state.status == Status.SETUP) state.copy(error = event.error)
        else state.idle(Status.ERROR).copy(error = event.error)
}

/** A state with no live tunnel: session timestamps are cleared, the last totals stay visible. */
private fun VpnState.idle(status: Status): VpnState =
    copy(status = status, error = null, connectedSince = null, lastHandshake = null)
