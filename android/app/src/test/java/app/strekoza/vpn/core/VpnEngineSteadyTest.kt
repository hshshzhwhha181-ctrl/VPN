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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A mobile network that stops for half a minute now and then must not cost a connection, and one that
 * is gone for good must not leave the key standing: what the client asks before it touches a tunnel
 * that has fallen silent, and how long it waits for whom. The real engine, a fake device, virtual time.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineSteadyTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"

    private val worlds = ArrayList<FakeWorld>()

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private val TestScope.now: Long get() = testScheduler.currentTime
    private val VpnEngine.status get() = state.value.status
    private val VpnEngine.weak get() = state.value.weak

    private fun TestScope.world(prepare: FakeWorld.() -> Unit = {}) = FakeWorld(testScheduler).also {
        worlds += it
        it.appTraffic = 500
        it.networkType = NetworkType.CELLULAR
        it.server(a).latencyMs = 10
        it.server(b).latencyMs = 30
        it.prepare()
    }

    private fun TestScope.engine(world: FakeWorld) =
        VpnEngine(backgroundScope, world, world, world, listOf(a, b).map { ServerRef(it, "key") }, emptySet(), world).also { runCurrent() }

    /** An engine that has been connected to [a] for a while. */
    private fun TestScope.connected(visible: Boolean = true, prepare: FakeWorld.() -> Unit = {}): Pair<FakeWorld, VpnEngine> {
        val world = world(prepare)
        val engine = engine(world)
        engine.connect()
        engine.setUiVisible(visible)
        settle(30_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, world.upServer)
        world.clearHistory()
        return world to engine
    }

    /** Nothing gets through any more, and the system still reports a network. */
    private fun FakeWorld.stops(vararg sites: String) {
        for (url in listOf(a, b)) server(url).apply { alive = false; apiUp = false }
        sitesUp = sites.toSet()
    }

    private fun FakeWorld.goesOn() {
        for (url in listOf(a, b)) server(url).apply { alive = true; apiUp = true }
        sitesUp = (SiteCheck.RUSSIAN + SiteCheck.FOREIGN).toSet()
    }

    private fun TestScope.states(engine: VpnEngine): List<VpnState> {
        val seen = ArrayList<VpnState>()
        backgroundScope.launch { engine.state.collect { seen += it } }
        runCurrent()
        return seen
    }

    /** Lets time pass until [condition] holds and returns how long that took; fails after [limitMs]. */
    private fun TestScope.timeUntil(limitMs: Long, condition: () -> Boolean): Long {
        val start = now
        while (!condition()) {
            assertTrue("not within $limitMs ms", now - start < limitMs)
            settle(100)
        }
        return now - start
    }

    /** Who was asked for a sign of life past the tunnel before that was taken down. */
    private fun TestScope.askedPastTheTunnel(world: FakeWorld, limitMs: Long): Set<String> {
        var asked = emptySet<String>()
        timeUntil(limitMs) {
            // Without a tunnel in the way they are pinged as a matter of course.
            if ("down" !in world.log) asked = (world.serverPings + world.siteRequests.map { it.second }).toSet()
            "down" in world.log
        }
        return asked
    }

    @After
    fun nothingWentThroughADeadTunnel() = worlds.forEach { it.assertNoViolations() }

    // ---- A pause ----------------------------------------------------------------------------------

    @Test
    fun aPauseOfFortySecondsCostsNothing() = runTest {
        for (visible in listOf(true, false)) for (seconds in listOf(5, 15, 21, 25, 30, 35, 40)) {
            val (world, engine) = connected(visible)
            val since = engine.state.value.connectedSince
            val seen = states(engine)
            world.stops()
            settle(seconds * 1_000L)
            if (visible && seconds >= 25) assertEquals("the page says what is going on", Weak.SERVERS, engine.weak)
            world.goesOn()
            settle(20_000)
            assertEquals("$visible, $seconds s", setOf(Status.CONNECTED), seen.mapTo(HashSet()) { it.status })
            assertEquals("the tunnel is the same", emptyList<String>(), world.log)
            assertNotNull(since)
            assertEquals("and so is the connection", since, engine.state.value.connectedSince)
            assertNull(engine.weak)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun aLongerPauseIsSaidAndStillCostsNoTunnel() = runTest {
        val (world, engine) = connected()
        val since = engine.state.value.connectedSince
        world.stops()
        settle(40_000)
        assertEquals(Status.CONNECTED, engine.status)
        settle(20_000)
        assertEquals("nobody can call that connected any more", Status.CONNECTING, engine.status)
        assertEquals(Weak.SERVERS, engine.weak)
        world.goesOn()
        settle(5_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptyList<String>(), world.log)
        assertEquals(since, engine.state.value.connectedSince)
    }

    @Test
    fun whatStaysSilentIsLetGoAfterALittleMoreThanAMinute() = runTest {
        for (visible in listOf(true, false)) {
            val (world, engine) = connected(visible)
            world.stops()
            val kept = timeUntil(100_000) { !world.tunnelIsUp }
            assertTrue("$visible: $kept ms", kept in 60_000L..85_000L)
            settle(5_000)
            assertEquals("offline", engine.state.value.error?.code ?: "offline")
            world.clearHistory()
            settle(9 * 60_000)
            assertEquals("the key does not come back for one more try, a knock is enough", 0, world.log.count { it.startsWith("up") })
            assertTrue("$visible: ${world.knocks.size}", world.knocks.size > 5)
            assertFalse(world.tunnelIsUp)

            world.goesOn()
            timeUntil(if (visible) 15_000 else 45_000) { engine.status == Status.CONNECTED }
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun aWhiteListIsLeftWithinHalfAMinute() = runTest {
        for (visible in listOf(true, false)) {
            val (world, engine) = connected(visible)
            world.stops(*SiteCheck.RUSSIAN.toTypedArray())
            // It lasts for hours, and the sites it lets through work as soon as the tunnel is gone.
            timeUntil(if (visible) 30_000 else 36_000) { !world.tunnelIsUp }
            settle(500)
            assertEquals("whitelist", engine.state.value.error?.code)
            assertFalse(world.tunnelIsUp)
            engine.disconnect()
            settle()
        }
    }

    // ---- Somebody answers ---------------------------------------------------------------------------

    @Test
    fun aTunnelIsRepairedSecondsAfterItsServerHasAnsweredPastIt() = runTest {
        val (world, engine) = connected()
        world.server(a).alive = false
        val start = now
        assertEquals("the sites need not be asked when a server answers", setOf(a, b), askedPastTheTunnel(world, 30_000))
        assertTrue("${now - start} ms", now - start in 20_000L..28_000L)
        world.server(a).alive = true
        settle(3_000)
        assertEquals(listOf("down", "probe a", "probe b", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertNull(engine.weak)
    }

    @Test
    fun aServerThatDoesNotHearThisDeviceIsRepairedWithoutAQuestion() = runTest {
        val (world, _) = connected { downloading = true }
        // It is there, says so every five seconds and is answered in vain. Data goes on arriving meanwhile.
        world.uplinkBlocked = true
        assertEquals(emptySet<String>(), askedPastTheTunnel(world, 42_000))
    }

    @Test
    fun whereTheServersCannotBeAskedTheSitesDecide() = runTest {
        // A phone without the internet cannot even look up their names, and that says nothing about them.
        val (offline, _) = connected { canPingOutside = false }
        offline.stops()
        settle(50_000)
        assertEquals("a pause", emptyList<String>(), offline.log)

        val (fine, _) = connected { canPingOutside = false }
        fine.server(a).alive = false
        timeUntil(45_000) { "down" in fine.log }

        val (whitelist, _) = connected { canPingOutside = false }
        whitelist.stops(*SiteCheck.RUSSIAN.toTypedArray())
        timeUntil(30_000) { "down" in whitelist.log }
    }

    @Test
    fun openingTheAppEndsTheWaitBetweenTwoQuestions() = runTest {
        val waited = listOf(false, true).map { opened ->
            val (world, engine) = connected(visible = false)
            world.stops()
            timeUntil(60_000) { world.siteRequests.isNotEmpty() }
            settle(8_000)
            // The internet is back, and the server is not.
            world.goesOn()
            world.server(a).apply { alive = false; apiUp = false }
            world.clearHistory()
            settle(1_000)
            engine.setUiVisible(opened)
            timeUntil(45_000) { "down" in world.log }
        }
        assertTrue("$waited", waited[1] <= 10_000 && waited[1] + 10_000 < waited[0])
    }

    @Test
    fun underProtectionASilentTunnelIsRepairedAsEverAndNobodyIsAsked() = runTest {
        val (world, engine) = connected { holdOnBreak = true }
        world.stops()
        settle(28_000)
        assertEquals(emptyList<String>(), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptySet<String>(), askedPastTheTunnel(world, 5_000))
        assertEquals(listOf("down", "probe a", "probe b"), world.log.take(3))
    }

    // ---- Who is waited for ---------------------------------------------------------------------------

    @Test
    fun aSilentServerIsNotWaitedForOnceAnotherHasAnswered() = runTest {
        val (world, _) = connected { holdOnBreak = true }
        world.server(a).apply { alive = false; apiUp = false }
        timeUntil(40_000) { "down" in world.log }
        val without = timeUntil(5_000) { "enroll b" in world.log }
        assertTrue("$without ms without a connection", without <= 1_800)
    }

    @Test
    fun aServerThatIsMerelySlowerIsNotLeft() = runTest {
        // Its way is as long as it always was, or it has grown and nobody could know.
        for ((before, after) in listOf(700L to 700L, 10L to 700L)) {
            val world = world { holdOnBreak = true; pinnedServer = a; server(a).rttMs = before }
            val engine = engine(world)
            engine.connect()
            settle(30_000)
            engine.selectServer(null)
            settle(5_000)
            assertEquals(a, world.upServer)
            world.clearHistory()
            world.server(a).apply { alive = false; rttMs = after }
            timeUntil(40_000) { world.log.any { it.startsWith("up") } }
            assertEquals("$before to $after ms: it gets its repair", "up a", world.log.last())
            engine.disconnect()
            settle()
        }
    }

    // ---- The first start ------------------------------------------------------------------------------

    @Test
    fun theFirstStartOnAVerySlowNetworkShowsNoError() = runTest {
        // A question takes two round trips, so none is answered within the four seconds it usually gets.
        // The sites have no more than that either, so they cannot tell it from no internet at all.
        val world = world {
            for (url in listOf(a, b)) server(url).rttMs = 2_500
            sitesUp = emptySet()
        }
        val engine = engine(world)
        engine.setUiVisible(true)
        val seen = states(engine)
        engine.connect()
        timeUntil(20_000) { engine.status == Status.CONNECTED }
        assertEquals(listOf(Status.CONNECTING, Status.CONNECTED), seen.map { it.status }.distinct())
    }

    @Test
    fun theFirstStartBehindAWhiteListIsExplainedWithoutTheLongerWait() = runTest {
        val world = world { stops(*SiteCheck.RUSSIAN.toTypedArray()) }
        val engine = engine(world)
        engine.connect()
        timeUntil(8_200) { engine.state.value.error?.code == "whitelist" }
    }

    // ---- A tap ----------------------------------------------------------------------------------------

    @Test
    fun anotherServerIsConnectingFromTheMomentItIsChosen() = runTest {
        val (world, engine) = connected { downCostMs = 150; upCostMs = 150 }
        engine.selectServer(b)
        runCurrent()
        assertEquals("the old tunnel is still on its way down", listOf("down"), world.log)
        assertEquals(Status.CONNECTING, engine.status)
        settle(2_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, world.upServer)
    }
}
