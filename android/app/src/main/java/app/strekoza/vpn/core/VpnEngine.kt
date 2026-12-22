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
import kotlinx.coroutines.delay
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

    /**
     * Sends one small datagram to [address] through the tunnel, so that a live server has a reason
     * to send something back. Returns at once; neither the answer nor a failure is reported.
     */
    fun poke(address: String)

    /** True when some real (non-VPN) network is available. */
    val online: Boolean

    /** Monotonic clock that stands still while the device sleeps. */
    fun uptimeMs(): Long

    /** Epoch milliseconds. */
    fun wallMs(): Long

    val deviceName: String

    fun errorText(code: ErrorCode): VpnError

    /** For the system log and the diagnostic report. Must not be given keys or enroll keys. */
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
 * And one distinction: "this server is dead" and "this device has no internet" look the same from
 * inside a tunnel. The difference is whether any known server answers outside of it. When none
 * does, no server is blamed and none is left: the client keeps the tunnel to the server it has and
 * waits for the network.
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
    private val repairPause = Backoff(baseMs = 60_000, maxMs = 5 * 60_000)

    private var session: Job? = null
    private var refresh: Job? = null
    private var identity: KeyPair? = null
    private var activeUrl: String? = null
    private var probedOnce = false

    /** Whether the last round of probes proved that this device can reach the internet at all. */
    private var heardFromServers = true

    /** Consecutive rounds of choosing a server in which nobody answered. */
    private var silentRounds = 0

    /** Connections in a row, to whichever server, that fell silent within [FLEETING_MS]. */
    private var fleeting = 0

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
            // Not before the user has agreed to the VPN: until then nothing is sent anywhere. A
            // past connection is the proof of that; asking the system would claim the VPN slot
            // and throw out the VPN app that may be using it (see VpnPlatform.hasVpnConsent).
            command { if (!probedOnce && platform.lastServer != null) startRefresh() }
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
     * Used after boot, and after Android killed the process: starts the automatic connection and suspends until it is established or
     * given up on, or until [timeoutMs] has passed.
     *
     * @param afterKill the process died with the tunnel up. The user wanted that tunnel, so it
     *   comes back even when in-app auto-connect is off.
     */
    suspend fun restoreAfterBoot(timeoutMs: Long, afterKill: Boolean = false) {
        (if (afterKill) onAlwaysOnTriggered() else autoStart()).join()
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

        /** When the server was last probed; [reachable] is only as good as this is recent. */
        var probedAtUptime: Long? = null

        /**
         * How often a repair brought its silent tunnel back to life, since it last ran well for
         * [STABLE_MS], and when it last did.
         */
        var revivals = 0
        var revivedAtUptime = 0L

        /** Whether the internet was there before the last revival: if not, its return may have been the cure. */
        var revivedByRepair = false

        fun probedWithin(ms: Long, nowUptime: Long): Boolean = probedAtUptime.let { it != null && nowUptime - it <= ms }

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
        /** Something came back that only the server (or its own front end) can have sent. */
        val provesInternet: Boolean

        class Answered(val description: ServerDescription, val latencyMs: Long) : Probe {
            override val provesInternet get() = true
        }

        class Failed(val failure: VpnFailure) : Probe {
            // Garbage and certificate errors do not count: that is what captive portals look like.
            override val provesInternet get() = failure.code == ErrorCode.UPDATE_REQUIRED || failure.code == ErrorCode.SERVER_ERROR
        }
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
     *
     * @param spare a server whose silence is not to be punished here because the caller judges it
     */
    private suspend fun probe(
        servers: List<ServerRef>,
        timeoutMs: Long = PROBE_TIMEOUT_MS,
        maxRounds: Int = MAX_PROBE_ROUNDS,
        spare: ServerRef? = null,
    ) {
        var pending = servers
        var rounds = 0
        var heard = false
        while (pending.isNotEmpty() && rounds++ < maxRounds) {
            val knownBefore = knownServers().mapTo(HashSet()) { it.url }
            val results = coroutineScope {
                pending.map { server -> async { server to probeOne(server, timeoutMs) } }.awaitAll()
            }
            val someoneAnswered = results.any { it.second is Probe.Answered }
            heard = heard || results.any { (_, result) -> result.provesInternet }
            val now = platform.uptimeMs()
            for ((server, result) in results) {
                val record = record(server.url)
                record.probedAtUptime = now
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
                        if (someoneAnswered && platform.online && server.url != spare?.url) record.cooldown.fail(now)
                    }
                }
            }
            pending = knownServers().filter { it.url !in knownBefore }
        }
        probedOnce = true
        heardFromServers = heard
        publishServers()
    }

    private suspend fun probeOne(server: ServerRef, timeoutMs: Long): Probe {
        val startedAt = platform.uptimeMs()
        val first = attemptProbe(server, timeoutMs)
        // For a moment after a tunnel went down or the network changed, the system may still refuse
        // new connections. That must not be mistaken for a server that does not answer.
        val refusedAtOnce = first is Probe.Failed && first.failure.code == ErrorCode.NETWORK && platform.uptimeMs() - startedAt < INSTANT_FAILURE_MS
        if (!refusedAtOnce || !platform.online) return first
        delay(PROBE_RETRY_DELAY_MS)
        return attemptProbe(server, timeoutMs - PROBE_RETRY_DELAY_MS)
    }

    private suspend fun attemptProbe(server: ServerRef, timeoutMs: Long): Probe {
        val startedAt = platform.uptimeMs()
        return try {
            val description = withTimeoutOrNull(timeoutMs) { prober.probe(server.url) }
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
     *
     * [lastGood], the server that last carried this session, comes first unless it is being
     * avoided: the session may only have lost its network, and that is no reason to move. While
     * nobody answers at all it is the only candidate, except in every [SWEEP_EVERY]th round: the
     * servers' HTTP ports may be blocked while the tunnel port of another one is open.
     *
     * @param reuseProbes the servers were probed just now to find out why the last one failed;
     *   those results are good enough
     */
    private suspend fun rankedServers(lastGood: ServerRef?, reuseProbes: Boolean): List<ServerRef> {
        val now = platform.uptimeMs()
        val before = knownServers()
        val cooling = before.filter { record(it.url).cooldown.isActive(now) }.mapTo(HashSet()) { it.url }
        val candidates = if (cooling.size == before.size) before else before.filter { it.url !in cooling }
        if (!reuseProbes || !candidates.all { record(it.url).probedWithin(PROBE_REUSE_MS, now) }) probe(candidates)
        silentRounds = if (heardFromServers) 0 else silentRounds + 1

        val known = knownServers()
        val current = lastGood?.let { good -> known.firstOrNull { it.url == good.url } }
        if (current != null && platform.online && waitingForInternet()) return listOf(current)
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
        val ranked = order.mapNotNull { url -> known.firstOrNull { it.url == url } }
        val stay = current != null && current in ranked && current.url !in cooling &&
            (record(current.url).reachable == true || !heardFromServers)
        return if (stay) listOfNotNull(current) + (ranked - current) else ranked
    }

    private fun waitingForInternet(): Boolean = !heardFromServers && silentRounds % SWEEP_EVERY != 0

    /**
     * Finds out, with the tunnel down, why nothing comes back from [server] any more.
     *
     * @param unreliable a repair cured its tunnel only recently, and it fell silent again
     * @return true when another server should take over right away, without a repair: the server's
     *   API is gone as well, or repairing it does not last, while others do answer
     */
    private suspend fun shouldMoveOn(server: ServerRef, unreliable: Boolean): Boolean {
        val pinned = pinnedServer() != null
        probe(if (pinned) listOf(server) else knownServers(), DIAGNOSIS_TIMEOUT_MS, maxRounds = 1, spare = server)
        if (pinned) return false
        val othersAnswer = knownServers().any { it.url != server.url && record(it.url).reachable == true }
        return othersAnswer && (unreliable || record(server.url).reachable != true)
    }

    // ---- Session lifecycle ------------------------------------------------------------------

    private fun command(block: suspend () -> Unit): Job = scope.launch { commands.withLock { block() } }

    private fun dispatch(event: Event) {
        val before = _state.value
        _state.update { reduce(it, event) }
        val after = _state.value
        if (after.status != before.status || after.error?.code != before.error?.code || after.server.url != before.server.url) {
            platform.log(
                buildString {
                    append("State: ").append(after.status.wire)
                    after.error?.let { append(" (").append(it.code).append(if (it.retrying) ", retrying)" else ")") }
                    after.server.url?.let { append(' ').append(it) }
                }
            )
        }
    }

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
        fleeting = 0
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
        // Set when the tunnel held up during a pause came back to life by itself.
        var standing: ServerRef? = null
        while (true) {
            try {
                if (!platform.hasVpnConsent()) throw ConsentRequiredException()
                val resumed = standing
                standing = null
                runServers(lastGood, resumed, onConnected = { server ->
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
                val held = lastGood?.let { holdTunnel(it) }
                // A server-imposed delay is honoured in full; everything else is retried as soon
                // as a network shows up.
                when (awaitRetry(wait, wakeOnNetwork = e.retryAfterMs == 0L, held = held)) {
                    Retry.REVOKED -> {
                        endRevoked()
                        return
                    }
                    Retry.ALIVE -> standing = lastGood
                    // The next round of probes and enroll requests must not run into the held tunnel.
                    Retry.NOW -> tunnelDown()
                }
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
     * the retries) in the background. The tunnel goes to the server that last worked, and the
     * engine inside keeps trying to reach it: when the network or the server returns, the held
     * tunnel is the first to know (see [awaitRetry]). Until then nothing gets through it; the
     * user can end that by disconnecting.
     *
     * A session that has not connected yet has promised nothing and waits with the tunnel down.
     *
     * @return the parameters of the tunnel that is up now, or null when there is none
     */
    private suspend fun holdTunnel(server: ServerRef): Enrollment? {
        val keys = loadIdentity()
        val enrollment = enrollments.get(server.url, keys.publicKey.toBase64()) ?: return null
        return try {
            tunnelUp(keys, enrollment)
            enrollment
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Not worth reporting on top of the failure already shown; the wait goes on without.
            platform.log("Could not hold the tunnel during the retry pause", e)
            tunnelDown()
            null
        }
    }

    /**
     * Goes through the servers until one of them carries the tunnel, and stays with it for as
     * long as it works. Returns when the system revokes the VPN; throws the [VpnFailure] to
     * report when there is no server left to try.
     *
     * @param lastGood the server that last carried this session, if any
     * @param standing the server whose tunnel is already up and working, if any
     */
    private suspend fun runServers(lastGood: ServerRef?, standing: ServerRef?, onConnected: (ServerRef) -> Unit) {
        var resumed = standing
        var switching = false
        while (true) {
            val candidates = resumed?.let(::listOf) ?: pinnedServer()?.let(::listOf) ?: rankedServers(lastGood, reuseProbes = switching)
            switching = false
            for (server in candidates) {
                var wasConnected = false
                try {
                    runTunnel(server, adopt = resumed != null) {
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
                    if (wasConnected && pinnedServer() == null) {
                        // Not one of the servers can be heard: it is this device that has lost
                        // the internet. The session waits, with a tunnel to this very server.
                        if (!heardFromServers) throw VpnFailure(ErrorCode.NETWORK, retryable = true, cause = e)
                        // A server that had been working may have failed hours after the others were
                        // last measured: choose again from fresh probes instead of an old ranking.
                        if (knownServers().size > 1) {
                            switching = true
                            break
                        }
                    }
                }
            }
            resumed = null
            if (!switching) throw exhausted(lastGood)
        }
    }

    private fun noteFailure(server: ServerRef, failure: VpnFailure) {
        val record = record(server.url)
        record.lastFailure = failure
        // Without internet the failure says nothing about the server.
        if (!platform.online || !heardFromServers) return
        val now = platform.uptimeMs()
        if (failure.code == ErrorCode.RATE_LIMITED) record.cooldown.holdOff(now, failure.retryAfterMs)
        else record.cooldown.fail(now)
    }

    /** The failure to report after every candidate has failed. */
    private fun exhausted(lastGood: ServerRef?): VpnFailure {
        val pinned = pinnedServer()
        val waiting = lastGood != null && pinned == null && waitingForInternet()
        if (!platform.online || waiting) return VpnFailure(ErrorCode.NETWORK, retryable = true)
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
     * port is filtered. Every (re)start of the tunnel therefore gets some seconds to produce one,
     * and what happens when it does not depends on how the tunnel got there:
     *  - first start with stored parameters: the server may have forgotten this device, so the
     *    parameters are requested again, once;
     *  - first start with parameters the server issued moments ago: the server is given up on;
     *  - a connected tunnel that went silent ([PathMonitor], with the age of the handshake as a
     *    safety net): the servers are asked outside of it who is there at all. If only the others
     *    answer, one of them takes over. Otherwise the tunnel is restarted, then - if the server's
     *    API answers - set up with parameters requested anew, and then the server is given up on.
     *
     * @param adopt the tunnel to this server is up already: watch it instead of starting one
     */
    private suspend fun runTunnel(server: ServerRef, adopt: Boolean, onConnected: () -> Unit) {
        val keys = loadIdentity()
        val record = record(server.url)
        activeUrl = server.url
        dispatch(Event.ActiveServer(describe(server.url)))
        publishServers()

        var enrollment = enrollments.get(server.url, keys.publicKey.toBase64()) ?: enroll(server, keys)
        record.describe(enrollment)
        dispatch(Event.Enrolled(enrollment))
        if (adopt && tunnelIsUp) signals.trySend(Signal.POKE) else tunnelUp(keys, enrollment)

        val monitor = HandshakeMonitor()
        val path = PathMonitor()
        var serverKey = Key.fromBase64(enrollment.serverPublicKey)
        var phase = Phase.FIRST_HANDSHAKE
        var deadline = platform.uptimeMs() + HANDSHAKE_WAIT_MS
        var connectedAt = 0L
        var everConnected = false
        var glitchRetried = false
        var lastHandshake: Long? = null
        // The last time the server answered in any way, and what had arrived by then.
        var aliveAt = 0L
        var received = traffic.rxBytes
        // The path is known or suspected to be broken. The last handshake, which stays "fresh" for
        // three minutes, says nothing about that; only something new from the server does.
        var doubted = false
        var offlineSince: Long? = null

        fun observePath(now: Long) = path.observe(
            nowWallMs = platform.wallMs(),
            nowUptimeMs = now,
            rxBytes = traffic.rxBytes,
            txBytes = traffic.txBytes,
            lastHandshakeMs = lastHandshake,
            keepaliveBytes = KEEPALIVE_BYTES + enrollment.awg.s4,
            pokeWhenIdle = uiVisible && enrollment.pokeAddress != null,
        )

        while (true) {
            when (awaitSignal(pollIntervalMs(path))) {
                Signal.REVOKED -> {
                    // Restarting the tunnel can, rarely, hand the new tunnel to a service instance
                    // that the system is already destroying; that looks exactly like a revocation
                    // right after our own restart. Retry once before believing it.
                    if (glitchRetried || !restartedJustNow()) return
                    glitchRetried = true
                    restartTunnel(keys, enrollment)
                    monitor.reset()
                    path.reset()
                    if (phase != Phase.CONNECTED) deadline = platform.uptimeMs() + handshakeWaitMs(everConnected)
                    continue
                }
                Signal.NETWORK -> {
                    path.networkChanged()
                    // A repair in progress gets its full time on the new network.
                    if (everConnected && phase != Phase.CONNECTED) deadline = maxOf(deadline, platform.uptimeMs() + REPAIR_WAIT_MS)
                }
                Signal.POKE, null -> Unit
            }

            val now = platform.uptimeMs()
            val stats = platform.tunnelStats(serverKey)
            if (stats != null) traffic.update(stats.rxBytes, stats.txBytes)
            val handshake = stats?.lastHandshakeMs
            if (PathMonitor.isAnswer(traffic.rxBytes - received) || (handshake != null && handshake != lastHandshake)) {
                aliveAt = now
                doubted = false
            }
            received = traffic.rxBytes
            if (handshake != null) lastHandshake = handshake
            dispatch(Event.Traffic(traffic.rxBytes, traffic.txBytes, lastHandshake))
            val health = monitor.observe(platform.wallMs(), now, handshake)

            if (phase != Phase.CONNECTED) {
                if (health == Health.HEALTHY) {
                    if (phase != Phase.FIRST_HANDSHAKE) {
                        record.revivals++
                        record.revivedAtUptime = now
                        record.revivedByRepair = heardFromServers
                    }
                    phase = Phase.CONNECTED
                    connectedAt = now
                    everConnected = true
                    path.reset()
                    observePath(now)
                    record.cooldown.clear()
                    record.lastFailure = null
                    record.reachable = true
                    heardFromServers = true
                    silentRounds = 0
                    platform.lastServer = server.url
                    publishServers()
                    dispatch(Event.Connected(platform.wallMs()))
                    onConnected()
                    continue
                }
                if (now < deadline) continue
                val enrolledAt = record.enrolledAtUptime
                val justEnrolled = enrolledAt != null && now - enrolledAt < FRESH_ENROLLMENT_MS
                val apiSilent = record.reachable == false && record.probedWithin(PROBE_VALID_MS, now)
                when {
                    // The network went away in the middle of a repair: nothing can be concluded
                    // about the server. The tunnel stays up and the wait goes on.
                    everConnected && !platform.online -> continue
                    // The server confirmed these parameters moments ago and still does not answer
                    // on UDP; so did a server that was just asked again. And one whose API did not
                    // answer moments ago cannot be asked.
                    phase == Phase.REENROLLED || (phase == Phase.FIRST_HANDSHAKE && justEnrolled) || apiSilent ->
                        throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
                    // Otherwise the server may have forgotten this device: ask once more.
                    else -> {
                        enrollment = reenroll(server, keys, enrollment, timeoutMs = if (everConnected) REENROLL_TIMEOUT_MS else Long.MAX_VALUE)
                        record.describe(enrollment)
                        serverKey = Key.fromBase64(enrollment.serverPublicKey)
                        dispatch(Event.Enrolled(enrollment))
                        monitor.reset()
                        phase = Phase.REENROLLED
                        deadline = platform.uptimeMs() + handshakeWaitMs(everConnected)
                    }
                }
                continue
            }

            // Without any network there is nothing to judge and nothing to repair: the engine
            // reconnects by itself the moment one appears.
            if (!platform.online) {
                path.reset()
                val since = offlineSince ?: now.also { offlineSince = it }
                if (now - since >= OFFLINE_NOTICE_MS) {
                    doubted = true
                    if (_state.value.status == Status.CONNECTED) dispatch(Event.Reconnecting)
                }
                continue
            }
            offlineSince = null

            val verdict = observePath(now)
            if (verdict == PathMonitor.Verdict.POKE) enrollment.pokeAddress?.let(platform::poke)
            val stalled = health == Health.STALLED && now - path.quietSince >= SILENCE_LIMIT_MS
            if (verdict != PathMonitor.Verdict.DEAD && !stalled) {
                if (health == Health.HEALTHY && !doubted) dispatch(Event.Connected(platform.wallMs()))
                continue
            }

            doubted = true
            if (_state.value.status == Status.CONNECTED) dispatch(Event.Reconnecting)
            // A server that completes a handshake after every repair and then falls silent again
            // must not send the client in circles: with nowhere else to go, the repairs get rarer.
            if (aliveAt - connectedAt >= STABLE_MS) record.revivals = 0
            val freeRepairs = if (pinnedServer() == null && knownServers().size > 1) 1 else 0
            if (record.revivals > freeRepairs && now - record.revivedAtUptime < repairPause.delayMs(record.revivals - freeRepairs - 1)) continue
            // Nor must a fleet whose servers all do that, one after the other.
            val useless = aliveAt - connectedAt < FLEETING_MS
            if (!useless) fleeting = 0
            val excess = fleeting - FLEETING_ROUNDS * knownServers().size
            if (excess >= 0 && now - connectedAt < repairPause.delayMs(excess)) continue
            if (useless) fleeting++

            platform.log("Nothing comes back from ${server.displayHost}: " + if (stalled) "handshake too old" else "traffic unanswered")
            tunnelDown()
            val unreliable = record.revivals > 0 && record.revivedByRepair
            if (shouldMoveOn(server, unreliable)) throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
            tunnelUp(keys, enrollment)
            monitor.reset()
            path.reset()
            phase = Phase.RESTARTED
            deadline = platform.uptimeMs() + REPAIR_WAIT_MS
        }
    }

    /** A server that was working moments ago gets less time than one that is tried for the first time. */
    private fun handshakeWaitMs(everConnected: Boolean): Long = if (everConnected) REPAIR_WAIT_MS else HANDSHAKE_WAIT_MS

    private suspend fun awaitSignal(timeoutMs: Long): Signal? = withTimeoutOrNull(timeoutMs) { signals.receive() }

    private enum class Retry {
        /** Time for the next attempt. */
        NOW,

        /** The held tunnel completed a handshake: its server is back and nothing has to be tried. */
        ALIVE,

        /** The system revoked the held tunnel: the user, or another VPN app, wants it gone. */
        REVOKED,
    }

    /**
     * Waits out the pause before the next attempt.
     *
     * @param held the parameters of the tunnel being held up meanwhile (see [holdTunnel]), if any
     */
    private suspend fun awaitRetry(delayMs: Long, wakeOnNetwork: Boolean, held: Enrollment?): Retry {
        val heldKey = held?.let { Key.fromBase64(it.serverPublicKey) }
        return withTimeoutOrNull(delayMs) {
            var outcome: Retry? = null
            while (outcome == null) {
                when (if (heldKey == null) signals.receive() else awaitSignal(if (uiVisible) VISIBLE_POLL_MS else BACKGROUND_POLL_MS)) {
                    Signal.NETWORK -> if (wakeOnNetwork && platform.online) outcome = Retry.NOW
                    // Right after the tunnel was restarted this may be the old one going away
                    // (see runTunnel); then the wait simply goes on.
                    Signal.REVOKED -> if (heldKey != null && !restartedJustNow()) outcome = Retry.REVOKED
                    Signal.POKE, null -> Unit
                }
                if (outcome == null && heldKey != null && platform.tunnelStats(heldKey)?.lastHandshakeMs != null) outcome = Retry.ALIVE
            }
            outcome
        } ?: Retry.NOW
    }

    private fun restartedJustNow(): Boolean =
        restartedAtUptime.let { it != null && platform.uptimeMs() - it <= RESTART_GLITCH_WINDOW_MS }

    /**
     * Reading the counters sends nothing, but it does cost a little CPU: in the background it
     * is only done often while traffic flows (the device is awake for that anyway) or while the
     * path is in question and there is a network to judge it by.
     */
    private fun pollIntervalMs(path: PathMonitor): Long = when {
        _state.value.status != Status.CONNECTED && platform.uptimeMs() - tunnelUpAtUptime < FAST_POLL_WINDOW_MS -> FAST_POLL_MS
        uiVisible || path.busy || path.suspicious -> VISIBLE_POLL_MS
        _state.value.status != Status.CONNECTED && platform.online -> VISIBLE_POLL_MS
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
        heardFromServers = true
        return enrollment
    }

    /**
     * Asks the server for this peer's parameters again. The tunnel is taken down first: while it
     * is up (and dead) all traffic, including this request, would be routed into it.
     *
     * A server that now refuses the enroll key (the operator may have changed it since this
     * device enrolled) does not invalidate what the device already holds: the tunnel comes back
     * up with the parameters it had.
     *
     * @param timeoutMs less than all the attempts of [Enroller] would take when the server's API
     *   answered moments ago: then this is quick, or something is wrong
     */
    private suspend fun reenroll(server: ServerRef, keys: KeyPair, current: Enrollment, timeoutMs: Long): Enrollment {
        tunnelDown()
        val updated = try {
            withTimeoutOrNull(timeoutMs) { enroll(server, keys) } ?: throw VpnFailure(ErrorCode.NETWORK, retryable = true)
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

    companion object {
        const val SECRET_IDENTITY = "identity"

        /** No client keeps track of more servers than this, however many are advertised. */
        const val MAX_SERVERS = 16

        private const val HTTPS = "https://"

        private const val FAST_POLL_MS = 500L
        private const val FAST_POLL_WINDOW_MS = 20_000L
        private const val VISIBLE_POLL_MS = 2_000L
        private const val BACKGROUND_POLL_MS = 10_000L

        private const val PROBE_TIMEOUT_MS = 4_000L
        private const val MAX_PROBE_ROUNDS = 3
        private const val INSTANT_FAILURE_MS = 1_000L
        private const val PROBE_RETRY_DELAY_MS = 700L

        /** How long the results of a probe are good enough to choose the next server by. */
        private const val PROBE_REUSE_MS = 5_000L

        /** How long a server that did not answer a probe is not asked for new parameters. */
        private const val PROBE_VALID_MS = 30_000L

        /** Shorter than an ordinary probe: the user is without a connection while it runs. */
        private const val DIAGNOSIS_TIMEOUT_MS = 3_000L

        /** How long the first handshake with a server may take. */
        private const val HANDSHAKE_WAIT_MS = 12_000L

        /** The same for a server that was working moments ago: two attempts of the engine. */
        private const val REPAIR_WAIT_MS = 6_000L
        private const val REENROLL_TIMEOUT_MS = 10_000L

        /** A tunnel that still receives this long after it came up is considered reliable. */
        private const val STABLE_MS = 5 * 60_000L

        /**
         * A connection that falls silent this soon after its handshake was of no use. After so
         * many rounds of nothing else, hurrying from one server to the next is no help either.
         * Longer than [BACKGROUND_POLL_MS], with which the last sign of life may be noticed.
         */
        private const val FLEETING_MS = 15_000L
        private const val FLEETING_ROUNDS = 2

        /**
         * An old handshake alone is no reason to act: after a long sleep, or a long time without
         * a network, the engine needs up to a keepalive interval to renew it.
         */
        private const val SILENCE_LIMIT_MS = 60_000L

        /** Without any network the state stays "connected" for this long: switching takes a moment. */
        private const val OFFLINE_NOTICE_MS = 10_000L

        /** While no server answers at all, only every this many rounds goes beyond the current one. */
        private const val SWEEP_EVERY = 3

        /** Type, receiver, counter and tag of an empty transport message; S4 comes on top. */
        private const val KEEPALIVE_BYTES = 32
        private const val RETRY_MIN_INTERVAL_MS = 5_000L
        private const val RETRY_MAX_INTERVAL_MS = 60_000L
        private const val FRESH_ENROLLMENT_MS = 5 * 60_000L
        private const val RESTART_GLITCH_WINDOW_MS = 5_000L
    }
}
