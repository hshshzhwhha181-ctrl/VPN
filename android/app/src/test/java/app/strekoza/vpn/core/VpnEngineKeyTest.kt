package app.strekoza.vpn.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The system shows its VPN key for as long as the tunnel's interface exists, whether or not anything
 * gets through. So the interface may exist only while the tunnel works, is about to, or is being
 * repaired - unless the user, or the system, wants the device cut off in the meantime.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineKeyTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"
    private val worlds = ArrayList<FakeWorld>()

    private fun TestScope.world() = FakeWorld(testScheduler).also {
        worlds += it
        it.appTraffic = 500
        it.server(a).latencyMs = 10
        it.server(b).latencyMs = 30
    }

    private fun TestScope.engine(world: FakeWorld) =
        VpnEngine(backgroundScope, world, world, world, listOf(a, b).map { ServerRef(it, "key") }, emptySet(), world).also { runCurrent() }

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private val VpnEngine.status get() = state.value.status

    private fun TestScope.connected(world: FakeWorld): VpnEngine {
        val engine = engine(world)
        engine.setUiVisible(true)
        settle(30_000)
        assertEquals(Status.CONNECTED, engine.status)
        return engine
    }

    private fun FakeWorld.whitelist() {
        networkType = NetworkType.CELLULAR
        for (url in listOf(a, b)) server(url).apply { alive = false; apiUp = false }
        sitesUp = SiteCheck.RUSSIAN.toSet()
    }

    private fun FakeWorld.fine() {
        for (url in listOf(a, b)) server(url).apply { alive = true; apiUp = true }
        sitesUp = (SiteCheck.RUSSIAN + SiteCheck.FOREIGN).toSet()
    }

    /** Checks at every moment what key and app tell; returns how long the key was there without a connection. */
    private fun TestScope.watch(engine: VpnEngine, world: FakeWorld, ms: Long, held: Boolean = false): Long {
        var idle = 0L
        val end = testScheduler.currentTime + ms
        while (testScheduler.currentTime < end) {
            settle(100)
            val state = engine.state.value
            assertEquals("the page is told", world.tunnelIsUp, state.tunnelUp)
            if (state.status == Status.CONNECTED) assertTrue("connected means a handshake through this very tunnel", world.tunnelIsUp && world.lastHandshake != null)
            else if (world.tunnelIsUp) idle += 100
            if (!held && state.status !in listOf(Status.CONNECTED, Status.CONNECTING)) assertFalse("a key above ${state.status}", world.tunnelIsUp)
        }
        return idle
    }

    @After
    fun nothingWentTheWrongWay() = worlds.forEach { it.assertNoViolations() }

    @Test
    fun theKeyNeverStaysAboveAnError() = runTest {
        val troubles = mapOf<String, FakeWorld.() -> Unit>(
            "white list" to { whitelist() },
            "no internet" to { whitelist(); sitesUp = emptySet() },
            "servers gone" to { whitelist(); sitesUp = (SiteCheck.RUSSIAN + SiteCheck.FOREIGN).toSet() },
            "tunnel port blocked" to { for (url in listOf(a, b)) server(url).alive = false },
            "mute after the handshake" to { muteAfterHandshake = true },
            "white list behind a filter" to { whitelist(); pingsAnsweredByOthers = true },
            "devices forgotten" to { for (url in listOf(a, b)) server(url).run { alive = false; onEnrolled = { alive = true } } },
        )
        // Before the first connection and after one, and whether or not a hold is wanted before the first.
        for ((name, trouble) in troubles) for (used in listOf(true, false)) {
            val world = world()
            if (!used) world.trouble()
            world.holdOnBreak = !used
            val engine = if (used) connected(world) else engine(world).also { it.setUiVisible(true) }
            if (used) world.trouble()
            if (!used && name == "mute after the handshake") continue
            val idle = watch(engine, world, 10 * 60_000)
            assertTrue("$name: $idle ms", idle <= 20_000)
            engine.disconnect()
            settle()
        }
        // And at a start that goes straight to the last server.
        for ((name, trouble) in troubles) {
            val world = world()
            connected(world).disconnect()
            settle(60_000)
            world.processRestarted()
            world.userDisconnected = false
            world.trouble()
            val engine = engine(world).also { it.setUiVisible(true) }
            runCurrent()
            assertEquals("$name: a knock comes first", emptyList<String>(), world.log)
            val idle = watch(engine, world, 10 * 60_000)
            assertTrue("$name: $idle ms", idle <= 20_000)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun aCancelledAttemptTakesTheKeyAlong() = runTest {
        val world = world()
        for (url in listOf(a, b)) world.server(url).alive = false
        val engine = engine(world)
        engine.connect()
        settle(3_000)
        assertFalse(world.tunnelIsUp)
        // Nobody has answered a knock, but this device does not know yet what that means.
        settle(4_000)
        assertTrue(world.tunnelIsUp)
        engine.disconnect()
        runCurrent()
        assertFalse(world.tunnelIsUp)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertEquals(0L, watch(engine, world, 60_000))
    }

    @Test
    fun whoWantsProtectionDuringABreakGetsIt() = runTest {
        val world = world()
        val engine = connected(world)
        engine.setHoldOnBreak(true)
        settle()
        assertTrue(engine.state.value.holdOnBreak)
        assertEquals("nothing is restarted for that", 1, world.log.count { it.startsWith("up") })
        world.whitelist()
        val idle = watch(engine, world, 10 * 60_000, held = true)
        assertTrue("$idle", idle > 8 * 60_000)

        // Switched off in the middle of a break, the other apps are let out at once.
        while (engine.status != Status.ERROR || !world.tunnelIsUp) settle(100)
        engine.setHoldOnBreak(false)
        settle(100)
        assertFalse(world.tunnelIsUp)
        watch(engine, world, 60_000)
    }

    /** While the device is held an attempt goes on behind the error, and that is over with the hold. */
    @Test
    fun liftingTheHoldEndsAnAttemptBehindAnError() = runTest {
        val world = world()
        world.holdOnBreak = true
        val engine = connected(world)
        world.whitelist()
        fun trying() = engine.state.value.servers.any { it.status == ServerStatus.ACTIVE }
        while (engine.status != Status.ERROR || !world.tunnelIsUp || !trying()) settle(100)
        engine.setHoldOnBreak(false)
        settle(100)
        assertFalse(world.tunnelIsUp)
        assertEquals("whitelist", engine.state.value.error?.code)
        watch(engine, world, 60_000)
    }

    /** The system says so only while a tunnel is up, so the engine has to remember it. */
    @Test
    fun alwaysOnInTheSystemSettingsHoldsWhateverTheSettingSays() = runTest {
        val world = world()
        val engine = connected(world)
        world.systemAlwaysOn = true
        world.whitelist()
        assertTrue(watch(engine, world, 10 * 60_000, held = true) > 8 * 60_000)

        // Switched off there: the next break is an ordinary one.
        world.fine()
        settle(60_000)
        assertEquals(Status.CONNECTED, engine.status)
        world.systemAlwaysOn = false
        world.whitelist()
        assertTrue(watch(engine, world, 10 * 60_000) <= 60_000)
    }

    /** Without a network no tunnel goes down by itself, so nothing else would bring up the question again. */
    @Test
    fun alwaysOnThatWasSwitchedOffDoesNotHoldTheKeyThroughAFlight() = runTest {
        for (visible in listOf(true, false)) for (before in listOf(true, false)) {
            val world = world()
            val engine = connected(world)
            engine.setUiVisible(visible)
            world.systemAlwaysOn = true
            // A break in which the engine learns of it, and a while in which all is well again.
            world.whitelist()
            settle(3 * 60_000)
            world.fine()
            settle(3 * 60_000)
            assertEquals(Status.CONNECTED, engine.status)
            if (before) world.systemAlwaysOn = false
            world.online = false
            engine.onNetworkChanged()
            settle(5 * 60_000)
            assertEquals("held for as long as the system wants it", !before, world.tunnelIsUp)
            world.systemAlwaysOn = false
            settle(11_000)
            assertFalse("visible=$visible, before=$before", world.tunnelIsUp)
            assertEquals("offline", engine.state.value.error?.code)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun aGapInTheNetworkIsBridgedAndAFlightIsNot() = runTest {
        val world = world()
        val engine = connected(world)
        fun network(there: Boolean) {
            world.online = there
            engine.onNetworkChanged()
        }
        world.clearHistory()
        network(false)
        settle(100_000)
        network(true)
        settle(20_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("the tunnel has outlived the gap", emptyList<String>(), world.ops)

        network(false)
        // The key goes after two minutes, and for the first thirty seconds of them the page says "connected".
        assertTrue(watch(engine, world, 8 * 60 * 60_000L) in 85_000L..95_000L)
        assertEquals("offline", engine.state.value.error?.code)
        assertEquals("nobody was asked anything", emptyList<Any>(), world.siteRequests)
        network(true)
        settle(1_000)
        assertEquals(Status.CONNECTED, engine.status)
    }

    /** Without a held tunnel nothing but asking tells that the servers can be reached again. */
    @Test
    fun theEndOfAWhiteListIsNoticedWithinSeconds() = runTest {
        val world = world()
        val engine = connected(world)
        world.whitelist()
        settle(12 * 60_000)
        for (wait in listOf(0L, 13_000L, 26_000L, 39_000L)) {
            settle(wait)
            world.fine()
            settle(13_000)
            assertEquals(Status.CONNECTED, engine.status)
            world.whitelist()
            settle(5 * 60_000)
            assertEquals("whitelist", engine.state.value.error?.code ?: "whitelist")
        }
    }

    /** Repairs that never last are paused for minutes. That is about the path, and on the next network there is another one. */
    @Test
    fun aNewNetworkEndsThePauseBetweenRepairs() = runTest {
        for (visible in listOf(true, false)) {
            val world = world()
            val engine = connected(world)
            engine.setUiVisible(visible)
            world.muteAfterHandshake = true
            settle(20 * 60_000)
            while (world.tunnelIsUp || engine.status != Status.ERROR) settle(100)
            settle(5_000)
            world.muteAfterHandshake = false
            engine.onNetworkChanged()
            settle(2_000)
            assertEquals("$visible", Status.CONNECTED, engine.status)
            engine.disconnect()
            settle()
        }
    }

    /** With the servers answering all along only an attempt shows that their tunnel port is open again. */
    @Test
    fun aConnectionIsBackMinutesAfterItsPortWasBlockedForAnHour() = runTest {
        for (moment in listOf(0L, 100_000L, 200_000L)) {
            val world = world()
            val engine = connected(world)
            engine.setUiVisible(false)
            for (url in listOf(a, b)) world.server(url).alive = false
            settle(60 * 60_000 + moment)
            world.clearHistory()
            // What that costs the other apps: they are cut off for as long as an attempt takes.
            assertTrue(watch(engine, world, 60 * 60_000) <= 8 * 60_000)
            world.fine()
            settle(5 * 60_000)
            assertEquals("$moment", Status.CONNECTED, engine.status)
            engine.disconnect()
            settle()
        }
    }

    /** A port that answers in place of a server that does not must not make the client run in circles. */
    @Test
    fun aPortThatAnswersForNobodyMisleadsTheClientOnce() = runTest {
        val world = world()
        val engine = connected(world)
        world.whitelist()
        world.pingsAnsweredByOthers = true
        settle(10 * 60_000)
        val from = world.probes.size
        settle(10 * 60_000)
        assertTrue("${world.probes.size - from}", world.probes.size - from <= 2 * 11)
        assertEquals(Status.ERROR.wire, engine.status.wire.takeIf { it != "connecting" } ?: "error")
    }
}
