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
    /**
     * When [latencyMs] was measured, or when the server last failed to answer; epoch milliseconds.
     * A figure that is kept because the server cannot be measured now keeps its old time.
     */
    val latencyAt: Long? = null,
)

/** What the client is doing at this very moment to get connected. */
enum class Step(val wire: String) {
    /** Asking the servers who is there and how far away. */
    SERVERS("servers"),

    /** Asking a server for this device's tunnel parameters. */
    KEY("key"),

    /** The tunnel is up and waits for the server's first answer. */
    HANDSHAKE("handshake"),
}

/** What a tunnel that is up has to do without. It is kept, because it is back by itself when that is. */
enum class Weak(val wire: String) {
    /** The device has no network at all. */
    OFFLINE("offline"),

    /** Nothing has come back through the tunnel for a while, and the servers are being asked past it. */
    SERVERS("servers"),
}

/** The applications that bypass the tunnel, as the settings show them. */
data class BypassInfo(val enabled: Boolean, val count: Int)

/** The state the UI renders; mirrors the `State` object of the UI <-> native contract. */
data class VpnState(
    val status: Status,
    val error: VpnError? = null,
    val autoConnect: Boolean = true,
    /**
     * When the tunnel that is up first worked, epoch milliseconds. A connection that is lost and comes
     * back through the same tunnel goes on where it was, so this outlives [status] connected.
     */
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
    /** Round trip through the tunnel; null while not connected, and for a sample that got no answer. */
    val pingMs: Long? = null,
    /** When [pingMs] was measured, epoch milliseconds: a new value is a new sample. */
    val pingAt: Long? = null,
    /** A test of all servers, asked for by the user, is running. */
    val testing: Boolean = false,
    /** Optional abilities of this build on this device; the UI hides the settings of the others. */
    val features: List<String> = emptyList(),
    val adblock: Boolean = false,
    /** Whether an interrupted connection keeps the device cut off (the user's setting). */
    val holdOnBreak: Boolean = false,
    /**
     * Whether a tunnel is up, working or not: the system shows its VPN key, and all traffic goes
     * into it. With any other [status] than connected that means no internet for the other apps.
     */
    val tunnelUp: Boolean = false,
    val bypassApps: BypassInfo? = null,
    /** What the device is connected through, below the tunnel. */
    val networkType: NetworkType? = null,
    /** Only while [status] is connecting, and null even then while none of the steps is running. */
    val step: Step? = null,
    /** Only while [status] is connected or connecting. */
    val weak: Weak? = null,
    /** The user has switched the VPN off until this time, epoch milliseconds; it comes back by itself. */
    val pausedUntil: Long? = null,
) {
    val tunnelActive: Boolean get() = status == Status.CONNECTING || status == Status.CONNECTED

    /** The client is connected or keeps trying to be, without the user doing anything. */
    val tunnelWanted: Boolean get() = tunnelActive || (status == Status.ERROR && error?.retrying == true)

    /** This app still has something to do for the user, now or when the pause is over. */
    val needed: Boolean get() = tunnelWanted || pausedUntil != null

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
                        .put("latencyAt", it.latencyAt ?: JSONObject.NULL)
                        .put("status", it.status.wire)
                }
            ),
        )
        .put("serverMode", serverMode.wire)
        .put("pingMs", pingMs ?: JSONObject.NULL)
        .put("pingAt", pingAt ?: JSONObject.NULL)
        .put("testing", testing)
        .put("pausedUntil", pausedUntil ?: JSONObject.NULL)
        .put("features", JSONArray(features))
        .put("adblock", adblock)
        .put("holdOnBreak", holdOnBreak)
        .put("tunnelUp", tunnelUp)
        .put("bypassApps", bypassApps?.let { JSONObject().put("enabled", it.enabled).put("count", it.count) } ?: JSONObject.NULL)
        // No version of this client knows a way around a white list yet.
        .put("bypassRoute", false)
        .put("networkType", networkType?.wire ?: JSONObject.NULL)
        .put("step", step?.wire ?: JSONObject.NULL)
        .put("weak", weak?.wire ?: JSONObject.NULL)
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
    /** @param server how to show it: the enrollment may be old, the server may have said more since */
    data class Enrolled(
        val enrollment: Enrollment,
        val server: ServerInfo = enrollment.run { ServerInfo(serverUrl, serverName, serverLocation, endpoint) },
    ) : Event
    data class Connected(val atMs: Long) : Event
    /** The tunnel lost its peer, or a failed attempt is being retried. */
    data object Reconnecting : Event
    /** One of the steps to a connection begins, or (null) the one that was running is over. */
    data class StepChanged(val step: Step?) : Event
    /** The tunnel is kept although it has to do without something, or (null) not any more. */
    data class WeakChanged(val weak: Weak?) : Event
    data class Traffic(val rxBytes: Long, val txBytes: Long, val lastHandshake: Long?) : Event
    /** One sample of the round trip through the tunnel; [ms] is null when there was no answer. */
    data class Pinged(val ms: Long?, val atMs: Long) : Event
    data class Testing(val running: Boolean) : Event
    data class AdblockChanged(val enabled: Boolean) : Event
    data class HoldChanged(val enabled: Boolean) : Event
    /** The tunnel's network interface came up or went down. */
    data class TunnelUp(val up: Boolean) : Event
    data class BypassChanged(val apps: BypassInfo) : Event
    data class NetworkDescribed(val type: NetworkType?) : Event
    /** A pause begins, or (null) the user does not want the VPN back. */
    data class Paused(val untilMs: Long?) : Event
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
        // These belong to the device, not to the server.
        features = state.features,
        adblock = state.adblock,
        holdOnBreak = state.holdOnBreak,
        bypassApps = state.bypassApps,
        networkType = state.networkType,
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
        else state.idle(Status.CONNECTING).copy(rxBytes = 0, txBytes = 0, pausedUntil = null)

    Event.PermissionRequired ->
        if (state.status == Status.SETUP) state else state.idle(Status.PERMISSION)

    is Event.Enrolled ->
        if (state.server.url != event.enrollment.serverUrl) state
        else state.copy(server = event.server, assignedIp = event.enrollment.assignedIp)

    // An attempt may go on behind an error that has been explained already.
    is Event.Connected ->
        if (state.status == Status.CONNECTED || !state.tunnelWanted) state
        else state.copy(status = Status.CONNECTED, error = null, connectedSince = state.connectedSince ?: event.atMs, step = null)

    Event.Reconnecting ->
        if (state.status != Status.CONNECTED && state.status != Status.ERROR) state
        else state.copy(status = Status.CONNECTING, error = null, pingMs = null, pingAt = null)

    is Event.StepChanged ->
        if (state.status != Status.CONNECTING) state else state.copy(step = event.step)

    is Event.WeakChanged -> if (state.tunnelActive) state.copy(weak = event.weak) else state

    is Event.Traffic ->
        if (!state.tunnelWanted) state
        else state.copy(rxBytes = event.rxBytes, txBytes = event.txBytes, lastHandshake = event.lastHandshake)

    is Event.Pinged ->
        if (state.status != Status.CONNECTED) state else state.copy(pingMs = event.ms, pingAt = event.atMs)

    is Event.Testing -> state.copy(testing = event.running)

    is Event.AdblockChanged -> state.copy(adblock = event.enabled)

    is Event.HoldChanged -> state.copy(holdOnBreak = event.enabled)

    // What was true of the old tunnel is not true of the next one. A restart that is not worth a word
    // keeps the status, and the time with it.
    is Event.TunnelUp ->
        if (event.up) state.copy(tunnelUp = true)
        else state.copy(tunnelUp = false, weak = null, connectedSince = state.connectedSince.takeIf { state.status == Status.CONNECTED })

    is Event.BypassChanged -> state.copy(bypassApps = event.apps)

    is Event.NetworkDescribed -> state.copy(networkType = event.type)

    is Event.Paused -> state.copy(pausedUntil = event.untilMs)

    Event.Disconnecting ->
        if (state.tunnelActive || state.status == Status.ERROR) {
            state.copy(status = Status.DISCONNECTING, error = null, pingMs = null, pingAt = null, step = null, weak = null)
        } else {
            state
        }

    Event.Disconnected ->
        if (state.status == Status.SETUP) state else state.idle(Status.DISCONNECTED)

    is Event.Failed ->
        if (state.status == Status.SETUP) state.copy(error = event.error)
        else state.idle(Status.ERROR).copy(error = event.error)
}

/** A state with no live tunnel: session timestamps are cleared, the last totals stay visible. */
private fun VpnState.idle(status: Status): VpnState =
    copy(status = status, error = null, connectedSince = null, lastHandshake = null, pingMs = null, pingAt = null, step = null, weak = null)
