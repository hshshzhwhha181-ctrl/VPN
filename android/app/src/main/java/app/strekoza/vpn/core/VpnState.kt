package app.strekoza.vpn.core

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

data class VpnError(val code: String, val message: String)

data class ServerInfo(
    val url: String? = null,
    val name: String? = null,
    val location: String? = null,
    val endpoint: String? = null,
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
    val server: ServerInfo = ServerInfo(),
    val assignedIp: String? = null,
) {
    val tunnelActive: Boolean get() = status == Status.CONNECTING || status == Status.CONNECTED

    /** Serialises to the contract shape. org.json escapes every string, so the result is a safe JS literal. */
    fun toJson(appVersion: String): JSONObject = JSONObject()
        .put("status", status.wire)
        .put("error", error?.let { JSONObject().put("code", it.code).put("message", it.message) } ?: JSONObject.NULL)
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
        .put("appVersion", appVersion)
        .put("platform", "android")
}

/** Everything that can change [VpnState]. */
sealed interface Event {
    /** A server was configured, replaced or (url == null) removed. */
    data class ServerChanged(val url: String?) : Event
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
