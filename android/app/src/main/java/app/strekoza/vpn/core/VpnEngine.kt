package app.strekoza.vpn.core

import app.strekoza.vpn.core.HandshakeMonitor.Health
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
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
import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyFormatException
import org.amnezia.awg.crypto.KeyPair

/** Counters of the tunnel's single peer, as reported by the AmneziaWG engine. */
data class TunnelStats(val rxBytes: Long, val txBytes: Long, val lastHandshakeMs: Long?)

/** The OS VPN consent is missing (or was withdrawn); only the user can grant it. */
class ConsentRequiredException : Exception()

/** Everything the engine needs from the operating system. Implemented by VpnController. */
interface VpnPlatform {
    // Settings that survive restarts.
    var autoConnect: Boolean
    var userDisconnected: Boolean
    var consentPrompted: Boolean

    /** A server entered by the user or taken from an invite; replaces the baked-in servers. */
    var customServer: ServerRef?

    /** Servers learned from the fleet lists that known servers advertise. */
    var learnedServers: List<String>

    /** The server the user pinned (manual selection), or null for automatic selection. */
    var pinnedServer: String?

    /** The server of the last successful connection. */
    var lastServer: String?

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
 * The VPN state machine: decides which server to use, when to enroll, bring the tunnel up,
 * repair it, switch to another server and give up, and publishes the [VpnState] the UI renders.
 * It contains no Android code, so the whole connection lifecycle is covered by JVM tests with a
 * fake [VpnPlatform] and virtual time.
 *
 * Servers. The known servers are the baked-in list (or the one server the user entered) plus
 * the servers those advertise in their fleet lists. In automatic mode a connection starts with
 * a probe of all of them; the fastest one that completes a handshake is used, and when it stops
 * working the client moves to the next. In manual mode only the pinned server is ever used.
 *
 * One rule runs through all of it: nothing is asked of the network while a tunnel that may be
 * dead is up. Probes and enroll requests would be routed into it, so the tunnel goes down first.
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
    private val prober: ServerProber,
    bakedServers: List<ServerRef>,
    private val pinnedServerKeys: Set<String>,
) {
    private val bakedServers = bakedServers.distinctBy { it.url }.take(MAX_SERVERS)
    private val commands = Mutex()
    private val signals = Channel<Signal>(Channel.UNLIMITED)
    private val sessionActive = MutableStateFlow(false)
    private val _consentRequested = MutableStateFlow(false)
    private val traffic = TrafficCounter()
    private val enrollments = EnrollmentStore(platform, pinnedServerKeys)
    private val records = HashMap<String, ServerRecord>()

    private var session: Job? = null
    private var refresh: Job? = null
    private var identity: KeyPair? = null
    private var activeUrl: String? = null
    private var probedOnce = false
    /** Whether this engine brought a tunnel up and has not taken it down since. */
    private var tunnelIsUp = false
    private var tunnelUpAtUptime = 0L
    private var tunnelDownAtUptime: Long? = null

    /** Set while the tunnel that is up replaced another one moments before; see the REVOKED handling in runTunnel. */
    private var restartedAtUptime: Long? = null

    @Volatile
    private var uiVisible = false

    private val _state = MutableStateFlow(
        VpnState(
            status = if (knownServers().isEmpty()) Status.SETUP else Status.DISCONNECTED,
            autoConnect = platform.autoConnect,
            server = ServerInfo(url = idleServer()?.url),
            servers = knownServers().map { ServerEntry(it.url) },
            serverMode = if (pinnedServer() != null) ServerMode.MANUAL else ServerMode.AUTO,
        )
    )
    val state: StateFlow<VpnState> = _state.asStateFlow()

    init {
        // Show what is already known about the servers before the first connection of this process.
        command {
            val known = knownServers()
            if (known.isEmpty()) return@command
            val ownKey = loadIdentity().publicKey.toBase64()
            for (server in known) enrollments.get(server.url, ownKey)?.let { record(server.url).describe(it) }
            showIdleServer()
            publishServers()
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
     * Pins one of the known servers (manual mode), or returns to automatic selection when [url]
     * is null or blank. A URL that is not a known server is ignored.
     *
     * Pinning another server than the one in use switches to it at once. Returning to automatic
     * mode while connected only lifts the pin: a working tunnel is left alone. Neither connects
     * a client the user has disconnected.
     */
    fun selectServer(url: String?): Job = command {
        val text = url?.trim().orEmpty()
        if (text.isEmpty()) {
            val wasManual = pinnedServer() != null
            platform.pinnedServer = null
            if (!wasManual) return@command
            when {
                !sessionActive.value -> {
                    showIdleServer()
                    publishServers()
                }
                // A session still trying (or waiting to retry) the pinned server starts over,
                // now free to pick any server.
                _state.value.status != Status.CONNECTED -> restartSession()
                else -> publishServers()
            }
            return@command
        }
        val server = knownServers().firstOrNull { it.url == (Invite.parseOrigin(text) ?: text) }
        if (server == null) {
            // The UI only offers servers from the published list, so this is a list that went
            // stale in between. Nothing changes; publishing again brings the UI up to date.
            platform.log("Ignoring the selection of an unknown server", null)
            publishServers()
            return@command
        }
        platform.pinnedServer = server.url
        when {
            !sessionActive.value -> {
                showIdleServer()
                publishServers()
            }
            activeUrl == server.url && _state.value.tunnelActive -> publishServers()
            else -> restartSession()
        }
    }

    /**
     * Probes every known server again: latency, reachability, fleet lists. Does nothing while a
     * session is running - its tunnel is up or about to be, so a probe would travel through the
     * tunnel (or into a dead one) and measure nothing useful; the session probes by itself
     * whenever it has to choose a server.
     */
    fun refreshServers(): Job = command { startRefresh() }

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
        platform.autoConnect && !platform.userDisconnected && rootServers().isNotEmpty()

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

    /**
     * Statistics are polled faster while the UI is visible; becoming visible also resumes
     * auto-connect and, the first time in a process that stays disconnected, fills the server
     * list with measurements.
     */
    fun setUiVisible(visible: Boolean) {
        uiVisible = visible
        signals.trySend(Signal.POKE)
        if (visible) {
            autoStart()
            // Not before the user has agreed to the VPN: until then nothing is sent anywhere.
            command { if (!probedOnce && platform.hasVpnConsent()) startRefresh() }
        }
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

    // ---- Known servers ------------------------------------------------------------------------

    /** What this process has learned about one server. Nothing here outlives the process. */
    private class ServerRecord {
        val cooldown = Cooldown()

        /** Outcome of the last probe; null before the first one. */
        var reachable: Boolean? = null

        /**
         * The last probe got an answer, and the answer rules the server out for this build:
         * another protocol, or a newer generation of the tunnel parameters.
         */
        var unusable = false
        var latencyMs: Long? = null
        var name: String? = null
        var location: String? = null
        var endpoint: String? = null

        /** When the server last issued or confirmed this device's parameters. */
        var enrolledAtUptime: Long? = null

        /** A rate-limited server asked not to be sent enroll requests before this time. */
        var enrollNotBeforeUptime = 0L

        /** Why the server was last given up on; null after a successful connection. */
        var lastFailure: VpnFailure? = null

        fun describe(enrollment: Enrollment) {
            enrollment.serverName?.let { name = it }
            enrollment.serverLocation?.let { location = it }
            endpoint = enrollment.endpoint
        }
    }

    private fun record(url: String): ServerRecord = records.getOrPut(url) { ServerRecord() }

    /** The servers everything else is derived from: the user's own choice, else the baked-in list. */
    private fun rootServers(): List<ServerRef> = platform.customServer?.let(::listOf) ?: bakedServers

    /**
     * Root servers plus the ones learned from their fleet lists. A fleet shares one enroll key,
     * so learned servers are enrolled with the key of the roots. The pinned server keys apply
     * to every one of them alike.
     */
    private fun knownServers(): List<ServerRef> {
        val roots = rootServers()
        if (roots.isEmpty()) return emptyList()
        val fleetKey = roots.first().enrollKey
        val learned = platform.learnedServers
            .filter { it.startsWith(HTTPS) && Invite.parseOrigin(it) == it }
            .map { ServerRef(it, fleetKey) }
        return (roots + learned).distinctBy { it.url }.take(MAX_SERVERS)
    }

    /** The pinned server, as long as it is still one of the known servers. */
    private fun pinnedServer(): ServerRef? =
        platform.pinnedServer?.let { url -> knownServers().firstOrNull { it.url == url } }

    /** The server shown while nothing is connected: where a connection would most likely go. */
    private fun idleServer(): ServerRef? {
        val known = knownServers()
        return pinnedServer() ?: known.firstOrNull { it.url == platform.lastServer } ?: known.firstOrNull()
    }

    private fun showIdleServer() {
        val server = idleServer() ?: return
        dispatch(Event.ActiveServer(describe(server.url)))
        enrollments.get(server.url, loadIdentity().publicKey.toBase64())?.let { dispatch(Event.Enrolled(it)) }
    }

    private fun describe(url: String): ServerInfo =
        record(url).let { ServerInfo(url = url, name = it.name, location = it.location, endpoint = it.endpoint) }

    private fun publishServers() {
        val now = platform.uptimeMs()
        val entries = knownServers().map { server ->
            val record = record(server.url)
            ServerEntry(
                url = server.url,
                name = record.name,
                location = record.location,
                latencyMs = record.latencyMs,
                status = when {
                    server.url == activeUrl -> ServerStatus.ACTIVE
                    record.cooldown.isActive(now) || record.reachable == false -> ServerStatus.DOWN
                    record.reachable == true -> ServerStatus.AVAILABLE
                    else -> ServerStatus.UNKNOWN
                },
            )
        }
        dispatch(Event.Servers(entries, if (pinnedServer() != null) ServerMode.MANUAL else ServerMode.AUTO))
    }

    /**
     * Adds what [from] advertises to the learned servers. Only a list received over HTTPS counts,
     * only https:// entries are taken, and the total stays capped: a list is a hint about where
     * else the same operator can be reached, and it must not be forgeable on the way.
     */
    private fun learn(from: ServerRef, advertised: List<String>) {
        if (!from.url.startsWith(HTTPS)) return
        val known = knownServers().mapTo(HashSet()) { it.url }
        val learned = platform.learnedServers.toMutableList()
        for (url in advertised) {
            if (known.size >= MAX_SERVERS) break
            if (!url.startsWith(HTTPS) || !known.add(url)) continue
            learned += url
        }
        if (learned.size != platform.learnedServers.size) platform.learnedServers = learned
    }

    // ---- Probing --------------------------------------------------------------------------------

    private sealed interface Probe {
        class Answered(val description: ServerDescription, val latencyMs: Long) : Probe
        class Failed(val failure: VpnFailure) : Probe
    }

    private fun startRefresh() {
        val known = knownServers()
        if (known.isEmpty() || sessionActive.value || refresh?.isActive == true) return
        refresh = scope.launch { probe(known) }
    }

    /**
     * Asks [servers] concurrently to describe themselves and records how long each took.
     * Servers that turn up in a fleet list for the first time are probed right away (in a
     * further round), so that the very first connection can already choose among all of them.
     */
    private suspend fun probe(servers: List<ServerRef>) {
        var pending = servers
        var rounds = 0
        while (pending.isNotEmpty() && rounds++ < MAX_PROBE_ROUNDS) {
            val knownBefore = knownServers().mapTo(HashSet()) { it.url }
            val results = coroutineScope {
                pending.map { server -> async { server to probeOne(server) } }.awaitAll()
            }
            val someoneAnswered = results.any { it.second is Probe.Answered }
            val now = platform.uptimeMs()
            for ((server, result) in results) {
                val record = record(server.url)
                when (result) {
                    is Probe.Answered -> {
                        record.reachable = true
                        record.unusable = false
                        record.latencyMs = result.latencyMs
                        result.description.name?.let { record.name = it }
                        result.description.location?.let { record.location = it }
                        learn(server, result.description.servers)
                    }

                    is Probe.Failed -> {
                        record.reachable = false
                        record.unusable = result.failure.code == ErrorCode.BAD_RESPONSE || result.failure.code == ErrorCode.UPDATE_REQUIRED
                        record.latencyMs = null
                        record.lastFailure = result.failure
                        // When nobody answers, the device's own network is the likelier culprit
                        // than every server at once: nobody is penalised for that.
                        if (someoneAnswered && platform.online) record.cooldown.fail(now)
                    }
                }
            }
            pending = knownServers().filter { it.url !in knownBefore }
        }
        probedOnce = true
        publishServers()
    }

    private suspend fun probeOne(server: ServerRef): Probe {
        val startedAt = platform.uptimeMs()
        return try {
            val description = withTimeoutOrNull(PROBE_TIMEOUT_MS) { prober.probe(server.url) }
                ?: return Probe.Failed(VpnFailure(ErrorCode.NETWORK, retryable = true))
            Probe.Answered(description, platform.uptimeMs() - startedAt)
        } catch (e: CancellationException) {
            throw e
        } catch (e: VpnFailure) {
            Probe.Failed(e)
        } catch (e: Exception) {
            platform.log("Unexpected probe failure", e)
            Probe.Failed(VpnFailure(ErrorCode.NETWORK, retryable = true, cause = e))
        }
    }

    /**
     * Automatic selection: probes the servers worth probing and returns them in the order in
     * which they should be tried (see [ServerRanking.order]). Servers in a cooldown are neither
     * probed nor tried, unless all of them are.
     */
    private suspend fun rankedServers(): List<ServerRef> {
        val now = platform.uptimeMs()
        val before = knownServers()
        val cooling = before.filter { record(it.url).cooldown.isActive(now) }.mapTo(HashSet()) { it.url }
        probe(if (cooling.size == before.size) before else before.filter { it.url !in cooling })

        val known = knownServers()
        val ownKey = loadIdentity().publicKey.toBase64()
        val order = ServerRanking.order(
            known.map { server ->
                val record = record(server.url)
                ServerRanking.Candidate(
                    url = server.url,
                    latencyMs = record.latencyMs.takeIf { record.reachable == true },
                    // Stored parameters are worth a try when the server merely did not answer the
                    // probe, not when it answered that this build cannot use it.
                    hasEnrollment = !record.unusable && enrollments.get(server.url, ownKey) != null,
                    coolingDown = server.url in cooling,
                )
            },
            platform.online,
        )
        return order.mapNotNull { url -> known.firstOrNull { it.url == url } }
    }

    // ---- Session lifecycle ------------------------------------------------------------------

    private fun command(block: suspend () -> Unit): Job = scope.launch { commands.withLock { block() } }

    private fun dispatch(event: Event) = _state.update { reduce(it, event) }

    private suspend fun applyServer(server: ServerRef) {
        val known = knownServers().firstOrNull { it.url == server.url }
        // An invite for a server that is already known (with the same key, or none) changes
        // nothing: the fleet stays as it is and the client just connects.
        val alreadyKnown = known != null && (server.enrollKey == null || server.enrollKey == known.enrollKey)
        if (!alreadyKnown) {
            stopSession()
            refresh?.cancelAndJoin()
            platform.customServer = server
            platform.learnedServers = emptyList()
            platform.pinnedServer = null
            platform.lastServer = null
            enrollments.clear()
            records.clear()
            probedOnce = false
            dispatch(Event.ServerChanged(server.url))
            publishServers()
        }
        platform.userDisconnected = false
        startSession(userInitiated = true)
    }

    private suspend fun startSession(userInitiated: Boolean) {
        if (knownServers().isEmpty()) return
        session?.let { running ->
            if (running.isActive) {
                // Already connecting or connected: nothing to do. Otherwise the session is
                // waiting out a backoff after an error, and the caller wants a retry now.
                if (_state.value.tunnelActive) return
                running.cancelAndJoin()
            }
        }
        // The session measures the servers itself, with nothing else in the way.
        refresh?.cancelAndJoin()
        while (signals.tryReceive().isSuccess) Unit
        traffic.reset()
        dispatch(Event.SessionStarted)
        sessionActive.value = true
        session = scope.launch {
            try {
                runSession(userInitiated)
            } finally {
                sessionActive.value = false
            }
        }
    }

    private suspend fun stopSession() {
        dispatch(Event.Disconnecting)
        session?.cancelAndJoin()
        session = null
        tunnelDown()
        dispatch(Event.Disconnected)
        releaseActiveServer()
    }

    /** Ends the running session and starts a new one right away; used when the server choice changed. */
    private suspend fun restartSession() {
        session?.cancelAndJoin()
        session = null
        tunnelDown()
        releaseActiveServer()
        startSession(userInitiated = true)
    }

    private fun releaseActiveServer() {
        activeUrl = null
        publishServers()
    }

    /** One session = "the tunnel should be up" until the user, the system or a fatal error ends it. */
    private suspend fun runSession(userInitiated: Boolean) {
        val backoff = Backoff(baseMs = RETRY_MIN_INTERVAL_MS, maxMs = RETRY_MAX_INTERVAL_MS)
        var failures = 0
        // The server that last carried this session's traffic, if any did.
        var lastGood: ServerRef? = null
        while (true) {
            try {
                if (!platform.hasVpnConsent()) throw ConsentRequiredException()
                runServers(onConnected = { server ->
                    failures = 0
                    lastGood = server
                })
                // runServers returns only when the system revoked the VPN. Treat it like a manual
                // disconnect so the app does not fight another VPN app or the system settings.
                endRevoked()
                return
            } catch (e: CancellationException) {
                throw e
            } catch (e: ConsentRequiredException) {
                currentCoroutineContext().ensureActive()
                tunnelDown()
                if (userInitiated || !platform.consentPrompted) _consentRequested.value = true
                dispatch(Event.PermissionRequired)
                releaseActiveServer()
                return
            } catch (e: VpnFailure) {
                // A blocking call that fails while the session is being cancelled surfaces its
                // own exception; a cancelled session must end quietly, not report an error.
                currentCoroutineContext().ensureActive()
                platform.log("Connection attempt failed: ${e.code.code}", e.cause)
                tunnelDown()
                dispatch(Event.Failed(platform.errorText(e.code).copy(retrying = e.retryable)))
                releaseActiveServer()
                if (!e.retryable) return
                val wait = maxOf(backoff.delayMs(failures++), e.retryAfterMs)
                val holding = lastGood?.let { holdTunnel(it) } == true
                // A server-imposed delay is honoured in full; everything else is retried as soon
                // as a network shows up.
                val revoked = awaitRetry(wait, wakeOnNetwork = e.retryAfterMs == 0L, holding = holding)
                if (revoked) {
                    endRevoked()
                    return
                }
                // The next round of probes and enroll requests must not run into the held tunnel.
                tunnelDown()
                dispatch(Event.Reconnecting)
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                platform.log("Unexpected tunnel failure", e)
                tunnelDown()
                dispatch(Event.Failed(platform.errorText(ErrorCode.TUNNEL)))
                releaseActiveServer()
                return
            }
        }
    }

    private suspend fun endRevoked() {
        platform.userDisconnected = true
        tunnelDown()
        dispatch(Event.Disconnected)
        releaseActiveServer()
    }

    /**
     * Once a session has carried traffic, the pauses between attempts are spent with a tunnel
     * up: the device's traffic must not quietly flow around a VPN the user believes to be on,
     * and a running VPN service is also what keeps Android from freezing the app (and with it
     * the retries) in the background. The tunnel goes to the server that last worked. Until an
     * attempt succeeds nothing gets through it; the user can end that by disconnecting.
     *
     * A session that has not connected yet has promised nothing and waits with the tunnel down.
     *
     * @return whether a tunnel is up now
     */
    private suspend fun holdTunnel(server: ServerRef): Boolean {
        val keys = loadIdentity()
        val enrollment = enrollments.get(server.url, keys.publicKey.toBase64()) ?: return false
        return try {
            tunnelUp(keys, enrollment)
            true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Not worth reporting on top of the failure already shown; the wait goes on without.
            platform.log("Could not hold the tunnel during the retry pause", e)
            tunnelDown()
            false
        }
    }

    /**
     * Goes through the servers until one of them carries the tunnel, and stays with it for as
     * long as it works. Returns when the system revokes the VPN; throws the [VpnFailure] to
     * report when there is no server left to try.
     */
    private suspend fun runServers(onConnected: (ServerRef) -> Unit) {
        while (true) {
            val pinned = pinnedServer()
            val candidates = if (pinned != null) listOf(pinned) else rankedServers()
            var switching = false
            for (server in candidates) {
                var wasConnected = false
                try {
                    runTunnel(server) {
                        wasConnected = true
                        onConnected(server)
                    }
                    return
                } catch (e: VpnFailure) {
                    currentCoroutineContext().ensureActive()
                    // Trouble on this device (the VPN service would not start, say) is no
                    // reason to try another server; the session deals with it.
                    if (!e.code.blamesServer) throw e
                    platform.log("Server ${server.displayHost} failed: ${e.code.code}", e.cause)
                    // The old tunnel is gone before anything else is asked of the network.
                    tunnelDown()
                    noteFailure(server, e)
                    releaseActiveServer()
                    // A server that had been working may have failed hours after the others were
                    // last measured: choose again from fresh probes instead of an old ranking.
                    if (wasConnected && pinned == null && knownServers().size > 1) {
                        switching = true
                        break
                    }
                }
            }
            if (!switching) throw exhausted(pinned)
        }
    }

    private fun noteFailure(server: ServerRef, failure: VpnFailure) {
        val record = record(server.url)
        record.lastFailure = failure
        // Without any network the failure says nothing about the server.
        if (!platform.online) return
        val now = platform.uptimeMs()
        if (failure.code == ErrorCode.RATE_LIMITED) record.cooldown.holdOff(now, failure.retryAfterMs)
        else record.cooldown.fail(now)
    }

    /** The failure to report after every candidate has failed. */
    private fun exhausted(pinned: ServerRef?): VpnFailure {
        if (!platform.online) return VpnFailure(ErrorCode.NETWORK, retryable = true)
        val known = knownServers()
        // With a single server in play its own failure is the most useful thing to show.
        val only = pinned ?: known.singleOrNull()
        if (only != null) return record(only.url).lastFailure ?: VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
        val failures = known.map { record(it.url).lastFailure }
        if (failures.all { it != null && !it.retryable }) {
            // Every server refused for good (wrong invite key, app too old): waiting changes
            // nothing, so the session stops instead of knocking on the same doors forever.
            // When the reasons differ, "update the app" is the one the user can act on.
            val codes = failures.mapNotNull { it?.code }.distinct()
            val code = codes.singleOrNull() ?: ErrorCode.UPDATE_REQUIRED.takeIf { it in codes } ?: ErrorCode.ALL_SERVERS_DOWN
            return VpnFailure(code, retryable = false)
        }
        return VpnFailure(ErrorCode.ALL_SERVERS_DOWN, retryable = true)
    }

    private enum class Phase {
        /** The tunnel just came up on this server; no handshake seen yet. */
        FIRST_HANDSHAKE,
        CONNECTED,

        /** A tunnel that had stopped answering was restarted. */
        RESTARTED,

        /** The server was asked for this device's parameters again and the tunnel restarted with them. */
        REENROLLED,
    }

    /**
     * Enrolls with [server] if needed, brings the tunnel up and then watches it for as long as
     * it lives. Returns when the system revokes the VPN; throws [VpnFailure] when the server has
     * to be given up on.
     *
     * A handshake is the only proof that a server works: its HTTPS API may answer while its UDP
     * port is filtered. Every (re)start of the tunnel therefore gets [HANDSHAKE_WAIT_MS] to
     * produce one, and what happens when it does not depends on how the tunnel got there:
     *  - first start with stored parameters: the server may have forgotten this device, so the
     *    parameters are requested again, once;
     *  - first start with parameters the server issued moments ago: the server is given up on;
     *  - a connected tunnel that went silent for three minutes: restart, then re-enroll, then
     *    give up.
     */
    private suspend fun runTunnel(server: ServerRef, onConnected: () -> Unit) {
        val keys = loadIdentity()
        val record = record(server.url)
        activeUrl = server.url
        dispatch(Event.ActiveServer(describe(server.url)))
        publishServers()

        var enrollment = enrollments.get(server.url, keys.publicKey.toBase64()) ?: enroll(server, keys)
        record.describe(enrollment)
        dispatch(Event.Enrolled(enrollment))
        tunnelUp(keys, enrollment)

        val monitor = HandshakeMonitor()
        var serverKey = Key.fromBase64(enrollment.serverPublicKey)
        var phase = Phase.FIRST_HANDSHAKE
        var deadline = platform.uptimeMs() + HANDSHAKE_WAIT_MS
        var everConnected = false
        var glitchRetried = false
        var lastHandshake: Long? = null
        var networkChange: NetworkChange? = null

        while (true) {
            when (awaitSignal(pollIntervalMs())) {
                Signal.REVOKED -> {
                    // Restarting the tunnel can, rarely, hand the new tunnel to a service instance
                    // that the system is already destroying; that looks exactly like a revocation
                    // right after our own restart. Retry once before believing it.
                    if (glitchRetried || !restartedJustNow()) return
                    glitchRetried = true
                    restartTunnel(keys, enrollment)
                    monitor.reset()
                    if (phase != Phase.CONNECTED) deadline = platform.uptimeMs() + HANDSHAKE_WAIT_MS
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
            // and gives the engine fresh sockets.
            networkChange?.let { change ->
                if (platform.uptimeMs() - change.atUptime >= NETWORK_SETTLE_MS) {
                    networkChange = null
                    val silent = traffic.rxBytes == change.rxBytes && (handshake ?: 0) < change.atWall
                    if (silent && phase == Phase.CONNECTED && platform.online) {
                        restartTunnel(keys, enrollment)
                        monitor.reset()
                    }
                }
            }

            val health = monitor.observe(platform.wallMs(), platform.uptimeMs(), handshake)
            if (health == Health.HEALTHY) {
                if (phase != Phase.CONNECTED) {
                    phase = Phase.CONNECTED
                    record.cooldown.clear()
                    record.lastFailure = null
                    record.reachable = true
                    platform.lastServer = server.url
                    publishServers()
                }
                dispatch(Event.Connected(platform.wallMs()))
                everConnected = true
                onConnected()
                continue
            }

            if (phase == Phase.CONNECTED) {
                if (health != Health.STALLED) continue
                if (_state.value.status == Status.CONNECTED) dispatch(Event.Reconnecting)
                // Without any network there is nothing to repair: the engine reconnects by
                // itself the moment one appears.
                if (!platform.online) continue
                // First aid for a tunnel that used to work: restart it.
                restartTunnel(keys, enrollment)
                monitor.reset()
                phase = Phase.RESTARTED
                deadline = platform.uptimeMs() + HANDSHAKE_WAIT_MS
                continue
            }

            if (platform.uptimeMs() < deadline) continue
            val enrolledAt = record.enrolledAtUptime
            val justEnrolled = enrolledAt != null && platform.uptimeMs() - enrolledAt < FRESH_ENROLLMENT_MS
            when {
                // The network went away in the middle of a repair: nothing can be concluded
                // about the server. The tunnel stays up and the wait goes on.
                everConnected && !platform.online -> continue
                // The server confirmed these parameters moments ago and still does not answer
                // on UDP; so did a server that was just asked again.
                phase == Phase.REENROLLED || (phase == Phase.FIRST_HANDSHAKE && justEnrolled) ->
                    throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
                // Otherwise the server may have forgotten this device: ask once more.
                else -> {
                    enrollment = reenroll(server, keys, enrollment)
                    record.describe(enrollment)
                    serverKey = Key.fromBase64(enrollment.serverPublicKey)
                    dispatch(Event.Enrolled(enrollment))
                    monitor.reset()
                    phase = Phase.REENROLLED
                    deadline = platform.uptimeMs() + HANDSHAKE_WAIT_MS
                }
            }
        }
    }

    private suspend fun awaitSignal(timeoutMs: Long): Signal? = withTimeoutOrNull(timeoutMs) { signals.receive() }

    /**
     * Waits out the pause before the next attempt.
     *
     * @param holding a tunnel is being held up meanwhile (see [holdTunnel])
     * @return true when the system revoked that tunnel: the user, or another VPN app, wants it gone
     */
    private suspend fun awaitRetry(delayMs: Long, wakeOnNetwork: Boolean, holding: Boolean): Boolean =
        withTimeoutOrNull(delayMs) {
            var revoked: Boolean? = null
            while (revoked == null) {
                when (signals.receive()) {
                    Signal.NETWORK -> if (wakeOnNetwork && platform.online) revoked = false
                    // Right after the tunnel was restarted this may be the old one going away
                    // (see runTunnel); then the wait simply goes on.
                    Signal.REVOKED -> if (holding && !restartedJustNow()) revoked = true
                    Signal.POKE -> Unit
                }
            }
            revoked
        } ?: false

    private fun restartedJustNow(): Boolean =
        restartedAtUptime.let { it != null && platform.uptimeMs() - it <= RESTART_GLITCH_WINDOW_MS }

    private fun pollIntervalMs(): Long = when {
        _state.value.status != Status.CONNECTED && platform.uptimeMs() - tunnelUpAtUptime < FAST_POLL_WINDOW_MS -> FAST_POLL_MS
        uiVisible -> VISIBLE_POLL_MS
        else -> BACKGROUND_POLL_MS
    }

    // ---- Identity and enrollment ----------------------------------------------------------------

    /**
     * This device's key pair, the same for every server. The private key is generated here and
     * never leaves the device. If the stored key is missing or can no longer be decrypted, a new
     * identity is created and the old enrollments (which belong to the old public key) are dropped.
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
            enrollments.clear()
        }
        identity = keys
        return keys
    }

    private suspend fun enroll(server: ServerRef, keys: KeyPair): Enrollment {
        val record = record(server.url)
        val holdOff = record.enrollNotBeforeUptime - platform.uptimeMs()
        // The server asked for a pause; it is honoured without sending anything.
        if (holdOff > 0) throw VpnFailure(ErrorCode.RATE_LIMITED, retryable = true, retryAfterMs = holdOff)
        val request = EnrollClient.Request(server, keys.publicKey.toBase64(), platform.deviceName, pinnedServerKeys)
        val enrollment = try {
            enroller.enroll(request)
        } catch (e: VpnFailure) {
            if (e.code == ErrorCode.RATE_LIMITED) record.enrollNotBeforeUptime = platform.uptimeMs() + e.retryAfterMs
            throw e
        }
        enrollments.put(enrollment)
        record.enrolledAtUptime = platform.uptimeMs()
        return enrollment
    }

    /**
     * Asks the server for this peer's parameters again. The tunnel is taken down first: while it
     * is up (and dead) all traffic, including this request, would be routed into it.
     *
     * A server that now refuses the enroll key (the operator may have changed it since this
     * device enrolled) does not invalidate what the device already holds: the tunnel comes back
     * up with the parameters it had.
     */
    private suspend fun reenroll(server: ServerRef, keys: KeyPair, current: Enrollment): Enrollment {
        tunnelDown()
        val updated = try {
            enroll(server, keys)
        } catch (e: VpnFailure) {
            currentCoroutineContext().ensureActive()
            if (e.code != ErrorCode.ENROLL_KEY_INVALID && e.code != ErrorCode.ENROLL_KEY_REQUIRED) throw e
            current
        }
        tunnelUp(keys, updated)
        return updated
    }

    private suspend fun restartTunnel(keys: KeyPair, enrollment: Enrollment) {
        tunnelDown()
        tunnelUp(keys, enrollment)
    }

    private suspend fun tunnelDown() {
        if (tunnelIsUp) tunnelDownAtUptime = platform.uptimeMs()
        tunnelIsUp = false
        platform.tunnelDown()
    }

    private suspend fun tunnelUp(keys: KeyPair, enrollment: Enrollment) {
        try {
            platform.tunnelUp(keys, enrollment)
        } catch (e: VpnFailure) {
            // Parameters the tunnel library refuses are of no use to anybody: forget them.
            if (e.code == ErrorCode.BAD_RESPONSE) enrollments.remove(enrollment.serverUrl)
            throw e
        }
        traffic.tunnelRestarted()
        val now = platform.uptimeMs()
        tunnelIsUp = true
        tunnelUpAtUptime = now
        // A tunnel that comes up on the heels of another one is a restart, whatever the reason
        // for it was (repair, new parameters, another server).
        restartedAtUptime = now.takeIf { tunnelDownAtUptime.let { downAt -> downAt != null && now - downAt <= RESTART_GLITCH_WINDOW_MS } }
    }

    private enum class Signal { REVOKED, NETWORK, POKE }

    private class NetworkChange(val atUptime: Long, val atWall: Long, val rxBytes: Long)

    companion object {
        const val SECRET_IDENTITY = "identity"

        /** No client keeps track of more servers than this, however many are advertised. */
        const val MAX_SERVERS = 16

        private const val HTTPS = "https://"

        private const val FAST_POLL_MS = 500L
        private const val FAST_POLL_WINDOW_MS = 20_000L
        private const val VISIBLE_POLL_MS = 2_000L
        private const val BACKGROUND_POLL_MS = 15_000L

        private const val PROBE_TIMEOUT_MS = 4_000L
        private const val MAX_PROBE_ROUNDS = 3
        private const val HANDSHAKE_WAIT_MS = 12_000L
        private const val RETRY_MIN_INTERVAL_MS = 5_000L
        private const val RETRY_MAX_INTERVAL_MS = 60_000L
        private const val NETWORK_SETTLE_MS = 20_000L
        private const val FRESH_ENROLLMENT_MS = 5 * 60_000L
        private const val RESTART_GLITCH_WINDOW_MS = 5_000L
    }
}
