package app.strekoza.vpn.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.amnezia.awg.crypto.KeyPair
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * No tunnel without an answer: a server gets one once it has answered a knock past any tunnel, and
 * what happens where the knocks cannot be sent, stay without an answer or promise too much.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineKnockTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"
    private val c = "https://c.example.com"

    private val worlds = ArrayList<FakeWorld>()

    /** A device that holds parameters for [urls], went to the first of them the last time, and trusts knocks as far as [trust]. */
    private fun TestScope.world(vararg urls: String = arrayOf(a, b), trust: Int = 1, prepare: FakeWorld.() -> Unit = {}) = FakeWorld(testScheduler).also { world ->
        worlds += world
        world.networkType = NetworkType.CELLULAR
        val keys = KeyPair()
        world.writeSecret(VpnEngine.SECRET_IDENTITY, keys.privateKey.toBase64())
        val store = EnrollmentStore(world, emptySet())
        for ((index, url) in urls.withIndex()) {
            world.server(url).latencyMs = 40L + 20 * index
            store.put(EnrollResponse.parse(world.enrollBody(world.server(url)), url, emptySet(), keys.publicKey.toBase64()))
        }
        world.lastServer = urls[0]
        world.askServersAt = world.wallMs() + 24 * 60 * MINUTE
        world.autoConnect = false
        world.knockTrust = trust
        world.prepare()
    }

    private fun TestScope.engine(world: FakeWorld, vararg urls: String = arrayOf(a, b), visible: Boolean = true) =
        VpnEngine(backgroundScope, world, world, world, urls.map { ServerRef(it, "key") }, emptySet(), world).also {
            it.setUiVisible(visible)
            runCurrent()
        }

    private fun TestScope.connected(world: FakeWorld, vararg urls: String = arrayOf(a, b), visible: Boolean = true): VpnEngine {
        val engine = engine(world, *urls, visible = visible)
        engine.connect()
        settle(5_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, world.upServer)
        world.clearHistory()
        return engine
    }

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private val TestScope.now: Long get() = testScheduler.currentTime
    private val VpnEngine.status get() = state.value.status

    /** Lets time pass until [condition] holds and returns how long that took; fails after [limitMs]. */
    private fun TestScope.timeUntil(limitMs: Long, condition: () -> Boolean): Long {
        val start = now
        while (!condition()) {
            assertTrue("not within $limitMs ms", now - start < limitMs)
            settle(10)
        }
        return now - start
    }

    /** When tunnels came up, and to whom. */
    private fun FakeWorld.ups() = timeline.filter { it.second.startsWith("up ") }.map { it.first to it.second.removePrefix("up ") }

    /** The port of the tunnel is closed everywhere, the web ports are not. */
    private fun FakeWorld.udpBlocked(blocked: Boolean = true) = listOf(a, b, c).forEach { server(it).alive = !blocked }

    private fun FakeWorld.silent(silent: Boolean = true) {
        for (url in listOf(a, b, c)) server(url).apply { alive = !silent; apiUp = !silent }
        sitesUp = if (silent) SiteCheck.RUSSIAN.toSet() else (SiteCheck.RUSSIAN + SiteCheck.FOREIGN).toSet()
    }

    @After
    fun nothingWentTheWrongWay() = worlds.forEach { it.assertNoViolations() }

    // ---- The start --------------------------------------------------------------------------------

    @Test
    fun theUsualStartKnocksOnceAndAtNobodyElse() = runTest {
        val world = world()
        val engine = engine(world)
        engine.connect()
        val tookMs = timeUntil(1_000) { engine.status == Status.CONNECTED }
        assertEquals(listOf(0L to "a"), world.knocks)
        assertEquals("the tunnel follows the answer", listOf(40 + Handshake.REST_MS to "a"), world.ups())
        assertTrue("$tookMs ms", tookMs <= 40 + FakeWorld.USUAL_DELAY_MS + 60)
        settle(MINUTE)
        assertEquals("a tunnel that works needs no knocks", 1, world.knocks.size)
    }

    @Test
    fun theOtherServerTakesOverWhenTheLastOneIsDead() = runTest {
        val world = world { server(a).apply { alive = false; apiUp = false } }
        val engine = engine(world)
        engine.connect()
        val tookMs = timeUntil(2_000) { engine.status == Status.CONNECTED }
        assertEquals(listOf(0L to "a", 300L to "b"), world.knocks)
        assertEquals("no tunnel to the dead one", listOf("b"), world.ups().map { it.second })
        assertTrue("$tookMs ms", tookMs <= 300 + 60 + FakeWorld.USUAL_DELAY_MS + 60)
        // The knock at the dead one ends in silence, and that is remembered.
        settle(15_000)
        engine.disconnect()
        settle()
        world.clearHistory()
        engine.connect()
        settle()
        assertEquals("b", world.knocks.first().second)
    }

    @Test
    fun aServerThatIsMerelySlowerIsNotBlamed() = runTest {
        val world = world { server(a).latencyMs = 900 }
        val engine = engine(world)
        engine.connect()
        settle(2_000)
        assertEquals(b, world.upServer)
        assertFalse(engine.state.value.servers.any { it.status == ServerStatus.DOWN })
        assertFalse(world.logged.any { "a.example.com failed" in it })
    }

    @Test
    fun theOnlyServerTheNetworkLetsThroughIsFoundAtTheFirstAttempt() = runTest {
        val urls = arrayOf(a, b, c)
        val world = world(*urls) { silent(); server(c).alive = true }
        val engine = engine(world, *urls)
        engine.connect()
        val tookMs = timeUntil(2_000) { engine.status == Status.CONNECTED }
        assertEquals(c, world.upServer)
        assertEquals(1, world.ups().size)
        assertTrue("$tookMs ms", tookMs <= 1_000)
    }

    @Test
    fun aLostKnockIsRepeatedAfterASecond() = runTest {
        val world = world(a) { server(a).rttMs = 80; firstLostRetryMs = 0 }
        val engine = engine(world, a)
        engine.connect()
        timeUntil(2_000) { world.tunnelIsUp }
        assertEquals(listOf(1_080 + Handshake.REST_MS to "a"), world.ups())
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("repeated within the same knock", 1, world.knocks.size)
    }

    @Test
    fun aVerySlowNetworkGetsItsTime() = runTest {
        for (rttMs in listOf(700L, 1_500L, 3_000L)) {
            val world = world { for (url in listOf(a, b)) server(url).rttMs = rttMs }
            val engine = engine(world)
            val from = now
            engine.connect()
            val tookMs = timeUntil(20_000) { engine.status == Status.CONNECTED }
            assertTrue("$rttMs: $tookMs ms", tookMs <= 2 * rttMs + 400)
            assertEquals(1, world.ups().size)
            assertTrue(world.ups().single().first - from >= rttMs)
            engine.disconnect()
            settle()
        }
    }

    // ---- A knock is a promise, not a condition ----------------------------------------------------

    @Test
    fun withoutAWayToKnockEverythingIsAsItWas() = runTest {
        for (trust in listOf(0, 1)) {
            val world = world(trust = trust) { knockFate = Knock.Unsent }
            val from = now
            val engine = engine(world)
            engine.connect()
            settle(100)
            assertEquals("no time is lost", listOf(from to "a"), world.ups())
            settle()
            assertEquals(Status.CONNECTED, engine.status)
            assertEquals("nothing has been learned from it", trust, world.knockTrust)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun aDeviceWhoseKnocksAreNeverAnsweredConnectsAnyway() = runTest {
        val world = world(trust = 0) { knockFate = Knock.Silent }
        val engine = engine(world)
        val took = ArrayList<Long>()
        repeat(4) {
            engine.connect()
            took += timeUntil(10_000) { engine.status == Status.CONNECTED }
            engine.disconnect()
            settle(11 * MINUTE)
        }
        // Every server is knocked at and asked for parameters before a tunnel is started without an answer.
        assertTrue("$took", took[0] <= 9_500 && took[1] <= 9_500)
        assertTrue("then they are given up: $took", took[2] <= 500 && took[3] <= 500)
        assertEquals(-2, world.knockTrust)
        // Somebody answers after all, while the page is looking for a server.
        world.silent()
        engine.connect()
        settle(MINUTE)
        world.silent(false)
        world.knockFate = null
        timeUntil(30_000) { engine.status == Status.CONNECTED }
        assertEquals("and they count again", 1, world.knockTrust)
    }

    /** The knocks have worked on this device, and then something breaks them for good, on a network that hides the web ports as well. */
    @Test
    fun aDeviceWhoseKnocksHaveStoppedWorkingConnectsAnyway() = runTest {
        for (pinned in listOf(null, b)) for (asked in listOf(false, true)) for (sites in listOf(SiteCheck.RUSSIAN + SiteCheck.FOREIGN, SiteCheck.RUSSIAN)) {
            val case = "pinned=$pinned asked=$asked ${sites.size} sites"
            val world = world { pinnedServer = pinned; lastServer = b }
            val engine = engine(world)
            engine.connect()
            settle(MINUTE)
            engine.disconnect()
            settle()
            world.knockFate = Knock.Silent
            world.sitesUp = sites.toSet()
            // Behind a white list the servers take turns.
            if (!asked) world.server(a).alive = false
            for (url in listOf(a, b)) world.server(url).apply { apiUp = false; nextPings += List(2_000) { Ping.Silent } }
            engine.connect()
            settle(MINUTE)
            assertFalse(case, world.tunnelIsUp)
            settle(12_000)
            // By itself after a while, and at once for somebody who asks.
            if (asked) engine.connect()
            timeUntil(if (asked) 40_000 else 22 * MINUTE) { engine.status == Status.CONNECTED }
            engine.disconnect()
            settle()
        }
    }

    /** And where nothing works, that costs next to nothing. */
    @Test
    fun aDeadNetworkGetsATunnelToEachServerInHalfAnHour() = runTest {
        for (sites in listOf(SiteCheck.RUSSIAN + SiteCheck.FOREIGN, SiteCheck.RUSSIAN, emptyList())) {
            val world = world { silent(); sitesUp = sites.toSet() }
            val engine = engine(world)
            engine.connect()
            settle(MINUTE)
            assertEquals("not at once", emptyList<Any>(), world.ups())
            var keyMs = 0L
            repeat(4 * 60 * 60) {
                // Asking again and again changes nothing.
                if (it % 600 == 0) engine.connect()
                settle(1_000)
                if (world.tunnelIsUp) keyMs += 1_000
            }
            for (label in listOf("a", "b")) {
                val at = world.ups().filter { it.second == label }.map { it.first }
                assertTrue("$sites: $at", at.size in 1..9 && at.zipWithNext().all { (one, next) -> next - one >= 30 * MINUTE })
            }
            assertTrue("$sites: $keyMs ms", keyMs <= 16 * 13_000)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun aKnockThatFailsInAnUnexpectedWayIsOneThatCouldNotBeSent() = runTest {
        val world = world { knockFailure = IllegalStateException("no such thing on this device") }
        val engine = engine(world)
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf(0L to "a"), world.ups())
    }

    @Test
    fun theServerRestsBetweenTheLastQuestionAndTheTunnel() = runTest {
        // The first question took this long, and the second one was on its heels when the answer came.
        val world = world { server(a).latencyMs = 1_005 }
        val engine = engine(world, a)
        engine.connect()
        timeUntil(3_000) { engine.status == Status.CONNECTED }
        assertEquals(listOf(1_005 + Handshake.REST_MS to "a"), world.ups())
    }

    @Test
    fun aNetworkThatTreatsTheTwoDifferentlyIsFoundOutByOneTunnel() = runTest {
        val world = world { knockFate = Knock.Silent }
        val engine = engine(world)
        engine.connect()
        val tookMs = timeUntil(15_000) { engine.status == Status.CONNECTED }
        assertTrue("$tookMs ms", tookMs <= 12_000)
        assertEquals("one is enough", 1, world.ups().size)
        // For a while tunnels are started without asking there.
        engine.disconnect()
        settle()
        world.clearHistory()
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptyList<Any>(), world.knocks)
        // On another network the knocks are as good as ever.
        engine.disconnect()
        settle()
        world.clearHistory()
        world.knockFate = null
        engine.onNetworkChanged()
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("a", world.knocks.first().second)
    }

    @Test
    fun aClosedTunnelPortCostsOneTunnelInTenMinutes() = runTest {
        val world = world { udpBlocked() }
        val engine = engine(world)
        engine.connect()
        settle(35 * MINUTE)
        val ups = world.ups().map { it.first }
        assertTrue("$ups", ups.size in 3..4)
        assertTrue("$ups", ups.zipWithNext().all { (one, other) -> other - one >= 10 * MINUTE })
        assertEquals("in turn", setOf("a", "b"), world.ups().mapTo(HashSet()) { it.second })
        assertEquals(Status.ERROR, engine.status)
        // The person may want to know it now.
        world.clearHistory()
        engine.connect()
        settle(30_000)
        assertEquals(1, world.ups().size)
        // And so does a new network.
        world.clearHistory()
        engine.onNetworkChanged()
        settle(30_000)
        assertEquals(1, world.ups().size)
    }

    @Test
    fun aServerThatPromisesTooMuchIsKnockedAtAgainAndThenLeft() = runTest {
        val world = world { knockFate = Knock.Answered(40); udpBlocked() }
        val engine = engine(world)
        engine.connect()
        settle(MINUTE)
        val first = world.ups()
        assertEquals("a second time, because packets get lost", listOf("a", "a"), first.take(2).map { it.second })
        assertEquals("b", first[2].second)
        // It has answered with these very parameters: new ones would change nothing.
        assertTrue(world.log.indexOf("enroll a").let { it < 0 || it > world.log.indexOf("up b") })
    }

    @Test
    fun aTunnelWhoseFirstMessageGotLostIsStartedAgain() = runTest {
        // The knock is answered; what the engine in the tunnel says is not, until the next one.
        val world = world(a) { knockFate = Knock.Answered(40); server(a).alive = false }
        val engine = engine(world, a)
        engine.connect()
        timeUntil(7_000) { world.ups().size == 2 }
        world.server(a).alive = true
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptyList<String>(), world.log.filter { it.startsWith("enroll") })
    }

    /**
     * On Android the first message is lost more often than not: the library sends it before it has protected
     * the socket, and so into the tunnel itself. The next one follows after five seconds and up to a third.
     */
    @Test
    fun theSecondMessageGetsTheTimeToBeAnswered() = runTest {
        val world = world(a) { knockFate = Knock.Answered(40); firstLostRetryMs = 5_334; server(a).rttMs = 900 }
        val engine = engine(world, a)
        engine.connect()
        val tookMs = timeUntil(20_000) { engine.status == Status.CONNECTED }
        assertEquals("one tunnel, which stays", 1, world.ups().size)
        assertEquals(0, world.log.count { it == "down" })
        assertTrue("$tookMs ms", tookMs <= 8_000)
    }

    // ---- While traffic is held --------------------------------------------------------------------

    @Test
    fun aHeldTunnelStaysUpAndNobodyKnocks() = runTest {
        val world = world { holdOnBreak = true }
        val engine = connected(world)
        world.silent()
        var bareMs = 0L
        repeat(10 * 60) {
            settle()
            if (!world.tunnelIsUp) bareMs += 1_000
        }
        assertTrue("$bareMs ms", bareMs <= 60_000)
        assertEquals(emptyList<Any>(), world.knocks)
        world.silent(false)
        timeUntil(MINUTE) { engine.status == Status.CONNECTED }
        assertEquals(emptyList<Any>(), world.knocks)
    }

    @Test
    fun aHoldThatIsSwitchedOnDuringAKnockTakesATunnelAtOnce() = runTest {
        val world = world()
        val engine = connected(world)
        world.silent()
        timeUntil(3 * MINUTE) { !world.tunnelIsUp }
        timeUntil(3 * MINUTE) { engine.status == Status.CONNECTING && world.knocks.isNotEmpty() }
        engine.setHoldOnBreak(true)
        timeUntil(60_000) { world.tunnelIsUp }
    }

    // ---- The end of a block -----------------------------------------------------------------------

    @Test
    fun theEndOfABlockIsNoticedWithoutATunnel() = runTest {
        for (visible in listOf(true, false)) {
            val world = world()
            val engine = connected(world, visible = visible)
            world.udpBlocked()
            settle(20 * MINUTE)
            assertFalse(world.tunnelIsUp)
            world.clearHistory()
            world.udpBlocked(false)
            val tookMs = timeUntil(2 * MINUTE) { engine.status == Status.CONNECTED }
            assertTrue("visible $visible: $tookMs ms", tookMs <= if (visible) 8_000 else 65_000)
            assertEquals(1, world.ups().size)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun anAppThatNobodyLooksAtRarelyWakesTheDevice() = runTest {
        for (trouble in listOf<FakeWorld.() -> Unit>({ udpBlocked() }, { silent() })) {
            val world = world()
            val engine = connected(world, visible = false)
            world.trouble()
            settle(30 * MINUTE)
            world.clearHistory()
            settle(60 * MINUTE)
            val times = (world.knocks.map { it.first } + world.timeline.map { it.first }).sorted()
            val wakeUps = times.filterIndexed { i, at -> i == 0 || at - times[i - 1] > 2_000 }.size
            assertTrue("$wakeUps an hour", wakeUps <= 180)
            engine.disconnect()
            settle()
        }
    }

    // ---- A server that has forgotten this device --------------------------------------------------

    @Test
    fun aServerThatForgotTheDeviceIsAskedForParametersWithoutATunnel() = runTest {
        val world = world(a) { server(a).run { alive = false; onEnrolled = { alive = true } } }
        val engine = engine(world, a)
        engine.connect()
        val tookMs = timeUntil(10_000) { engine.status == Status.CONNECTED }
        // Without the knocks it took 5.5 s until the question alone.
        assertTrue("$tookMs ms", tookMs <= 3_500)
        assertEquals(listOf("enroll a", "up a"), world.log.filterNot { it.startsWith("probe") })
    }

    @Test
    fun aServerThatForgotTheDeviceInTheMiddleIsHealedAsWell() = runTest {
        val world = world(a) { appTraffic = 500 }
        val engine = connected(world, a)
        world.server(a).run { alive = false; onEnrolled = { alive = true } }
        timeUntil(40_000) { engine.status != Status.CONNECTED }
        timeUntil(40_000) { engine.status == Status.CONNECTED }
        assertEquals(listOf("down", "enroll a", "up a"), world.log.filterNot { it.startsWith("probe") })
    }

    // ---- What happens in the middle ---------------------------------------------------------------

    @Test
    fun nothingIsSentAfterStop() = runTest {
        for (afterMs in listOf(0L, 10L, 299L, 301L, 1_500L, 2_750L, 4_000L, 9_000L, 13_000L, 61_000L)) for (trouble in listOf<FakeWorld.() -> Unit>({ udpBlocked() }, { silent() })) {
            val world = world { trouble() }
            val engine = engine(world)
            engine.connect()
            settle(afterMs)
            engine.disconnect()
            runCurrent()
            assertEquals(Status.DISCONNECTED, engine.status)
            world.clearHistory()
            settle(5 * MINUTE)
            assertEquals("$afterMs", emptyList<Any>(), world.knocks + world.log)
        }
    }

    @Test
    fun aPauseEndsTheKnocksAndItsEndKnocksAgain() = runTest {
        val world = world { udpBlocked() }
        val engine = engine(world)
        engine.connect()
        settle(1_500)
        engine.pause(5 * MINUTE)
        runCurrent()
        world.clearHistory()
        settle(5 * MINUTE - 1_000)
        assertEquals(emptyList<Any>(), world.knocks)
        world.udpBlocked(false)
        timeUntil(5_000) { engine.status == Status.CONNECTED }
        assertEquals("a", world.knocks.first().second)
    }

    @Test
    fun aNewNetworkIsAskedAtOnce() = runTest {
        val world = world { udpBlocked() }
        val engine = engine(world)
        engine.connect()
        settle(1_600)
        assertEquals(Status.CONNECTING, engine.status)
        world.clearHistory()
        world.udpBlocked(false)
        engine.onNetworkChanged()
        val tookMs = timeUntil(3_000) { engine.status == Status.CONNECTED }
        assertTrue("$tookMs ms", tookMs <= 500)
    }

    @Test
    fun withoutANetworkNobodyKnocks() = runTest {
        val world = world { online = false }
        val engine = engine(world)
        engine.connect()
        settle(5 * MINUTE)
        assertEquals(emptyList<Any>(), world.knocks + world.ups())
        world.online = true
        engine.onNetworkChanged()
        val tookMs = timeUntil(5_000) { engine.status == Status.CONNECTED }
        assertTrue("$tookMs ms", tookMs <= 1_000)
    }

    @Test
    fun aPinnedServerIsTheOnlyOneThatIsKnockedAt() = runTest {
        val world = world { pinnedServer = b; udpBlocked() }
        val engine = engine(world)
        engine.connect()
        settle(5 * MINUTE)
        assertEquals(setOf("b"), world.knocks.mapTo(HashSet()) { it.second })
        assertEquals(setOf("b"), world.ups().mapTo(HashSet()) { it.second })
        world.server(b).alive = true
        timeUntil(10_000) { engine.status == Status.CONNECTED }
        assertEquals(b, world.upServer)
    }

    @Test
    fun anotherVpnThatWasStartedMeanwhileIsNotThrownOut() = runTest {
        val world = world(a) { udpBlocked() }
        val engine = engine(world, a)
        engine.connect()
        settle(1_500)
        world.ownsSlot = false
        world.udpBlocked(false)
        settle(5_000)
        assertEquals(emptyList<Any>(), world.ups())
        assertEquals(Status.DISCONNECTED, engine.status)
    }

    // ---- The repair of a connection ---------------------------------------------------------------

    @Test
    fun aServerThatDiesIsReplacedByOneTunnel() = runTest {
        val world = world { appTraffic = 500 }
        val engine = connected(world)
        world.server(a).apply { alive = false; apiUp = false }
        timeUntil(MINUTE) { world.upServer == b }
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("none to the dead one", listOf("down", "up b"), world.log)
    }

    @Test
    fun aServerThatOnlyLostTheTunnelKeepsTheDevice() = runTest {
        val world = world { appTraffic = 500 }
        val engine = connected(world)
        world.muteAfterHandshake = true
        timeUntil(MINUTE) { "down" in world.log }
        world.muteAfterHandshake = false
        timeUntil(5_000) { engine.status == Status.CONNECTED && world.tunnelIsUp }
        assertEquals("it answers first", a, world.upServer)
        assertEquals("a", world.knocks.first().second)
    }

    @Test
    fun aSearchWithoutATunnelIsKnownToTheSystem() = runTest {
        val world = world { udpBlocked() }
        val engine = engine(world, visible = false)
        val waits = ArrayList<WaitReason?>()
        backgroundScope.launch { engine.waiting.collect { waits += it } }
        engine.connect()
        settle(4_900)
        assertNull("a short one needs nothing", waits.last())
        settle(200)
        assertEquals(WaitReason.SEARCH, waits.last())
        world.udpBlocked(false)
        timeUntil(3 * MINUTE) { engine.status == Status.CONNECTED }
        assertNull(waits.last())
    }

    private companion object {
        const val MINUTE = 60_000L
    }
}
