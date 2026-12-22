package app.strekoza.vpn.core

import com.wireguard.crypto.Key
import com.wireguard.crypto.KeyPair
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Drives the whole connection lifecycle against a fake operating system in virtual time:
 * no Android, no network, no sleeping.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineTest {

    /** A scriptable device + server. [ops] records what the engine did, in order. */
    private class FakeWorld(private val scheduler: TestCoroutineScheduler) : VpnPlatform, Enroller {
        override var autoConnect = true
        override var userDisconnected = false
        override var consentPrompted = false
        override var customServer: ServerRef? = null
        override var online = true
        override val deviceName = "Test Phone"

        val secrets = HashMap<String, String>()
        val ops = ArrayList<String>()
        val requests = ArrayList<EnrollClient.Request>()

        var consent = true
        var tunnelIsUp = false
        var upFailure: Exception? = null
        var rx = 0L
        var tx = 0L

        /** While true the "server" completes a handshake [handshakeDelayMs] after the tunnel comes up and keeps it fresh. */
        var serverAlive = true
        var handshakeDelayMs = 300L
        var enrollDelayMs = 50L
        var enrollFailure: VpnFailure? = null
        var onEnrolled: () -> Unit = {}
        var failOnCancel = false

        private var upAt = 0L
        private var lastHandshake: Long? = null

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
            upFailure?.let { throw it }
            if (!consent) throw ConsentRequiredException()
            TunnelConfig.build(identity, enrollment)
            tunnelIsUp = true
            upAt = uptimeMs()
            lastHandshake = null
            rx = 0
            tx = 0
        }

        override suspend fun tunnelDown() {
            if (tunnelIsUp) ops += "down"
            tunnelIsUp = false
        }

        override suspend fun tunnelStats(serverKey: Key): TunnelStats? {
            if (!tunnelIsUp) return null
            if (serverAlive && online && uptimeMs() - upAt >= handshakeDelayMs) lastHandshake = wallMs()
            return TunnelStats(rx, tx, lastHandshake)
        }

        override suspend fun enroll(request: EnrollClient.Request): Enrollment {
            ops += "enroll"
            requests += request
            check(!tunnelIsUp) { "enrolled through a live tunnel" }
            try {
                delay(enrollDelayMs)
            } catch (e: CancellationException) {
                // A blocking HTTP call aborted by cancellation reports its own I/O error.
                if (failOnCancel) throw VpnFailure(ErrorCode.NETWORK, retryable = true) else throw e
            }
            enrollFailure?.let { throw it }
            onEnrolled()
            return EnrollResponse.parse(Fixtures.response(), request.server.url, request.pinnedServerKey, request.publicKey)
        }

        /** The process died: the tunnel is gone, persistent storage stays. */
        fun processRestarted() {
            tunnelIsUp = false
            ops.clear()
            requests.clear()
        }
    }

    private val baked = ServerRef(Fixtures.SERVER_URL, "invite-key")

    private fun TestScope.world() = FakeWorld(testScheduler)

    private fun TestScope.engine(world: FakeWorld, server: ServerRef? = baked, pin: String? = null) =
        VpnEngine(backgroundScope, world, world, server, pin).also { runCurrent() }

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private val VpnEngine.status get() = state.value.status

    private fun TestScope.connectedEngine(world: FakeWorld): VpnEngine {
        val engine = engine(world)
        engine.autoStart()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        return engine
    }

    // ---- First launch, consent, automatic connection ------------------------------------------

    @Test
    fun firstLaunchAsksForConsentOnceThenConnectsByItself() = runTest {
        val world = world().apply { consent = false }
        val engine = engine(world)
        assertEquals(Status.DISCONNECTED, engine.status)

        engine.setUiVisible(true)
        settle(100)
        assertEquals(Status.PERMISSION, engine.status)
        assertTrue("the UI is told to open the consent dialog", engine.takeConsentRequest())
        assertFalse("only once", engine.takeConsentRequest())
        assertEquals("nothing is sent anywhere before the user consents", emptyList<String>(), world.ops)

        engine.onConsentDialogShown()
        world.consent = true
        engine.onConsentResult(granted = true)
        settle()

        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("enroll", "up"), world.ops)
        val state = engine.state.value
        assertNotNull(state.connectedSince)
        assertNull(state.error)
        assertEquals("10.66.0.7", state.assignedIp)
        assertEquals(ServerInfo(Fixtures.SERVER_URL, "Стрекоза", "Амстердам", "vpn.example.com:51820"), state.server)

        val request = world.requests.single()
        assertEquals(baked, request.server)
        assertEquals("Test Phone", request.deviceName)
        val identity = KeyPair(Key.fromBase64(world.secrets.getValue(VpnEngine.SECRET_IDENTITY)))
        assertEquals("only the public half of the device key is sent", identity.publicKey.toBase64(), request.publicKey)
        assertTrue(world.secrets.containsKey(VpnEngine.SECRET_ENROLLMENT))
    }

    @Test
    fun deniedConsentIsNotRequestedAgainUntilTheUserConnects() = runTest {
        val world = world().apply { consent = false }
        val engine = engine(world)
        engine.autoStart()
        settle(100)
        assertTrue(engine.takeConsentRequest())
        engine.onConsentDialogShown()
        engine.onConsentResult(granted = false)
        settle(100)
        assertEquals(Status.PERMISSION, engine.status)

        // Coming back to the app does not nag.
        engine.setUiVisible(true)
        settle(100)
        assertEquals(Status.PERMISSION, engine.status)
        assertFalse(engine.takeConsentRequest())

        // Pressing connect does ask.
        engine.connect()
        settle(100)
        assertEquals(Status.PERMISSION, engine.status)
        assertTrue(engine.takeConsentRequest())
    }

    @Test
    fun laterLaunchesReconnectWithoutEnrollingAgain() = runTest {
        val world = world()
        connectedEngine(world)
        world.processRestarted()

        val engine = engine(world)
        // The known server is shown before anything connects.
        assertEquals("Амстердам", engine.state.value.server.location)
        engine.autoStart()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("up"), world.ops)
    }

    @Test
    fun autoConnectOffMeansNoAutomaticConnection() = runTest {
        val world = world().apply { autoConnect = false }
        val engine = engine(world)
        assertFalse(engine.state.value.autoConnect)
        engine.setUiVisible(true)
        settle()
        assertEquals(Status.DISCONNECTED, engine.status)
        assertFalse(engine.wantsAutoConnect())

        engine.setAutoConnect(true)
        settle(10)
        assertTrue(world.autoConnect)
        assertTrue(engine.state.value.autoConnect)
        assertTrue(engine.wantsAutoConnect())
    }

    @Test
    fun alwaysOnVpnConnectsEvenWhenInAppAutoConnectIsOff() = runTest {
        val world = world().apply { autoConnect = false; userDisconnected = true }
        val engine = engine(world)
        engine.autoStart()
        settle()
        assertEquals(Status.DISCONNECTED, engine.status)

        engine.onAlwaysOnTriggered()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun developerBuildStartsInSetupAndAcceptsAnInvite() = runTest {
        val world = world()
        val engine = engine(world, server = null)
        assertEquals(Status.SETUP, engine.status)
        engine.autoStart()
        settle()
        assertEquals(Status.SETUP, engine.status)

        engine.setServer("not a server!", "")
        settle(10)
        assertEquals(Status.SETUP, engine.status)
        assertEquals("invalid_server", engine.state.value.error?.code)

        engine.setServer("vpn.example.com/#k=abc", "")
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(ServerRef("https://vpn.example.com", "abc"), world.customServer)
        assertEquals("abc", world.requests.single().server.enrollKey)
        assertNull(engine.state.value.error)
    }

    @Test
    fun explicitEnrollKeyArgumentWinsAndIsValidated() = runTest {
        val world = world()
        val engine = engine(world, server = null)
        engine.setServer("https://vpn.example.com/#k=fromlink", "bad key")
        settle(10)
        assertEquals("invalid_server", engine.state.value.error?.code)
        assertNull(world.customServer)

        engine.setServer("https://vpn.example.com/#k=fromlink", "explicit")
        settle()
        assertEquals("explicit", world.customServer?.enrollKey)
    }

    @Test
    fun switchingServersDropsTheOldTunnelAndEnrollment() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        world.ops.clear()

        engine.useServer(ServerRef("https://other.example.com", null))
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("down", "enroll", "up"), world.ops)
        assertEquals("https://other.example.com", world.requests.last().server.url)
        assertEquals("https://other.example.com", engine.state.value.server.url)
        assertFalse(world.userDisconnected)
    }

    // ---- Disconnecting --------------------------------------------------------------------------

    @Test
    fun manualDisconnectSticksUntilTheUserConnects() = runTest {
        val world = world()
        val engine = connectedEngine(world)

        engine.disconnect()
        settle(100)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertFalse(world.tunnelIsUp)
        assertTrue(world.userDisconnected)
        assertNull(engine.state.value.connectedSince)

        // App reopened, device rebooted, network changed: still disconnected.
        engine.setUiVisible(true)
        engine.onNetworkChanged()
        settle(120_000)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertFalse(engine.wantsAutoConnect())

        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertFalse(world.userDisconnected)
    }

    @Test
    fun revocationBySystemIsTreatedAsADisconnect() = runTest {
        val world = world()
        val engine = connectedEngine(world)

        world.tunnelIsUp = false
        engine.onTunnelRevoked()
        settle(100)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertTrue("does not fight another VPN app after a reboot", world.userDisconnected)
        settle(300_000)
        assertEquals(Status.DISCONNECTED, engine.status)
    }

    @Test
    fun cancellingAnAttemptNeverFlashesAnError() = runTest {
        val world = world().apply { enrollDelayMs = 5_000; failOnCancel = true }
        val engine = engine(world)
        val seen = ArrayList<Status>()
        backgroundScope.launch { engine.state.collect { seen += it.status } }

        engine.autoStart()
        settle(1_000)
        assertEquals(Status.CONNECTING, engine.status)
        engine.disconnect()
        settle(100)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertFalse(seen.toString(), Status.ERROR in seen)
        assertNull(engine.state.value.error)
    }

    // ---- Failures and retries -------------------------------------------------------------------

    @Test
    fun deadServerAfterFreshEnrollmentFailsThenRetriesWithGrowingBackoff() = runTest {
        val world = world().apply { serverAlive = false }
        val engine = engine(world)
        engine.autoStart()
        settle(14_000)
        assertEquals(Status.CONNECTING, engine.status)
        settle(2_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("no_handshake", engine.state.value.error?.code)
        assertEquals(listOf("enroll", "up", "down"), world.ops)
        assertFalse("no traffic is blackholed while waiting to retry", world.tunnelIsUp)

        // First retry after 2 s. The server confirmed the enrollment seconds ago, so it is reused.
        settle(2_100)
        assertEquals(Status.CONNECTING, engine.status)
        assertEquals(listOf("enroll", "up", "down", "up"), world.ops)
        settle(16_000)
        assertEquals(Status.ERROR, engine.status)

        // Second retry only after 4 s.
        settle(2_500)
        assertEquals(Status.ERROR, engine.status)
        world.serverAlive = true
        settle(2_000)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun storedEnrollmentTheServerForgotIsRenewedWithTheTunnelDown() = runTest {
        val world = world()
        connectedEngine(world)
        world.processRestarted()
        // The server lost its peer list: it only answers after a new enrollment.
        world.serverAlive = false
        world.onEnrolled = { world.serverAlive = true }

        val engine = engine(world)
        engine.autoStart()
        settle(14_000)
        assertEquals(Status.CONNECTING, engine.status)
        assertEquals(listOf("up"), world.ops)
        settle(3_000)
        // FakeWorld.enroll() itself asserts the tunnel was down when the request went out.
        assertEquals(listOf("up", "down", "enroll", "up"), world.ops)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun finalEnrollErrorsAreNotRetried() = runTest {
        val world = world().apply { enrollFailure = VpnFailure(ErrorCode.ENROLL_KEY_INVALID, retryable = false) }
        val engine = engine(world)
        engine.autoStart()
        settle(600_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("enroll_key_invalid", engine.state.value.error?.code)
        assertEquals("текст: enroll_key_invalid", engine.state.value.error?.message)
        assertEquals(1, world.requests.size)

        // The user can still try again by hand.
        engine.connect()
        settle()
        assertEquals(2, world.requests.size)
    }

    @Test
    fun transientErrorsBackOffUpToOneMinute() = runTest {
        val world = world().apply { enrollFailure = VpnFailure(ErrorCode.SERVER_ERROR, retryable = true); enrollDelayMs = 0 }
        val engine = engine(world)
        engine.autoStart()
        runCurrent()
        // Attempts at 0, +2, +4, +8, +16, +32, then every 60 s.
        val expectedAt = listOf(0L, 2_000, 6_000, 14_000, 30_000, 62_000, 122_000, 182_000)
        for ((index, at) in expectedAt.withIndex()) {
            advanceTimeBy(at - testScheduler.currentTime)
            runCurrent()
            assertEquals("attempts at ${at} ms", index + 1, world.requests.size)
            advanceTimeBy(1_000)
            assertEquals("no extra attempt right after ${at} ms", index + 1, world.requests.size)
        }
        assertEquals(Status.ERROR, engine.status)
    }

    @Test
    fun networkErrorIsRetriedAsSoonAsANetworkAppears() = runTest {
        val world = world().apply { online = false; enrollFailure = VpnFailure(ErrorCode.NETWORK, retryable = true) }
        val engine = engine(world)
        engine.autoStart()
        settle(30_500)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("network", engine.state.value.error?.code)
        val attempts = world.requests.size

        world.enrollFailure = null
        world.online = true
        engine.onNetworkChanged()
        settle(1_000)
        assertEquals(attempts + 1, world.requests.size)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun rateLimitIsHonouredEvenWhenTheNetworkChanges() = runTest {
        val world = world().apply { enrollFailure = VpnFailure(ErrorCode.RATE_LIMITED, retryable = true, retryAfterMs = 30_000) }
        val engine = engine(world)
        engine.autoStart()
        settle(100)
        assertEquals("rate_limited", engine.state.value.error?.code)

        engine.onNetworkChanged()
        settle(25_000)
        assertEquals(1, world.requests.size)
        world.enrollFailure = null
        settle(6_000)
        assertEquals(2, world.requests.size)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun retryNowWhenTheUserPressesConnectDuringBackoff() = runTest {
        val world = world().apply { enrollFailure = VpnFailure(ErrorCode.POOL_EXHAUSTED, retryable = true, retryAfterMs = 60_000) }
        val engine = engine(world)
        engine.autoStart()
        settle(100)
        assertEquals(Status.ERROR, engine.status)

        world.enrollFailure = null
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun tunnelStartFailureIsReportedAndBackgroundStartWaitsForTheUi() = runTest {
        val world = world().apply { upFailure = VpnFailure(ErrorCode.BACKGROUND_START, retryable = false) }
        val engine = engine(world)
        engine.autoStart()
        settle(120_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("background_start", engine.state.value.error?.code)
        assertEquals(listOf("enroll", "up"), world.ops)

        // Opening the app resumes the connection.
        world.upFailure = null
        engine.setUiVisible(true)
        settle()
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun unexpectedExceptionsEndTheSessionWithAnErrorInsteadOfCrashing() = runTest {
        val world = world().apply { upFailure = IllegalArgumentException("boom") }
        val engine = engine(world)
        engine.autoStart()
        settle()
        assertEquals(Status.ERROR, engine.status)
        assertEquals("tunnel", engine.state.value.error?.code)
    }

    @Test
    fun consentWithdrawnBetweenChecksLeadsBackToPermission() = runTest {
        val world = world().apply { upFailure = ConsentRequiredException() }
        val engine = engine(world)
        engine.connect()
        settle()
        assertEquals(Status.PERMISSION, engine.status)
        assertTrue(engine.takeConsentRequest())
    }

    // ---- Watching a live tunnel -----------------------------------------------------------------

    @Test
    fun deadTunnelIsRestartedThenReenrolledAndStaysUpBetweenAttempts() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        val firstConnectedSince = engine.state.value.connectedSince
        world.ops.clear()

        // The server goes silent. Handshakes age past 180 s, plus the grace period.
        world.serverAlive = false
        settle(170_000)
        assertEquals(Status.CONNECTED, engine.status)
        settle(50_000)
        assertEquals(Status.CONNECTING, engine.status)
        assertNull(engine.state.value.connectedSince)
        assertEquals("first aid is a plain restart", listOf("down", "up"), world.ops)

        // Still dead: enroll again. The server is unreachable, so the old parameters are kept
        // and the tunnel goes back up - traffic must not leak around a VPN that was connected.
        world.enrollFailure = VpnFailure(ErrorCode.NETWORK, retryable = true)
        settle(20_000)
        assertEquals(listOf("down", "up", "down", "enroll", "up"), world.ops)
        assertEquals(Status.CONNECTING, engine.status)
        assertTrue(world.tunnelIsUp)

        // Attempts keep coming, spaced out, never faster than the cap allows.
        val before = world.requests.size
        settle(300_000)
        val attempts = world.requests.size - before
        assertTrue("attempts in 5 minutes: $attempts", attempts in 4..7)
        assertEquals(Status.CONNECTING, engine.status)

        // The server returns: connected again without any user action.
        world.enrollFailure = null
        world.serverAlive = true
        settle(61_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertNotEquals(firstConnectedSince, engine.state.value.connectedSince)
    }

    @Test
    fun withoutAnyNetworkTheTunnelIsLeftAloneAndRecoversByItself() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        world.ops.clear()

        world.online = false
        engine.onNetworkChanged()
        settle(600_000)
        assertEquals(Status.CONNECTING, engine.status)
        assertEquals("no restarts and no enroll calls while offline", emptyList<String>(), world.ops)
        assertTrue(world.tunnelIsUp)

        world.online = true
        engine.onNetworkChanged()
        settle(16_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptyList<String>(), world.ops)
    }

    @Test
    fun silentTunnelIsRestartedAfterANetworkSwitch() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        engine.setUiVisible(true)
        world.ops.clear()

        // New network, and nothing arrives through the tunnel any more.
        world.serverAlive = false
        engine.onNetworkChanged()
        settle(19_000)
        assertEquals("the new network gets 20 s to settle", emptyList<String>(), world.ops)
        settle(4_000)
        assertEquals(listOf("down", "up"), world.ops)
        world.serverAlive = true
        settle(3_000)
        assertEquals(listOf("down", "up"), world.ops)
        assertEquals("a quick restart does not interrupt the session", Status.CONNECTED, engine.status)
        assertNotNull(engine.state.value.connectedSince)
    }

    @Test
    fun healthyTunnelIsNotRestartedAfterANetworkSwitch() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        engine.setUiVisible(true)
        world.ops.clear()

        engine.onNetworkChanged()
        settle(5_000)
        world.rx += 4_096
        settle(60_000)
        assertEquals(emptyList<String>(), world.ops)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun revocationRightAfterOurOwnRestartIsRetriedOnce() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        world.serverAlive = false
        // Step to the moment right after the watchdog restarted the dead tunnel.
        var waited = 0
        while (world.ops.size < 4 && waited < 300_000) {
            settle(500)
            waited += 500
        }
        assertEquals(listOf("enroll", "up", "down", "up"), world.ops)

        // The restarted tunnel is torn down by the dying old service instance.
        world.serverAlive = true
        world.tunnelIsUp = false
        engine.onTunnelRevoked()
        settle(2_000)
        assertEquals(listOf("enroll", "up", "down", "up", "up"), world.ops)
        assertEquals(Status.CONNECTED, engine.status)
        assertFalse(world.userDisconnected)

        // A second revocation is real.
        world.tunnelIsUp = false
        engine.onTunnelRevoked()
        settle(1_000)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertTrue(world.userDisconnected)
    }

    @Test
    fun trafficTotalsAreReportedAndSurviveARestart() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        engine.setUiVisible(true)
        world.rx = 1_000
        world.tx = 200
        settle(2_100)
        assertEquals(1_000L, engine.state.value.rxBytes)
        assertEquals(200L, engine.state.value.txBytes)
        assertNotNull(engine.state.value.lastHandshake)

        // Dead for a while -> restart (the fake, like wireguard-go, counts from zero again).
        world.serverAlive = false
        settle(220_000)
        world.serverAlive = true
        world.rx = 50
        world.tx = 5
        settle(3_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(1_050L, engine.state.value.rxBytes)
        assertEquals(205L, engine.state.value.txBytes)

        // A new session starts from zero.
        engine.disconnect()
        settle(100)
        engine.connect()
        settle(600)
        assertEquals(0L, engine.state.value.rxBytes)
    }

    // ---- Identity -------------------------------------------------------------------------------

    @Test
    fun lostIdentityIsReplacedAndEnrolledAgain() = runTest {
        val world = world()
        connectedEngine(world)
        val firstKey = world.requests.single().publicKey
        world.processRestarted()
        // The keystore entry is gone: the stored private key can no longer be read.
        world.secrets.remove(VpnEngine.SECRET_IDENTITY)

        val engine = engine(world)
        engine.autoStart()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("enroll", "up"), world.ops)
        assertNotEquals(firstKey, world.requests.single().publicKey)
    }

    @Test
    fun corruptStoredIdentityIsReplacedToo() = runTest {
        val world = world()
        world.secrets[VpnEngine.SECRET_IDENTITY] = "definitely not a key"
        val engine = connectedEngine(world)
        assertEquals(Status.CONNECTED, engine.status)
        Key.fromBase64(world.secrets.getValue(VpnEngine.SECRET_IDENTITY))
    }

    @Test
    fun pinnedServerKeyIsPassedToEnrollmentAndGuardsStoredData() = runTest {
        val world = world()
        val pin = Fixtures.serverKeys.publicKey.toBase64()
        val engine = engine(world, pin = pin)
        engine.autoStart()
        settle()
        assertEquals(pin, world.requests.single().pinnedServerKey)
        world.processRestarted()

        // A build pinned to another server key does not trust the stored enrollment.
        val otherPin = KeyPair().publicKey.toBase64()
        world.enrollFailure = VpnFailure(ErrorCode.SERVER_KEY_MISMATCH, retryable = false)
        val pinned = engine(world, pin = otherPin)
        pinned.autoStart()
        settle()
        assertEquals(listOf("enroll"), world.ops)
        assertEquals("server_key_mismatch", pinned.state.value.error?.code)
        assertFalse(world.tunnelIsUp)
    }

    // ---- Boot restore ---------------------------------------------------------------------------

    @Test
    fun restoreAfterBootReturnsOnceConnected() = runTest {
        val world = world()
        val engine = engine(world)
        var finishedAt = -1L
        backgroundScope.launch {
            engine.restoreAfterBoot(timeoutMs = 120_000)
            finishedAt = testScheduler.currentTime
        }
        settle(5_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertTrue("returned at $finishedAt ms", finishedAt in 0..2_000)
    }

    @Test
    fun restoreAfterBootDoesNotWaitWhenThereIsNothingToRestore() = runTest {
        val world = world().apply { userDisconnected = true }
        val engine = engine(world)
        var finished = false
        backgroundScope.launch {
            engine.restoreAfterBoot(timeoutMs = 120_000)
            finished = true
        }
        settle(100)
        assertTrue(finished)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertEquals(emptyList<String>(), world.ops)
    }

    @Test
    fun restoreAfterBootGivesUpAfterTheTimeoutButTheSessionGoesOn() = runTest {
        val world = world().apply { online = false; enrollFailure = VpnFailure(ErrorCode.NETWORK, retryable = true) }
        val engine = engine(world)
        var finishedAt = -1L
        backgroundScope.launch {
            engine.restoreAfterBoot(timeoutMs = 120_000)
            finishedAt = testScheduler.currentTime
        }
        settle(119_000)
        assertEquals(-1L, finishedAt)
        settle(2_000)
        assertEquals(120_000L, finishedAt)

        world.enrollFailure = null
        world.online = true
        engine.onNetworkChanged()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
    }

    private companion object {
        const val WALL_EPOCH = 1_800_000_000_000L
    }
}
