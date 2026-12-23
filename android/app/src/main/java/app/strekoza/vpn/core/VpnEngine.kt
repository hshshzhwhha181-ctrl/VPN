package app.strekoza.vpn.core

import app.strekoza.vpn.core.HandshakeMonitor.Health
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.joinAll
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

    /** What the servers were last called, by URL. A direct start does not ask them (see [VpnEngine]). */
    var serverLabels: Map<String, ServerLabel>

    /**
     * When a connection should start by asking all servers again, epoch milliseconds: only they
     * can tell of new servers, new names and a newer generation of the parameters.
     */
    var askServersAt: Long?

    /** The server the user pinned (manual selection), or null for automatic selection. */
    var pinnedServer: String?

    /** The server of the last successful connection, or one that turned out to be much nearer since. */
    var lastServer: String?

    /** Whether the tunnel uses [AdBlockDns]. */
    var adblock: Boolean

    /** What the user wants to go past the tunnel. */
    var direct: DirectChoice

    /**
     * What of it goes past the tunnel on this device now: nothing while "Block connections without
     * VPN" of the system settings is on, because the system cuts off whatever does. Prepared ahead, so
     * that no tunnel waits for it.
     */
    suspend fun directPlan(): DirectPlan

    /** When a pause ends, epoch milliseconds; it outlives the process. See [VpnEngine.pause]. */
    var pausedUntil: Long?

    /** Whether an interrupted connection keeps the device cut off until it is back (see [VpnEngine]). */
    var holdOnBreak: Boolean

    /**
     * What is known about knocks on this device: 1 once somebody has answered one, 0 at first, and
     * below that how many times in a row a tunnel worked although nobody had answered.
     */
    var knockTrust: Int

    /**
     * Whether "Always-on VPN" of the system settings is switched on for this app. The system tells
     * that only to an app whose tunnel is up; without one the answer is no.
     */
    val alwaysOn: Boolean

    /** What this device can do beyond the basics, in the words of [VpnState.features]. */
    val features: List<String>

    // Secrets, encrypted at rest. A value that cannot be read any more is reported as null.
    fun readSecret(name: String): String?
    fun writeSecret(name: String, value: String)
    fun removeSecret(name: String)

    /**
     * Whether the user has granted the OS VPN consent. Only called when about to connect: on
     * Android, asking also claims the VPN slot and would disconnect another VPN app.
     */
    fun hasVpnConsent(): Boolean

    /**
     * Whether the VPN slot still belongs to this app, as it does from [hasVpnConsent] on until the
     * user starts another VPN app. Asking claims nothing. Some system may not know and say no.
     */
    fun ownsVpnSlot(): Boolean

    /**
     * Makes one handshake with the server of [enrollment] outside of the tunnel, see [UdpKnock]. Must
     * not be called for a server while a tunnel to it is up.
     *
     * @param patient whether the question is repeated for as long as [timeoutMs] allows
     */
    suspend fun knock(identity: KeyPair, enrollment: Enrollment, timeoutMs: Long, patient: Boolean): Knock

    /** Starts the tunnel. Throws [VpnFailure] or [ConsentRequiredException]. */
    suspend fun tunnelUp(identity: KeyPair, enrollment: Enrollment, options: TunnelOptions)

    /** Stops the tunnel and returns once it is safe to start it again. Never throws. */
    suspend fun tunnelDown()

    /** Null when the tunnel is not running. */
    suspend fun tunnelStats(serverKey: Key): TunnelStats?

    /**
     * Sends one small datagram to [address] through the tunnel, so that a live server has a reason
     * to send something back. Returns at once; neither the answer nor a failure is reported.
     */
    fun poke(address: String)

    /**
     * Measures one round trip to the HTTPS port of the server at [url], outside of the tunnel even
     * while one is up. [Ping.Unmeasured] when that is not possible: a value measured through the
     * tunnel would describe the way from one server to the other.
     */
    suspend fun pingServer(url: String, timeoutMs: Int): Ping

    /** Measures one round trip to the name server at [address] through the tunnel that is up. */
    suspend fun pingThroughTunnel(address: String, timeoutMs: Int): Ping

    /** True when some real (non-VPN) network is available. */
    val online: Boolean

    /** The kind of that network; null when there is none, or when the system has not said yet. */
    val networkType: NetworkType?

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
 * Most connections go to the server of the last one, and asking everybody first would take longer
 * than the connection itself. So a new session goes straight there (see [directServer]), looks for
 * the others past the tunnel meanwhile, and asks only when that fails - or once a day, because
 * nothing else tells of new servers.
 *
 * No tunnel without an answer: while one is up that leads nowhere, the system shows its VPN key
 * and no other app gets through. So the server is asked first whether a tunnel would work, by a
 * handshake past any tunnel (see [Knock]), and so are the others a moment later: who answers first
 * gets the tunnel. That is a promise and not a condition. Where the question cannot be asked, or
 * turns out to be worth nothing, a tunnel is started without it (see [knocking] and [lastResort]).
 *
 * One rule runs through all of it: nothing is asked of the network while a tunnel that may be
 * dead is up. Probes and enroll requests would be routed into it, so the tunnel goes down first.
 * Pings, knocks and the [SiteCheck] are the exceptions, because they are sent past the tunnel. They come
 * first: a tunnel that has fallen silent is left alone until they have told whose fault that is
 * (see [weigh]).
 *
 * And one distinction: "this server is dead" and "this device has no internet" look the same from
 * inside a tunnel. The difference is whether any known server answers outside of it. When none
 * does, no server is blamed and none is left: the client keeps the tunnel to the server it has and
 * waits for the network. Two well-known sites then tell which of the two reasons the user should
 * read: no internet at all, or an operator that lets only chosen sites through ([SiteCheck]).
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
    private val sites: SiteProber,
    /** Where the baked-in servers stand, by URL, until they say so themselves. */
    private val bakedLocations: Map<String, String> = emptyMap(),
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
    private val unseenPause = Backoff(baseMs = 10_000, maxMs = UNSEEN_PAUSE_MAX_MS)

    private var session: Job? = null
    private var refresh: Job? = null
    private var test: Job? = null

    /** Announces changed settings to the session once the user has stopped changing them. */
    private var settling: Job? = null

    /** Waits for the end of the pause. */
    private var pausing: Job? = null
    private var identity: KeyPair? = null
    private var activeUrl: String? = null

    /**
     * The server that last carried the user's traffic, for as long as the user has not been told
     * that this is over: the pauses between attempts are spent with a tunnel to it (see
     * [holdTunnel]). A retry by hand does not change that; disconnecting, choosing another server
     * and the end of the session do.
     */
    private var lastGood: ServerRef? = null

    /** Why there is no connection, while the session has to wait for one without any tunnel up. */
    private val stranded = MutableStateFlow<WaitReason?>(null)

    /** Rounds in a row that tried a server in vain on this network; [tried] is about the present round. */
    private var vainRounds = 0
    private var tried = false

    /** When a server was last tried, or a tunnel last stood without an answer until it was given up on. */
    private var triedAtUptime = 0L

    /** When a tunnel was last started although nobody had answered a knock. */
    private var blindAtUptime = -BLIND_EVERY_MS

    /**
     * Servers whose attempt ended with an explanation of what is wrong with this network, the last
     * one at the end. Nobody blames them, but the next attempt is another one's: the network may let
     * a tunnel to that one through, and with an attempt a round it would never be found out.
     */
    private val explainedAway = LinkedHashSet<String>()

    private var probedOnce = false

    /** Servers the last hurried [probe] did not wait for. */
    private var late: Set<String> = emptySet()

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

    /** The parameters of the tunnel that is up, and the settings it was started with. */
    private var upEnrollment: Enrollment? = null
    private var upOptions: TunnelOptions? = null

    /** What is to become of the tunnel that is up, while nothing comes back through it; see [weigh]. */
    private var weighing: Deferred<Fate>? = null

    /** Set while the tunnel that is up replaced another one moments before; see the REVOKED handling in runTunnel. */
    private var restartedAtUptime: Long? = null

    /** [VpnPlatform.alwaysOn] when it last mattered, for the times without a tunnel. */
    private var alwaysOn = false

    /**
     * Whether an interruption is covered by a tunnel that leads nowhere: because the user wants
     * that, or because the system has been told to do without any other way. A session that has not
     * connected yet has nothing to cover.
     */
    private val holding: Boolean get() = lastGood != null && (platform.holdOnBreak || alwaysOn)

    /** The network (see [networkChanges]) on which a server's port answered and the server did not. */
    private var misleadingNetwork: Int? = null

    /** When the system last took a tunnel away. The session may get to read of it seconds later. */
    @Volatile
    private var revokedAtUptime = 0L

    private val visible = MutableStateFlow(false)
    private val uiVisible: Boolean get() = visible.value

    /** Counts network changes, so that a verdict can tell whether it still is about this network. */
    private val networkChanges = MutableStateFlow(0)
    private val knocks = Knocks(scope, platform, networkChanges)

    /**
     * One [SiteCheck]: when it began, on which network, and what it finds. It belongs to no session:
     * whoever disconnects and connects again in the middle gets the answer without asking twice.
     */
    private class SiteInquiry(val atUptime: Long, val network: Int, val verdict: Deferred<ErrorCode?>)

    private var lastSiteCheck: SiteInquiry? = null

    private val _state = MutableStateFlow(
        VpnState(
            status = if (knownServers().isEmpty()) Status.SETUP else Status.DISCONNECTED,
            autoConnect = platform.autoConnect,
            server = ServerInfo(url = idleServer()?.url),
            servers = knownServers().map { ServerEntry(it.url) },
            serverMode = if (pinnedServer() != null) ServerMode.MANUAL else ServerMode.AUTO,
            features = platform.features,
            adblock = platform.adblock,
            holdOnBreak = platform.holdOnBreak,
            networkType = platform.networkType,
            pausedUntil = platform.pausedUntil.takeIf { pauseLeftMs() > 0 },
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
        // Not a command: at the start of the process the plan takes a moment, and nobody is to wait for it.
        scope.launch { showDirect() }
        // One that has ended meanwhile is up to [autoStart]: only that knows that a VPN may be started now.
        if (pauseLeftMs() > 0) watchPause()
        scope.launch {
            combine(state, visible) { state, visible -> visible && state.status == Status.CONNECTED }
                .distinctUntilChanged()
                .collectLatest { watched -> if (watched) pingLive() }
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
        endPause()
        stopSession()
    }

    /**
     * Takes the VPN down for [ms] and brings it back by itself: some apps refuse to work while any
     * VPN is on, and a VPN that was switched off for one of them is easily forgotten. The end is
     * kept as a time of day, so it holds across a restart of the process and of the device, and
     * it comes about even when in-app auto-connect is off. Connecting or disconnecting ends a pause.
     */
    fun pause(ms: Long): Job = command {
        if (!_state.value.needed) return@command
        val until = platform.wallMs() + ms.coerceIn(1, MAX_PAUSE_MS)
        platform.pausedUntil = until
        // Before anything else, so that nobody takes this process for one that is not needed any more.
        dispatch(Event.Paused(until))
        if (sessionActive.value || _state.value.status != Status.DISCONNECTED) stopSession()
        watchPause()
    }

    private fun watchPause() {
        pausing?.cancel()
        pausing = scope.launch {
            val ownedSlot = platform.ownsVpnSlot()
            // The clock of delay() stands still while the device sleeps.
            while (true) delay(minOf(pauseLeftMs().takeIf { it > 0 } ?: break, PAUSE_CHECK_MS))
            command {
                if (platform.pausedUntil == null) return@command
                if (ownedSlot && !platform.ownsVpnSlot()) {
                    // The user went on with another VPN app, and coming back would throw that one out.
                    platform.userDisconnected = true
                    endPause()
                } else {
                    startSession(userInitiated = false)
                }
            }
        }
    }

    /** Zero as well when somebody has turned back the clock: no pause is longer than [MAX_PAUSE_MS]. */
    private fun pauseLeftMs(): Long = platform.pausedUntil?.let { it - platform.wallMs() }?.takeIf { it in 1..MAX_PAUSE_MS } ?: 0

    private fun endPause() {
        pausing?.cancel()
        pausing = null
        if (platform.pausedUntil != null) platform.pausedUntil = null
        if (_state.value.pausedUntil != null) dispatch(Event.Paused(null))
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
        // Held or not, a tunnel to the server the user has just left must not come back to life.
        if (lastGood?.url != server.url) lastGood = null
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
     * Measures every known server because the user asked for it. Unlike [refreshServers] this works
     * in every state: while a session is running only the round trips are measured, past the tunnel,
     * and neither the tunnel nor the choice of servers is affected by the result.
     */
    fun testServers(): Job = command {
        if (knownServers().isEmpty() || test?.isActive == true) return@command
        dispatch(Event.Testing(true))
        test = scope.launch {
            try {
                val probing = startRefresh()
                probing?.join()
                // A session that started meanwhile has put an end to the probe.
                if (probing == null || probing.isCancelled) pingServers(knownServers())
            } finally {
                dispatch(Event.Testing(false))
            }
        }
    }

    /** Switches the advertising filter. A running tunnel is restarted, with the parameters it has. */
    fun setAdblock(enabled: Boolean): Job = command {
        platform.adblock = enabled
        dispatch(Event.AdblockChanged(enabled))
        settle(quietMs = 0)
    }

    /** Switches the protection during a break. Switched off in the middle of one, it ends at once. */
    fun setHoldOnBreak(enabled: Boolean): Job = command {
        platform.holdOnBreak = enabled
        dispatch(Event.HoldChanged(enabled))
        settle(quietMs = 0)
    }

    /**
     * Sets what goes past the tunnel. A running tunnel is restarted, but only after a moment: the
     * address of a site that was just added is looked up in it, and one restart is enough for both.
     */
    fun setDirect(choice: DirectChoice): Job = command {
        platform.direct = choice
        showDirect()
        settle(quietMs = CHOOSING_MS)
    }

    /**
     * Something else than the user's choice has changed [VpnPlatform.directPlan]: an application was
     * installed, the addresses of a site were found, the system's lockdown was switched. A running
     * tunnel is restarted if it matters.
     *
     * @param removed an application that is gone. The tunnel need not hear of that, but if it comes
     *   back, Android takes it for another one, and the tunnel has to be told again.
     */
    fun onDirectChanged(removed: String? = null): Job = command {
        if (removed != null) upOptions = upOptions?.run { copy(direct = direct.without(removed)) }
        showDirect()
        settle(quietMs = CHOOSING_MS, Signal.DIRECT)
    }

    /**
     * Connects if the app is meant to be connected: a server is known, auto-connect is on and
     * the user has not disconnected by hand. Called when the UI appears and after boot.
     */
    fun autoStart(): Job = command {
        if (pauseLeftMs() > 0) return@command
        val waitingForUser = _state.value.status == Status.PERMISSION && platform.consentPrompted
        if (wantsAutoConnect() && !waitingForUser) startSession(userInitiated = false)
    }

    /**
     * Whether a reboot or app update should bring the tunnel back, now or at the end of a pause.
     * Safe to call from any thread.
     */
    fun wantsAutoConnect(): Boolean =
        ((platform.autoConnect && !platform.userDisconnected) || platform.pausedUntil != null) && rootServers().isNotEmpty()

    /**
     * The system started the VPN service on its own: the user enabled "Always-on VPN" for this
     * app in the system settings. That is an explicit, system-level wish for the tunnel to be up,
     * so this connects even when in-app auto-connect is off or the user has disconnected before.
     * Only a pause is a later and more explicit wish.
     */
    fun onAlwaysOnTriggered(): Job = command {
        if (pauseLeftMs() > 0) return@command
        platform.userDisconnected = false
        startSession(userInitiated = false)
    }

    /**
     * Android restarted a service of this app after killing the process. It only knows that the service
     * was running, which it still is while the tunnel is being taken down. The tunnel comes back even
     * when in-app auto-connect is off, but not when the user was switching it off.
     */
    fun onServiceRestarted(): Job = command {
        if (pauseLeftMs() == 0L && !platform.userDisconnected) startSession(userInitiated = false)
    }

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
        this.visible.value = visible
        signals.trySend(Signal.POKE)
        if (visible) {
            autoStart()
            // Not before the user has agreed to the VPN: until then nothing is sent anywhere. A
            // past connection is the proof of that; asking the system would claim the VPN slot
            // and throw out the VPN app that may be using it (see VpnPlatform.hasVpnConsent).
            command {
                if (!probedOnce && platform.lastServer != null) startRefresh()
            }
        }
    }

    /**
     * True while the UI is expected to open the OS VPN consent dialog: the user pressed connect,
     * or this is the very first automatic connection attempt. A flow of its own, because
     * [state] may go "permission -> connecting -> permission" faster than an observer sees it.
     */
    val consentRequested: StateFlow<Boolean> = _consentRequested.asStateFlow()

    /**
     * Whether the process has to be kept: the client is connected, keeps trying to be, or will be after a pause. It starts
     * with the first time that is so, however late the collector comes. Before that there is nothing
     * to say: a process that has just been started says "no" only because it did nothing yet, and
     * acting on that would put an end to whatever Android has started it for.
     */
    val wanted: Flow<Boolean> = state.map { it.needed }.distinctUntilChanged().dropWhile { !it }

    /**
     * Set while the client keeps trying to connect with no tunnel up and nobody looking at the app,
     * between the attempts as well as during one that takes its time.
     * Android sees an idle process then: within a minute it stops its services, may freeze it, and
     * would refuse to start the VPN service once there is something to connect to. Whoever collects
     * this has to prevent that (see RestoreService). The value stays the same during an attempt.
     * A pause is the same kind of waiting, except that it ends with the attempt.
     */
    val waiting: Flow<WaitReason?> =
        combine(stranded, visible, state, uncovered()) { reason, visible, state, uncovered ->
            (if (state.pausedUntil != null) WaitReason.PAUSE else reason ?: WaitReason.SEARCH.takeIf { uncovered }).takeUnless { visible }
        }.distinctUntilChanged()

    /** Whether an attempt or a repair has been going on without any tunnel for longer than one that succeeds. */
    @OptIn(ExperimentalCoroutinesApi::class)
    private fun uncovered(): Flow<Boolean> = state.map { it.status == Status.CONNECTING && !it.tunnelUp }.distinctUntilChanged()
        .mapLatest { if (it) delay(UNCOVERED_MS); it }.onStart { emit(false) }.distinctUntilChanged()

    /** Claims the pending consent request; true for exactly one caller. */
    fun takeConsentRequest(): Boolean = _consentRequested.compareAndSet(expect = true, update = false)

    fun onConsentDialogShown() {
        platform.consentPrompted = true
    }

    /** A real network appeared or disappeared. */
    fun onNetworkChanged() {
        networkChanges.update { it + 1 }
        scope.launch {
            vainRounds = 0
            explainedAway.clear()
        }
        signals.trySend(Signal.NETWORK)
        onNetworkDescribed()
    }

    /** The system said more about the networks that are there: which of them is Wi-Fi, for example. */
    fun onNetworkDescribed() {
        scope.launch { dispatch(Event.NetworkDescribed(platform.networkType)) }
    }

    /** The system tore the tunnel down: another VPN app took over, or the user disconnected it in system settings. */
    fun onTunnelRevoked() {
        revokedAtUptime = platform.uptimeMs()
        signals.trySend(Signal.REVOKED)
    }

    /**
     * Used after boot, and after Android killed the process: starts the automatic connection and suspends until it is established or
     * given up on, or until [timeoutMs] has passed.
     *
     * @param afterKill the process died with the tunnel up, see [onServiceRestarted]
     */
    suspend fun restoreAfterBoot(timeoutMs: Long, afterKill: Boolean = false) {
        (if (afterKill) onServiceRestarted() else autoStart()).join()
        withTimeoutOrNull(timeoutMs) {
            combine(state, sessionActive) { state, active -> state.status == Status.CONNECTED || !active }.first { it }
        }
    }

    // ---- Known servers ------------------------------------------------------------------------

    /** What this process has learned about one server. Only the [label] outlives the process. */
    private class ServerRecord(label: ServerLabel?) {
        val cooldown = Cooldown()

        /** Outcome of the last probe; null before the first one. */
        var reachable: Boolean? = null

        /**
         * The last probe got an answer, and the answer rules the server out for this build:
         * another protocol, or a newer generation of the tunnel parameters.
         */
        var unusable = false

        /** How long the answer to the last probe took; a stand-in where the round trip is not known. */
        var answerMs: Long? = null

        /** The last measured round trip; null when the last attempt got no answer. */
        var latencyMs: Long? = null
            private set

        /** When that was, in epoch milliseconds. */
        var latencyAt: Long? = null
            private set

        /**
         * Whether the server was heard at the last contact of whatever kind. Only for the server
         * list: unlike [reachable] this includes the tests the user runs while connected.
         */
        var heard: Boolean? = null
        var name: String? = label?.name
        var location: String? = label?.location
        var endpoint: String? = null

        /** When the server last issued or confirmed this device's parameters. */
        var enrolledAtUptime: Long? = null

        /** A rate-limited server asked not to be sent enroll requests before this time. */
        var enrollNotBeforeUptime = 0L

        /** Why the server was last given up on; null after a successful connection. */
        var lastFailure: VpnFailure? = null

        /**
         * The last tunnel to it stayed silent although the internet was there. The server may have
         * forgotten this device, whatever its API and its port say.
         */
        var mute = false

        /** When it last answered a knock that a tunnel was waiting for. */
        var openedAtUptime: Long? = null

        /** When a tunnel to it was last started without that, if ever. */
        var blindAtUptime: Long? = null

        /** It was given up on because it did not answer a knock: no tunnel to it has been tried. */
        var knockedInVain = false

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

        /** @param ms the round trip, or null when the server did not answer */
        fun measured(ms: Long?, atMs: Long?) {
            latencyMs = ms
            latencyAt = atMs
        }

        fun openedSince(uptimeMs: Long): Boolean = openedAtUptime.let { it != null && it >= uptimeMs }

        fun probedWithin(ms: Long, nowUptime: Long): Boolean = probedAtUptime.let { it != null && nowUptime - it <= ms }

        /** Whether the server has just confirmed the parameters: asking for them again would change nothing. */
        fun justEnrolled(nowUptime: Long): Boolean = enrolledAtUptime.let { it != null && nowUptime - it < FRESH_ENROLLMENT_MS }

        /** Fills in what no answer of this process has told: a stored enrollment may be old. */
        fun describe(enrollment: Enrollment) {
            name = name ?: enrollment.serverName
            location = location ?: enrollment.serverLocation
            endpoint = enrollment.endpoint
        }
    }

    private fun record(url: String): ServerRecord = records.getOrPut(url) { ServerRecord(platform.serverLabels[url]) }

    /** Keeps what a server has just said about itself for the starts that do not ask. */
    private fun keepLabels() {
        val labels = knownServers().associate { server -> server.url to record(server.url).run { ServerLabel(name, location) } }
        if (labels != platform.serverLabels) platform.serverLabels = labels
    }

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
        enrollments.get(server.url, loadIdentity().publicKey.toBase64())?.let(::showEnrolled)
    }

    private fun showEnrolled(enrollment: Enrollment) {
        record(enrollment.serverUrl).describe(enrollment)
        dispatch(Event.Enrolled(enrollment, describe(enrollment.serverUrl)))
        publishServers()
    }

    private fun describe(url: String): ServerInfo =
        record(url).let { ServerInfo(url = url, name = it.name, location = it.location ?: bakedLocations[url], endpoint = it.endpoint) }

    private fun publishServers() {
        val now = platform.uptimeMs()
        val entries = knownServers().map { server ->
            val record = record(server.url)
            ServerEntry(
                url = server.url,
                name = record.name,
                location = record.location ?: bakedLocations[server.url],
                latencyMs = record.latencyMs,
                status = when {
                    server.url == activeUrl -> ServerStatus.ACTIVE
                    record.cooldown.isActive(now) || record.heard == false -> ServerStatus.DOWN
                    record.heard == true -> ServerStatus.AVAILABLE
                    else -> ServerStatus.UNKNOWN
                },
                latencyAt = record.latencyAt,
            )
        }
        dispatch(Event.Servers(entries, if (pinnedServer() != null) ServerMode.MANUAL else ServerMode.AUTO))
        // The server in use goes by the same words
        _state.value.server.url?.let { dispatch(Event.ActiveServer(describe(it))) }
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

        class Answered(val description: ServerDescription, val answerMs: Long, val roundTripMs: Long? = null) : Probe {
            override val provesInternet get() = true
        }

        class Failed(val failure: VpnFailure) : Probe {
            // Garbage and certificate errors do not count: that is what captive portals look like.
            override val provesInternet get() = failure.code == ErrorCode.UPDATE_REQUIRED || failure.code == ErrorCode.SERVER_ERROR
        }
    }

    /** @return the probe that is running now, or null when a session makes one impossible */
    private fun startRefresh(): Job? {
        val known = knownServers()
        if (known.isEmpty() || sessionActive.value) return null
        refresh?.let { if (it.isActive) return it }
        return scope.launch { probe(known) }.also { refresh = it }
    }

    /**
     * Asks [servers] concurrently to describe themselves and measures the way to each of them.
     * The server list shows every answer as it comes in; what follows from them is decided once
     * all are there.
     * Servers that turn up in a fleet list for the first time are probed right away (in a
     * further round), so that the very first connection can already choose among all of them.
     *
     * @param spare a server whose silence is not to be punished here because the caller judges it
     * @param hurried somebody waits for a connection: once a server has answered, the others get as
     *   long again, but not until they time out. Who is late is in [late] and not blamed. The round
     *   that is made to learn about the servers has more patience with one that has no name yet.
     * @param patience where the caller knows better: how many milliseconds longer the others are
     *   waited for once a server has answered, given that server and the time its answer took. When
     *   it returns null, that answer means no more than [hurried] says.
     */
    private suspend fun probe(
        servers: List<ServerRef>,
        timeoutMs: Long = PROBE_TIMEOUT_MS,
        maxRounds: Int = MAX_PROBE_ROUNDS,
        spare: ServerRef? = null,
        hurried: Boolean = false,
        patience: ((ServerRef, Long) -> Long?)? = null,
    ) {
        var pending = servers
        var rounds = 0
        var heard = false
        var told = false
        val everybody = servers.size == knownServers().size
        val leastMs = if (platform.askServersAt != null && questionsDue() && servers.any { record(it.url).name == null }) LATE_STRANGER_MS else LATE_MS
        late = emptySet()
        while (pending.isNotEmpty() && rounds++ < maxRounds) {
            val knownBefore = knownServers().mapTo(HashSet()) { it.url }
            dispatch(Event.StepChanged(Step.SERVERS))
            val asked = pending
            val results = coroutineScope {
                val until = MutableStateFlow(Long.MAX_VALUE)
                val questions = asked.map { server ->
                    async {
                        val result = probeOne(server, timeoutMs)
                        if (result is Probe.Answered) {
                            showAnswer(server, result)
                            val longer = patience?.invoke(server, result.answerMs) ?: maxOf(leastMs, result.answerMs).takeIf { hurried }
                            if (longer != null) until.update { minOf(it, platform.uptimeMs() + longer) }
                        }
                        server to result
                    }
                }
                val impatient = launch {
                    until.collectLatest {
                        delay(it - platform.uptimeMs())
                        questions.forEach { question -> question.cancel() }
                    }
                }
                questions.joinAll()
                impatient.cancel()
                questions.filterNot { it.isCancelled }.awaitAll()
            }
            val slow = asked.map { it.url } - results.mapTo(HashSet()) { it.first.url }
            late = late + slow
            for (url in slow) record(url).run {
                reachable = false
                answerMs = null
                probedAtUptime = platform.uptimeMs()
            }
            dispatch(Event.StepChanged(null))
            val someoneAnswered = results.any { it.second is Probe.Answered }
            told = told || someoneAnswered
            heard = heard || results.any { (_, result) -> result.provesInternet }
            val now = platform.uptimeMs()
            for ((server, result) in results) {
                val record = record(server.url)
                record.probedAtUptime = now
                when (result) {
                    is Probe.Answered -> {
                        record.reachable = true
                        record.unusable = false
                        record.answerMs = result.answerMs
                        learn(server, result.description.servers)
                    }

                    is Probe.Failed -> {
                        record.reachable = false
                        record.unusable = result.failure.code == ErrorCode.BAD_RESPONSE || result.failure.code == ErrorCode.UPDATE_REQUIRED
                        record.answerMs = null
                        record.measured(null, platform.wallMs())
                        record.heard = false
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
        if (everybody) when {
            told -> platform.askServersAt = platform.wallMs() + ASK_EVERY_MS
            // Where the servers' web ports are blocked, only the tunnel gets through. Asking in vain
            // takes seconds, so not every start should pay for that.
            platform.online && questionsDue() -> platform.askServersAt = platform.wallMs() + ASK_AGAIN_MS
        }
        publishServers()
    }

    /** Also when somebody has turned back the clock: no time is set further ahead than [ASK_EVERY_MS]. */
    private fun questionsDue(): Boolean = platform.askServersAt.let { it == null || it - platform.wallMs() !in 1..ASK_EVERY_MS }

    private fun showAnswer(server: ServerRef, answer: Probe.Answered) {
        val record = record(server.url)
        record.heard = true
        explainedAway -= server.url
        // Without a figure there is no time of one: the server did answer.
        record.measured(answer.roundTripMs, answer.roundTripMs?.let { platform.wallMs() })
        answer.description.name?.let { record.name = it }
        answer.description.location?.let { record.location = it }
        keepLabels()
        publishServers()
    }

    /**
     * The question about the server and the measurement of the way to it run side by side: three
     * round trips take no longer than one HTTPS request.
     */
    private suspend fun probeOne(server: ServerRef, timeoutMs: Long): Probe = coroutineScope {
        var roundTripMs: Long? = null
        val ping = launch { bestPing(server) { roundTripMs = it } }
        val result = askServer(server, timeoutMs)
        if (result is Probe.Answered && roundTripMs == null) withTimeoutOrNull(PING_GRACE_MS) { ping.join() }
        ping.cancel()
        if (result is Probe.Answered) Probe.Answered(result.description, result.answerMs, roundTripMs) else result
    }

    private suspend fun askServer(server: ServerRef, timeoutMs: Long): Probe {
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
     * The best of [PING_ATTEMPTS] round trips, one after the other: the first often waits for the
     * radio to wake up, and any of them may lose a packet.
     *
     * @param onBetter called with every value that beats those before it
     */
    private suspend fun bestPing(server: ServerRef, onBetter: (Long) -> Unit = {}): Ping {
        var best: Ping.Answered? = null
        repeat(PING_ATTEMPTS) {
            val result = platform.pingServer(server.url, PING_TIMEOUT_MS)
            // Silence has cost the whole timeout already; asking again would double it.
            if (result !is Ping.Answered) return best ?: result
            if (best.let { it == null || result.ms < it.ms }) {
                best = result
                onBetter(result.ms)
            }
        }
        return best ?: Ping.Unmeasured
    }

    /** Measures the way to [servers] past a tunnel that is up; see [testServers]. */
    private suspend fun pingServers(servers: List<ServerRef>) = coroutineScope {
        // Without a network there is nothing to learn about any of them.
        if (!platform.online) return@coroutineScope
        for (server in servers) launch {
            val result = bestPing(server)
            val record = record(server.url)
            val carriesTunnel = server.url == activeUrl && _state.value.status == Status.CONNECTED
            when {
                result is Ping.Answered -> {
                    record.measured(result.ms, platform.wallMs())
                    record.heard = true
                }
                // Its tunnel works, so it is there, whatever became of the question asked past it.
                carriesTunnel -> _state.value.let { live -> if (live.pingMs != null) record.measured(live.pingMs, live.pingAt) }
                result == Ping.Silent && platform.online -> {
                    record.measured(null, platform.wallMs())
                    record.heard = false
                }
            }
            publishServers()
        }
    }

    /**
     * Measures the round trip through the tunnel every [LIVE_PING_EVERY_MS], one sample at a time,
     * for as long as somebody is looking at it. The first name server of the enrollment stands
     * close to the VPN server and answers TCP connections, so the server needs nothing for this.
     */
    private suspend fun pingLive() {
        while (true) {
            val startedAt = platform.uptimeMs()
            val enrollment = upEnrollment
            val address = enrollment?.pokeAddress
            if (address != null) {
                val result = platform.pingThroughTunnel(address, PING_TIMEOUT_MS)
                // A sample belongs to the tunnel it was sent into.
                if (upEnrollment === enrollment) dispatch(Event.Pinged((result as? Ping.Answered)?.ms, platform.wallMs()))
            }
            delay((LIVE_PING_EVERY_MS - (platform.uptimeMs() - startedAt)).coerceAtLeast(LIVE_PING_PAUSE_MS))
        }
    }

    /**
     * Automatic selection: probes the servers worth probing and returns them in the order in
     * which they should be tried (see [ServerRanking.order]). Servers in a cooldown are neither
     * probed nor tried, unless there is nobody else to try or the others are silent.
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
        // A cooldown is there to prefer the others. If they are gone, waiting for its end helps nobody.
        val asked = if (candidates.any { record(it.url).reachable != false }) candidates else before
        val answering = before.filter { record(it.url).reachable == true }.mapTo(HashSet()) { it.url }
        // Nobody waits for a round that only looks. In a hurry a slow server would be there in one of
        // them and gone in the next, and every return would pass for new hope.
        val sparing = sparing()
        if (sparing) {
            if (knockWhile { probe(asked) }) return openServers()
        } else if (!reuseProbes || !asked.all { record(it.url).probedWithin(PROBE_REUSE_MS, now) }) {
            probe(asked, hurried = true)
            if (maybeJustSlow(asked)) probePatiently(asked)
        }
        if (asked != candidates && candidates.none { record(it.url).reachable == true }) cooling.removeAll { record(it).reachable == true }
        val known = knownServers()
        if (sparing && known.none { record(it.url).reachable == true && it.url !in answering }) return emptyList()
        // Only the rounds that try something take turns.
        silentRounds = if (heardFromServers) 0 else silentRounds + 1
        val current = lastGood?.let { good -> known.firstOrNull { it.url == good.url } }
        val hadTheirTurn = if (heardFromServers) emptyList() else explainedAway.toList()
        if (current != null && current.url !in hadTheirTurn && platform.online && waitingForInternet()) return listOf(current)
        val ownKey = loadIdentity().publicKey.toBase64()
        fun order(cooling: Set<String>) = ServerRanking.order(
            known.map { server ->
                val record = record(server.url)
                ServerRanking.Candidate(
                    url = server.url,
                    latencyMs = (record.latencyMs ?: record.answerMs).takeIf { record.reachable == true },
                    // Stored parameters are worth a try when the server merely did not answer the
                    // probe, not when it answered that this build cannot use it.
                    hasEnrollment = !record.unusable && enrollments.get(server.url, ownKey) != null,
                    coolingDown = server.url in cooling,
                )
            },
            platform.online,
        )
        var order = order(cooling)
        if (order.isEmpty() && asked.size < before.size) {
            // Nobody else is left to try, not even blindly.
            probe(before - asked.toSet(), hurried = true)
            order = order(cooling = emptySet())
        }
        val ranked = order.mapNotNull { url -> known.firstOrNull { it.url == url } }.sortedBy { hadTheirTurn.indexOf(it.url) }
        val stay = current != null && current in ranked && current.url !in cooling && current.url !in hadTheirTurn &&
            (record(current.url).reachable == true || !heardFromServers)
        return if (stay) listOfNotNull(current) + (ranked - current) else ranked
    }

    /**
     * Whether to give the network the benefit of the doubt before the user reads that there is none:
     * no server has ever worked on this device, and none has said anything at all. Whoever has been
     * connected before is spared the wait, because there a tunnel is tried without an answer as well.
     */
    private fun maybeJustSlow(asked: List<ServerRef>): Boolean =
        !heardFromServers && platform.online && platform.lastServer == null &&
            asked.all { record(it.url).lastFailure?.code.let { code -> code == ErrorCode.NETWORK || code == ErrorCode.DNS } }

    /**
     * Asks [servers] once more and gives them time: on 2G four seconds are often not enough for a
     * name, a connection and a request, and every miss would cost an error and a pause. The sites
     * are asked at the same time. When they answer it is not the network that is slow: behind a
     * white list the user can read so at once, and otherwise the servers get no more than the
     * ordinary time to make up for a lost packet.
     */
    private suspend fun probePatiently(servers: List<ServerRef>) = coroutineScope {
        val questions = launch { probe(servers, PATIENT_TIMEOUT_MS, hurried = true) }
        val startedAt = platform.uptimeMs()
        val sites = launch {
            val reason = reasonForSilence()
            if (reason == ErrorCode.OFFLINE) return@launch
            if (reason == null) delay(PROBE_TIMEOUT_MS - (platform.uptimeMs() - startedAt))
            if (servers.none { record(it.url).heard == true }) questions.cancel()
        }
        questions.join()
        sites.cancel()
        dispatch(Event.StepChanged(null))
    }

    /** Manual selection: the pinned server needs no probe to be tried, unless there is a reason not to try it. */
    private suspend fun pinnedRound(server: ServerRef): List<ServerRef> {
        if (!sparing()) return listOf(server)
        val answered = record(server.url).reachable == true
        if (knockWhile { probe(listOf(server)) }) return listOf(server)
        return if (!answered && record(server.url).reachable == true) listOf(server) else emptyList()
    }

    /**
     * Whether this round may only look, and not go through the servers unless one answers a knock, or
     * answers at all that did not before. [waiting] goes on for hours, and an attempt takes the time
     * of several questions; where no knocks are to be had it takes a tunnel, too, and while that is up
     * without an answer no other app gets through either. So the attempts without any new hope get
     * rarer; a new network starts them over, and so does the user.
     *
     * Where the servers answer everything but the tunnel, and knocks are not to be had, only an attempt
     * can tell that this is over. Whoever was connected before takes the VPN for on, and should not have
     * to do without for long.
     */
    private fun sparing(): Boolean {
        val reason = stranded.value
        if (reason == null || vainRounds == 0) return false
        val pause = when {
            // What lets nobody through to the servers' web ports will not let a tunnel through.
            reason == WaitReason.WHITELIST -> UNSEEN_PAUSE_MAX_MS
            // The tunnel that worked here was given a minute, and the engine in it has tried all along.
            // Once more after a while: on a very bad network the questions get lost more easily.
            reason == WaitReason.OFFLINE && lastGood != null -> if (vainRounds == 1) SEEN_PAUSE_MAX_MS else UNSEEN_PAUSE_MAX_MS
            uiVisible -> minOf(unseenPause.delayMs(vainRounds - 1), SEEN_PAUSE_MAX_MS)
            lastGood != null && heardFromServers -> minOf(unseenPause.delayMs(vainRounds - 1), BREAK_MAX_MS)
            else -> unseenPause.delayMs(vainRounds - 1)
        }
        return platform.uptimeMs() - triedAtUptime < pause
    }

    // ---- Knocks -----------------------------------------------------------------------------------

    /**
     * Whether a tunnel is only started once its server has answered a knock. Not while [holding]: then
     * there is a tunnel in any case, and none of the traffic may flow around it.
     */
    private val knocking: Boolean get() = !holding && knocks.reliable

    /** The parameters this device holds for [server], if this build can use the server at all. */
    private fun usableEnrollment(server: ServerRef): Enrollment? =
        if (record(server.url).unusable) null else enrollments.get(server.url, loadIdentity().publicKey.toBase64())

    /** Those that may be used and have answered a knock a moment ago. */
    private fun openServers(): List<ServerRef> =
        (pinnedServer()?.let(::listOf) ?: knownServers()).filter { server -> usableEnrollment(server)?.let(knocks::answered) == true }

    /**
     * Does the [asking] and knocks once at every server meanwhile. An answer to that ends it: a server
     * that is open is better news than any the others could give.
     *
     * @return whether there was one
     */
    private suspend fun knockWhile(asking: suspend () -> Unit): Boolean = coroutineScope {
        val questions = launch { asking() }
        if (knockAround()) {
            questions.cancelAndJoin()
            dispatch(Event.StepChanged(null))
        }
        questions.join()
        openServers().isNotEmpty()
    }

    /** One knock at every server that may be used. Returns as soon as one of them has answered, or none has. */
    private suspend fun knockAround(): Boolean = coroutineScope {
        if (!knocks.telling || !platform.online) return@coroutineScope false
        val keys = loadIdentity()
        val answered = CompletableDeferred<Boolean>()
        val all = launch {
            (pinnedServer()?.let(::listOf) ?: knownServers()).mapNotNull(::usableEnrollment).take(MAX_RIVALS + 1)
                .forEach { launch { if (knocks.once(keys, it)) answered.complete(true) } }
        }
        all.invokeOnCompletion { answered.complete(false) }
        answered.await().also { all.cancel() }
    }

    /**
     * The others that are knocked at along with the server a tunnel is wanted to. It has a head start,
     * and most of the time nobody else is asked. But when it is dead, only that has been lost.
     */
    private inner class Race(private val scope: CoroutineScope, private val candidates: List<ServerRef>) {
        /** Who has answered first. The server itself may still be the first of all. */
        var winner = CompletableDeferred<ServerRef>()
            private set
        private var running: Job? = null

        fun start(server: ServerRef, headStartMs: Long) {
            stop()
            if (pinnedServer() != null) return
            val first = winner
            running = scope.launch {
                delay(headStartMs)
                val keys = loadIdentity()
                knownServers().filter { it.url != server.url && (it in candidates || !isAvoided(record(it.url))) }
                    .sortedBy { record(it.url).latencyMs ?: Long.MAX_VALUE }
                    .mapNotNull { rival -> usableEnrollment(rival)?.let { rival to it } }
                    .take(MAX_RIVALS)
                    .forEach { (rival, enrollment) ->
                        launch { if (knocks.at(keys, enrollment).result.await() is Knock.Answered && first.complete(rival)) signals.trySend(Signal.POKE) }
                    }
            }
        }

        /** Until all of them have been asked in vain. */
        suspend fun join() = running?.join()

        fun stop() {
            running?.cancel()
            if (winner.isCompleted) winner = CompletableDeferred()
        }
    }

    /** Another server has answered a knock before the one that was to get the tunnel. */
    private class Overtaken(val by: ServerRef) : Exception()

    /** Its place is taken, but it may only have been slower. The knock at it goes on, and tells whether it is to be avoided. */
    private fun judgeLater(server: ServerRef) {
        val asking = knocks.running(server.url) ?: return
        scope.launch {
            if (asking.result.await() != Knock.Silent) return@launch
            noteFailure(server, VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true))
            publishServers()
        }
    }

    /**
     * Whether a tunnel may be started although nobody has answered a knock. Something may treat the two
     * differently, and then only the tunnel can tell. But it must not become a habit: once on every
     * network and whenever the user asks for a connection, and then only now and again.
     */
    private fun mayGoBlind(): Boolean = vainRounds == 0 || platform.uptimeMs() - blindAtUptime >= BLIND_EVERY_MS

    /**
     * The same where the server of [record] keeps silent on its web port as well. Once knocks have been
     * answered on this device, that is a dead server or a dead network nearly always. Nearly: should
     * something have broken the knocks since, nobody would ever connect again here. So each server gets a
     * tunnel after all, but not before the silence has lasted for a while - longer without any internet -
     * and rarely, because what does get through such a network has to do without it meanwhile.
     */
    private fun mayGoBlind(record: ServerRecord): Boolean {
        if (!knocks.proven) return mayGoBlind()
        val now = platform.uptimeMs()
        val silentMs = knocks.silentSince?.let { now - it } ?: return false
        return silentMs >= (if (stranded.value == WaitReason.OFFLINE) BLIND_RARELY_MS else KNOCKS_SILENT_MS) &&
            record.blindAtUptime.let { it == null || now - it >= if (vainRounds == 0) BLIND_RARELY_MS else BLIND_UNASKED_MS }
    }

    /**
     * Those that answer on their web port but not to a knock, at the end of a round in which nobody
     * did: they are there, so a tunnel is worth a try. One of them, in turn. All of them where nobody
     * has ever answered a knock on this device.
     */
    private fun lastResort(): List<ServerRef> {
        if (!knocking || !mayGoBlind()) return emptyList()
        val now = platform.uptimeMs()
        val there = (pinnedServer()?.let(::listOf) ?: knownServers())
            .filter { usableEnrollment(it) != null && record(it.url).run { reachable == true && knockedInVain && probedWithin(PROBE_VALID_MS, now) } }
            .sortedWith(compareBy({ record(it.url).blindAtUptime ?: 0L }, { record(it.url).latencyMs ?: Long.MAX_VALUE }))
        return if (knocks.proven) there.take(1) else there
    }

    private fun waitingForInternet(): Boolean = !heardFromServers && silentRounds % SWEEP_EVERY != 0

    /**
     * Finds out, with the tunnel down, why nothing comes back from [server] any more.
     *
     * The user is without a connection meanwhile, so nobody is waited for who cannot change the
     * result any more. The server itself is not judged by how fast the others are, but by the way
     * to it that was measured before; where that is not known it gets all the time there is.
     *
     * @param unreliable a repair cured its tunnel only recently, and it fell silent again
     * @return true when another server should take over right away, without a repair: the server's
     *   API is gone as well, or repairing it does not last, while others do answer
     */
    private suspend fun shouldMoveOn(server: ServerRef, unreliable: Boolean): Boolean {
        val pinned = pinnedServer() != null
        val dueMs = record(server.url).latencyMs?.let { DIAGNOSIS_LEAST_MS + 3 * it } ?: DIAGNOSIS_TIMEOUT_MS
        probe(if (pinned) listOf(server) else knownServers(), DIAGNOSIS_TIMEOUT_MS, maxRounds = 1, spare = server) { who, answerMs ->
            when {
                who.url == server.url -> if (unreliable) null else 0
                unreliable -> 0
                else -> (dueMs - answerMs).coerceAtLeast(0)
            }
        }
        // Whoever was not waited for has not been asked.
        for (url in late - server.url) record(url).run {
            reachable = null
            probedAtUptime = null
        }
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
            test?.cancelAndJoin()
            refresh?.cancelAndJoin()
            platform.customServer = server
            platform.learnedServers = emptyList()
            platform.pinnedServer = null
            platform.lastServer = null
            platform.serverLabels = emptyMap()
            platform.askServersAt = null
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
        if (platform.pausedUntil != null) {
            pausing?.cancel()
            platform.pausedUntil = null
        }
        val interrupted = session?.takeIf { it.isActive }
        if (interrupted != null) {
            // Already connecting or connected: nothing to do. Otherwise the session is waiting out
            // a backoff after an error, and the caller wants a retry now.
            if (_state.value.tunnelActive) return
            // Or it still is at it behind an error it could explain early (see [explainMeanwhile]).
            // Only the user, who sees nothing but the error, may want to start over.
            if (activeUrl != null && !userInitiated) return
            interrupted.cancelAndJoin()
        }
        // Whoever asks gets a real attempt.
        if (userInitiated) vainRounds = 0
        // The tap is answered first; ending a probe that hangs in a dead network may take a while.
        traffic.reset()
        fleeting = 0
        dispatch(Event.SessionStarted)
        // The session measures the servers itself, with nothing else in the way.
        refresh?.cancelAndJoin()
        while (signals.tryReceive().isSuccess) Unit
        sessionActive.value = true
        session = scope.launch {
            try {
                // The session before may have held a tunnel, and this one must not probe into that.
                if (interrupted != null) tunnelDown()
                runSession(userInitiated)
                endWait()
            } finally {
                knocks.stop()
                sessionActive.value = false
            }
        }
    }

    private suspend fun stopSession() {
        dispatch(Event.Disconnecting)
        session?.cancelAndJoin()
        session = null
        endWait()
        tunnelDown()
        dispatch(Event.Disconnected)
        releaseActiveServer()
    }

    /** The session is over for good: nothing is promised any more, and nothing is waited for. */
    private fun endWait() {
        vainRounds = 0
        lastGood = null
        stranded.value = null
    }

    /** Ends the running session and starts a new one right away; used when the server choice changed. */
    private suspend fun restartSession() {
        // The answer to the tap comes first: taking a tunnel down takes a moment, and until then the
        // page would go on calling the old one connected.
        dispatch(Event.SessionStarted)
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
        // Set when the tunnel held up during a pause came back to life by itself.
        var standing: ServerRef? = null
        var ownedSlot = false
        while (true) {
            try {
                // Whoever has meanwhile switched to another VPN app has been waiting long enough. No
                // tunnel was up that the system could have revoked, so this is the only sign of it.
                if (ownedSlot && !platform.ownsVpnSlot()) {
                    endRevoked()
                    return
                }
                if (!platform.hasVpnConsent()) throw ConsentRequiredException()
                ownedSlot = platform.ownsVpnSlot()
                val resumed = standing
                standing = null
                tried = false
                runServers(lastGood, resumed, onConnected = { server ->
                    failures = 0
                    lastGood = server
                    stranded.value = null
                    vainRounds = 0
                    explainedAway.clear()
                    misleadingNetwork = null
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
                if (tried) vainRounds++
                // Cover first, explain later: looking for the reason takes seconds.
                val held = lastGood?.takeIf { e.retryable && holding }?.let { holdTunnel(it) }
                val code = explain(e)
                dispatch(Event.Failed(platform.errorText(code).copy(retrying = e.retryable)))
                releaseActiveServer()
                if (!e.retryable) return
                stranded.value = if (held == null) WaitReason.of(code) else null
                val wait = maxOf(backoff.delayMs(failures++), e.retryAfterMs)
                // A server-imposed delay is honoured in full; everything else is retried as soon
                // as a network shows up. That includes the pause after repairs that did not last:
                // it is due to a path, and that is another one now.
                val imposed = e.retryAfterMs > 0 && e.code != ErrorCode.NO_HANDSHAKE
                when (awaitRetry(wait, wakeOnNetwork = !imposed, resting = e.retryAfterMs > 0, held = held)) {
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

    /**
     * The code to show for [failure]. When it says that no server answers, a [SiteCheck] looks for
     * the reason. It goes past the tunnel that may be held by now.
     */
    private suspend fun explain(failure: VpnFailure): ErrorCode {
        val nobodyAnswers = when (failure.code) {
            ErrorCode.NETWORK, ErrorCode.DNS, ErrorCode.TLS -> true
            ErrorCode.NO_HANDSHAKE, ErrorCode.ALL_SERVERS_DOWN -> !heardFromServers
            else -> false
        }
        if (!failure.retryable || !nobodyAnswers) return failure.code
        return reasonForSilence() ?: failure.code
    }

    /**
     * Runs next to the attempt to get a first handshake from [server], until there is one or the
     * attempt is over. When the network is the reason why nobody answers, the user should not have
     * to wait for the last of the known servers to fail before reading so. A network may block the
     * servers' web ports and still let a tunnel through; where it does that takes seconds, and
     * nothing is shown. Otherwise the attempt ends here, because an error on the screen and the
     * system's VPN key above it contradict each other. While [holding] the key is meant to stay, and
     * the attempts go on behind the error, unless the user lifts the hold in the middle of one.
     */
    private suspend fun explainMeanwhile(server: ServerRef, scout: Scout?) {
        val startedAt = platform.uptimeMs()
        val network = networkChanges.value
        val record = record(server.url)
        val enrolledAt = record.enrolledAtUptime
        // Automatic selection has just asked the servers, or is looking for them right now. The
        // pinned one was not asked (see [pinnedRound]), so that is made up for now, past the
        // tunnel. Where that cannot be done its silence has to show first.
        if (pinnedServer() == null) {
            scout?.done?.await()
            if (heardFromServers) return
        } else when (val answer = platform.pingServer(server.url, PING_TIMEOUT_MS)) {
            is Ping.Answered -> {
                record.measured(answer.ms, platform.wallMs())
                record.reachable = true
                record.probedAtUptime = platform.uptimeMs()
                return
            }
            Ping.Silent -> Unit
            Ping.Unmeasured -> delay(PATIENCE_MS)
        }
        val reason = reasonForSilence() ?: return
        val patience = when {
            holding -> PATIENCE_MS
            // On a very slow network the sites do not answer in time either, and once the reason has
            // been read nobody is in a hurry to read it again: there the tunnel gets all of its time.
            (reason == ErrorCode.OFFLINE && platform.online) || vainRounds > 0 -> HANDSHAKE_WAIT_MS
            else -> ONE_LOSS_MS
        }
        delay(patience - (platform.uptimeMs() - startedAt))
        // A tunnel that had to wait for a knock in vain gets the same time.
        if (!holding && blindAtUptime > startedAt) delay(blindAtUptime + patience - platform.uptimeMs())
        // Neither the old network nor a server that has answered meanwhile is worth an explanation.
        if (network != networkChanges.value || record.enrolledAtUptime != enrolledAt || record.openedSince(startedAt)) return
        // For [explain], which should come to the same conclusion once the attempt is over.
        heardFromServers = false
        if (holding) {
            dispatch(Event.Failed(platform.errorText(reason).copy(retrying = true)))
            if (alwaysOn) return
            state.first { !it.holdOnBreak }
            if (network != networkChanges.value) return
        }
        throw explained(server, reason)
    }

    private fun explained(server: ServerRef, reason: ErrorCode): VpnFailure {
        explainedAway -= server.url
        explainedAway += server.url
        return VpnFailure(reason, retryable = true)
    }

    /**
     * What keeps all the servers away from this device: null when it is not the network, or when
     * that cannot be told. The sites are asked at most once a minute.
     */
    private suspend fun reasonForSilence(): ErrorCode? {
        if (!platform.online) return ErrorCode.OFFLINE
        val now = platform.uptimeMs()
        val inquiry = lastSiteCheck?.takeIf { now - it.atUptime < SITE_CHECK_EVERY_MS }
            ?: SiteInquiry(now, networkChanges.value, scope.async { askSites() }).also { lastSiteCheck = it }
        // What was true of another network says nothing about this one.
        return inquiry.verdict.await().takeIf { inquiry.network == networkChanges.value }
    }

    private suspend fun askSites(): ErrorCode? {
        val startedAt = platform.uptimeMs()
        var code = SiteCheck.run(sites)
        // Refused at once: the system is still busy with the change of tunnels (see askServer).
        if (code == ErrorCode.OFFLINE && platform.online && sessionActive.value && platform.uptimeMs() - startedAt < INSTANT_FAILURE_MS) {
            delay(PROBE_RETRY_DELAY_MS)
            code = SiteCheck.run(sites)
        }
        platform.log("No server answers: " + (code?.code ?: "the internet works"))
        return code
    }

    private suspend fun endRevoked() {
        platform.userDisconnected = true
        tunnelDown()
        dispatch(Event.Disconnected)
        releaseActiveServer()
    }

    /**
     * With [holding], the pauses between attempts are spent with a tunnel up once a session has
     * carried traffic: nothing of the device's traffic flows around the VPN then, and a running VPN
     * service also keeps Android from freezing the app (and with it the retries) in the background.
     * Without it the tunnel goes down as soon as the repairs have failed: the system's VPN key says
     * the truth, the internet works as if there were no VPN, and the client waits as described
     * at [waiting]. The held tunnel goes to the server that last worked, and the
     * engine inside keeps trying to reach it: when the network or the server returns, the held
     * tunnel is the first to know (see [awaitRetry]). Until then nothing gets through it; the
     * user can end that by disconnecting.
     *
     * A session that has not connected yet has promised nothing and waits with the tunnel down
     * (see [waiting] for what that means in the background).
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
     * @param lastGood the server that carried the traffic before this round, if any
     * @param standing the server whose tunnel is already up and working, if any
     */
    private suspend fun runServers(lastGood: ServerRef?, standing: ServerRef?, onConnected: (ServerRef) -> Unit) {
        var resumed = standing
        var switching = false
        // Whoever has ended the wait by answering a knock comes first, and a direct start is one without questions.
        var next = if (standing == null) openServers().ifEmpty { null } else null
        var direct = if (standing == null && next == null && lastGood == null) directServer() else null
        // If those lead nowhere, a round with all the questions follows.
        var shortcut = next != null
        var overtaken = false
        var blind = false
        while (true) {
            val scout = direct?.let { Scout(alone = knownServers().size == 1) }
            val surprised = overtaken
            overtaken = false
            val candidates = (resumed ?: direct)?.let(::listOf)
                ?: next
                ?: pinnedServer()?.let { pinnedRound(it) }
                ?: rankedServers(lastGood, reuseProbes = switching)
            direct = null
            next = null
            switching = false
            for (server in candidates) {
                var wasConnected = false
                try {
                    coroutineScope {
                        val race = Race(this, candidates)
                        val looking = launch {
                            if (scout != null) lookAround(server, scout)
                            else if (surprised) pingServers(knownServers())
                            else if (late.isNotEmpty()) pingServers(knownServers().filter { it.url in late })
                        }
                        val explaining = launch { if (resumed == null) explainMeanwhile(server, scout) }
                        try {
                            runTunnel(server, adopt = resumed != null, scout, race, blind) {
                                explaining.cancel()
                                wasConnected = true
                                onConnected(server)
                                if (scout != null) preferNearer(scout)
                            }
                        } finally {
                            explaining.cancel()
                            race.stop()
                            // A revocation must not wait for servers that do not answer.
                            looking.cancel()
                        }
                    }
                    return
                } catch (e: Overtaken) {
                    platform.log("Server ${e.by.displayHost} answered before ${server.displayHost}")
                    if (wasConnected) noteFailure(server, VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)) else judgeLater(server)
                    releaseActiveServer()
                    // Without questions nothing is known about the others, should that lead nowhere.
                    val unasked = scout != null || wasConnected
                    next = listOf(e.by) + if (unasked) emptyList() else candidates - e.by
                    shortcut = shortcut || unasked
                    overtaken = true
                    break
                } catch (e: VpnFailure) {
                    currentCoroutineContext().ensureActive()
                    // Trouble on this device (the VPN service would not start, say) is no
                    // reason to try another server; the session deals with it.
                    if (!e.code.blamesServer) throw e
                    platform.log("Server ${server.displayHost} failed: ${e.code.code}", e.cause)
                    // The old tunnel is gone before anything else is asked of the network.
                    tunnelDown()
                    if (scout != null && !wasConnected) {
                        next = afterDirect(server, scout, e)
                        break
                    }
                    noteFailure(server, e)
                    releaseActiveServer()
                    if (wasConnected && pinnedServer() == null) {
                        // This server's repairs have to wait, and going round the others is no use either.
                        if (e.retryAfterMs > 0 && e.code == ErrorCode.NO_HANDSHAKE) throw e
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
            val wasBlind = blind
            blind = false
            if (switching || next != null) continue
            if (candidates.isNotEmpty()) next = latecomers().ifEmpty { null }
            if (next != null) continue
            if (shortcut) {
                shortcut = false
                continue
            }
            if (candidates.isNotEmpty() && !wasBlind) next = lastResort().ifEmpty { null }
            blind = next != null
            if (!blind) throw exhausted(lastGood)
        }
    }

    /**
     * The servers that the last [probe] was in too much of a hurry to wait for and that could not be
     * tried without their answer. Once the faster ones have failed, there is time to wait for it.
     */
    private suspend fun latecomers(): List<ServerRef> {
        val ownKey = loadIdentity().publicKey.toBase64()
        // Those that kept silent on a ping during the attempts are not late but gone.
        val open = knownServers().filter { it.url in late && record(it.url).heard != false && enrollments.get(it.url, ownKey) == null }
        late = emptySet()
        if (pinnedServer() != null || !platform.online || open.isEmpty()) return emptyList()
        val heard = heardFromServers
        probe(open)
        heardFromServers = heardFromServers || heard
        return open.filter { record(it.url).reachable == true }.sortedBy { record(it.url).run { latencyMs ?: answerMs } }
    }

    /**
     * The server a new session goes to without asking anybody first: this device holds parameters
     * for it, and it either answered fastest a moment ago or carried the last connection. One round
     * trip proves it. Null when there is a reason to ask before: manual mode (which does not ask
     * anyway), no network, attempts that were in vain on this one, a server that is much faster but
     * would have to be asked for parameters, or questions that have waited for a day.
     */
    private fun directServer(): ServerRef? {
        if (pinnedServer() != null || !platform.online || vainRounds > 0 || questionsDue()) return null
        val now = platform.uptimeMs()
        val ownKey = loadIdentity().publicKey.toBase64()
        val known = knownServers().filter { !record(it.url).unusable && !record(it.url).cooldown.isActive(now) }
        val usable = known.filter { !record(it.url).mute && it.url !in explainedAway && enrollments.get(it.url, ownKey) != null }
        val measured = known.filter { record(it.url).run { reachable == true && latencyMs != null && probedWithin(PROBE_VALID_MS, now) } }
        val fastest = measured.minByOrNull { record(it.url).latencyMs!! }
        if (fastest != null) {
            val best = measured.filter { it in usable }.minByOrNull { record(it.url).latencyMs!! } ?: return null
            return best.takeIf { record(it.url).latencyMs!! - record(fastest.url).latencyMs!! <= WORTH_A_MOVE_MS }
        }
        return usable.firstOrNull { it.url == platform.lastServer }
            ?.takeUnless { record(it.url).run { reachable == false && probedWithin(PROBE_VALID_MS, now) } }
    }

    /**
     * What the look past the tunnel has brought so far, during the attempt with a [directServer].
     *
     * @param alone there is no other server to go to
     */
    private class Scout(private val alone: Boolean) {
        /** Round trips in milliseconds: to the server being tried, and to the nearest of those that could replace it. */
        var own: Long? = null
        var other: Long? = null

        /** Nothing can be measured past the tunnel on this device. */
        var blind = false
        val done = CompletableDeferred<Unit>()

        /**
         * Whether [waitedMs] without an answer is enough to try somebody else.
         *
         * @param secondTryMs how long it takes until a question has been repeated often enough
         */
        fun outwaited(waitedMs: Long, secondTryMs: Long): Boolean {
            val own = own
            val other = other
            return when {
                // It is there, so a packet may have got lost.
                own != null -> other != null && waitedMs >= secondTryMs + 2 * own
                // The way out works, and it is only this server that keeps silent.
                other != null -> waitedMs >= maxOf(HURRY_MS, 3 * other)
                blind -> !alone && waitedMs >= BLIND_MS
                else -> false
            }
        }
    }

    /** One round trip to every known server, past the tunnel that is coming up. */
    private suspend fun lookAround(tried: ServerRef, scout: Scout) = coroutineScope {
        val since = platform.uptimeMs()
        knownServers().map { server ->
            launch {
                val result = platform.pingServer(server.url, PING_TIMEOUT_MS)
                val record = record(server.url)
                val works = server.url == activeUrl && _state.value.status == Status.CONNECTED
                when (result) {
                    is Ping.Answered -> {
                        record.measured(result.ms, platform.wallMs())
                        record.heard = true
                        record.reachable = true
                        record.probedAtUptime = platform.uptimeMs()
                        heardFromServers = true
                        if (server.url == tried.url) scout.own = result.ms
                        else if (!isAvoided(record)) scout.other = minOf(result.ms, scout.other ?: Long.MAX_VALUE)
                    }
                    Ping.Silent -> if (!works) {
                        record.measured(null, platform.wallMs())
                        record.heard = false
                        record.reachable = false
                        record.probedAtUptime = platform.uptimeMs()
                    }
                    Ping.Unmeasured -> scout.blind = true
                }
                publishServers()
            }
        }.joinAll()
        val silence = knownServers().none { server -> record(server.url).let { it.reachable == true || it.openedSince(since) } }
        if (!scout.blind && silence && _state.value.status != Status.CONNECTED) heardFromServers = false
        scout.done.complete(Unit)
        preferNearer(scout)
        platform.log("Looked around in ${platform.uptimeMs() - since} ms")
    }

    /**
     * The next start goes straight to the server of this connection. If the look around has found
     * another one much nearer, better to that. Whichever of the two takes longer, connecting or
     * looking, has the last word.
     */
    private fun preferNearer(scout: Scout) {
        if (!scout.done.isCompleted || _state.value.status != Status.CONNECTED) return
        val own = scout.own ?: return
        val nearest = knownServers().filter { record(it.url).run { reachable == true && latencyMs != null && !isAvoided(this) } }
            .minByOrNull { record(it.url).latencyMs!! } ?: return
        if (own - record(nearest.url).latencyMs!! > WORTH_A_MOVE_MS) platform.lastServer = nearest.url
    }

    /** Whether there is a reason not to leave another server for the one of [record]. */
    private fun isAvoided(record: ServerRecord): Boolean =
        record.unusable || record.mute || record.cooldown.isActive(platform.uptimeMs())

    /** Who has not answered by the time [tried] is given up on counts as silent for the next choice, and so does that one. */
    private fun settleScout(tried: ServerRef) {
        val now = platform.uptimeMs()
        for (server in knownServers()) record(server.url).let {
            if (server.url == tried.url || !it.probedWithin(PROBE_REUSE_MS, now)) {
                it.reachable = false
                it.probedAtUptime = now
            }
        }
    }

    /**
     * Whom to try once the attempt with the [directServer] has come to nothing.
     *
     * One whose port is silent as well is down, and the look past the tunnel has already told who
     * is not. A port that answers says less: the server may have forgotten this device or speak a
     * newer generation of the parameters, or it is not the server that answers but a filter that
     * takes every connection. Then all of them are asked. The others come first, because the server
     * itself had its chance; it gets another one with new parameters.
     */
    private suspend fun afterDirect(server: ServerRef, scout: Scout, failure: VpnFailure): List<ServerRef> {
        releaseActiveServer()
        val record = record(server.url)
        record.lastFailure = failure
        if (failure.code == ErrorCode.NO_HANDSHAKE && scout.own == null && !scout.blind) {
            settleScout(server)
        } else {
            val now = platform.uptimeMs()
            probe(knownServers().filterNot { record(it.url).cooldown.isActive(now) }, hurried = true, spare = server)
            // One tunnel has had its time already, and the next would fare no better.
            if (!heardFromServers) reasonForSilence()?.let { throw explained(server, it) }
        }
        val again = record.reachable == true && !record.justEnrolled(platform.uptimeMs())
        val othersAnswer = knownServers().any { it != server && record(it.url).reachable == true }
        if (again && !othersAnswer) {
            record.mute = true
        } else {
            // An answer that rules the server out for good is the better reason.
            noteFailure(server, record.lastFailure?.takeIf { !it.retryable } ?: failure)
        }
        val (answering, silent) = rankedServers(lastGood = null, reuseProbes = true).filter { it != server }.partition { record(it.url).reachable == true }
        return answering + listOfNotNull(server.takeIf { again }) + silent
    }

    private fun noteFailure(server: ServerRef, failure: VpnFailure) {
        val record = record(server.url)
        record.lastFailure = failure
        // Without internet the failure says nothing about the server.
        if (!platform.online || !heardFromServers) return
        if (failure.code == ErrorCode.NO_HANDSHAKE) record.mute = true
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
        /** The first tunnel to this server; no handshake seen yet. */
        FIRST_HANDSHAKE,
        CONNECTED,

        /** A tunnel that had stopped answering was restarted. */
        RESTARTED,

        /** The server was asked for this device's parameters again and the tunnel restarted with them. */
        REENROLLED,

        /** A working tunnel was restarted because its settings have changed. */
        RECONFIGURED,
    }

    /**
     * Enrolls with [server] if needed, brings the tunnel up and then watches it for as long as
     * it lives. Returns when the system revokes the VPN; throws [VpnFailure] when the server has
     * to be given up on.
     *
     * A handshake is the only proof that a server works: its HTTPS API may answer while its UDP
     * port is filtered. The first one is made without a tunnel, by a knock (see [knocking]). With or
     * without that, every (re)start of the tunnel gets some seconds to produce one, and what happens
     * when it does not depends on how the tunnel got there:
     *  - first start with stored parameters: the server may have forgotten this device, so the
     *    parameters are requested again, once, and rather soon if its API is known to answer. If the
     *    last tunnel to it stayed silent as well, that comes first;
     *  - first start with parameters the server issued moments ago: the server is given up on;
     *  - a connected tunnel that went silent ([PathMonitor], with the age of the handshake as a
     *    safety net): the servers are asked outside of it who is there at all, while it stays up. If
     *    nobody is, it is kept for a while (see [weigh]). If only the others answer, one of them
     *    takes over, and so does one that answers a knock before this server does. Otherwise the
     *    tunnel is restarted, then - if the server's API answers - set up with parameters requested
     *    anew, and then the server is given up on.
     *
     * @param adopt the tunnel to this server is up already: watch it instead of starting one
     * @param scout this is an attempt with a [directServer]: tells whether the first handshake is
     *   worth waiting for any longer, and if not, [afterDirect] decides what follows
     * @param race the others that are knocked at; [Overtaken] is thrown when one of them wins
     * @param blind start the tunnel without an answer; see [lastResort]
     */
    private suspend fun runTunnel(server: ServerRef, adopt: Boolean, scout: Scout?, race: Race, blind: Boolean, onConnected: () -> Unit) {
        val keys = loadIdentity()
        val record = record(server.url)
        activeUrl = server.url
        dispatch(Event.ActiveServer(describe(server.url)))
        publishServers()

        val stored = enrollments.get(server.url, keys.publicKey.toBase64())
        val renewing = stored != null && !adopt && record.mute && record.reachable == true && !record.justEnrolled(platform.uptimeMs()) &&
            !blind && !knocks.answered(stored)
        var enrollment = if (stored == null) enroll(server, keys) else if (renewing) renew(server, keys, stored) else stored
        showEnrolled(enrollment)

        // While this is set there is no tunnel yet: the server has been asked and has not answered.
        var knock: Knocks.Asking? = null
        // Its answer, from then until the tunnel works.
        var opened: Knock.Answered? = null
        var brokenPromises = 0
        // The tunnel was started although nobody had answered.
        var guessing = false
        var phase = Phase.FIRST_HANDSHAKE
        var waitingSince = platform.uptimeMs()
        var deadline = waitingSince + HANDSHAKE_WAIT_MS

        /** The next step in [phase]: a tunnel, or a knock that comes before it. */
        suspend fun start(everConnected: Boolean) {
            opened = null
            guessing = blind && !everConnected && knocking
            if (knocking && !guessing) {
                val asking = knocks.at(keys, enrollment)
                asking.result.invokeOnCompletion { signals.trySend(Signal.POKE) }
                knock = asking
                waitingSince = asking.sinceUptime
                tried = true
                triedAtUptime = platform.uptimeMs()
                race.start(server, HEAD_START_MS)
            } else {
                if (guessing) goneBlind(record)
                tunnelUp(keys, enrollment)
                waitingSince = platform.uptimeMs()
            }
            deadline = waitingSince + handshakeWaitMs(everConnected)
        }
        val ownedSlot = platform.ownsVpnSlot()
        if (adopt && tunnelIsUp) signals.trySend(Signal.POKE) else start(everConnected = false)

        val monitor = HandshakeMonitor()
        val path = PathMonitor(verdictMs = DOUBT_MS)
        var serverKey = Key.fromBase64(enrollment.serverPublicKey)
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
        // The settings have changed since, and this tunnel still has the old ones.
        var outdated = false
        var offlineSince: Long? = null
        var silentSince = 0L

        fun observePath(now: Long) = path.observe(
            nowWallMs = platform.wallMs(),
            nowUptimeMs = now,
            rxBytes = traffic.rxBytes,
            txBytes = traffic.txBytes,
            lastHandshakeMs = lastHandshake,
            keepaliveBytes = KEEPALIVE_BYTES + enrollment.awg.s4,
            pokeWhenIdle = uiVisible && enrollment.pokeAddress != null,
        )

        /** As far as anybody knows: nothing that went into the tunnel is without an answer. */
        fun works() = phase == Phase.CONNECTED && !doubted && path.unansweredSince == null && platform.online

        while (true) {
            // A restart that nobody was told about is no secret any more once it takes long.
            val untold = phase != Phase.CONNECTED && _state.value.status == Status.CONNECTED
            if (untold && platform.uptimeMs() - tunnelUpAtUptime >= UNTOLD_MS) dispatch(Event.Reconnecting)
            // Without a network it is the network that is being waited for.
            if (phase != Phase.CONNECTED) dispatch(Event.StepChanged(Step.HANDSHAKE.takeIf { platform.online }))
            val signal = awaitSignal(
                when {
                    knock != null && platform.online -> KNOCK_POLL_MS
                    untold -> FAST_POLL_MS
                    else -> pollIntervalMs(path)
                }
            )
            // The tunnel that may be gone is not up any more, and the next one will know the settings.
            if (knock == null || signal == Signal.NETWORK) when (signal) {
                Signal.REVOKED -> {
                    // Restarting the tunnel can, rarely, hand the new tunnel to a service instance
                    // that the system is already destroying; that looks exactly like a revocation
                    // right after our own restart. Retry once before believing it.
                    if (glitchRetried || !revokedByRestart()) return
                    glitchRetried = true
                    restartTunnel(keys, enrollment)
                    monitor.reset()
                    path.reset()
                    waitingSince = platform.uptimeMs()
                    if (phase != Phase.CONNECTED) deadline = waitingSince + handshakeWaitMs(everConnected)
                    continue
                }
                Signal.SETTINGS, Signal.DIRECT -> {
                    outdated = tunnelOptions() != upOptions
                    if (!outdated) continue
                    // While its server is silent a new tunnel would get no answer either, and in the place of one that
                    // is back by itself after a gap there would be none. It is done as soon as something has come back.
                    if (works()) {
                        platform.log("Settings changed, restarting the tunnel")
                        outdated = false
                        phase = Phase.RECONFIGURED
                        // It takes a moment, and whoever has not asked for it need not wonder about it.
                        if (signal == Signal.SETTINGS) dispatch(Event.Reconnecting)
                        restartTunnel(keys, enrollment)
                        monitor.reset()
                        path.reset()
                        waitingSince = platform.uptimeMs()
                        deadline = waitingSince + handshakeWaitMs(everConnected)
                        continue
                    }
                }
                Signal.NETWORK -> {
                    path.networkChanged()
                    stopWeighing()
                    // What was said about the network before is no longer true.
                    if (_state.value.status == Status.ERROR) dispatch(Event.Reconnecting)
                    // A repair in progress gets its full time on the new network.
                    if (everConnected && phase != Phase.CONNECTED) deadline = maxOf(deadline, platform.uptimeMs() + REPAIR_WAIT_MS)
                    // There the servers are asked from the beginning.
                    if (knock != null) {
                        waitingSince = platform.uptimeMs()
                        deadline = waitingSince + handshakeWaitMs(everConnected)
                    }
                }
                Signal.POKE, null -> Unit
            }

            val now = platform.uptimeMs()
            val asking = knock
            if (asking != null) {
                val answer = when {
                    asking.result.isCompleted -> asking.result.await()
                    // Switched on this very moment.
                    holding -> Knock.Unsent
                    else -> Knock.Silent
                }
                if (answer != Knock.Silent) {
                    // The user may have gone on with another VPN app while there was no tunnel to be revoked.
                    if (ownedSlot && !platform.ownsVpnSlot()) return
                    race.stop()
                    knock = null
                    if (answer is Knock.Answered) {
                        opened = answer
                        record.openedAtUptime = now
                        record.heard = true
                        heardFromServers = true
                    }
                    tunnelUp(keys, enrollment)
                    waitingSince = platform.uptimeMs()
                    deadline = waitingSince + handshakeWaitMs(everConnected)
                    continue
                }
                if (race.winner.isCompleted) throw Overtaken(race.winner.await())
            }
            val stats = if (asking == null) platform.tunnelStats(serverKey) else null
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
                    if (phase == Phase.RESTARTED || phase == Phase.REENROLLED) {
                        record.revivals++
                        record.revivedAtUptime = now
                        record.revivedByRepair = heardFromServers
                    }
                    phase = Phase.CONNECTED
                    connectedAt = now
                    everConnected = true
                    opened = null
                    // Slower than the knock was allowed to be: then it is not the knock that is to blame.
                    if (guessing && now - waitingSince < KNOCK_TRY_MS) knocks.missedIt()
                    guessing = false
                    path.reset()
                    observePath(now)
                    record.cooldown.clear()
                    record.lastFailure = null
                    record.mute = false
                    record.reachable = true
                    record.heard = true
                    heardFromServers = true
                    silentRounds = 0
                    platform.lastServer = server.url
                    publishServers()
                    dispatch(Event.Connected(platform.wallMs()))
                    onConnected()
                    if (outdated) signals.trySend(Signal.DIRECT)
                    continue
                }
                val justEnrolled = renewing || record.justEnrolled(now)
                val recently = record.probedWithin(PROBE_VALID_MS, now)
                val apiSilent = record.reachable == false && recently
                val waitedMs = now - waitingSince
                val secondTryMs = if (knock != null) KNOCK_TRY_MS else SECOND_TRY_MS
                val promise = opened
                val outwaited = when {
                    // It was there a moment ago, whoever else may be nearer.
                    promise != null -> phase == Phase.FIRST_HANDSHAKE && waitedMs >= secondTryMs + LATE_ANSWER_MS + 2 * promise.ms
                    phase == Phase.FIRST_HANDSHAKE && scout?.outwaited(waitedMs, secondTryMs) == true -> true
                    phase != Phase.FIRST_HANDSHAKE && knock == null -> false
                    else -> record.reachable == true && recently && (!justEnrolled || knock != null || guessing) &&
                        waitedMs >= secondTryMs + 2 * (record.latencyMs ?: 0)
                }
                if (knock != null && !outwaited && !everConnected && waitedMs >= KNOCK_TRY_MS &&
                    !(record.reachable == true && recently) && scout?.other == null && platform.online && mayGoBlind(record)
                ) {
                    // Silence all around, and perhaps it is only the knocks that nobody hears.
                    race.stop()
                    knock = null
                    guessing = true
                    goneBlind(record)
                    tunnelUp(keys, enrollment)
                    waitingSince = platform.uptimeMs()
                    deadline = waitingSince + HANDSHAKE_WAIT_MS
                    continue
                }
                if (now < deadline && !outwaited) continue
                record.knockedInVain = knock != null
                when {
                    // It is there and knows this device: then some packets have got lost, and a knock is
                    // repeated sooner than a handshake. Until that has happened too often.
                    promise != null -> {
                        if (platform.online && ++brokenPromises >= MAX_BROKEN_PROMISES) knocks.promisedTooMuch()
                        if (!knocking || !platform.online) throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
                        tunnelDown()
                        monitor.reset()
                        start(everConnected)
                    }
                    phase == Phase.FIRST_HANDSHAKE && scout != null -> throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
                    // The network went away in the middle of a repair: nothing can be concluded
                    // about the server. The tunnel stays up and the wait goes on.
                    everConnected && !platform.online -> {
                        abandonOffline(offlineSince ?: now.also { offlineSince = it }, now)
                        continue
                    }
                    // The server confirmed these parameters moments ago and still does not answer
                    // on UDP; so did a server that was just asked again, and one whose knocks were
                    // in vain before. And one whose API did not answer moments ago cannot be asked.
                    phase == Phase.REENROLLED || (phase == Phase.FIRST_HANDSHAKE && (justEnrolled || guessing)) || apiSilent ->
                        throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
                    // Otherwise the server may have forgotten this device: ask once more.
                    else -> {
                        race.stop()
                        enrollment = askAgain(server, keys, enrollment, timeoutMs = if (everConnected) REENROLL_TIMEOUT_MS else Long.MAX_VALUE)
                        serverKey = Key.fromBase64(enrollment.serverPublicKey)
                        showEnrolled(enrollment)
                        monitor.reset()
                        phase = Phase.REENROLLED
                        start(everConnected)
                    }
                }
                continue
            }

            // Without any network there is nothing to judge and nothing to repair: the engine
            // reconnects by itself the moment one appears.
            if (!platform.online) {
                path.reset()
                stopWeighing()
                val since = offlineSince ?: now.also { offlineSince = it }
                if (now - since >= WEAK_AFTER_MS) dispatch(Event.WeakChanged(Weak.OFFLINE))
                if (now - since >= OFFLINE_NOTICE_MS) {
                    doubted = true
                    if (_state.value.status == Status.CONNECTED) dispatch(Event.Reconnecting)
                }
                abandonOffline(since, now)
                continue
            }
            offlineSince = null

            val verdict = observePath(now)
            // While the servers are being asked about it, the tunnel has something to answer already.
            if (verdict == PathMonitor.Verdict.POKE && weighing == null) enrollment.pokeAddress?.let(platform::poke)
            // Something has arrived, or the device has slept: whatever was asked before is settled.
            if (path.quietSince == now) stopWeighing()
            val stalled = health == Health.STALLED && now - path.quietSince >= SILENCE_LIMIT_MS
            if (verdict != PathMonitor.Verdict.DEAD && !stalled && weighing == null) {
                dispatch(Event.WeakChanged(null))
                if (health == Health.HEALTHY && !doubted) dispatch(Event.Connected(platform.wallMs()))
                if (outdated && aliveAt == now && works()) signals.trySend(Signal.DIRECT)
                continue
            }

            doubted = true
            // A server that does not hear this device is there, and only a new tunnel helps.
            var fate = Fate.REPAIR
            if (!path.deaf) {
                val question = weighing ?: run {
                    // An idle tunnel is silent for minutes. What counts is what went unanswered.
                    silentSince = path.unansweredSince ?: (now - SILENCE_LEAST_MS)
                    askWhatToDo(server, silentSince).also { weighing = it }
                }
                dispatch(Event.WeakChanged(Weak.SERVERS))
                if (!holding && now - silentSince >= SILENT_NOTICE_MS && _state.value.status == Status.CONNECTED) dispatch(Event.Reconnecting)
                if (!question.isCompleted) continue
                weighing = null
                fate = question.await()
                if (fate == Fate.GIVE_UP) {
                    // It is not the server's fault, and none of the others would fare better.
                    heardFromServers = false
                    triedAtUptime = now
                    throw VpnFailure(ErrorCode.NETWORK, retryable = true)
                }
            }
            if (_state.value.status == Status.CONNECTED) dispatch(Event.Reconnecting)
            // A server that completes a handshake after every repair and then falls silent again
            // must not send the client in circles: with nowhere else to go, the repairs get rarer.
            if (aliveAt - connectedAt >= STABLE_MS) record.revivals = 0
            val freeRepairs = if (pinnedServer() == null && knownServers().size > 1) 1 else 0
            if (record.revivals > freeRepairs) {
                val pause = repairPause.delayMs(record.revivals - freeRepairs - 1) - (now - record.revivedAtUptime)
                if (pause > 0) if (holding) continue else throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true, retryAfterMs = pause)
            }
            // Nor must a fleet whose servers all do that, one after the other.
            val useless = aliveAt - connectedAt < FLEETING_MS
            if (!useless) fleeting = 0
            val excess = fleeting - FLEETING_ROUNDS * knownServers().size
            val pause = if (excess < 0) 0 else repairPause.delayMs(excess) - (now - connectedAt)
            if (pause > 0 && holding) continue
            if (useless) fleeting++
            if (pause > 0) throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true, retryAfterMs = pause)

            platform.log("Nothing comes back from ${server.displayHost}: " + if (stalled) "handshake too old" else "traffic unanswered")
            tunnelDown()
            val unreliable = record.revivals > 0 && record.revivedByRepair
            val moveOn = when {
                knocking -> whoIsOpen(server, race, enrollment.takeUnless { unreliable || fate == Fate.MOVE_ON }, unreliable)
                else -> fate == Fate.MOVE_ON || shouldMoveOn(server, unreliable)
            }
            if (moveOn) throw VpnFailure(ErrorCode.NO_HANDSHAKE, retryable = true)
            monitor.reset()
            path.reset()
            phase = Phase.RESTARTED
            start(everConnected = true)
        }
    }

    /**
     * Knocks at all the servers while [shouldMoveOn] looks for the reason of the silence: an answer to that
     * makes the reason uninteresting. The tunnel is down.
     *
     * @param own the parameters of [server], or null when another one should take over if there is any
     * @return as [shouldMoveOn]; false as well once the server has answered
     * @throws Overtaken when another server has answered first
     */
    private suspend fun whoIsOpen(server: ServerRef, race: Race, own: Enrollment?, unreliable: Boolean): Boolean {
        val moveOn = coroutineScope {
            val decided = CompletableDeferred<Boolean>()
            race.start(server, if (own != null) HEAD_START_MS else 0)
            val winner = race.winner
            val work = launch {
                launch { winner.await(); decided.complete(true) }
                if (own != null) launch { if (knocks.at(loadIdentity(), own).result.await() is Knock.Answered) decided.complete(false) }
                if (own != null || unreliable) decided.complete(shouldMoveOn(server, unreliable))
                // Only the others answered past the tunnel, so one of them is a round trip away.
                else withTimeoutOrNull(HURRY_MS) { race.join() }.also { decided.complete(true) }
            }
            decided.await().also { work.cancelAndJoin() }
        }
        dispatch(Event.StepChanged(null))
        if (moveOn && race.winner.isCompleted) throw Overtaken(race.winner.await())
        return moveOn
    }

    private fun goneBlind(record: ServerRecord) {
        blindAtUptime = platform.uptimeMs()
        record.blindAtUptime = blindAtUptime
    }

    /** What is to become of a connected tunnel that has fallen silent. */
    private enum class Fate {
        /** The server is there, or that cannot be told: a new tunnel to it may help. */
        REPAIR,

        /** The others are there and the server is not. */
        MOVE_ON,

        /** The network lets nobody through. */
        GIVE_UP,
    }

    private fun askWhatToDo(server: ServerRef, silentSince: Long): Deferred<Fate> {
        // The system tells that only while a tunnel is up, and it may have changed since the last one went down.
        alwaysOn = platform.alwaysOn
        return scope.async { weigh(server, silentSince) }.also { it.invokeOnCompletion { signals.trySend(Signal.POKE) } }
    }

    private fun stopWeighing() {
        weighing?.cancel()
        weighing = null
    }

    /**
     * Decides about a tunnel through which nothing has come back since [silentSince]. It stays up
     * meanwhile, and as soon as something does come back nobody waits for the result any more.
     *
     * On a weak mobile network everything stops for half a minute at a time, and afterwards the
     * tunnel is back by itself. From inside it that looks like a dead server. So the servers are
     * asked past the tunnel. When one of them answers, the network is fine: the engine in the tunnel
     * then gets the time it takes to try for itself, and what is still silent after that is
     * broken. When nobody does, tearing the tunnel down would help nobody. It is kept for as long
     * as a pause can reasonably last - but not under a white list, which lasts for hours and
     * lets other apps work as soon as the tunnel is gone.
     *
     * While [holding] the device stays cut off whatever comes out, so nothing is gained by asking.
     */
    private suspend fun weigh(server: ServerRef, silentSince: Long): Fate {
        if (holding) {
            delay(HELD_PATIENCE_MS)
            return Fate.REPAIR
        }
        // The rest of the internet answers, and none of the servers did.
        var onlyServers = false
        while (true) {
            // An internet that works is quick to show whether they are there.
            askPastTunnel(server, silentSince, if (onlyServers) PING_TIMEOUT_MS else OUTSIDE_TIMEOUT_MS)?.let { return it }
            when (reasonForSilence()) {
                ErrorCode.WHITELIST -> return Fate.GIVE_UP
                // The network may have come back between the two questions, so one of them is asked again.
                null -> if (onlyServers) return Fate.REPAIR else onlyServers = true
                else -> {
                    val leftMs = silentSince + SILENT_KEEP_MS - platform.uptimeMs()
                    if (leftMs <= 0) return Fate.GIVE_UP
                    onlyServers = false
                    // Whoever opens the app does not want to wait for the end of a long pause.
                    if (uiVisible) delay(LOOK_VISIBLE_MS)
                    else withTimeoutOrNull(leftMs.coerceIn(LOOK_VISIBLE_MS, LOOK_UNSEEN_MS)) { visible.first { it } }
                }
            }
        }
    }

    /**
     * Asks every server that may be used for a sign of life past the tunnel to [server], which gets
     * some seconds to recover once there is one. Asks nothing of the servers but a connection.
     *
     * @return null when nobody has answered
     */
    private suspend fun askPastTunnel(server: ServerRef, silentSince: Long, timeoutMs: Int): Fate? = coroutineScope {
        val first = CompletableDeferred<Long?>()
        var there = false
        val questions = (pinnedServer()?.let(::listOf) ?: knownServers()).map {
            launch {
                val answer = platform.pingServer(it.url, timeoutMs)
                // One that could not be asked is not known to be gone.
                if (it.url == server.url && answer != Ping.Silent) there = true
                if (answer is Ping.Answered) first.complete(answer.ms)
            }
        }
        val silence = launch {
            questions.joinAll()
            first.complete(null)
        }
        // On most days the servers answer before this. Otherwise the reason is known when their time is up.
        val sites = launch {
            delay(PING_TIMEOUT_MS.toLong())
            reasonForSilence()
        }
        val roundTripMs = first.await()
        if (roundTripMs == null) {
            sites.join()
            return@coroutineScope null
        }
        sites.cancel()
        delay(maxOf(REPAIR_WAIT_MS + 2 * roundTripMs, silentSince + SILENCE_LEAST_MS - platform.uptimeMs()))
        silence.cancel()
        questions.forEach { it.cancel() }
        heardFromServers = true
        if (there) Fate.REPAIR else Fate.MOVE_ON
    }

    /**
     * A gap in the network is waited out with the tunnel up, which is back at once afterwards. After
     * [OFFLINE_KEEP_MS] it is no gap any more.
     */
    private fun abandonOffline(sinceUptime: Long, nowUptime: Long) {
        if (nowUptime - sinceUptime < OFFLINE_KEEP_MS) return
        // No tunnel has gone down to tell, and none will for as long as this one is held.
        alwaysOn = platform.alwaysOn
        if (holding) return
        // It is not the server's fault, and none of the others is asked either.
        heardFromServers = false
        throw VpnFailure(ErrorCode.NETWORK, retryable = true)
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
     * @param resting the pause is there because of a server that answers, or its connections do not last
     * @param held the parameters of the tunnel being held up meanwhile (see [holdTunnel]), if any
     */
    private suspend fun awaitRetry(delayMs: Long, wakeOnNetwork: Boolean, resting: Boolean, held: Enrollment?): Retry {
        val heldKey = held?.let { Key.fromBase64(it.serverPublicKey) }
        // Without a tunnel nothing tells when the silence is over, except asking.
        val network = networkChanges.value
        val pinging = held == null && wakeOnNetwork && !heardFromServers && network != misleadingNetwork
        // In the background the rounds do that as well, and nothing wakes the device up in between.
        val looking = pinging || (held == null && !resting && uiVisible && knocks.telling)
        val pollMs = when {
            looking -> if (uiVisible) LOOK_VISIBLE_MS else LOOK_UNSEEN_MS
            heldKey != null -> if (uiVisible) VISIBLE_POLL_MS else BACKGROUND_POLL_MS
            else -> Long.MAX_VALUE
        }
        return withTimeoutOrNull(delayMs) {
            var outcome: Retry? = null
            while (outcome == null) {
                when (awaitSignal(pollMs)) {
                    Signal.NETWORK -> if (wakeOnNetwork && platform.online) outcome = Retry.NOW
                    null -> if (looking && platform.online) {
                        if (lookOutside(pinging, knocking = !resting)) outcome = Retry.NOW
                        // Whoever answers there may be something else than the server.
                        if (outcome != null && openServers().isEmpty()) misleadingNetwork = network
                    }
                    // Right after the tunnel was restarted this may be the old one going away
                    // (see runTunnel); then the wait simply goes on.
                    Signal.REVOKED -> if (heldKey != null && !revokedByRestart()) outcome = Retry.REVOKED
                    // Once it comes back to life, the held tunnel would go on with the old settings.
                    // And if nothing is to be held any more, the tunnel goes down.
                    Signal.SETTINGS, Signal.DIRECT -> if (heldKey != null && (!holding || tunnelOptions() != upOptions)) outcome = Retry.NOW
                    Signal.POKE -> Unit
                }
                if (outcome == null && heldKey != null && platform.tunnelStats(heldKey)?.lastHandshakeMs != null) outcome = Retry.ALIVE
            }
            outcome
        } ?: Retry.NOW
    }

    /** Whether any server that may be used answers a knock, or can be reached on its web port. Sends no request. */
    private suspend fun lookOutside(pinging: Boolean, knocking: Boolean): Boolean = coroutineScope {
        val answered = CompletableDeferred<Boolean>()
        val all = launch {
            if (knocking) launch { if (knockAround()) answered.complete(true) }
            if (pinging) for (server in pinnedServer()?.let(::listOf) ?: knownServers()) launch {
                if (platform.pingServer(server.url, PING_TIMEOUT_MS) is Ping.Answered) answered.complete(true)
            }
        }
        all.invokeOnCompletion { answered.complete(false) }
        answered.await().also { all.cancel() }
    }

    /** Whether the last revocation came on the heels of a restart of our own (see runTunnel). */
    private fun revokedByRestart(): Boolean =
        restartedAtUptime.let { it != null && revokedAtUptime - it <= RESTART_GLITCH_WINDOW_MS }

    /**
     * Reading the counters sends nothing, but it does cost a little CPU: in the background it
     * is only done often while traffic flows (the device is awake for that anyway) or while the
     * path is in question and there is a network to judge it by.
     */
    private fun pollIntervalMs(path: PathMonitor): Long = when {
        _state.value.status != Status.CONNECTED && platform.uptimeMs() - tunnelUpAtUptime < FIRST_POLL_WINDOW_MS -> FIRST_POLL_MS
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
        dispatch(Event.StepChanged(Step.KEY))
        val enrollment = try {
            enroller.enroll(request)
        } catch (e: VpnFailure) {
            if (e.code == ErrorCode.RATE_LIMITED) record.enrollNotBeforeUptime = platform.uptimeMs() + e.retryAfterMs
            throw e
        } finally {
            dispatch(Event.StepChanged(null))
        }
        enrollments.put(enrollment)
        // Even if nothing has changed on this side, the server may know this device only now.
        knocks.stop(server.url)
        enrollment.serverName?.let { record.name = it }
        enrollment.serverLocation?.let { record.location = it }
        keepLabels()
        record.enrolledAtUptime = platform.uptimeMs()
        heardFromServers = true
        return enrollment
    }

    /**
     * Asks the server for this peer's parameters again. The tunnel is taken down first: while it
     * is up (and dead) all traffic, including this request, would be routed into it.
     *
     * A server that now refuses the enroll key (the operator may have changed it since this
     * device enrolled) does not invalidate what the device already holds: the next attempt is made
     * with the parameters it had.
     *
     * @param timeoutMs less than all the attempts of [Enroller] would take when the server's API
     *   answered moments ago: then this is quick, or something is wrong
     */
    private suspend fun askAgain(server: ServerRef, keys: KeyPair, current: Enrollment, timeoutMs: Long): Enrollment {
        tunnelDown()
        return try {
            withTimeoutOrNull(timeoutMs) { enroll(server, keys) } ?: throw VpnFailure(ErrorCode.NETWORK, retryable = true)
        } catch (e: VpnFailure) {
            currentCoroutineContext().ensureActive()
            if (e.code != ErrorCode.ENROLL_KEY_INVALID && e.code != ErrorCode.ENROLL_KEY_REQUIRED) throw e
            current
        }
    }

    /**
     * Parameters for a tunnel that is not up yet, in place of [stored] ones that got no answer the
     * last time. Whatever else keeps the server from giving any, the stored ones deserve a try.
     */
    private suspend fun renew(server: ServerRef, keys: KeyPair, stored: Enrollment): Enrollment = try {
        withTimeoutOrNull(REENROLL_TIMEOUT_MS) { enroll(server, keys) } ?: stored
    } catch (e: VpnFailure) {
        currentCoroutineContext().ensureActive()
        if (e.code == ErrorCode.UPDATE_REQUIRED || e.code == ErrorCode.SERVER_KEY_MISMATCH) throw e
        stored
    }

    private suspend fun restartTunnel(keys: KeyPair, enrollment: Enrollment) {
        tunnelDown()
        tunnelUp(keys, enrollment)
    }

    private suspend fun tunnelDown() {
        // Whatever becomes of the tunnel, nobody waits for its handshake any more.
        dispatch(Event.StepChanged(null))
        if (tunnelIsUp) {
            tunnelDownAtUptime = platform.uptimeMs()
            alwaysOn = platform.alwaysOn
        }
        tunnelIsUp = false
        upEnrollment = null
        stopWeighing()
        platform.tunnelDown()
        dispatch(Event.TunnelUp(false))
    }

    /**
     * An application that was to go past the tunnel may have been removed this very moment. Then there
     * is another plan as soon as the first one has failed, and nobody has to wait for the next attempt.
     *
     * @return what the tunnel was started with
     */
    private suspend fun start(keys: KeyPair, enrollment: Enrollment): TunnelOptions {
        val options = tunnelOptions()
        knocks.makeWay(enrollment)
        try {
            platform.tunnelUp(keys, enrollment, options)
            return options
        } catch (e: VpnFailure) {
            val latest = tunnelOptions()
            if (e.code != ErrorCode.TUNNEL || latest == options) throw e
            platform.tunnelUp(keys, enrollment, latest)
            return latest
        }
    }

    private suspend fun tunnelUp(keys: KeyPair, enrollment: Enrollment) {
        val options = try {
            start(keys, enrollment)
        } catch (e: VpnFailure) {
            // Parameters the tunnel library refuses are of no use to anybody: forget them.
            if (e.code == ErrorCode.BAD_RESPONSE) enrollments.remove(enrollment.serverUrl)
            throw e
        }
        traffic.tunnelRestarted()
        val now = platform.uptimeMs()
        tunnelIsUp = true
        tunnelUpAtUptime = now
        triedAtUptime = now
        tried = true
        upEnrollment = enrollment
        dispatch(Event.TunnelUp(true))
        upOptions = options
        // A tunnel that comes up on the heels of another one is a restart, whatever the reason
        // for it was (repair, new parameters, another server).
        restartedAtUptime = now.takeIf { tunnelDownAtUptime.let { downAt -> downAt != null && now - downAt <= RESTART_GLITCH_WINDOW_MS } }
        // How many sites fit may depend on whether the server carries IPv6.
        scope.launch { showDirect() }
    }

    // ---- Settings of the tunnel ---------------------------------------------------------------

    private suspend fun tunnelOptions(): TunnelOptions = TunnelOptions(adblock = platform.adblock, direct = platform.directPlan())

    private suspend fun showDirect() = dispatch(Event.DirectChanged(platform.directPlan().info(ipv6 = upEnrollment?.address6 != null)))

    private fun settle(quietMs: Long, signal: Signal = Signal.SETTINGS) {
        settling?.cancel()
        settling = scope.launch {
            delay(quietMs)
            signals.trySend(signal)
        }
    }

    private enum class Signal {
        REVOKED,
        NETWORK,
        POKE,

        /** The user has changed a setting. */
        SETTINGS,

        /** What goes past the tunnel has changed without the user asking for it. */
        DIRECT,
    }

    companion object {
        const val SECRET_IDENTITY = "identity"

        /** No client keeps track of more servers than this, however many are advertised. */
        const val MAX_SERVERS = 16

        private const val HTTPS = "https://"

        /** Right after the tunnel came up: the user is waiting for exactly this. */
        private const val FIRST_POLL_MS = 50L
        private const val FIRST_POLL_WINDOW_MS = 5_000L
        private const val FAST_POLL_MS = 250L
        private const val FAST_POLL_WINDOW_MS = 20_000L
        private const val VISIBLE_POLL_MS = 2_000L
        private const val BACKGROUND_POLL_MS = 10_000L

        /** What the last server that worked is ahead of the others when a tunnel is wanted: more than a usual round trip. */
        private const val HEAD_START_MS = 300L

        /** At most so many others are knocked at. */
        private const val MAX_RIVALS = 3

        /** By then a knock has been repeated twice. The round trips come on top. */
        private const val KNOCK_TRY_MS = 2_700L
        private const val KNOCK_POLL_MS = 100L

        /** Android leaves an app alone for some seconds after the last tunnel has gone. */
        private const val UNCOVERED_MS = 5_000L

        /** So many tunnels in a row stay without a handshake after an answered knock until that is taken for a rule. */
        private const val MAX_BROKEN_PROMISES = 2

        /** How often a tunnel is started without the answer to a knock, after the first time; see [mayGoBlind]. */
        private const val BLIND_EVERY_MS = 10 * 60_000L

        /** The same for a server that is silent in every way, when somebody asks or the network is new and when not. */
        private const val BLIND_RARELY_MS = 30 * 60_000L
        private const val BLIND_UNASKED_MS = 3 * 60 * 60_000L

        /** How long no knock has been answered by then. */
        private const val KNOCKS_SILENT_MS = 60_000L

        /** See [Scout.outwaited]. The engine in the tunnel repeats a lost first message after five seconds. */
        private const val HURRY_MS = 1_500L
        private const val SECOND_TRY_MS = 5_500L

        /**
         * What the answer to the second message may take beyond that when the server has just answered a
         * knock. The engine in the tunnel sends it after 5 to 5.33 seconds, and to take the tunnel down
         * while the answer is on its way costs more than to wait for it.
         */
        private const val LATE_ANSWER_MS = 1_000L
        private const val BLIND_MS = 4_000L

        /** A server that is nearer by less than this is not worth asking for new parameters. */
        private const val WORTH_A_MOVE_MS = 60L

        /** How long the servers are not asked again before a start; see [VpnPlatform.askServersAt]. */
        private const val ASK_EVERY_MS = 24 * 60 * 60_000L
        private const val ASK_AGAIN_MS = 60 * 60_000L

        private const val PROBE_TIMEOUT_MS = 4_000L

        /** The same for the second question of a first launch; see [probePatiently]. */
        private const val PATIENT_TIMEOUT_MS = 10_000L
        private const val MAX_PROBE_ROUNDS = 3
        private const val INSTANT_FAILURE_MS = 1_000L
        private const val PROBE_RETRY_DELAY_MS = 700L

        private const val PING_ATTEMPTS = 3

        /** Enough for one lost packet, which the system sends again after a second. */
        private const val PING_TIMEOUT_MS = 3_000

        /** The least a server gets after the first one has answered. */
        private const val LATE_MS = 400L
        private const val LATE_STRANGER_MS = 1_500L

        /** How much longer a probe may take because the round trip is not measured yet. */
        private const val PING_GRACE_MS = 300L
        private const val LIVE_PING_EVERY_MS = 2_000L
        private const val LIVE_PING_PAUSE_MS = 200L

        /** The sites are asked at most this often, however often the servers are. */
        private const val SITE_CHECK_EVERY_MS = 60_000L

        /** How long a tunnel gets for its first handshake before the user reads why there is none. */
        private const val PATIENCE_MS = 4_000L

        /** The same where the attempt ends with that: the engine in the tunnel repeats a lost first message after five seconds. */
        private const val ONE_LOSS_MS = 7_000L

        /** How long a change of what goes past the tunnel waits for the next one, because each costs a restart. */
        private const val CHOOSING_MS = 1_500L

        /** How long a tunnel that was restarted without the user's doing may take before it is said. */
        private const val UNTOLD_MS = 1_500L

        /** How long the results of a probe are good enough to choose the next server by. */
        private const val PROBE_REUSE_MS = 5_000L

        /** How long a server that did not answer a probe is not asked for new parameters. */
        private const val PROBE_VALID_MS = 30_000L

        /** Shorter than an ordinary probe: the user is without a connection while it runs. */
        private const val DIAGNOSIS_TIMEOUT_MS = 3_000L

        /** What one packet sent again after a second costs, with something to spare; the round trips come on top. */
        private const val DIAGNOSIS_LEAST_MS = 1_500L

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

        /**
         * After this long without any answer to its data a tunnel is in doubt, on top of the ten
         * seconds of silence before that. No more than a question follows from it; see [weigh].
         */
        private const val DOUBT_MS = 10_000L

        /** While [holding] a silent tunnel is repaired without a question, and that much later. */
        private const val HELD_PATIENCE_MS = 10_000L

        /** Three attempts of the system to connect: on 2G each of them may take two seconds, or be lost. */
        private const val OUTSIDE_TIMEOUT_MS = 8_000

        /** The engine in the tunnel tries a new handshake 15 s after data that went unanswered; before that nothing is broken yet. */
        private const val SILENCE_LEAST_MS = 20_000L

        /** How long a tunnel is kept when nobody at all answers, and for how long of that it is called connected. */
        private const val SILENT_KEEP_MS = 60_000L
        private const val SILENT_NOTICE_MS = 45_000L

        /** Without any network the page is told after a moment. */
        private const val WEAK_AFTER_MS = 3_000L

        /**
         * Without any network the state stays "connected" for this long. On the way from Wi-Fi to the
         * mobile network, in a lift or between two stations it takes up to half a minute until there
         * is one again, and the tunnel is back with it.
         */
        private const val OFFLINE_NOTICE_MS = 30_000L

        /** Without any network the tunnel is kept for this long; see [abandonOffline]. */
        private const val OFFLINE_KEEP_MS = 2 * 60_000L

        /** While no server answers at all, only every this many rounds goes beyond the current one. */
        private const val SWEEP_EVERY = 3

        /** The longest time between two attempts that interrupt the other apps while the client waits in the background. */
        private const val UNSEEN_PAUSE_MAX_MS = 10 * 60_000L

        /** The same while the user is looking and the servers answer everything but the tunnel. */
        private const val SEEN_PAUSE_MAX_MS = 2 * 60_000L

        /** The same in the background, where a connection has worked before. */
        private const val BREAK_MAX_MS = 4 * 60_000L

        /** The longest [pause], and how often its end is looked for. */
        private const val MAX_PAUSE_MS = 60 * 60_000L
        private const val PAUSE_CHECK_MS = 15_000L

        /** How often a wait without a tunnel looks whether a silent server can be reached again. */
        private const val LOOK_VISIBLE_MS = 5_000L
        private const val LOOK_UNSEEN_MS = 30_000L

        /** Type, receiver, counter and tag of an empty transport message; S4 comes on top. */
        private const val KEEPALIVE_BYTES = 32
        private const val RETRY_MIN_INTERVAL_MS = 5_000L
        private const val RETRY_MAX_INTERVAL_MS = 60_000L
        private const val FRESH_ENROLLMENT_MS = 5 * 60_000L
        private const val RESTART_GLITCH_WINDOW_MS = 5_000L
    }
}
