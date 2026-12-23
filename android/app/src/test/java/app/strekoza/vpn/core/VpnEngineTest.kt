package app.strekoza.vpn.core

import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyPair
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.After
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

    private val baked = ServerRef(Fixtures.SERVER_URL, "invite-key")

    private val worlds = ArrayList<FakeWorld>()

    private fun TestScope.world() = FakeWorld(testScheduler).also { worlds += it }

    private fun TestScope.engine(world: FakeWorld, server: ServerRef? = baked, pin: String? = null) =
        VpnEngine(backgroundScope, world, world, world, listOfNotNull(server), setOfNotNull(pin), world).also { runCurrent() }

    /** Whatever a test was about: nothing was ever sent into a tunnel, and no tunnel was started over another. */
    @After
    fun nothingWentThroughADeadTunnel() = worlds.forEach { it.assertNoViolations() }

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    /** Lets time pass until [condition] holds, but no longer than [limitMs]. */
    private fun TestScope.settleUntil(limitMs: Long, condition: () -> Boolean) {
        val end = testScheduler.currentTime + limitMs
        while (!condition() && testScheduler.currentTime < end) settle(100)
    }

    private val VpnEngine.status get() = state.value.status

    private fun TestScope.connectedEngine(world: FakeWorld): VpnEngine {
        val engine = engine(world)
        engine.autoStart()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        return engine
    }

    @Test
    fun thePlaceOfABakedInServerIsKnownBeforeItAnswers() = runTest {
        val world = world()
        val places = mapOf(baked.url to "Stockholm")
        val engine = VpnEngine(backgroundScope, world, world, world, listOf(baked), emptySet(), world, places).also { runCurrent() }
        assertEquals("Stockholm", engine.state.value.server.location)
        assertEquals(listOf<String?>("Stockholm"), engine.state.value.servers.map { it.location })

        engine.autoStart()
        settle()
        assertEquals("the server's own words count more", "Амстердам", engine.state.value.server.location)
    }

    @Test
    fun aServerThatDoesNotSayWhereItIsKeepsItsBakedInPlace() = runTest {
        val world = world()
        world.server(baked.url).location = null
        val places = mapOf(baked.url to "Stockholm")
        fun start() = VpnEngine(backgroundScope, world, world, world, listOf(baked), emptySet(), world, places)
        fun VpnEngine.shown() = state.value.run { listOf(server.location, servers.single().location) }
        val first = start().also { runCurrent() }
        first.autoStart()
        settle()
        assertEquals(Status.CONNECTED, first.status)
        assertEquals(listOf<String?>("Stockholm", "Stockholm"), first.shown())

        world.processRestarted()
        val second = start().also { runCurrent() }
        assertEquals(listOf<String?>("Stockholm", "Stockholm"), second.shown())
        // Its owner has filled the place in since: an old enrollment does not hide it for longer
        // than a day, after which the server is asked again
        world.server(baked.url).location = "Рига"
        world.sleptMs += 24 * 60 * 60_000L
        second.autoStart()
        settle()
        assertEquals(listOf<String?>("Рига", "Рига"), second.shown())
    }

    @Test
    fun aServerSetUpAnewElsewhereIsShownThereAfterTheNextEnrollment() = runTest {
        val world = world()
        world.pinnedServer = baked.url   // chosen by hand: it is not asked before the connection
        connectedEngine(world)
        world.processRestarted()
        // Its owner has set it up again in another city: it does not know this device any more
        val server = world.server(baked.url)
        server.location = "Рига"
        server.alive = false
        world.onEnrolled = { server.alive = true }
        val engine = engine(world)
        assertEquals("Амстердам", engine.state.value.server.location)
        engine.autoStart()
        settle(60_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("Рига" to "Рига", engine.state.value.run { server.location to servers.single().location })
    }

    @Test
    fun aRefreshedListAndTheServerInUseSpeakTheSameWords() = runTest {
        val world = world()
        connectedEngine(world).also { it.disconnect() }
        settle()
        world.processRestarted()
        world.autoConnect = false
        world.server(baked.url).location = "Рига"
        val engine = engine(world)
        engine.setUiVisible(true)
        settle(5_000)
        assertEquals("Рига" to "Рига", engine.state.value.run { server.location to servers.single().location })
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
        assertEquals("nothing is sent anywhere before the user consents", emptyList<String>(), world.log)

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
        assertTrue(world.secrets.containsKey(EnrollmentStore.SECRET))

        // A build with one server still describes it as a (one-entry) server list.
        assertEquals(ServerMode.AUTO, state.serverMode)
        assertEquals(listOf(ServerEntry(Fixtures.SERVER_URL, "Стрекоза", "Амстердам", 20, ServerStatus.ACTIVE)), state.servers.map { it.copy(latencyAt = null) })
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
        assertEquals(emptyList<ServerEntry>(), engine.state.value.servers)
        engine.autoStart()
        engine.setUiVisible(true)
        engine.refreshServers()
        engine.selectServer("https://vpn.example.com")
        settle()
        assertEquals(Status.SETUP, engine.status)
        assertEquals(emptyList<String>(), world.log)
        assertNull(world.pinnedServer)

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
        assertEquals(listOf("https://vpn.example.com"), engine.state.value.servers.map { it.url })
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
        world.clearHistory()

        engine.useServer(ServerRef("https://other.example.com", null))
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("down", "enroll", "up"), world.ops)
        assertEquals("https://other.example.com", world.requests.last().server.url)
        assertEquals("https://other.example.com", engine.state.value.server.url)
        assertFalse(world.userDisconnected)
        // Nothing of the old server is kept: not its enrollment, not its place in the list.
        assertFalse(world.secrets.getValue(EnrollmentStore.SECRET).contains(Fixtures.SERVER_URL))
        assertEquals(listOf("https://other.example.com"), engine.state.value.servers.map { it.url })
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
        // Three knocks, and as this device knows nothing about knocks yet, a tunnel with two chances.
        settle(8_200)
        assertEquals(Status.CONNECTING, engine.status)
        settle(800)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("no_handshake", engine.state.value.error?.code)
        assertEquals("the UI is told that the client keeps trying", true, engine.state.value.error?.retrying)
        assertEquals(listOf("enroll", "up", "down"), world.ops)
        assertFalse("no traffic is blackholed while waiting to retry", world.tunnelIsUp)

        // First retry after 5 s. The server confirmed the enrollment seconds ago, so it is reused.
        settle(5_000)
        assertEquals(Status.CONNECTING, engine.status)
        settle(2_000)
        assertEquals("nor is there another tunnel", listOf("enroll", "up", "down"), world.ops)
        settle(1_000)
        assertEquals(Status.ERROR, engine.status)

        // Second retry only after 10 s.
        settle(8_000)
        assertEquals(Status.ERROR, engine.status)
        world.serverAlive = true
        settle(3_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertNull(engine.state.value.error)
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
        // Long enough for a second and a third knock, should the first have been lost.
        settle(2_600)
        assertEquals(Status.CONNECTING, engine.status)
        assertEquals(emptyList<String>(), world.ops)
        settle(1_000)
        // FakeWorld notes a violation if the tunnel was up when the request went out.
        assertEquals(listOf("enroll", "up"), world.ops)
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
        assertEquals(false, engine.state.value.error?.retrying)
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
        world.server(Fixtures.SERVER_URL).latencyMs = 0
        val engine = engine(world)
        engine.autoStart()
        runCurrent()
        // Attempts at 0, +5, +10, +20, +40, then every 60 s.
        val expectedAt = listOf(0L, 5_000, 15_000, 35_000, 75_000, 135_000, 195_000, 255_000)
        for ((index, at) in expectedAt.withIndex()) {
            advanceTimeBy(at - testScheduler.currentTime)
            runCurrent()
            assertEquals("attempts at ${at} ms", index + 1, world.requests.size)
            advanceTimeBy(1_000)
            assertEquals("no extra attempt right after ${at} ms", index + 1, world.requests.size)
        }
        assertEquals(Status.ERROR, engine.status)
        assertEquals("server_error", engine.state.value.error?.code)
        assertEquals(true, engine.state.value.error?.retrying)
        assertFalse(world.tunnelIsUp)
    }

    @Test
    fun networkErrorIsRetriedAsSoonAsANetworkAppears() = runTest {
        val world = world().apply { online = false; enrollFailure = VpnFailure(ErrorCode.NETWORK, retryable = true) }
        val engine = engine(world)
        engine.autoStart()
        settle(30_500)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("offline", engine.state.value.error?.code)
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
    fun deadTunnelIsRestartedThenReenrolledThenRetriedWithBackoff() = runTest {
        val world = world()
        world.holdOnBreak = true
        val engine = connectedEngine(world)
        val firstConnectedSince = engine.state.value.connectedSince
        world.clearHistory()

        // The server goes silent while the device is sending: twenty seconds without a single
        // byte in return prove it (see PathMonitor).
        world.appTraffic = 1_000
        world.serverAlive = false
        settle(19_000)
        assertEquals(Status.CONNECTED, engine.status)
        settleUntil(16_000) { world.ops.size >= 2 }
        assertEquals(Status.CONNECTING, engine.status)
        assertNull(engine.state.value.connectedSince)
        assertEquals("first aid is a plain restart", listOf("down", "up"), world.ops)

        // Still dead 6 s later: the tunnel goes down and the server is asked again. That fails
        // too, so this server is given up on for now. It is the only one, so its failure is what
        // the user sees, together with "still trying".
        world.enrollFailure = VpnFailure(ErrorCode.NETWORK, retryable = true)
        settleUntil(8_000) { engine.status == Status.ERROR }
        assertEquals(Status.ERROR, engine.status)
        assertEquals("network", engine.state.value.error?.code)
        assertEquals(true, engine.state.value.error?.retrying)
        // The request went out with the tunnel down (FakeWorld notes a violation otherwise), and
        // the tunnel is back up for the pause: traffic must not leak around a VPN that was connected.
        assertEquals(listOf("down", "up", "down", "enroll", "up"), world.ops)
        assertTrue(world.tunnelIsUp)

        // Attempts keep coming, spaced out, never faster than the cap allows; each begins by
        // taking the held tunnel down and measuring the server directly.
        val before = world.probes.size
        settle(300_000)
        val attempts = world.probes.size - before
        assertTrue("attempts in 5 minutes: $attempts", attempts in 4..8)
        assertTrue(world.tunnelIsUp)

        // The server returns: connected again without any user action.
        world.enrollFailure = null
        world.serverAlive = true
        settle(75_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertNull(engine.state.value.error)
        assertNotEquals(firstConnectedSince, engine.state.value.connectedSince)
    }

    @Test
    fun revokingTheHeldTunnelDuringARetryPauseEndsTheSession() = runTest {
        val world = world()
        world.holdOnBreak = true
        val engine = connectedEngine(world)
        world.serverAlive = false
        world.enrollFailure = VpnFailure(ErrorCode.NETWORK, retryable = true)
        // Dead server -> restart -> re-enroll fails -> error. Step to the second pause, the
        // first one long enough (10 s) to tell a revocation from the echo of our own restart.
        for (expected in listOf(Status.ERROR, Status.CONNECTING, Status.ERROR)) {
            var waited = 0
            while (engine.status != expected && waited < 400_000) {
                settle(100)
                waited += 100
            }
            assertEquals(expected, engine.status)
        }
        assertTrue("held up during the pause", world.tunnelIsUp)
        world.clearHistory()

        // The user switches the VPN off in the system settings (or another VPN app takes over).
        settle(6_000)
        assertEquals(Status.ERROR, engine.status)
        world.tunnelIsUp = false
        engine.onTunnelRevoked()
        settle(100)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertNull(engine.state.value.error)
        assertTrue(world.userDisconnected)
        world.enrollFailure = null
        world.serverAlive = true
        settle(600_000)
        assertEquals("the app does not fight it", emptyList<String>(), world.log)
        assertEquals(Status.DISCONNECTED, engine.status)
    }

    @Test
    fun withoutAnyNetworkTheTunnelIsLeftAloneAndRecoversByItself() = runTest {
        val world = world()
        world.holdOnBreak = true
        val engine = connectedEngine(world)
        world.clearHistory()

        world.online = false
        engine.onNetworkChanged()
        settle(600_000)
        assertEquals("the state says so after a few seconds", Status.CONNECTING, engine.status)
        assertEquals("no restarts and no enroll calls while offline", emptyList<String>(), world.ops)
        assertTrue(world.tunnelIsUp)

        world.online = true
        engine.onNetworkChanged()
        // The next keepalive makes the engine in the tunnel complete a new handshake.
        settle(28_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptyList<String>(), world.ops)
    }

    @Test
    fun silentTunnelIsRestartedAfterANetworkSwitch() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        engine.setUiVisible(true)
        world.clearHistory()

        // New network, and nothing arrives through the tunnel any more: a poke is not answered.
        world.serverAlive = false
        engine.onNetworkChanged()
        settle(19_000)
        assertEquals("the new network gets 20 s to settle", emptyList<String>(), world.ops)
        assertEquals(1, world.pokes.size)
        settleUntil(6_000) { "down" in world.ops }
        world.serverAlive = true
        settle(3_000)
        assertEquals(listOf("down", "up"), world.ops)
        assertEquals(Status.CONNECTED, engine.status)
        assertNotNull(engine.state.value.connectedSince)
    }

    @Test
    fun healthyTunnelIsNotRestartedAfterANetworkSwitch() = runTest {
        val world = world()
        val engine = connectedEngine(world)
        engine.setUiVisible(true)
        world.clearHistory()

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
        settleUntil(300_000) { world.ops.size == 3 }
        world.serverAlive = true
        settleUntil(5_000) { world.ops.size == 4 }
        assertEquals(listOf("enroll", "up", "down", "up"), world.ops)

        // The restarted tunnel is torn down by the dying old service instance.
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
        val world = world().apply { pingsCount = false }
        val engine = connectedEngine(world)
        engine.setUiVisible(true)
        settle(2_100)
        world.rx = 1_000
        world.tx = 200
        settle(2_100)
        assertEquals(1_000L, engine.state.value.rxBytes)
        assertEquals(200L, engine.state.value.txBytes)
        assertNotNull(engine.state.value.lastHandshake)

        // Dead for a while -> restart (the fake, like amneziawg-go, counts from zero again).
        world.serverAlive = false
        world.clearHistory()
        settleUntil(200_000) { world.ops.size >= 1 }
        assertEquals(1_000L, engine.state.value.rxBytes)
        val sent = engine.state.value.txBytes
        assertTrue("it tried: $sent", sent > 200)
        world.serverAlive = true
        settleUntil(5_000) { world.ops.size >= 2 }
        assertEquals(listOf("down", "up"), world.ops)
        settle(1_000)
        world.rx = 50
        world.tx = 5
        settle(2_100)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(1_050L, engine.state.value.rxBytes)
        assertEquals(sent + 5, engine.state.value.txBytes)

        // A new session starts from zero.
        engine.disconnect()
        settle(100)
        engine.connect()
        settle(600)
        assertEquals("nothing but the handshake", FakeWorld.HANDSHAKE_BYTES, engine.state.value.rxBytes)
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
        assertEquals(setOf(pin), world.requests.single().pinnedServerKeys)
        world.processRestarted()

        // A build pinned to another server key does not trust the stored enrollment, and the
        // server's answer to a new request is refused for the same reason.
        val otherPin = KeyPair().publicKey.toBase64()
        val pinned = engine(world, pin = otherPin)
        pinned.autoStart()
        settle()
        assertEquals(listOf("enroll"), world.ops)
        assertEquals("server_key_mismatch", pinned.state.value.error?.code)
        assertEquals(false, pinned.state.value.error?.retrying)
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
    fun tunnelLostWithTheProcessComesBackEvenWithoutAutoConnect() = runTest {
        val world = world()
        world.autoConnect = false
        val first = engine(world)
        first.connect()
        settle()
        assertEquals(Status.CONNECTED, first.status)

        world.processRestarted()
        val second = engine(world)
        backgroundScope.launch { second.restoreAfterBoot(timeoutMs = 120_000, afterKill = true) }
        settle()
        assertEquals(Status.CONNECTED, second.status)
        assertEquals("the stored parameters are enough", listOf("up"), world.ops)
    }

    /** Whoever presses the button and swipes the app away kills the process before the tunnel is down. */
    @Test
    fun aTunnelThatWasBeingSwitchedOffStaysOffAfterTheProcessWasKilled() = runTest {
        val world = world()
        val first = engine(world)
        first.connect()
        settle()
        assertEquals(Status.CONNECTED, first.status)
        first.disconnect()
        settle(1)

        world.processRestarted()
        val second = engine(world)
        second.onServiceRestarted()
        second.restoreAfterBoot(timeoutMs = 120_000, afterKill = true)
        settle()
        assertEquals(Status.DISCONNECTED, second.status)
        assertEquals(emptyList<String>(), world.ops)

        // "Always-on VPN" in the settings of the system is a wish of its own, and that tunnel comes back.
        second.onAlwaysOnTriggered()
        settle()
        assertEquals(Status.CONNECTED, second.status)
        world.processRestarted()
        val third = engine(world)
        third.onServiceRestarted()
        settle()
        assertEquals(Status.CONNECTED, third.status)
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
}
