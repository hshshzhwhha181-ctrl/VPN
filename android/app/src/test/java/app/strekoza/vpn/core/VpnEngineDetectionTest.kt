package app.strekoza.vpn.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * How fast a connected client notices that its tunnel leads nowhere and what it does about it -
 * and, just as important, when it keeps its hands off. The real engine, a fake device, virtual time.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineDetectionTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"

    private val worlds = ArrayList<FakeWorld>()

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private val TestScope.now: Long get() = testScheduler.currentTime
    private val VpnEngine.status get() = state.value.status
    private val VpnEngine.activeUrl get() = state.value.server.url

    /** An engine connected to [a], the faster of the given servers. */
    private fun TestScope.connected(visible: Boolean, vararg urls: String = arrayOf(a, b), prepare: FakeWorld.() -> Unit = {}): Pair<FakeWorld, VpnEngine> {
        val world = FakeWorld(testScheduler).also { worlds += it }
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        world.prepare()
        val engine = VpnEngine(backgroundScope, world, world, world, urls.map { ServerRef(it, "key") }, emptySet(), world).also { runCurrent() }
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, engine.activeUrl)
        if (visible) engine.setUiVisible(true)
        settle(30_000)
        world.clearHistory()
        return world to engine
    }

    /** Lets time pass until [condition] holds; fails after [limitMs]. */
    private fun TestScope.timeUntil(limitMs: Long, condition: () -> Boolean) {
        val start = now
        while (!condition()) {
            assertTrue("not within $limitMs ms", now - start < limitMs)
            settle(100)
        }
    }

    private fun TestScope.statuses(engine: VpnEngine): List<Status> {
        val seen = ArrayList<Status>()
        backgroundScope.launch { engine.state.collect { if (seen.lastOrNull() != it.status) seen += it.status } }
        runCurrent()
        return seen
    }

    @After
    fun nothingWentThroughADeadTunnel() = worlds.forEach { it.assertNoViolations() }

    // ---- How fast -------------------------------------------------------------------------------

    @Test
    fun deadServerIsLeftWithin45SecondsWhileTheUserIsLooking() = runTest {
        val (world, engine) = connected(visible = true) { appTraffic = 2_000 }
        val seen = statuses(engine)
        world.server(a).apply { alive = false; apiUp = false }

        timeUntil(35_000) { engine.status == Status.CONNECTED && engine.activeUrl == b }
        // Asked past the tunnel, a kept silent and b answered: nobody asks a again, and no time is spent on repairing it.
        assertEquals(listOf("down", "probe b", "enroll b", "up b"), world.log)
        assertEquals(listOf(Status.CONNECTED, Status.CONNECTING, Status.CONNECTED), seen)
    }

    @Test
    fun deadServerIsLeftWithin45SecondsWhenTrafficGoesUnansweredInTheBackground() = runTest {
        val (world, engine) = connected(visible = false) { appTraffic = 2_000 }
        world.server(a).apply { alive = false; apiUp = false }

        timeUntil(45_000) { engine.status == Status.CONNECTED && engine.activeUrl == b }
        assertEquals(listOf("down", "probe b", "enroll b", "up b"), world.log)
    }

    @Test
    fun deadServerIsNoticedWhileTheUserIsLookingEvenWithoutAnyTraffic() = runTest {
        val (world, engine) = connected(visible = true)
        world.server(a).apply { alive = false; apiUp = false }
        // Nothing but our own poke, at most one a minute, can bring it to light.
        timeUntil(60_000 + 45_000) { engine.status == Status.CONNECTED && engine.activeUrl == b }
        assertTrue("${world.pokes}", world.pokes.size <= 2)
    }

    @Test
    fun deadServerCostsNothingWhileThePhoneIsIdleAndIsLeftOnceItIsNeeded() = runTest {
        val (world, engine) = connected(visible = false)
        world.server(a).apply { alive = false; apiUp = false }
        settle(90_000)
        assertEquals("nobody needs the tunnel, nobody asks", emptyList<String>(), world.log)
        assertEquals(emptyList<Any>(), world.pokes)

        world.appTraffic = 500
        timeUntil(45_000) { engine.status == Status.CONNECTED && engine.activeUrl == b }
    }

    @Test
    fun blockedTunnelPortIsLeftWithinAMinute() = runTest {
        for (visible in listOf(true, false)) {
            val (world, engine) = connected(visible) { appTraffic = 2_000 }
            world.server(a).alive = false

            timeUntil(60_000) { engine.status == Status.CONNECTED && engine.activeUrl == b }
            // a still answers over HTTPS, so it gets its chances: a restart, then new parameters.
            assertEquals(
                listOf("down", "probe a", "probe b", "up a", "down", "enroll a", "up a", "down", "probe b", "enroll b", "up b"),
                world.log,
            )
            assertEquals(ServerStatus.DOWN, engine.state.value.servers.single { it.url == a }.status)
        }
    }

    @Test
    fun portBlockedInOneDirectionIsLeftWithinAMinuteAlthoughTheServerIsStillHeard() = runTest {
        for (visible in listOf(true, false)) for (downloads in listOf(false, true)) {
            val (world, engine) = connected(visible) { appTraffic = 2_000 }
            world.downloading = downloads
            world.uplinkBlocked = true
            world.server(b).onEnrolled = { world.uplinkBlocked = false }

            timeUntil(60_000) { engine.status == Status.CONNECTED && engine.activeUrl == b }
        }
    }

    @Test
    fun revokedPeerIsEnrolledAgainWithinAMinute() = runTest {
        val (world, engine) = connected(visible = true) { appTraffic = 2_000 }
        val seen = statuses(engine)
        // The server was reinstalled: it does not know this device until it enrolls again.
        world.server(a).apply { alive = false; onEnrolled = { alive = true } }

        timeUntil(60_000) { Status.CONNECTING in seen && engine.status == Status.CONNECTED }
        assertEquals(listOf("down", "probe a", "probe b", "up a", "down", "enroll a", "up a"), world.log)
        assertEquals(a, engine.activeUrl)
    }

    // ---- When nothing is wrong ------------------------------------------------------------------

    @Test
    fun healthyIdleTunnelIsLeftAloneAndPokedAtMostOnceAMinute() = runTest {
        val (world, engine) = connected(visible = true) { pingsCount = false }
        val seen = statuses(engine)
        settle(5 * 60_000)
        assertEquals("no restarts, no switches, no probes", emptyList<String>(), world.log)
        assertTrue("${world.pokes}", world.pokes.size in 3..5)
        assertTrue("${world.pokes}", world.pokes.zipWithNext().all { (one, next) -> next.first - one.first >= 60_000 })
        assertEquals("the first DNS server behind the tunnel", setOf("1.1.1.1"), world.pokes.map { it.second }.toSet())
        assertEquals(listOf(Status.CONNECTED), seen)
    }

    @Test
    fun nothingIsEverSentOnOurOwnInitiativeInTheBackground() = runTest {
        val (world, engine) = connected(visible = false)
        val seen = statuses(engine)
        settle(12 * 3_600_000)
        assertEquals(emptyList<String>(), world.log)
        assertEquals(emptyList<Any>(), world.pokes)
        assertEquals(listOf(Status.CONNECTED), seen)
    }

    @Test
    fun silentDnsServerBehindALiveServerIsNoReasonToAct() = runTest {
        for (pingsCount in listOf(true, false)) {
            val (world, engine) = connected(visible = true) { dnsAnswers = false; this.pingsCount = pingsCount }
            val seen = statuses(engine)
            settle(30 * 60_000)
            assertEquals(emptyList<String>(), world.log)
            if (!pingsCount) assertTrue(world.pokes.size > 20)
            assertEquals(listOf(Status.CONNECTED), seen)
        }
    }

    @Test
    fun wakingUpFromSleepIsNoReasonToAct() = runTest {
        for (visible in listOf(true, false)) {
            val (world, engine) = connected(visible) { appTraffic = 500 }
            val seen = statuses(engine)
            repeat(5) {
                // Traffic was on its way when the device fell asleep; its answer never arrived.
                world.tx += 4_000
                settle(300)
                world.sleptMs += 8 * 3_600_000L
                // The network needs a while to come back, and only then is anything answered.
                world.online = false
                settle(4_000)
                world.online = true
                engine.onNetworkChanged()
                settle(120_000)
            }
            assertEquals("visible=$visible", emptyList<String>(), world.log)
            assertEquals(listOf(Status.CONNECTED), seen)
        }
    }

    @Test
    fun wakingUpWithoutTrafficIsNoReasonToActEither() = runTest {
        val (world, engine) = connected(visible = false)
        val seen = statuses(engine)
        repeat(20) {
            settle(100_000)
            world.sleptMs += 3_600_000L
        }
        assertEquals(emptyList<String>(), world.log)
        assertEquals(listOf(Status.CONNECTED), seen)
    }

    @Test
    fun switchingBetweenNetworksIsNoReasonToAct() = runTest {
        for (visible in listOf(true, false)) {
            val (world, engine) = connected(visible) { appTraffic = 500 }
            val seen = statuses(engine)
            repeat(6) {
                world.online = false
                engine.onNetworkChanged()
                settle(3_000)
                world.online = true
                engine.onNetworkChanged()
                // The first packets on the new network are lost.
                world.dataBlocked = true
                settle(8_000)
                world.dataBlocked = false
                settle(20_000)
            }
            assertEquals("visible=$visible", emptyList<String>(), world.log)
            assertEquals(listOf(Status.CONNECTED), seen)
        }
    }

    @Test
    fun switchToANetworkThatBlocksTheServerIsNoticedQuickly() = runTest {
        val (world, engine) = connected(visible = true)
        world.server(a).apply { alive = false; apiUp = false }
        engine.onNetworkChanged()
        // Looked at right away: no need to wait for ten silent seconds first.
        timeUntil(30_000) { engine.status == Status.CONNECTED && engine.activeUrl == b }
    }

    @Test
    fun countersStartingOverAfterARestartAreNotMistakenForSilence() = runTest {
        val (world, engine) = connected(visible = true, a) { appTraffic = 3_000 }
        val before = engine.state.value.rxBytes
        world.server(a).alive = false
        timeUntil(45_000) { world.log.lastOrNull() == "up a" }
        world.server(a).alive = true
        settle(10 * 60_000)
        assertEquals("one restart cured it", listOf("down", "probe a", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertTrue(engine.state.value.rxBytes > before)
    }

    // ---- When it is not the server ----------------------------------------------------------------

    @Test
    fun withoutAnyNetworkEverythingStaysAndWaits() = runTest {
        val (world, engine) = connected(visible = true) { appTraffic = 500; holdOnBreak = true }
        world.online = false
        engine.onNetworkChanged()
        settle(1_000)
        assertNull("switching networks takes a moment and is not worth a word", engine.state.value.weak)
        settle(4_000)
        assertEquals("then the page says what is missing", Weak.OFFLINE, engine.state.value.weak)
        settle(24_000)
        assertEquals("a lift or a tunnel is left again within half a minute", Status.CONNECTED, engine.status)
        settle(3_000)
        assertEquals(Status.CONNECTING, engine.status)
        assertEquals(Weak.OFFLINE, engine.state.value.weak)
        settle(30 * 60_000)
        assertEquals(emptyList<String>(), world.log)
        assertTrue(world.tunnelIsUp)

        world.online = true
        engine.onNetworkChanged()
        timeUntil(20_000) { engine.status == Status.CONNECTED }
        assertNull(engine.state.value.weak)
        settle(5 * 60_000)
        assertEquals("not even a restart", emptyList<String>(), world.log)
        assertEquals(a, engine.activeUrl)
    }

    @Test
    fun networkWithoutInternetCostsNoServerItsReputation() = runTest {
        val (world, engine) = connected(visible = true) { appTraffic = 500 }
        // Connected to a Wi-Fi whose uplink is gone: the system still reports a network.
        for (url in listOf(a, b)) world.server(url).apply { alive = false; apiUp = false }
        settle(90_000)
        assertEquals("network", engine.state.value.error?.code ?: "network")
        assertTrue("b is never tried: ${world.log}", world.log.none { it == "up b" || it == "enroll b" })
        assertEquals(a, engine.activeUrl)

        // Back again. The tunnel held up in the meantime notices first, or the next attempt does.
        for (url in listOf(a, b)) world.server(url).apply { alive = true; apiUp = true }
        world.clearHistory()
        timeUntil(45_000) { engine.status == Status.CONNECTED }
        assertEquals(a, engine.activeUrl)
        assertTrue("${world.log}", world.log.none { it.startsWith("enroll") })
        assertEquals(ServerStatus.ACTIVE, engine.state.value.servers.single { it.url == a }.status)
        assertTrue(engine.state.value.servers.none { it.status == ServerStatus.DOWN && it.url == a })

        settle(10 * 60_000)
        assertEquals(a, engine.activeUrl)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun heldTunnelThatComesBackToLifeIsKept() = runTest {
        val (world, engine) = connected(visible = true, a) { appTraffic = 500; holdOnBreak = true }
        world.server(a).apply { alive = false; apiUp = false }
        // Long enough for the pauses to have grown to a minute.
        settle(5 * 60_000)
        timeUntil(60_000) { engine.status == Status.ERROR && world.log.last() == "up a" }
        settle(1_000)
        world.clearHistory()
        world.server(a).apply { alive = true; apiUp = true }
        timeUntil(30_000) { engine.status == Status.CONNECTED }
        assertEquals("no pause is waited out, nothing is restarted", emptyList<String>(), world.log)
    }

    @Test
    fun whenOnlyTheWebPortsAreBlockedAnotherServerIsStillFound() = runTest {
        val (world, engine) = connected(visible = true, a, b) {
            // Both have been used before, so both can be used without asking them anything.
            enrollmentsFor(b)
        }
        world.server(a).apply { alive = false; apiUp = false }
        world.server(b).apiUp = false
        timeUntil(4 * 60_000) { engine.status == Status.CONNECTED && engine.activeUrl == b }
    }

    // ---- Going in circles -----------------------------------------------------------------------

    @Test
    fun serverThatFallsSilentAgainAfterARepairIsLeft() = runTest {
        val (world, engine) = connected(visible = true) { appTraffic = 500 }
        world.muteAfterHandshake = true
        timeUntil(60_000) { world.log.lastOrNull() == "up a" }
        settle(1_000)
        assertEquals("a completed handshake means alive", Status.CONNECTED, engine.status)
        timeUntil(60_000) { engine.activeUrl == b }
        world.muteAfterHandshake = false
        settle(1_000)
        assertEquals(listOf("down", "probe a", "probe b", "up a", "down", "probe a", "probe b", "enroll b", "up b"), world.log)
        settle(10 * 60_000)
        assertEquals(b, engine.activeUrl)
    }

    @Test
    fun onlyServerIsNotRestartedOverAndOver() = runTest {
        val (world, engine) = connected(visible = true, a) { appTraffic = 500; holdOnBreak = true }
        world.muteAfterHandshake = true
        settle(30 * 60_000)
        val restarts = world.log.count { it == "up a" }
        assertTrue("restarts in 30 minutes: $restarts", restarts in 3..9)
        assertTrue(world.requests.isEmpty())

        world.muteAfterHandshake = false
        settle(5_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(restarts, world.log.count { it == "up a" })
    }

    @Test
    fun serversThatAllFallSilentAtOnceAreNotCircledForEver() = runTest {
        for (visible in listOf(true, false)) for (held in listOf(true, false)) {
            val (world, engine) = connected(visible) { appTraffic = 500; holdOnBreak = held }
            world.muteAfterHandshake = true
            settle(5 * 60_000)
            assertTrue("both were tried: ${world.log}", "up a" in world.log && "up b" in world.log)
            world.clearHistory()
            settle(60 * 60_000)
            val restarts = world.log.count { it.startsWith("up ") }
            assertTrue("restarts in an hour: $restarts", restarts in 10..20)

            // A held tunnel is the first to know that it is over. Without one the next attempt shows it,
            // which is five minutes away at most. From then on all is as usual.
            world.muteAfterHandshake = false
            timeUntil(if (held) 20_000 else 5 * 60_000) { engine.status == Status.CONNECTED }
            settle(20_000)
            assertEquals("held: $held", Status.CONNECTED, engine.status)
            val server = engine.activeUrl!!
            world.server(server).apply { alive = false; apiUp = false }
            timeUntil(45_000) { engine.status == Status.CONNECTED && engine.activeUrl != server }
        }
    }

    // ---- Manual choice ----------------------------------------------------------------------------

    @Test
    fun pinnedServerIsRepairedAndNeverLeft() = runTest {
        val (world, engine) = connected(visible = true) { pinnedServer = a }
        world.server(a).apply { alive = false; apiUp = false }
        settle(5 * 60_000)
        assertTrue("${world.log}", world.log.none { it.endsWith(" b") })
        world.server(a).apply { alive = true; apiUp = true }
        timeUntil(75_000) { engine.status == Status.CONNECTED }
        assertEquals(a, engine.activeUrl)
    }

    @Test
    fun pinnedServerThatForgotThisDeviceWhileItWasDownIsAskedAgain() = runTest {
        val (world, engine) = connected(visible = true) { pinnedServer = a }
        world.server(a).apply { alive = false; apiUp = false }
        settle(6 * 60_000)
        // Reinstalled and back: it answers, but the stored parameters mean nothing to it.
        world.server(a).apply { apiUp = true; onEnrolled = { alive = true } }
        timeUntil(120_000) { engine.status == Status.CONNECTED }
        assertFalse(world.requests.isEmpty())
        assertNull(engine.state.value.error)
    }

    // ---- What the diagnostic report is made of ------------------------------------------------------

    @Test
    fun stateChangesAreLoggedWithTheirErrorCodes() = runTest {
        val (world, engine) = connected(visible = true, a) { appTraffic = 500 }
        world.server(a).apply { alive = false; apiUp = false }
        timeUntil(60_000) { engine.status == Status.ERROR }
        assertEquals(
            listOf(
                // Asked while the tunnel is still up, and before anything is said about it.
                "No server answers: the internet works",
                "State: connecting $a",
                "Nothing comes back from a.example.com: traffic unanswered",
                "Server a.example.com failed: no_handshake",
                "Connection attempt failed: network",
                "State: error (network, retrying) $a",
            ),
            world.logged,
        )
    }

    /** Stored parameters for [url], as if the device had been connected to it before. */
    private fun FakeWorld.enrollmentsFor(url: String) {
        val keys = org.amnezia.awg.crypto.KeyPair()
        writeSecret(VpnEngine.SECRET_IDENTITY, keys.privateKey.toBase64())
        EnrollmentStore(this, emptySet()).put(EnrollResponse.parse(enrollBody(server(url)), url, emptySet(), keys.publicKey.toBase64()))
    }
}
