package app.strekoza.vpn.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestCoroutineScheduler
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
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal class FakeWorld(private val scheduler: TestCoroutineScheduler) : VpnPlatform, Enroller, ServerProber {
    /** One server of the fleet. */
    class FakeServer(val url: String) {
        val keys: KeyPair = if (url == Fixtures.SERVER_URL) Fixtures.serverKeys else KeyPair()
        var name: String? = "Стрекоза"
        var location: String? = "Амстердам"

        /** Completes handshakes on its UDP port. */
        var alive = true

        /** Answers on its HTTPS API at all; false makes requests hang until they time out. */
        var apiUp = true
        var latencyMs = 20L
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
    override var pinnedServer: String? = null
    override var lastServer: String? = null
    override var online = true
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
    var tunnelIsUp = false
    var upServer: String? = null
    var upFailure: Exception? = null
    var rx = 0L
    var tx = 0L

    /** While true a server completes a handshake [handshakeDelayMs] after the tunnel comes up and keeps it fresh. */
    var serverAlive = true
    var handshakeDelayMs = 300L
    var enrollDelayMs = 50L
    var enrollFailure: VpnFailure? = null
    var onEnrolled: () -> Unit = {}
    var failOnCancel = false

    private val servers = LinkedHashMap<String, FakeServer>()
    private var upAt = 0L
    private var lastHandshake: Long? = null

    fun server(url: String): FakeServer = servers.getOrPut(url) { FakeServer(url) }

    override fun readSecret(name: String): String? = secrets[name]
    override fun writeSecret(name: String, value: String) { secrets[name] = value }
    override fun removeSecret(name: String) { secrets.remove(name) }
    override fun hasVpnConsent(): Boolean = consent
    override fun uptimeMs(): Long = scheduler.currentTime
    override fun wallMs(): Long = WALL_EPOCH + scheduler.currentTime
    override fun errorText(code: ErrorCode) = VpnError(code.code, "текст: ${code.code}")
    override fun log(message: String, cause: Throwable?) = Unit

    override suspend fun tunnelUp(identity: KeyPair, enrollment: Enrollment) {
        ops += "up"
        note("up ${server(enrollment.serverUrl).label}")
        if (tunnelIsUp) violations += "tunnel for ${enrollment.serverUrl} brought up over a tunnel that was still up"
        upFailure?.let { throw it }
        if (!consent) throw ConsentRequiredException()
        TunnelConfig.build(identity, enrollment)
        tunnelIsUp = true
        upServer = enrollment.serverUrl
        upAt = uptimeMs()
        lastHandshake = null
        rx = 0
        tx = 0
    }

    override suspend fun tunnelDown() {
        if (tunnelIsUp) {
            ops += "down"
            note("down")
        }
        tunnelIsUp = false
        upServer = null
    }

    override suspend fun tunnelStats(serverKey: Key): TunnelStats? {
        if (!tunnelIsUp) return null
        val alive = serverAlive && server(upServer!!).alive
        if (alive && online && uptimeMs() - upAt >= handshakeDelayMs) lastHandshake = wallMs()
        return TunnelStats(rx, tx, lastHandshake)
    }

    override suspend fun enroll(request: EnrollClient.Request): Enrollment {
        val server = server(request.server.url)
        ops += "enroll"
        note("enroll ${server.label}")
        requests += request
        if (tunnelIsUp) violations += "enrolled with ${server.url} through a tunnel"
        check(!tunnelIsUp) { "enrolled through a live tunnel" }
        try {
            if (!server.apiUp) awaitCancellation()
            delay(enrollDelayMs)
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
        delay(server.latencyMs)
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
    }

    fun assertNoViolations() = assertEquals(emptyList<String>(), violations)

    companion object {
        const val WALL_EPOCH = 1_800_000_000_000L
    }
}
