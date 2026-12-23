package app.strekoza.vpn.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.withContext
import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyPair
import org.junit.Assert.assertEquals

/**
 * A scriptable device plus a fleet of servers for the engine tests, all in virtual time.
 *
 * [ops] records what the engine did to the tunnel and which enroll calls it made, in order;
 * [log] is the same with server names and probes ("probe a", "enroll a", "up a", "down").
 * The world-wide switches ([serverAlive], [enrollFailure], ...) apply to every server; the
 * per-server ones ([server]) refine them.
 *
 * The tunnel behaves like amneziawg-go. It completes a handshake when it comes up, when it sends
 * something and the last one is two minutes old, and 15 s after data went unanswered. Handshake
 * responses count as received bytes. A live server confirms all data, a dead or unreachable one
 * never sends anything, and nobody answers the bare keepalives of an idle tunnel.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal class FakeWorld(private val scheduler: TestCoroutineScheduler) : VpnPlatform, Enroller, ServerProber, SiteProber {
    /** One server of the fleet. */
    class FakeServer(val url: String) {
        val keys: KeyPair = if (url == Fixtures.SERVER_URL) Fixtures.serverKeys else KeyPair()
        var name: String? = "Стрекоза"
        var location: String? = "Амстердам"

        /** Completes handshakes on its UDP port. */
        var alive = true

        /** Answers on its HTTPS API at all; false makes requests hang until the client gives up. */
        var apiUp = true

        /** How long a request takes and, for simplicity, what a ping reports. */
        var latencyMs = 20L

        /** Real costs instead of [latencyMs]: a ping or a handshake is one round trip, a request over a new connection two. */
        var rttMs: Long? = null

        /** The results of the next pings, where they are not all [latencyMs]. */
        val nextPings = ArrayDeque<Ping>()
        var probeFailure: VpnFailure? = null
        var enrollFailure: VpnFailure? = null
        var advertised: List<String> = emptyList()
        var onEnrolled: () -> Unit = {}

        val label: String get() = url.substringAfter("://").substringBefore('.')
    }

    override var autoConnect = true
    override var userDisconnected = false
    override var consentPrompted = false
    override var customServer: ServerRef? = null
    override var learnedServers: List<String> = emptyList()
    override var serverLabels: Map<String, ServerLabel> = emptyMap()
    override var askServersAt: Long? = null
    override var pinnedServer: String? = null
    override var lastServer: String? = null
    override var adblock = false
    override var pausedUntil: Long? = null
    override var direct = DirectChoice()
    override var holdOnBreak = false
    override var knockTrust = 0

    /** "Always-on VPN" in the system settings; the system says so only while a tunnel is up. */
    var systemAlwaysOn = false
    override val alwaysOn: Boolean get() = systemAlwaysOn && tunnelIsUp
    override val features = listOf("adblock", "direct")
    override var online = true
    override var networkType: NetworkType? = NetworkType.WIFI
    override val deviceName = "Test Phone"

    val secrets = HashMap<String, String>()
    val ops = ArrayList<String>()
    val log = ArrayList<String>()

    /** [log] with the virtual time of each entry. */
    val timeline = ArrayList<Pair<Long, String>>()
    val requests = ArrayList<EnrollClient.Request>()
    val probes = ArrayList<String>()

    /** Things the engine must never do, noted here because the engine survives some of them. */
    val violations = ArrayList<String>()

    var consent = true

    /** How often the engine asked the system about the consent, which claims the VPN slot. */
    var consentChecks = 0

    /** False once another VPN app has taken over; [knowsSlot] is false on a system that cannot tell. */
    var ownsSlot = false
    var knowsSlot = true
    var tunnelIsUp = false
    var upServer: String? = null
    var upFailure: Exception? = null
    var rx = 0L
    var tx = 0L

    /** The device's applications exchange data all the time: this many bytes per second each way. */
    var appTraffic = 0L

    /** Whether the DNS server behind the tunnel answers; the VPN server itself reacts either way. */
    var dnsAnswers = true

    /** Data of an established session is dropped on the way although handshakes get through. */
    var dataBlocked = false

    /**
     * Only the way to the servers works no more. Whatever they send still arrives: the handshakes a
     * server starts every 5 s because it misses this device, and data ([downloading]) that hosts on
     * the internet repeat, in growing intervals, because nobody confirms it.
     */
    var uplinkBlocked = false
        set(value) {
            field = value
            blockedSince = uptimeMs()
            repeatedUntil = blockedSince
        }
    var downloading = false

    /** The path swallows everything after the first handshake, like a filter that drops a flow it dislikes. */
    var muteAfterHandshake = false

    /** The settings each tunnel was started with, the latest last. */
    val options = ArrayList<TunnelOptions>()
    val installedApps = HashSet<String>()

    /** The well-known sites that answer from here, and when each was asked. */
    var sitesUp = (SiteCheck.RUSSIAN + SiteCheck.FOREIGN).toSet()
    val siteRequests = ArrayList<Pair<Long, String>>()

    /** So many of the next requests to the sites are refused quickly, as while the system changes tunnels. */
    var siteRefusals = 0

    /** False when the servers cannot be pinged past the tunnel. */
    var canPingOutside = true

    /** Something on the way takes every TCP connection, but does not speak for the servers. */
    var pingsAnsweredByOthers = false
    val serverPings = ArrayList<String>()

    /** What the device or the network makes of knocks, where they do not share the fate of the tunnel's packets. */
    var knockFate: Knock? = null
    var knockFailure: Exception? = null

    /** When and where the engine knocked. */
    val knocks = ArrayList<Pair<Long, String>>()

    /** Round trip through the tunnel. */
    var tunnelPingMs = 34L

    /**
     * Whether the packets of these pings show in the byte counters, as they do on a phone. They keep
     * a visible tunnel busy, so a test of what happens in an idle one has to leave them out.
     */
    var pingsCount = true
    val livePings = ArrayList<Pair<Long, String>>()

    /** Milliseconds the device has spent in deep sleep: wall time that the uptime clock did not see. */
    var sleptMs = 0L

    /** When and where the engine poked, and everything it logged. */
    val pokes = ArrayList<Pair<Long, String>>()
    val logged = ArrayList<String>()

    /** While true the servers complete handshakes, the first one [handshakeDelayMs] after the tunnel comes up. */
    var serverAlive = true
    var handshakeDelayMs = USUAL_DELAY_MS

    /** The first message of every tunnel is lost, and the engine in it says it again after this long. So is the first of every knock. */
    var firstLostRetryMs: Long? = null

    /** What starting and stopping the VPN service costs on a phone. */
    var upCostMs = 0L
    var downCostMs = 0L
    var enrollDelayMs = 50L
    var enrollFailure: VpnFailure? = null
    var onEnrolled: () -> Unit = {}
    var failOnCancel = false

    private val servers = LinkedHashMap<String, FakeServer>()
    private var upAt = 0L
    var lastHandshake: Long? = null
        private set
    private var countedUntil = 0L
    private var keepaliveAt = 0L
    private var unansweredSince: Long? = null
    private var blockedSince = 0L
    private var repeatedUntil = 0L

    /** Arrivals still on their way: when, and how many bytes. */
    private val arriving = ArrayList<Pair<Long, Long>>()

    fun server(url: String): FakeServer = servers.getOrPut(url) { FakeServer(url) }

    override fun readSecret(name: String): String? = secrets[name]
    override fun writeSecret(name: String, value: String) { secrets[name] = value }
    override fun removeSecret(name: String) { secrets.remove(name) }
    override fun hasVpnConsent(): Boolean {
        consentChecks++
        ownsSlot = consent
        return consent
    }

    override fun ownsVpnSlot(): Boolean = knowsSlot && ownsSlot

    override fun uptimeMs(): Long = scheduler.currentTime
    override fun wallMs(): Long = WALL_EPOCH + scheduler.currentTime + sleptMs
    override fun errorText(code: ErrorCode) = VpnError(code.code, "текст: ${code.code}")
    override fun log(message: String, cause: Throwable?) {
        logged += message
    }

    /** "Block connections without VPN" in the system settings. */
    var lockdown = false
    var directList = DirectList.EMPTY
    var learned = LearnedAddresses.NONE

    /** Of [installedApps], but gone. The device notices when a tunnel is to be started with it. */
    var removedUnnoticed: String? = null

    /** Whether the plan has been made; at the start of a process it takes a moment. */
    var planMs = 0L

    override suspend fun directPlan(): DirectPlan {
        if (planMs > 0) delay(planMs).also { planMs = 0 }
        return DirectPlan.of(direct, directList, installedApps.toSet(), lockdown, sdk = 33, learned, SiteTrust(directList, { IpRanges.NONE }, { IpRanges.NONE }), today = 100)
    }

    override suspend fun tunnelUp(identity: KeyPair, enrollment: Enrollment, options: TunnelOptions) {
        ops += "up"
        if (upCostMs > 0) delay(upCostMs)
        note("up ${server(enrollment.serverUrl).label}")
        if (tunnelIsUp) violations += "tunnel for ${enrollment.serverUrl} brought up over a tunnel that was still up"
        upFailure?.let { throw it }
        removedUnnoticed?.takeIf { it in options.direct.apps }?.let {
            installedApps -= it
            throw VpnFailure(ErrorCode.TUNNEL, retryable = true)
        }
        if (!consent) throw ConsentRequiredException()
        TunnelConfig.build(identity, enrollment, options)
        this.options += options
        tunnelIsUp = true
        upServer = enrollment.serverUrl
        upAt = uptimeMs()
        lastHandshake = null
        unansweredSince = null
        rx = 0
        tx = 0
        countedUntil = upAt
        keepaliveAt = upAt + KEEPALIVE_EVERY_MS
        arriving.clear()
    }

    override suspend fun tunnelDown() {
        if (tunnelIsUp) {
            ops += "down"
            note("down")
        }
        val cost = if (tunnelIsUp) downCostMs else 0
        tunnelIsUp = false
        upServer = null
        // As on the phone, whoever is cancelled meanwhile still sees it through.
        if (cost > 0) withContext(NonCancellable) { delay(cost) }
    }

    override suspend fun tunnelStats(serverKey: Key): TunnelStats? {
        if (!tunnelIsUp) return null
        val now = uptimeMs()
        val firstDelayMs = server(upServer!!).rttMs?.plus(firstLostRetryMs ?: 0) ?: handshakeDelayMs
        var handshakeDue = lastHandshake == null && now - upAt >= firstDelayMs
        val bytes = if (online) appTraffic * (now - countedUntil) / 1_000 else 0
        countedUntil = now
        if (bytes > 0) {
            tx += bytes
            if (reachable && !dataBlocked && !uplinkBlocked) rx += bytes else if (unansweredSince == null) unansweredSince = now
        }
        while (keepaliveAt <= now) {
            keepaliveAt += KEEPALIVE_EVERY_MS
            if (online) tx += KEEPALIVE_BYTES
            handshakeDue = handshakeDue || lastHandshake.let { it == null || wallMs() - it >= REKEY_AFTER_MS }
        }
        if (unansweredSince.let { it != null && now - it >= UNANSWERED_LIMIT_MS }) handshakeDue = true
        if (handshakeDue && online) {
            tx += HANDSHAKE_BYTES
            if (reachable && !uplinkBlocked) {
                rx += HANDSHAKE_BYTES
                lastHandshake = wallMs()
                unansweredSince = null
            }
        }
        if (uplinkBlocked && reachable && lastHandshake != null) {
            // Its first attempt follows 15 s after the first data that was not confirmed.
            fun attempts(at: Long) = (at - blockedSince - UNANSWERED_LIMIT_MS).let { if (it < 0) 0 else it / 5_000 + 1 }
            rx += SERVER_HANDSHAKE_BYTES * (attempts(now) - attempts(repeatedUntil))
            if (downloading) REPEATED_AFTER_MS.forEach { if (blockedSince + it in repeatedUntil + 1..now) rx += 1_312 }
            repeatedUntil = now
        }
        val arrived = arriving.filter { it.first <= now }
        rx += arrived.sumOf { it.second }
        arriving.removeAll(arrived)
        return TunnelStats(rx, tx, lastHandshake)
    }

    /** Whether the active server and the path to it work right now. */
    private val reachable: Boolean get() = online && serverAlive && upServer.let { it != null && server(it).alive } && !(muteAfterHandshake && lastHandshake != null)

    override fun poke(address: String) {
        pokes += uptimeMs() to address
        if (!tunnelIsUp) violations += "poked $address outside of a tunnel"
        if (!tunnelIsUp || !online) return
        tx += POKE_BYTES
        if (!reachable || dataBlocked || uplinkBlocked) {
            if (unansweredSince == null) unansweredSince = uptimeMs()
            return
        }
        // Without a DNS answer the server still confirms the data, with a keepalive after 10 s.
        arriving += if (dnsAnswers) uptimeMs() + 40 to 120L else uptimeMs() + 10_000 to KEEPALIVE_BYTES
    }

    /** Three of these take a little less time than one request, as on a real network. */
    override suspend fun pingServer(url: String, timeoutMs: Int): Ping {
        val server = server(url)
        serverPings += url
        if (!canPingOutside) return Ping.Unmeasured
        if (!online) return Ping.Silent
        if (pingsAnsweredByOthers) return Ping.Answered(5)
        if (!server.apiUp) {
            delay(timeoutMs.toLong())
            return Ping.Silent
        }
        server.rttMs?.let {
            delay(it)
            return Ping.Answered(it)
        }
        delay(server.latencyMs / 4)
        return server.nextPings.removeFirstOrNull() ?: Ping.Answered(server.latencyMs)
    }

    /**
     * One handshake, as the engine in the tunnel would make it: a server that answers the one answers
     * the other. Only a question that is lost is repeated sooner here.
     */
    override suspend fun knock(identity: KeyPair, enrollment: Enrollment, timeoutMs: Long, patient: Boolean): Knock {
        val server = server(enrollment.serverUrl)
        knocks += uptimeMs() to server.label
        if (tunnelIsUp && upServer == server.url) violations += "knocked at ${server.url} with a tunnel to it"
        knockFailure?.let { throw it }
        knockFate?.let { fate ->
            delay(if (fate == Knock.Silent) timeoutMs else 0)
            return fate
        }
        val startedAt = uptimeMs()
        val roundTripMs = server.rttMs ?: if (handshakeDelayMs > USUAL_DELAY_MS) handshakeDelayMs else server.latencyMs
        for ((number, at) in (if (patient) KNOCKS_AT_MS else listOf(0L)).withIndex()) {
            delay(startedAt + at - uptimeMs())
            if (number == 0 && firstLostRetryMs != null) continue
            if (online && serverAlive && server.alive && !uplinkBlocked) {
                delay(roundTripMs)
                return Knock.Answered(roundTripMs)
            }
        }
        delay(startedAt + timeoutMs - uptimeMs())
        return Knock.Silent
    }

    override suspend fun pingThroughTunnel(address: String, timeoutMs: Int): Ping {
        livePings += uptimeMs() to address
        if (!tunnelIsUp) violations += "pinged $address outside of a tunnel"
        if (pingsCount && online) tx += TCP_BYTES
        if (!reachable || dataBlocked || uplinkBlocked) {
            if (pingsCount && online && unansweredSince == null) unansweredSince = uptimeMs()
            delay(timeoutMs.toLong())
            return Ping.Silent
        }
        if (!dnsAnswers) {
            // Without an answer to carry back the server still confirms the data after 10 s.
            if (pingsCount) arriving += uptimeMs() + 10_000 to KEEPALIVE_BYTES
            delay(timeoutMs.toLong())
            return Ping.Silent
        }
        delay(tunnelPingMs)
        // Whatever cuts the path also catches the answer that is on its way.
        if (!reachable || dataBlocked) {
            delay(timeoutMs - tunnelPingMs)
            return Ping.Silent
        }
        if (pingsCount) rx += TCP_BYTES
        return Ping.Answered(tunnelPingMs)
    }

    override suspend fun answers(url: String): Boolean {
        siteRequests += uptimeMs() to url
        if (!online) return false
        if (siteRefusals > 0) {
            siteRefusals--
            delay(SITE_REFUSAL_MS)
            return false
        }
        if (url !in sitesUp) awaitCancellation()
        delay(SITE_MS)
        return true
    }

    override suspend fun enroll(request: EnrollClient.Request): Enrollment {
        val server = server(request.server.url)
        ops += "enroll"
        note("enroll ${server.label}")
        requests += request
        if (tunnelIsUp) violations += "enrolled with ${server.url} through a tunnel"
        check(!tunnelIsUp) { "enrolled through a live tunnel" }
        try {
            // The real client gives up after a few attempts.
            if (!server.apiUp) {
                delay(ENROLL_GIVE_UP_MS)
                throw VpnFailure(ErrorCode.NETWORK, retryable = true)
            }
            delay(server.rttMs?.times(2) ?: enrollDelayMs)
        } catch (e: CancellationException) {
            // A blocking HTTP call aborted by cancellation reports its own I/O error.
            if (failOnCancel) throw VpnFailure(ErrorCode.NETWORK, retryable = true) else throw e
        }
        if (!online) throw VpnFailure(ErrorCode.NETWORK, retryable = true)
        (server.enrollFailure ?: enrollFailure)?.let { throw it }
        server.onEnrolled()
        onEnrolled()
        // The same mapping of a refused response as the real client applies.
        return try {
            EnrollResponse.parse(enrollBody(server), request.server.url, request.pinnedServerKeys, request.publicKey)
        } catch (e: InvalidEnrollmentException) {
            throw when (e.reason) {
                InvalidEnrollmentException.Reason.KEY_MISMATCH -> VpnFailure(ErrorCode.SERVER_KEY_MISMATCH, retryable = false, cause = e)
                InvalidEnrollmentException.Reason.UPDATE_REQUIRED -> VpnFailure(ErrorCode.UPDATE_REQUIRED, retryable = false, cause = e)
                InvalidEnrollmentException.Reason.MALFORMED -> VpnFailure(ErrorCode.BAD_RESPONSE, retryable = true, cause = e)
            }
        }
    }

    fun enrollBody(server: FakeServer): String = Fixtures.response(server = {
        put("publicKey", server.keys.publicKey.toBase64())
        put("endpoint", "${server.url.substringAfter("://")}:51820")
        if (server.name != null) put("name", server.name) else remove("name")
        if (server.location != null) put("location", server.location) else remove("location")
    })

    override suspend fun probe(serverUrl: String): ServerDescription {
        val server = server(serverUrl)
        probes += serverUrl
        note("probe ${server.label}")
        if (tunnelIsUp) violations += "probed $serverUrl through a tunnel"
        if (!online) throw VpnFailure(ErrorCode.NETWORK, retryable = true)
        if (!server.apiUp) awaitCancellation()
        delay(server.rttMs?.times(2) ?: server.latencyMs)
        server.probeFailure?.let { throw it }
        return ServerDescription(server.name, server.location, server.advertised)
    }

    /** The process died: the tunnel is gone, persistent storage stays. */
    fun processRestarted() {
        tunnelIsUp = false
        upServer = null
        clearHistory()
    }

    private fun note(entry: String) {
        log += entry
        timeline += uptimeMs() to entry
    }

    fun clearHistory() {
        ops.clear()
        log.clear()
        timeline.clear()
        requests.clear()
        probes.clear()
        pokes.clear()
        logged.clear()
        siteRequests.clear()
        serverPings.clear()
        livePings.clear()
        knocks.clear()
    }

    fun assertNoViolations() = assertEquals(emptyList<String>(), violations)

    companion object {
        const val WALL_EPOCH = 1_800_000_000_000L

        /** 32 bytes of message plus S4 of [Fixtures.awg]; the engine's persistent keepalive. */
        const val KEEPALIVE_BYTES = 44L
        const val KEEPALIVE_EVERY_MS = 25_000L
        const val POKE_BYTES = 92L
        const val TCP_BYTES = 108L
        const val USUAL_DELAY_MS = 300L

        /** When a knock is repeated; see [UdpKnock]. */
        val KNOCKS_AT_MS = listOf(0L, 1_000L, 2_500L, 5_000L, 9_000L)
        const val SITE_MS = 40L
        const val SITE_REFUSAL_MS = 900L
        const val ENROLL_GIVE_UP_MS = 26_000L
        const val HANDSHAKE_BYTES = 180L
        const val SERVER_HANDSHAKE_BYTES = 148L

        /** Three connections, each repeating its unconfirmed data after 0.2 s and then doubling. */
        val REPEATED_AFTER_MS = listOf(200L, 230L, 290L).flatMap { first -> (1..9).map { first * ((1L shl it) - 1) } }
        const val REKEY_AFTER_MS = 120_000L
        const val UNANSWERED_LIMIT_MS = 15_000L
    }
}
