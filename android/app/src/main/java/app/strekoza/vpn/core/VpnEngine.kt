package app.strekoza.vpn.core

import app.strekoza.vpn.core.HandshakeMonitor.Health
import com.wireguard.crypto.Key
import com.wireguard.crypto.KeyFormatException
import com.wireguard.crypto.KeyPair
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull

/** Counters of the tunnel's single peer, as reported by WireGuard. */
data class TunnelStats(val rxBytes: Long, val txBytes: Long, val lastHandshakeMs: Long?)

/** The OS VPN consent is missing (or was withdrawn); only the user can grant it. */
class ConsentRequiredException : Exception()

/** Everything the engine needs from the operating system. Implemented by VpnController. */
interface VpnPlatform {
    // Settings that survive restarts.
    var autoConnect: Boolean
    var userDisconnected: Boolean
    var consentPrompted: Boolean
    var customServer: ServerRef?

    // Secrets, encrypted at rest. A value that cannot be read any more is reported as null.
    fun readSecret(name: String): String?
    fun writeSecret(name: String, value: String)
    fun removeSecret(name: String)

    /**
     * Whether the user has granted the OS VPN consent. Only called when about to connect: on
     * Android, asking also claims the VPN slot and would disconnect another VPN app.
     */
    fun hasVpnConsent(): Boolean

    /** Starts the tunnel. Throws [VpnFailure] or [ConsentRequiredException]. */
    suspend fun tunnelUp(identity: KeyPair, enrollment: Enrollment)

    /** Stops the tunnel and returns once it is safe to start it again. Never throws. */
    suspend fun tunnelDown()

    /** Null when the tunnel is not running. */
    suspend fun tunnelStats(serverKey: Key): TunnelStats?

    /** True when some real (non-VPN) network is available. */
    val online: Boolean

    /** Monotonic clock that stands still while the device sleeps. */
    fun uptimeMs(): Long

    /** Epoch milliseconds. */
    fun wallMs(): Long

    val deviceName: String

    fun errorText(code: ErrorCode): VpnError

    fun log(message: String, cause: Throwable? = null)
}

/** Enrolls a public key with the server; in production this is [EnrollClient.enroll]. */
fun interface Enroller {
    @Throws(VpnFailure::class)
    suspend fun enroll(request: EnrollClient.Request): Enrollment
}

/**
 * The VPN state machine: decides when to enroll, bring the tunnel up, repair it and give up,
 * and publishes the [VpnState] the UI renders. It contains no Android code, so the whole
 * connection lifecycle is covered by JVM tests with a fake [VpnPlatform] and virtual time.
 *
 * Threading: [scope] must run on a dispatcher confined to one thread at a time. Every command
 * and the session coroutine run there, so the fields are never touched concurrently. Commands
 * are additionally serialised by a mutex because they suspend (joining the previous session,
 * stopping the tunnel).
 */
class VpnEngine(
    private val scope: CoroutineScope,
    private val platform: VpnPlatform,
    private val enroller: Enroller,
    private val bakedServer: ServerRef?,
    private val pinnedServerKey: String?,
) {
    private val commands = Mutex()
    private val signals = Channel<Signal>(Channel.UNLIMITED)
    private val sessionActive = MutableStateFlow(false)
    private val _consentRequested = MutableStateFlow(false)
    private val traffic = TrafficCounter()

    private var session: Job? = null
    private var identity: KeyPair? = null
    private var tunnelUpAtUptime = 0L
    private var enrolledAtUptime: Long? = null
    private var restartedAtUptime: Long? = null

    @Volatile
    private var uiVisible = false

    private val _state = MutableStateFlow(
        VpnState(
            status = if (currentServer() == null) Status.SETUP else Status.DISCONNECTED,
            autoConnect = platform.autoConnect,
            server = ServerInfo(url = currentServer()?.url),
        )
    )
    val state: StateFlow<VpnState> = _state.asStateFlow()

    init {
        // Show the known server name and address before the first connection of this process.
        command {
            val server = currentServer() ?: return@command
            storedEnrollment(server, loadIdentity())?.let { dispatch(Event.Enrolled(it)) }
        }
    }

    // ---- Commands (callable from any thread) ----------------------------------------------

    /** The user asked to connect. Clears a previous "stay disconnected" choice. */
    fun connect(): Job = command {
        platform.userDisconnected = false
        startSession(userInitiated = true)
    }

    /** The user asked to disconnect. This sticks, across reboots, until the user connects again. */
    fun disconnect(): Job = command {
        platform.userDisconnected = true
        stopSession()
    }

    fun setAutoConnect(enabled: Boolean): Job = command {
        platform.autoConnect = enabled
        dispatch(Event.AutoConnectChanged(enabled))
    }

    /** Sets the server from whatever the UI passed: a URL or any invite form, plus an optional key. */
    fun setServer(input: String, enrollKey: String): Job = command {
        val parsed = Invite.parse(input)
        val explicitKey = enrollKey.trim()
        val key = if (explicitKey.isEmpty()) parsed?.enrollKey else Invite.normalizeEnrollKey(explicitKey)
        if (parsed == null || (explicitKey.isNotEmpty() && key == null)) {
            dispatch(Event.InputRejected(platform.errorText(ErrorCode.INVALID_SERVER)))
        } else {
            applyServer(parsed.copy(enrollKey = key))
        }
    }

    /** Switches to an already validated server (a confirmed invite link) and connects. */
    fun useServer(server: ServerRef): Job = command { applyServer(server) }

    /**
     * Connects if the app is meant to be connected: a server is known, auto-connect is on and
     * the user has not disconnected by hand. Called when the UI appears and after boot.
     */
    fun autoStart(): Job = command {
        val waitingForUser = _state.value.status == Status.PERMISSION && platform.consentPrompted
        if (wantsAutoConnect() && !waitingForUser) startSession(userInitiated = false)
    }

    /** Whether a reboot or app update should bring the tunnel back. Safe to call from any thread. */
    fun wantsAutoConnect(): Boolean =
        platform.autoConnect && !platform.userDisconnected && currentServer() != null

    /**
     * The system started the VPN service on its own: the user enabled "Always-on VPN" for this
     * app in the system settings, or Android restarted the service after killing the process.
     * Both are explicit, system-level wishes for the tunnel to be up, so this connects even when
     * in-app auto-connect is off.
     */
    fun onAlwaysOnTriggered(): Job = command { startSession(userInitiated = false) }

    fun onConsentResult(granted: Boolean): Job = command {
        if (granted) startSession(userInitiated = true)
    }

    /** The device has no system VPN consent dialog at all. */
    fun onConsentUnavailable(): Job = command {
        dispatch(Event.Failed(platform.errorText(ErrorCode.VPN_UNAVAILABLE)))
    }

    /** Statistics are polled faster while the UI is visible; becoming visible also resumes auto-connect. */
    fun setUiVisible(visible: Boolean) {
        uiVisible = visible
        signals.trySend(Signal.POKE)
        if (visible) autoStart()
    }

    /**
     * True while the UI is expected to open the OS VPN consent dialog: the user pressed connect,
     * or this is the very first automatic connection attempt. A flow of its own, because
     * [state] may go "permission -> connecting -> permission" faster than an observer sees it.
     */
    val consentRequested: StateFlow<Boolean> = _consentRequested.asStateFlow()

    /** Claims the pending consent request; true for exactly one caller. */
    fun takeConsentRequest(): Boolean = _consentRequested.compareAndSet(expect = true, update = false)

    fun onConsentDialogShown() {
        platform.consentPrompted = true
    }

    /** A real network appeared or disappeared. */
    fun onNetworkChanged() {
        signals.trySend(Signal.NETWORK)
    }

    /** The system tore the tunnel down: another VPN app took over, or the user disconnected it in system settings. */
    fun onTunnelRevoked() {
        signals.trySend(Signal.REVOKED)
    }

    /**
     * Used after boot: starts the automatic connection and suspends until it is established or
     * given up on, or until [timeoutMs] has passed.
     */
    suspend fun restoreAfterBoot(timeoutMs: Long) {
        autoStart().join()
        withTimeoutOrNull(timeoutMs) {
            combine(state, sessionActive) { state, active -> state.status == Status.CONNECTED || !active }.first { it }
        }
    }

    // ---- Session lifecycle ------------------------------------------------------------------

    private fun command(block: suspend () -> Unit): Job = scope.launch { commands.withLock { block() } }

    private fun dispatch(event: Event) = _state.update { reduce(it, event) }

    private fun currentServer(): ServerRef? = platform.customServer ?: bakedServer

    private suspend fun applyServer(server: ServerRef) {
        if (server != currentServer()) {
            stopSession()
            platform.customServer = server
            platform.removeSecret(SECRET_ENROLLMENT)
            enrolledAtUptime = null
            dispatch(Event.ServerChanged(server.url))
        }
        platform.userDisconnected = false
        startSession(userInitiated = true)
    }

    private suspend fun startSession(userInitiated: Boolean) {
        val server = currentServer() ?: return
        session?.let { running ->
            if (running.isActive) {
                // Already connecting or connected: nothing to do. Otherwise the session is
                // waiting out a backoff after an error, and the caller wants a retry now.
                if (_state.value.tunnelActive) return
                running.cancelAndJoin()
            }
        }
        while (signals.tryReceive().isSuccess) Unit
        traffic.reset()
        dispatch(Event.SessionStarted)
        sessionActive.value = true
        session = scope.launch {
            try {
                runSession(server, userInitiated)
            } finally {
                sessionActive.value = false
            }
        }
    }

    private suspend fun stopSession() {
        dispatch(Event.Disconnecting)
        session?.cancelAndJoin()
        session = null
        platform.tunnelDown()
        dispatch(Event.Disconnected)
    }

    /** One session = "the tunnel should be up" until the user, the system or a fatal error ends it. */
    private suspend fun runSession(server: ServerRef, userInitiated: Boolean) {
        val backoff = Backoff()
        var failures = 0
        while (true) {
            try {
                if (!platform.hasVpnConsent()) throw ConsentRequiredException()
                runTunnel(server, onConnected = { failures = 0 })
                // runTunnel returns only when the system revoked the VPN. Treat it like a manual
                // disconnect so the app does not fight another VPN app or the system settings.
                platform.userDisconnected = true
                platform.tunnelDown()
                dispatch(Event.Disconnected)
                return
            } catch (e: CancellationException) {
                throw e
            } catch (e: ConsentRequiredException) {
                currentCoroutineContext().ensureActive()
                platform.tunnelDown()
                if (userInitiated || !platform.consentPrompted) _consentRequested.value = true
                dispatch(Event.PermissionRequired)
                return
            } catch (e: VpnFailure) {
                // A blocking call that fails while the session is being cancelled surfaces its
                // own exception; a cancelled session must end quietly, not report an error.
                currentCoroutineContext().ensureActive()
                platform.log("Connection attempt failed: ${e.code.code}", e.cause)
                platform.tunnelDown()
                dispatch(Event.Failed(platform.errorText(e.code)))
                if (!e.retryable) return
                val wait = maxOf(backoff.delayMs(failures++), e.retryAfterMs)
                // A server-imposed delay is honoured in full; everything else is retried as soon
                // as a network shows up.
                awaitRetry(wait, wakeOnNetwork = e.retryAfterMs == 0L)
                dispatch(Event.Reconnecting)
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                platform.log("Unexpected tunnel failure", e)
                platform.tunnelDown()
                dispatch(Event.Failed(platform.errorText(ErrorCode.TUNNEL)))
                return
            }
        }
    }

    /**
     * Enrolls if needed, brings the tunnel up and then watches it for as long as it lives.
     * Returns when the system revokes the VPN; throws [VpnFailure] when the attempt fails.
     */
    private suspend fun runTunnel(server: ServerRef, onConnected: () -> Unit) {
        val keys = loadIdentity()
        var enrollment = storedEnrollment(server, keys) ?: enroll(server, keys)
        // "fresh" = the server confirmed these parameters moments ago, so asking again is pointless.
        var fresh = enrolledAtUptime.let { it != null && platform.uptimeMs() - it < FRESH_ENROLLMENT_MS }
        dispatch(Event.Enrolled(enrollment))
        restartedAtUptime = null
        tunnelUp(keys, enrollment)

        val monitor = HandshakeMonitor()
        val recoveryBackoff = Backoff(baseMs = RECOVERY_MIN_INTERVAL_MS, maxMs = RECOVERY_MAX_INTERVAL_MS)
        var serverKey = Key.fromBase64(enrollment.serverPublicKey)
        var everConnected = false
        var recoverySteps = 0
        var nextRecoveryAt = 0L
        var glitchRetried = false
        var lastHandshake: Long? = null
        var networkChange: NetworkChange? = null

        while (true) {
            when (awaitSignal(pollIntervalMs())) {
                Signal.REVOKED -> {
                    // Restarting the tunnel can, rarely, hand the new tunnel to a service instance
                    // that the system is already destroying; that looks exactly like a revocation
                    // right after our own restart. Retry once before believing it.
                    val restartedAt = restartedAtUptime
                    val soonAfterRestart = restartedAt != null && platform.uptimeMs() - restartedAt <= RESTART_GLITCH_WINDOW_MS
                    if (glitchRetried || !soonAfterRestart) return
                    glitchRetried = true
                    restartTunnel(keys, enrollment)
                    monitor.reset()
                    continue
                }
                Signal.NETWORK -> networkChange = NetworkChange(platform.uptimeMs(), platform.wallMs(), traffic.rxBytes)
                Signal.POKE, null -> Unit
            }

            val stats = platform.tunnelStats(serverKey)
            if (stats != null) traffic.update(stats.rxBytes, stats.txBytes)
            val handshake = stats?.lastHandshakeMs
            if (handshake != null) lastHandshake = handshake
            dispatch(Event.Traffic(traffic.rxBytes, traffic.txBytes, lastHandshake))

            // After the device moved to another network, a tunnel that neither receives anything
            // nor completes a handshake is restarted: this re-resolves the endpoint's DNS name
            // and gives WireGuard fresh sockets.
            networkChange?.let { change ->
                if (platform.uptimeMs() - change.atUptime >= NETWORK_SETTLE_MS) {
                    networkChange = null
                    val silent = traffic.rxBytes == change.rxBytes && (handshake ?: 0) < change.atWall
                    if (silent && everConnected && platform.online) {
                        restartTunnel(keys, enrollment)
                        monitor.reset()
                    }
                }
            }

            when (monitor.observe(platform.wallMs(), platform.uptimeMs(), handshake)) {
                Health.HEALTHY -> {
                    dispatch(Event.Connected(platform.wallMs()))
                    everConnected = true
                    recoverySteps = 0
                    nextRecoveryAt = 0
                    onConnected()
                }

                Health.SUSPECT -> Unit

                Health.STALLED -> {
                    if (_state.value.status == Status.CONNECTED) dispatch(Event.Reconnecting)
                    // Without any network there is nothing to repair: WireGuard reconnects by
                    // itself the moment one appears.
                    if (platform.online && platform.uptimeMs() >= nextRecoveryAt) {
                        when {
                            // Just enrolled and the server still does not answer on UDP.
                            !everConnected && fresh -> throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
                            // First aid for a tunnel that used to work: restart it.
                            everConnected && recoverySteps == 0 -> restartTunnel(keys, enrollment)
                            // Otherwise the server may have forgotten this peer: enroll again.
                            else -> {
                                enrollment = reenroll(server, keys, enrollment, keepOldOnFailure = everConnected)
                                serverKey = Key.fromBase64(enrollment.serverPublicKey)
                                fresh = true
                                dispatch(Event.Enrolled(enrollment))
                            }
                        }
                        nextRecoveryAt = platform.uptimeMs() + recoveryBackoff.delayMs(recoverySteps++)
                        monitor.reset()
                    }
                }
            }
        }
    }

    private suspend fun awaitSignal(timeoutMs: Long): Signal? = withTimeoutOrNull(timeoutMs) { signals.receive() }

    private suspend fun awaitRetry(delayMs: Long, wakeOnNetwork: Boolean) {
        withTimeoutOrNull(delayMs) {
            while (true) {
                if (signals.receive() == Signal.NETWORK && wakeOnNetwork && platform.online) break
            }
        }
    }

    private fun pollIntervalMs(): Long = when {
        _state.value.status != Status.CONNECTED && platform.uptimeMs() - tunnelUpAtUptime < FAST_POLL_WINDOW_MS -> FAST_POLL_MS
        uiVisible -> VISIBLE_POLL_MS
        else -> BACKGROUND_POLL_MS
    }

    // ---- Identity and enrollment ----------------------------------------------------------------

    /**
     * This device's WireGuard key pair. The private key is generated here and never leaves the
     * device. If the stored key is missing or can no longer be decrypted, a new identity is
     * created and the old enrollment (which belongs to the old public key) is dropped.
     */
    private fun loadIdentity(): KeyPair {
        identity?.let { return it }
        val stored = platform.readSecret(SECRET_IDENTITY)?.let {
            try {
                KeyPair(Key.fromBase64(it))
            } catch (e: KeyFormatException) {
                null
            }
        }
        val keys = stored ?: KeyPair().also {
            platform.writeSecret(SECRET_IDENTITY, it.privateKey.toBase64())
            platform.removeSecret(SECRET_ENROLLMENT)
        }
        identity = keys
        return keys
    }

    private fun storedEnrollment(server: ServerRef, keys: KeyPair): Enrollment? {
        val stored = platform.readSecret(SECRET_ENROLLMENT) ?: return null
        return EnrollResponse.restore(stored, server.url, pinnedServerKey, keys.publicKey.toBase64())
    }

    private suspend fun enroll(server: ServerRef, keys: KeyPair): Enrollment {
        val request = EnrollClient.Request(server, keys.publicKey.toBase64(), platform.deviceName, pinnedServerKey)
        val enrollment = enroller.enroll(request)
        platform.writeSecret(SECRET_ENROLLMENT, enrollment.serialize())
        enrolledAtUptime = platform.uptimeMs()
        return enrollment
    }

    /**
     * Asks the server for this peer's parameters again. The tunnel is taken down first: while it
     * is up (and dead) all traffic, including this request, would be routed into it.
     */
    private suspend fun reenroll(
        server: ServerRef,
        keys: KeyPair,
        current: Enrollment,
        keepOldOnFailure: Boolean,
    ): Enrollment {
        platform.tunnelDown()
        val updated = try {
            enroll(server, keys)
        } catch (e: VpnFailure) {
            // A session that was connected keeps its tunnel up between attempts, so traffic
            // does not silently bypass the VPN while the server is unreachable.
            currentCoroutineContext().ensureActive()
            if (!keepOldOnFailure || !e.retryable) throw e
            current
        }
        tunnelUp(keys, updated)
        restartedAtUptime = platform.uptimeMs()
        return updated
    }

    private suspend fun restartTunnel(keys: KeyPair, enrollment: Enrollment) {
        platform.tunnelDown()
        tunnelUp(keys, enrollment)
        restartedAtUptime = platform.uptimeMs()
    }

    private suspend fun tunnelUp(keys: KeyPair, enrollment: Enrollment) {
        platform.tunnelUp(keys, enrollment)
        traffic.tunnelRestarted()
        tunnelUpAtUptime = platform.uptimeMs()
    }

    private enum class Signal { REVOKED, NETWORK, POKE }

    private class NetworkChange(val atUptime: Long, val atWall: Long, val rxBytes: Long)

    companion object {
        const val SECRET_IDENTITY = "identity"
        const val SECRET_ENROLLMENT = "enrollment"

        private const val FAST_POLL_MS = 500L
        private const val FAST_POLL_WINDOW_MS = 20_000L
        private const val VISIBLE_POLL_MS = 2_000L
        private const val BACKGROUND_POLL_MS = 15_000L

        private const val RECOVERY_MIN_INTERVAL_MS = 15_000L
        private const val RECOVERY_MAX_INTERVAL_MS = 60_000L
        private const val NETWORK_SETTLE_MS = 20_000L
        private const val FRESH_ENROLLMENT_MS = 5 * 60_000L
        private const val RESTART_GLITCH_WINDOW_MS = 5_000L
    }
}
