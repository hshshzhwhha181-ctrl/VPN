package app.strekoza.vpn.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.amnezia.awg.crypto.KeyPair
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Several servers: choosing one, moving on when it fails, avoiding it for a while, coming back.
 * Like [VpnEngineTest] this runs the real engine against [FakeWorld] in virtual time.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineFailoverTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"
    private val c = "https://c.example.com"
    private val fleetKey = "fleet-key"

    private val worlds = ArrayList<FakeWorld>()

    private fun TestScope.world() = FakeWorld(testScheduler).also { worlds += it }

    private fun TestScope.fleet(world: FakeWorld, vararg urls: String, pins: Set<String> = emptySet()) =
        VpnEngine(backgroundScope, world, world, world, urls.map { ServerRef(it, fleetKey) }, pins, world).also { runCurrent() }

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    /** Lets time pass until [condition] holds, but no longer than [limitMs]. */
    private fun TestScope.settleUntil(limitMs: Long, condition: () -> Boolean) {
        val end = testScheduler.currentTime + limitMs
        while (!condition() && testScheduler.currentTime < end) settle(100)
    }

    private fun TestScope.settleUntil(timeMs: Long) = settle(timeMs - testScheduler.currentTime)

    private val TestScope.now: Long get() = testScheduler.currentTime

    private val VpnEngine.status get() = state.value.status
    private val VpnEngine.error get() = state.value.error
    private val VpnEngine.activeUrl get() = state.value.server.url
    private fun VpnEngine.entry(url: String) = state.value.servers.single { it.url == url }
    private fun VpnEngine.statusOf(url: String) = entry(url).status

    /** When something was measured is the business of [VpnEngineFeaturesTest]. */
    private val ServerEntry.timeless get() = copy(latencyAt = null)

    private fun TestScope.statuses(engine: VpnEngine): List<Status> {
        val seen = ArrayList<Status>()
        backgroundScope.launch { engine.state.collect { seen += it.status } }
        runCurrent()
        return seen
    }

    @After
    fun nothingWentThroughADeadTunnel() = worlds.forEach { it.assertNoViolations() }

    // ---- Choosing a server ----------------------------------------------------------------------

    @Test
    fun fastestReachableServerWinsAndProbesRunConcurrently() = runTest {
        val world = world()
        world.server(a).latencyMs = 800
        world.server(b).latencyMs = 200
        world.server(c).latencyMs = 500
        val engine = fleet(world, a, b, c)
        assertEquals(ServerMode.AUTO, engine.state.value.serverMode)
        assertEquals(listOf(a, b, c), engine.state.value.servers.map { it.url })
        assertTrue(engine.state.value.servers.all { it.status == ServerStatus.UNKNOWN && it.latencyMs == null })

        engine.connect()
        // One after the other the probes would take 1.5 s. Together they take as long as the fastest
        // and the 400 ms that the others get to beat it.
        settle(1_400)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("probe a", "probe b", "probe c", "enroll b", "up b"), world.log)
        assertEquals(listOf(0L, 0L, 0L, 600L), world.timeline.take(4).map { it.first })

        assertEquals(b, engine.activeUrl)
        assertEquals("b.example.com:51820", engine.state.value.server.endpoint)
        assertEquals(
            listOf(
                // Too slow to say its name, but not to be measured past the tunnel.
                ServerEntry(a, null, null, 800, ServerStatus.AVAILABLE),
                ServerEntry(b, "Стрекоза", "Амстердам", 200, ServerStatus.ACTIVE),
                ServerEntry(c, "Стрекоза", "Амстердам", 500, ServerStatus.AVAILABLE),
            ),
            engine.state.value.servers.map { it.timeless },
        )
        assertEquals(ServerRef(b, fleetKey), world.requests.single().server)
        assertEquals(b, world.lastServer)
    }

    /** The first start asks everybody but waits for the fast ones only. If those are no use, that is no error yet. */
    @Test
    fun aSlowServerIsWaitedForOnceTheFastOnesAreNoUse() = runTest {
        fun full() = VpnFailure(ErrorCode.POOL_EXHAUSTED, retryable = true)
        for ((limitMs, trouble) in listOf<Pair<Long, FakeWorld.FakeServer.() -> Unit>>(3_400L to { enrollFailure = full() }, 6_200L to { alive = false })) {
            val world = world()
            world.server(a).apply { latencyMs = 40; trouble() }
            world.server(b).latencyMs = 900
            val engine = fleet(world, a, b)
            val seen = statuses(engine)
            engine.connect()
            settle(limitMs)
            assertEquals("${world.timeline}", Status.CONNECTED, engine.status)
            assertEquals(b, engine.activeUrl)
            assertFalse(Status.ERROR in seen)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun equallyFastServersAreTriedInTheOrderTheyAreKnown() = runTest {
        val world = world()
        val engine = fleet(world, c, a, b)
        engine.connect()
        settle()
        assertEquals(c, engine.activeUrl)
    }

    @Test
    fun serversAreTriedInOrderOfLatencyUntilOneCompletesAHandshake() = runTest {
        val world = world()
        world.server(a).latencyMs = 30
        world.server(b).apply { latencyMs = 10; alive = false }
        world.server(c).apply { latencyMs = 20; enrollFailure = VpnFailure(ErrorCode.SERVER_ERROR, retryable = true) }
        val engine = fleet(world, a, b, c)
        val seen = statuses(engine)

        engine.connect()
        settle(500)
        assertEquals("the server being tried is the one shown", b, engine.activeUrl)
        assertEquals(ServerStatus.ACTIVE, engine.statusOf(b))
        settle(2_200)
        assertEquals(listOf("probe a", "probe b", "probe c", "enroll b"), world.log)
        settle(1_000)

        // b answered over HTTPS but never on UDP: three knocks, then on to c (whose API fails), then a.
        assertEquals(listOf("probe a", "probe b", "probe c", "enroll b", "enroll c", "enroll a", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, engine.activeUrl)
        assertNull(engine.error)
        assertEquals(listOf(ServerStatus.ACTIVE, ServerStatus.DOWN, ServerStatus.DOWN), listOf(a, b, c).map { engine.statusOf(it) })
        assertFalse("moving between servers is not an error the user has to see", Status.ERROR in seen)
        assertEquals("10.66.0.7", engine.state.value.assignedIp)
    }

    // ---- Going straight to the last server ------------------------------------------------------------

    /** The process dies, and the app is opened again after [awayMs]. */
    private fun TestScope.restarted(world: FakeWorld, vararg urls: String, awayMs: Long = 60_000): VpnEngine {
        settle(awayMs)
        world.processRestarted()
        return fleet(world, *urls)
    }

    @Test
    fun newServersReachTheDeviceWithinADay() = runTest {
        val world = world()
        fleet(world, a).run { connect(); settle(); disconnect() }
        world.server(a).advertised = listOf(a, c)
        world.server(c).latencyMs = 10

        val same = restarted(world, a)
        same.connect()
        settle()
        assertEquals("nobody is asked on the same day", listOf("up a"), world.log)
        same.disconnect()

        val next = restarted(world, a, awayMs = 24 * 60 * 60_000L)
        next.connect()
        settle()
        assertEquals(listOf("probe a", "probe c", "enroll c", "up c"), world.log)
        assertEquals(listOf(a, c), next.state.value.servers.map { it.url })
        next.disconnect()

        val later = restarted(world, a)
        later.connect()
        settle()
        assertEquals("and then not again for a day", listOf("up c"), world.log)
    }

    /** A clock that was wrong when the servers were asked must not put off the next time for years. */
    @Test
    fun aClockSetBackDoesNotKeepNewServersAway() = runTest {
        val world = world()
        fleet(world, a).run { connect(); settle(); disconnect() }
        world.sleptMs -= 365 * 24 * 60 * 60_000L
        val engine = restarted(world, a)
        engine.connect()
        settle()
        assertEquals(listOf("probe a", "up a"), world.log)
    }

    @Test
    fun whatAServerIsCalledOutlivesTheProcess() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 10; advertised = listOf(a, b) }
        world.server(b).apply { latencyMs = 30; name = "Вторая"; location = "Рига" }
        fleet(world, a).run { connect(); settle(); disconnect() }

        val engine = restarted(world, a)
        assertEquals("Вторая" to "Рига", engine.entry(b).run { name to location })
        engine.connect()
        settle()
        assertEquals("b has not been asked", listOf("up a"), world.log)
        assertEquals("Вторая" to "Рига", engine.entry(b).run { name to location })
    }

    @Test
    fun aServerTooSlowToSayItsNameIsGivenTheTimeOnceADay() = runTest {
        val world = world()
        world.server(a).latencyMs = 1_000
        world.server(b).latencyMs = 100
        fleet(world, a, b).run { connect(); settle(3_000); assertNull(entry(a).name); disconnect() }

        val engine = restarted(world, a, b, awayMs = 24 * 60 * 60_000L)
        engine.connect()
        settle(3_000)
        assertEquals("Стрекоза", engine.entry(a).name)
        assertEquals(b, engine.activeUrl)
        assertEquals("the time it takes, one knock at b, and no more", 1_100 + Handshake.REST_MS, world.timeline.last { it.second == "up b" }.first - world.timeline.first().first)
    }

    @Test
    fun aMuchNearerServerIsUsedFromTheNextStartOn() = runTest {
        val world = world()
        world.server(a).latencyMs = 200
        world.server(b).latencyMs = 200
        val before = fleet(world, a, b)
        before.connect()
        settle()
        // Parameters of b as well, and then back to a.
        for (url in listOf(b, a, null)) before.run { selectServer(url); settle() }
        assertEquals(a, before.activeUrl)
        before.disconnect()

        // The user has travelled to where b is.
        world.server(b).latencyMs = 20
        val first = restarted(world, a, b)
        first.connect()
        settle(60_000)
        assertEquals("a connection that works is left alone", listOf("up a"), world.log)
        first.disconnect()
        val second = restarted(world, a, b)
        second.connect()
        settle()
        assertEquals(listOf("up b"), world.log)
    }

    @Test
    fun aNearerServerWhoseTunnelIsBlockedIsNotTriedAtEveryStart() = runTest {
        val world = world()
        world.server(a).latencyMs = 200
        world.server(b).apply { latencyMs = 20; alive = false }
        val engine = fleet(world, a, b)
        engine.connect()
        settle(20_000)
        assertEquals(a, engine.activeUrl)
        repeat(5) {
            engine.disconnect()
            settle(20 * 60_000)
            world.clearHistory()
            engine.connect()
            settle(2_000)
            assertEquals(listOf("up a"), world.log)
            assertEquals(Status.CONNECTED, engine.status)
        }
    }

    @Test
    fun aServerThatForgotTheDeviceIsAskedForNewParametersAtItsNextTurn() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        fleet(world, a, b).run { connect(); settle(); disconnect() }

        world.server(a).apply { alive = false; onEnrolled = { alive = true } }
        val engine = restarted(world, a, b)
        val seen = statuses(engine)
        engine.connect()
        settle(7_000)
        assertEquals("others come first: that is quicker", listOf("probe a", "probe b", "enroll b", "up b"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertFalse(Status.ERROR in seen)

        // Minutes later b dies. Nobody waits for a tunnel with the old parameters again.
        settle(10 * 60_000)
        world.clearHistory()
        world.appTraffic = 1_000
        world.server(b).apply { alive = false; apiUp = false }
        settleUntil(45_000) { engine.activeUrl == a && engine.status == Status.CONNECTED }
        assertEquals(listOf("enroll a", "up a"), world.log.takeLast(2))
        assertFalse(world.log.dropLast(1).contains("up a"))
    }

    /** The other server is there, but it is no use either: then the first one gets its second chance in the same round. */
    @Test
    fun theLastServerWithNewParametersIsTheLastResort() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).apply { latencyMs = 30; enrollFailure = VpnFailure(ErrorCode.POOL_EXHAUSTED, retryable = true) }
        fleet(world, a, b).run { connect(); settle(); disconnect() }

        world.server(a).apply { alive = false; onEnrolled = { alive = true } }
        val engine = restarted(world, a, b)
        val seen = statuses(engine)
        engine.connect()
        settle(7_000)
        assertEquals(listOf("probe a", "probe b", "enroll b", "enroll a", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertFalse(Status.ERROR in seen)
    }

    /** Without a way past the tunnel nobody can be measured during the attempt, so it has to be short. */
    @Test
    fun aDeviceThatCannotLookPastTheTunnelAsksAfterwards() = runTest {
        val world = world().apply { canPingOutside = false }
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        fleet(world, a, b).run { connect(); settle(); disconnect() }

        world.server(a).apply { alive = false; apiUp = false }
        val engine = restarted(world, a, b)
        engine.connect()
        settle(6_000)
        assertEquals(listOf("probe a", "probe b", "enroll b", "up b"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
    }

    // ---- Cooldowns --------------------------------------------------------------------------------

    @Test
    fun failedServerIsAvoidedForTwoMinutesThenFourAndASuccessStartsOver() = runTest {
        val world = world()
        // So much faster than a that it is worth another look whenever it is allowed one.
        world.server(a).latencyMs = 130
        world.server(b).apply { latencyMs = 10; alive = false }
        val engine = fleet(world, a, b)

        fun reconnect(waitMs: Long = 14_000): List<String> {
            engine.disconnect()
            settle(100)
            world.clearHistory()
            engine.connect()
            settle(waitMs)
            assertEquals(Status.CONNECTED, engine.status)
            return world.log.toList()
        }

        /** When b was given up on in the attempt just made: there was no tunnel to it, only knocks. */
        fun failedAt() = world.timeline.last { it.second == "up a" }.first
        fun triedB() = world.knocks.any { it.second == "b" }

        engine.connect()
        settle(14_000)
        assertEquals(a, engine.activeUrl)
        val firstFailure = failedAt()

        // Inside the cooldown b is neither probed nor tried.
        assertEquals(listOf("up a"), reconnect())
        assertFalse(triedB())
        assertEquals(ServerStatus.DOWN, engine.statusOf(b))
        settleUntil(firstFailure + 119_000)
        assertEquals(listOf("up a"), reconnect())

        // Two minutes after the failure it gets another chance, and fails again: four minutes now.
        settleUntil(firstFailure + 135_000)
        assertEquals(listOf("probe a", "probe b", "up a"), reconnect())
        assertTrue(triedB())
        val secondFailure = failedAt() + 12_000
        settleUntil(secondFailure + 225_000)
        assertEquals(listOf("up a"), reconnect())
        assertFalse(triedB())
        settleUntil(secondFailure + 241_000)
        world.server(b).alive = true
        engine.disconnect()
        settle(100)
        world.clearHistory()
        engine.connect()
        settle(1_000)
        // Its parameters are minutes old by now and got no answer twice, so it is asked for them first.
        assertEquals(listOf("probe a", "probe b", "enroll b", "up b"), world.log)
        assertEquals(b, engine.activeUrl)
        assertEquals(ServerStatus.ACTIVE, engine.statusOf(b))

        // The success wiped the slate: the next failure costs two minutes again, not eight.
        world.server(b).alive = false
        assertEquals(listOf("up a"), reconnect())
        assertTrue(triedB())
        // By then it is certain that it was not just slower than a.
        val thirdFailure = failedAt() + 12_000
        settleUntil(thirdFailure + 100_000)
        assertEquals(listOf("up a"), reconnect())
        assertFalse(triedB())
        settleUntil(thirdFailure + 125_000)
        assertEquals(listOf("probe a", "probe b", "up a"), reconnect())
        assertTrue(triedB())
    }

    @Test
    fun serverThatFailsItsProbeIsAvoidedToo() = runTest {
        val world = world()
        world.server(a).latencyMs = 30
        world.server(b).apply { latencyMs = 10; probeFailure = VpnFailure(ErrorCode.SERVER_ERROR, retryable = true) }
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        assertEquals(a, engine.activeUrl)
        assertEquals(ServerEntry(b, null, null, null, ServerStatus.DOWN), engine.entry(b).timeless)

        engine.disconnect()
        settle(60_000)
        world.clearHistory()
        // The next connection has to ask again, or it would go straight to a whatever b is like.
        world.askServersAt = null
        engine.connect()
        settle()
        assertEquals(listOf("probe a", "up a"), world.log)
    }

    @Test
    fun whenEveryServerIsDownTheCycleRepeatsWithBackoffIgnoringCooldowns() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 10; alive = false }
        world.server(b).apply { latencyMs = 20; alive = false }
        val engine = fleet(world, a, b)
        engine.setUiVisible(true)
        engine.connect()

        // Until a knock has been answered on this device its silence means little, so a tunnel is tried as well.
        settle(16_500)
        assertEquals(Status.CONNECTING, engine.status)
        settle(1_000)
        assertEquals(listOf("probe a", "probe b", "enroll a", "enroll b", "up a", "down", "up b", "down"), world.log)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("all_servers_down", engine.error?.code)
        assertEquals("текст: all_servers_down", engine.error?.message)
        assertEquals("the client keeps trying by itself", true, engine.error?.retrying)
        assertFalse(world.tunnelIsUp)
        assertEquals(listOf(ServerStatus.DOWN, ServerStatus.DOWN), listOf(a, b).map { engine.statusOf(it) })

        // Both servers are in their cooldowns now. With nothing else to try the cooldowns are
        // ignored: 5 s later both are probed and tried again. But not with a tunnel.
        val changes = ArrayList<Pair<Long, Status>>()
        backgroundScope.launch { engine.state.map { it.status }.distinctUntilChanged().collect { changes += now to it } }
        world.clearHistory()
        settle(5_500)
        assertEquals(Status.CONNECTING, engine.status)
        assertNull(engine.error)
        assertEquals(listOf("probe a", "probe b"), world.log)
        assertEquals(listOf("a", "b"), world.knocks.takeLast(2).map { it.second })

        // The pause between whole cycles doubles from 5 s up to a minute.
        settle(1_500_000)
        val pauses = changes.zipWithNext().filter { (one, _) -> one.second == Status.ERROR }.map { (one, next) -> next.first - one.first }
        assertEquals(listOf(10_000L, 20_000, 40_000, 60_000, 60_000), pauses.drop(1).take(5).map { it / 1_000 * 1_000 })
        assertTrue(pauses.drop(6).all { it / 1_000 == 60L })
        // With nothing new to hope for the tunnels follow every ten minutes.
        val tries = world.timeline.filter { it.second == "up b" }.map { it.first }
        assertEquals(world.timeline.count { it.second == "up a" }, tries.size)
        assertTrue("$tries", tries.size == 2 && tries.zipWithNext().all { (one, next) -> next - one in 600_000L..720_000L })

        // One of them returns: the next knock tells.
        world.server(b).alive = true
        settle(8_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
        assertNull(engine.error)
    }

    /** A server that is down for good must not make the client sit out the cooldown of the only other one. */
    @Test
    fun theOnlyServerThatIsThereIsTriedAgainSoon() = runTest {
        for (stored in listOf(true, false)) {
            val world = world()
            world.server(a).latencyMs = 10
            world.server(b).apply { alive = false; apiUp = false }
            if (stored) fleet(world, a, b).run { connect(); settle(); assertEquals(a, activeUrl); disconnect() }

            world.server(a).alive = false
            val engine = restarted(world, a, b)
            engine.connect()
            settleUntil(40_000) { engine.status == Status.ERROR }
            assertEquals("all_servers_down", engine.error?.code)
            world.server(a).alive = true
            // The pause before the next round takes 5 s, and b has 4 s to answer.
            settle(11_000)
            assertEquals("${world.timeline}", Status.CONNECTED, engine.status)
            engine.disconnect()
            settle()
        }
    }

    /** What a server is avoided for may be over long before its cooldown is, and then it is all there is. */
    @Test
    fun aCooldownDoesNotCountWhileTheOthersAreSilent() = runTest {
        for (canPing in listOf(true, false)) {
            val world = world().apply { canPingOutside = canPing }
            world.server(a).latencyMs = 30
            world.server(b).apply { latencyMs = 10; alive = false }
            val engine = fleet(world, a, b)
            engine.connect()
            settle(14_000)
            assertEquals("b is avoided for two minutes from here on", a, engine.activeUrl)
            engine.disconnect()
            settle()

            world.server(a).apply { alive = false; apiUp = false }
            world.server(b).alive = true
            // Where the client cannot look past the tunnel it asks afterwards; otherwise it is time to ask first.
            if (canPing) world.askServersAt = null
            engine.connect()
            settle(25_000)
            assertEquals("${world.timeline}", Status.CONNECTED, engine.status)
            assertEquals(b, engine.activeUrl)
            engine.disconnect()
            settle()
        }
    }

    /** That one is no guess of the client, so it holds whatever the others do. */
    @Test
    fun aPauseTheServerAskedForIsKeptWhileTheOthersAreSilent() = runTest {
        val world = world()
        world.server(a).latencyMs = 30
        world.server(b).apply { latencyMs = 10; enrollFailure = VpnFailure(ErrorCode.RATE_LIMITED, retryable = true, retryAfterMs = 120_000) }
        val engine = fleet(world, a, b)
        engine.connect()
        settle(5_000)
        assertEquals(a, engine.activeUrl)
        engine.disconnect()
        settle()

        world.server(a).apply { alive = false; apiUp = false }
        world.askServersAt = null
        world.clearHistory()
        engine.connect()
        settle(100_000)
        assertFalse("${world.timeline}", "enroll b" in world.log)
    }

    // ---- Watchdog ---------------------------------------------------------------------------------

    /** As on a device that cannot knock; for all the others see [silentServerIsReenrolledThenLeftForTheNextOne]. */
    @Test
    fun silentServerIsRestartedThenReenrolledThenLeftForTheNextOne() = runTest {
        val world = world().apply { knockFate = Knock.Unsent }
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        assertEquals(a, engine.activeUrl)
        val seen = statuses(engine)
        world.clearHistory()
        world.appTraffic = 1_000

        // a stops answering the tunnel; its HTTPS API still works.
        world.server(a).alive = false
        settle(15_000)
        assertEquals(emptyList<String>(), world.log)
        assertEquals(Status.CONNECTED, engine.status)

        settleUntil(20_000) { "up a" in world.log }
        val restarted = listOf("down", "probe a", "probe b", "up a")
        assertEquals("step 1: ask who is there, then restart the tunnel on the same server", restarted, world.log)
        assertEquals(Status.CONNECTING, engine.status)
        val restartedAt = world.timeline.last().first

        settleUntil(restartedAt + 5_900)
        assertEquals(restarted, world.log)
        settleUntil(restartedAt + 6_600)
        val reenrolled = restarted + listOf("down", "enroll a", "up a")
        assertEquals("step 2, 6 s later: enroll again, with the tunnel down", reenrolled, world.log)
        val reenrolledAt = world.timeline.last().first

        settleUntil(reenrolledAt + 5_900)
        assertEquals(reenrolled, world.log)
        settleUntil(reenrolledAt + 8_000)
        // Step 3, another 6 s later: a is put aside, the other servers are measured afresh
        // (with no tunnel in the way) and the best of them takes over.
        assertEquals(reenrolled + listOf("down", "probe b", "enroll b", "up b"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
        assertEquals(ServerStatus.DOWN, engine.statusOf(a))
        assertEquals(ServerStatus.ACTIVE, engine.statusOf(b))
        assertFalse("a failover is not an error", Status.ERROR in seen)
        assertNull(engine.error)

        // No flapping: a recovers, the client stays where it works and measures nothing.
        world.server(a).alive = true
        world.clearHistory()
        settle(3_600_000)
        assertEquals(emptyList<String>(), world.log)
        assertEquals(b, engine.activeUrl)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun onceConnectedTheTunnelIsHeldUpWhileEveryServerIsDown() = runTest {
        val world = world()
        world.holdOnBreak = true
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        assertEquals(a, engine.activeUrl)
        world.clearHistory()

        // Both stop answering the tunnel. a is repaired in vain, b is tried and fails as well.
        world.appTraffic = 1_000
        world.server(a).alive = false
        world.server(b).alive = false
        settleUntil(66_000) { engine.status == Status.ERROR }
        assertEquals(
            listOf("down", "probe a", "probe b", "up a", "down", "enroll a", "up a", "down", "probe b", "enroll b", "up b", "down", "up a"),
            world.log,
        )
        assertEquals(Status.ERROR, engine.status)
        assertEquals("all_servers_down", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
        assertTrue("fail closed: the last working server's tunnel is held during the pause", world.tunnelIsUp)
        assertEquals(a, world.upServer)

        // Every further cycle takes it down first, so that the probes measure the real network.
        settle(600_000)
        assertTrue(world.probes.size > 6)

        world.server(b).alive = true
        settle(100_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
        assertNull(engine.error)
    }

    /** "Проверить сейчас", or simply opening the app again, while the tunnel is held during a pause. */
    @Test
    fun retryByHandTakesTheHeldTunnelDownFirstAndHoldsItAgainAfterwards() = runTest {
        val world = world()
        world.holdOnBreak = true
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        world.appTraffic = 1_000
        for (url in listOf(a, b)) world.server(url).apply { alive = false; apiUp = false }
        settleUntil(90_000) { engine.status == Status.ERROR }
        settle(1_000)

        for (retry in listOf({ engine.connect() }, { engine.setUiVisible(true) }, { engine.connect() })) {
            assertEquals(Status.ERROR, engine.status)
            assertEquals("held during the pause", a, world.upServer)
            world.clearHistory()
            retry()
            settle(100)
            assertEquals(Status.CONNECTING, engine.status)
            assertEquals("not a word before the tunnel is out of the way", listOf("down", "probe a", "probe b"), world.log)
            settleUntil(60_000) { engine.status == Status.ERROR }
            settle(1_000)
            assertEquals(Status.ERROR, engine.status)
            assertEquals("and held again", a, world.upServer)
        }

        // Disconnecting is what ends it: the next attempt has promised nothing yet.
        engine.disconnect()
        settle()
        assertFalse(world.tunnelIsUp)
        engine.connect()
        settleUntil(60_000) { engine.status == Status.ERROR }
        settle(1_000)
        assertEquals(Status.ERROR, engine.status)
        assertFalse(world.tunnelIsUp)
    }

    @Test
    fun aHeldTunnelDoesNotOutliveTheChoiceOfAnotherServer() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).apply { latencyMs = 30; alive = false }
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        assertEquals(a, engine.activeUrl)

        engine.selectServer(b)
        settleUntil(60_000) { engine.status == Status.ERROR }
        settle(1_000)
        assertEquals(Status.ERROR, engine.status)
        // With a held, the connection would come back to a server the user has just left.
        assertFalse(world.tunnelIsUp)
        settle(5 * 60_000)
        assertEquals(1, world.log.count { it == "up a" })
    }

    @Test
    fun liftingThePinDuringAPauseKeepsTheProtection() = runTest {
        val world = world()
        world.holdOnBreak = true
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        world.pinnedServer = a
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        world.appTraffic = 1_000
        for (url in listOf(a, b)) world.server(url).apply { alive = false; apiUp = false }
        settleUntil(90_000) { engine.status == Status.ERROR }
        settle(1_000)
        assertEquals(a, world.upServer)

        engine.selectServer(null)
        settle(100)
        assertEquals(Status.CONNECTING, engine.status)
        settleUntil(60_000) { engine.status == Status.ERROR }
        settle(1_000)
        assertEquals("the same server still carries the user's trust", a, world.upServer)
    }

    /** The same without a tunnel that leads nowhere, and in half the time. */
    @Test
    fun silentServerIsReenrolledThenLeftForTheNextOne() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        val seen = statuses(engine)
        world.clearHistory()
        world.appTraffic = 1_000
        world.server(a).alive = false
        settleUntil(35_000) { "down" in world.log }
        val downAt = world.timeline.first { it.second == "down" }.first

        settleUntil(downAt + 2_600)
        assertEquals("step 1: ask who is there, and knock", listOf("down", "probe a", "probe b"), world.log)
        assertEquals(Status.CONNECTING, engine.status)
        settleUntil(downAt + 3_000)
        assertEquals("step 2: enroll again", listOf("down", "probe a", "probe b", "enroll a"), world.log)
        settleUntil(downAt + 7_000)
        assertEquals("step 3: the next one", listOf("down", "probe a", "probe b", "enroll a", "probe b", "enroll b", "up b"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
        assertEquals(ServerStatus.DOWN, engine.statusOf(a))
        assertFalse("a failover is not an error", Status.ERROR in seen)
    }

    @Test
    fun oneOfTheNextKnocksIsEnoughWhenTheServerComesBack() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        world.clearHistory()

        world.appTraffic = 1_000
        world.server(a).alive = false
        settleUntil(36_000) { "down" in world.log }
        settle(1_500)
        world.server(a).alive = true
        settle(2_000)
        assertEquals(listOf("down", "probe a", "probe b", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, engine.activeUrl)
    }

    @Test
    fun restartAloneIsEnoughWhenTheServerComesBack() = runTest {
        val world = world().apply { knockFate = Knock.Unsent }
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        world.clearHistory()

        world.appTraffic = 1_000
        world.server(a).alive = false
        settleUntil(36_000) { "up a" in world.log }
        assertEquals(listOf("down", "probe a", "probe b", "up a"), world.log)
        world.server(a).alive = true
        settle(60_000)
        assertEquals(listOf("down", "probe a", "probe b", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, engine.activeUrl)
    }

    @Test
    fun withoutNetworkNoServerIsBlamedAndNothingIsSwitched() = runTest {
        val world = world()
        world.holdOnBreak = true
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        world.clearHistory()

        world.online = false
        engine.onNetworkChanged()
        settle(1_800_000)
        assertEquals("the tunnel is left alone: no restart, no probe, no enroll", emptyList<String>(), world.log)
        assertEquals(a, engine.activeUrl)
        assertTrue(world.tunnelIsUp)

        world.online = true
        engine.onNetworkChanged()
        // The next keepalive makes the engine in the tunnel complete a new handshake.
        settle(28_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptyList<String>(), world.log)
    }

    @Test
    fun startingWithoutNetworkWaitsForOneAndPenalisesNobody() = runTest {
        val world = world().apply { online = false }
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle(100_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("offline", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
        assertEquals(0, world.requests.size)

        world.online = true
        world.clearHistory()
        engine.onNetworkChanged()
        settle(1_000)
        // Both are measured at once - neither sits in a cooldown for having been unreachable.
        assertEquals(listOf("probe a", "probe b", "enroll a", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun blockedApiDoesNotStopATunnelTheDeviceAlreadyHasParametersFor() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        engine.disconnect()
        settle(100)
        world.clearHistory()

        // HTTPS to every server is blocked now; the tunnel's UDP port is not.
        world.server(a).apiUp = false
        world.server(b).apiUp = false
        engine.connect()
        settle(400)
        assertEquals(Status.CONNECTED, engine.status)
        settle(10_000)
        assertEquals("nor do their silent web ports disturb it", listOf("up a"), world.log)
        engine.disconnect()
        settle(100)
        world.clearHistory()

        // The same when it is time to ask them first.
        world.askServersAt = null
        engine.connect()
        settle(3_900)
        assertEquals("a probe gets 4 s to answer", listOf("probe a", "probe b"), world.log)
        settle(1_000)
        assertEquals(listOf("probe a", "probe b", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("and the knock takes a moment", 4_010 + Handshake.REST_MS, world.timeline.last().first - world.timeline.first().first)

        // Four seconds for nothing: the next connections do not pay for that again.
        engine.disconnect()
        settle(30 * 60_000)
        world.clearHistory()
        engine.connect()
        settle(400)
        assertEquals(listOf("up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun unreachableApisWithNothingStoredMeanAllServersDown() = runTest {
        val world = world()
        world.server(a).apiUp = false
        world.server(b).apiUp = false
        val engine = fleet(world, a, b)
        engine.connect()
        settle(8_100)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("all_servers_down", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
        // Nobody has ever answered this device, so everybody is asked twice before it says so.
        assertEquals(listOf("probe a", "probe b", "probe a", "probe b"), world.log)
        assertEquals(listOf(ServerStatus.DOWN, ServerStatus.DOWN), listOf(a, b).map { engine.statusOf(it) })

        // The next cycle starts 5 s later and again waits out the 4 s a still does not answer in.
        world.server(b).apiUp = true
        settle(10_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
    }

    // ---- Manual mode ------------------------------------------------------------------------------

    @Test
    fun pinnedServerIsTheOnlyOneEverUsed() = runTest {
        val world = world()
        world.holdOnBreak = true
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)

        engine.selectServer(b)
        settle(100)
        assertEquals(ServerMode.MANUAL, engine.state.value.serverMode)
        assertEquals(b, world.pinnedServer)
        assertEquals(b, engine.activeUrl)
        assertEquals("choosing a server does not connect by itself", Status.DISCONNECTED, engine.status)
        assertEquals(emptyList<String>(), world.log)

        engine.connect()
        settle()
        assertEquals("no probing in manual mode: there is nothing to choose", listOf("enroll b", "up b"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(ServerStatus.ACTIVE, engine.statusOf(b))
        assertEquals(ServerStatus.UNKNOWN, engine.statusOf(a))

        // b dies. The client repairs, reports, retries - and never touches a.
        world.server(b).alive = false
        val seen = ArrayList<Pair<Long, Status>>()
        backgroundScope.launch { engine.state.collect { if (seen.lastOrNull()?.second != it.status) seen += now to it.status } }
        world.appTraffic = 1_000
        settleUntil(50_000) { engine.status == Status.ERROR }
        // Restart, new parameters, and then - having been connected - the tunnel is held up
        // through the pause, so that nothing leaks past the VPN.
        assertEquals(listOf("enroll b", "up b", "down", "probe b", "up b", "down", "enroll b", "up b", "down", "up b"), world.log)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("no_handshake", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
        assertTrue(world.tunnelIsUp)
        assertEquals(b, engine.activeUrl)

        settle(1_200_000)
        assertTrue(world.log.none { it.endsWith(" a") })
        assertTrue("it keeps retrying b", world.log.count { it == "up b" } > 10)
        // A pause is the time spent in the error state before the next attempt begins.
        val pauses = seen.zipWithNext().filter { (earlier, later) -> earlier.second == Status.ERROR && later.second == Status.CONNECTING }
            .map { (earlier, later) -> later.first - earlier.first }
        assertEquals("the backoff grows to a minute and stays there: $pauses", listOf(5_000L, 10_000, 20_000, 40_000, 60_000, 60_000), pauses.take(6))
        assertTrue(pauses.drop(6).all { it == 60_000L })
        assertTrue("the server is not flooded with enroll requests: ${world.requests.size}", world.requests.size <= 8)

        world.server(b).alive = true
        settle(100_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
        assertEquals(ServerMode.MANUAL, engine.state.value.serverMode)
    }

    @Test
    fun returningToAutomaticWhileConnectedOnlyLiftsThePin() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        world.pinnedServer = b
        val engine = fleet(world, a, b)
        assertEquals(ServerMode.MANUAL, engine.state.value.serverMode)
        engine.connect()
        settle()
        val since = engine.state.value.connectedSince
        world.clearHistory()

        engine.selectServer("")
        settle(60_000)
        assertNull(world.pinnedServer)
        assertEquals(ServerMode.AUTO, engine.state.value.serverMode)
        assertEquals("the working tunnel is not touched, not even for a faster server", emptyList<String>(), world.log)
        assertEquals(b, engine.activeUrl)
        assertEquals(since, engine.state.value.connectedSince)

        // From here on the usual automatic rules apply: when b fails, a takes over.
        world.server(b).alive = false
        settle(260_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, engine.activeUrl)
    }

    @Test
    fun selectingAnotherServerWhileConnectedSwitchesAtOnce() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        assertEquals(a, engine.activeUrl)
        world.clearHistory()

        engine.selectServer(b)
        settle()
        assertEquals("old tunnel down first, then the new server", listOf("down", "enroll b", "up b"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
        assertEquals(ServerMode.MANUAL, engine.state.value.serverMode)
        assertEquals(listOf(ServerStatus.AVAILABLE, ServerStatus.ACTIVE), listOf(a, b).map { engine.statusOf(it) })

        // Selecting what is already in use changes nothing.
        engine.selectServer(b)
        engine.selectServer("$b/")
        settle()
        assertEquals(3, world.log.size)

        // Back to a: its parameters are still stored, no new enrollment.
        engine.selectServer(a)
        settle()
        assertEquals(listOf("down", "enroll b", "up b", "down", "up a"), world.log)
        assertEquals(a, engine.activeUrl)
        assertFalse(world.userDisconnected)
    }

    @Test
    fun pinningTheServerInUseKeepsTheTunnel() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        world.clearHistory()

        engine.selectServer(a)
        settle()
        assertEquals(emptyList<String>(), world.log)
        assertEquals(ServerMode.MANUAL, engine.state.value.serverMode)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun unknownSelectionIsIgnored() = runTest {
        val world = world()
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        world.clearHistory()
        val before = engine.state.value

        for (bad in listOf("https://elsewhere.example.com", "not a url", "javascript:alert(1)", c, "x".repeat(5_000))) engine.selectServer(bad)
        settle()
        assertEquals(before, engine.state.value)
        assertNull(world.pinnedServer)
        assertEquals(emptyList<String>(), world.log)
    }

    @Test
    fun leavingManualModeDuringARetryPauseStartsOverWithAllServers() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).apply { latencyMs = 30; alive = false }
        world.pinnedServer = b
        val engine = fleet(world, a, b)
        engine.connect()
        settle(13_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("no_handshake", engine.error?.code)
        world.clearHistory()

        engine.selectServer(null)
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, engine.activeUrl)
        assertEquals(ServerMode.AUTO, engine.state.value.serverMode)
    }

    @Test
    fun pinThatIsNoLongerAKnownServerFallsBackToAutomatic() = runTest {
        val world = world()
        world.pinnedServer = c
        val engine = fleet(world, a, b)
        assertEquals(ServerMode.AUTO, engine.state.value.serverMode)
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("probe a", "probe b", "enroll a", "up a"), world.log)
    }

    // ---- Enroll answers 429 and 401 ----------------------------------------------------------------

    @Test
    fun rateLimitedServerIsLeftAloneForExactlyItsRetryAfter() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 10; enrollFailure = VpnFailure(ErrorCode.RATE_LIMITED, retryable = true, retryAfterMs = 90_000) }
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        val seen = statuses(engine)
        engine.connect()
        settle()
        assertEquals("on to the next server at once", listOf("probe a", "probe b", "enroll a", "enroll b", "up b"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertFalse(Status.ERROR in seen)
        val limitedAt = world.timeline.first { it.second == "enroll a" }.first + world.enrollDelayMs

        fun reconnect(): List<String> {
            engine.disconnect()
            settle(100)
            world.clearHistory()
            engine.connect()
            settle(1_000)
            assertEquals(Status.CONNECTED, engine.status)
            return world.log.toList()
        }

        world.server(a).enrollFailure = null
        settleUntil(limitedAt + 70_000)
        assertEquals("there is no need for a", listOf("up b"), reconnect())
        // And when it is time to ask everybody again:
        world.askServersAt = null
        settleUntil(limitedAt + 88_000)
        assertEquals("not even probed while the server asked for a pause", listOf("probe b", "up b"), reconnect())
        settleUntil(limitedAt + 90_100)
        assertEquals(listOf("probe a", "probe b", "enroll a", "up a"), reconnect())
    }

    @Test
    fun rateLimitDoesNotCountAsAFailure() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 10; enrollFailure = VpnFailure(ErrorCode.RATE_LIMITED, retryable = true, retryAfterMs = 10_000) }
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        engine.disconnect()
        // Had the 429 counted as a failure, a would now be avoided for two minutes.
        settle(11_000)
        world.server(a).enrollFailure = null
        world.clearHistory()
        world.askServersAt = null
        engine.connect()
        settle()
        assertEquals(listOf("probe a", "probe b", "enroll a", "up a"), world.log)
    }

    @Test
    fun whenEveryServerRateLimitsNoRequestIsSentBeforeItsTime() = runTest {
        val world = world()
        world.enrollFailure = VpnFailure(ErrorCode.RATE_LIMITED, retryable = true, retryAfterMs = 90_000)
        val engine = fleet(world, a, b)
        engine.connect()
        settle(500)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("all_servers_down", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
        assertEquals(2, world.requests.size)

        world.enrollFailure = null
        settle(85_000)
        assertEquals("cycles go on, but the servers' request is honoured", 2, world.requests.size)
        assertTrue(world.probes.size > 4)
        settle(70_000)
        assertEquals(3, world.requests.size)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun rejectedEnrollKeyDoesNotInvalidateStoredParameters() = runTest {
        val world = world()
        val first = fleet(world, a)
        first.connect()
        settle()
        assertEquals(Status.CONNECTED, first.status)
        first.disconnect()
        settle(100)
        world.processRestarted()
        val stored = world.secrets.getValue(EnrollmentStore.SECRET)

        // The operator changed the enroll key since; the server is slow to answer on UDP.
        world.server(a).apply { alive = false; enrollFailure = VpnFailure(ErrorCode.ENROLL_KEY_INVALID, retryable = false) }
        val engine = fleet(world, a)
        engine.connect()
        settle(7_000)
        assertEquals("the 401 changes nothing: the last resort is a tunnel with what the device has", listOf("probe a", "enroll a", "up a"), world.log)
        assertEquals(Status.CONNECTING, engine.status)
        assertNull(engine.error)
        assertEquals(stored, world.secrets.getValue(EnrollmentStore.SECRET))

        world.server(a).alive = true
        settle(1_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("10.66.0.7", engine.state.value.assignedIp)
    }

    @Test
    fun rejectedEnrollKeyOnADeadServerIsReportedAsNoHandshakeAndRetriedWithTheStoredParameters() = runTest {
        val world = world()
        val first = fleet(world, a)
        first.connect()
        settle()
        first.disconnect()
        settle(100)
        world.processRestarted()

        world.server(a).apply { alive = false; enrollFailure = VpnFailure(ErrorCode.ENROLL_KEY_REQUIRED, retryable = false) }
        val engine = fleet(world, a)
        engine.connect()
        settle(12_500)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("not 'the invite is invalid': the device is enrolled", "no_handshake", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
        assertTrue(world.secrets.getValue(EnrollmentStore.SECRET).contains(a))

        world.server(a).alive = true
        settle(10_000)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun rejectedEnrollKeyWithoutStoredParametersMovesOnToTheNextServer() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 10; enrollFailure = VpnFailure(ErrorCode.ENROLL_KEY_INVALID, retryable = false) }
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        assertEquals(listOf("probe a", "probe b", "enroll a", "enroll b", "up b"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(ServerStatus.DOWN, engine.statusOf(a))
    }

    @Test
    fun whenEveryServerRefusesForGoodTheSessionStopsWithThatReason() = runTest {
        val world = world()
        world.enrollFailure = VpnFailure(ErrorCode.ENROLL_KEY_INVALID, retryable = false)
        val engine = fleet(world, a, b)
        engine.connect()
        settle(3_600_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("enroll_key_invalid", engine.error?.code)
        assertEquals(false, engine.error?.retrying)
        assertEquals("not retried: only a new invite helps", 2, world.requests.size)
    }

    // ---- Server key pins ---------------------------------------------------------------------------

    @Test
    fun serverWhoseKeyIsNotInThePinSetIsRefused() = runTest {
        val world = world()
        world.server(a).latencyMs = 30
        world.server(b).latencyMs = 10
        world.server(c).latencyMs = 20
        val pins = setOf(world.server(a).keys.publicKey.toBase64(), world.server(c).keys.publicKey.toBase64())
        val engine = fleet(world, a, b, c, pins = pins)
        engine.connect()
        settle()
        // b is the fastest, but presents a key the build does not know.
        assertEquals(listOf("probe a", "probe b", "probe c", "enroll b", "enroll c", "up c"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(c, engine.activeUrl)
        assertTrue(world.requests.all { it.pinnedServerKeys == pins })
        assertFalse("nothing of the refused answer is stored", world.secrets.getValue(EnrollmentStore.SECRET).contains(b))
        assertEquals(ServerStatus.DOWN, engine.statusOf(b))
    }

    @Test
    fun whenNoServerMatchesThePinSetNothingConnects() = runTest {
        val world = world()
        val engine = fleet(world, a, b, pins = setOf(KeyPair().publicKey.toBase64()))
        engine.connect()
        settle(3_600_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("server_key_mismatch", engine.error?.code)
        assertEquals(false, engine.error?.retrying)
        assertEquals(2, world.requests.size)
        assertFalse(world.log.any { it.startsWith("up") })
    }

    // ---- Servers learned from fleet lists -----------------------------------------------------------

    @Test
    fun serversAdvertisedByAKnownServerJoinTheFleet() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 50; advertised = listOf(a, b, "http://plain.example.com", c, b) }
        world.server(b).apply { latencyMs = 10; name = "Б"; location = "Хельсинки" }
        world.server(c).latencyMs = 30
        val pins = setOf(world.server(a).keys.publicKey.toBase64(), world.server(b).keys.publicKey.toBase64())
        val engine = fleet(world, a, pins = pins)
        assertEquals(listOf(a), engine.state.value.servers.map { it.url })

        engine.connect()
        settle()
        // The newcomers are measured in the same breath, so the very first connection already
        // goes to the fastest of them. Plain http entries are not taken.
        assertEquals(listOf("probe a", "probe b", "probe c", "enroll b", "up b"), world.log)
        assertEquals(listOf(b, c), world.learnedServers)
        assertEquals(listOf(a, b, c), engine.state.value.servers.map { it.url })
        assertEquals(ServerEntry(b, "Б", "Хельсинки", 10, ServerStatus.ACTIVE), engine.entry(b).timeless)
        // A learned server gets the fleet's enroll key and is held to the same pin set.
        assertEquals(ServerRef(b, fleetKey), world.requests.single().server)
        assertEquals(pins, world.requests.single().pinnedServerKeys)

        // The list survives a restart of the app.
        world.processRestarted()
        val restarted = fleet(world, a, pins = pins)
        assertEquals(listOf(a, b, c), restarted.state.value.servers.map { it.url })
        assertEquals("Хельсинки", restarted.entry(b).location)
    }

    @Test
    fun learnedServerOutsideThePinSetIsNeverUsed() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 50; advertised = listOf(b) }
        world.server(b).latencyMs = 10
        val engine = fleet(world, a, pins = setOf(world.server(a).keys.publicKey.toBase64()))
        engine.connect()
        settle()
        assertEquals(listOf("probe a", "probe b", "enroll b", "enroll a", "up a"), world.log)
        assertEquals(a, engine.activeUrl)
    }

    @Test
    fun fleetListReceivedOverPlainHttpIsNotTrusted() = runTest {
        val world = world()
        val plain = "http://a.example.com"
        world.server(plain).advertised = listOf(b, c)
        val engine = fleet(world, plain)
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptyList<String>(), world.learnedServers)
        assertEquals(listOf(plain), engine.state.value.servers.map { it.url })
    }

    @Test
    fun noMoreThanSixteenServersAreEverKnown() = runTest {
        val world = world()
        world.server(a).advertised = (1..40).map { "https://s$it.example.com" }
        val engine = fleet(world, a)
        engine.refreshServers()
        settle()
        assertEquals(16, engine.state.value.servers.size)
        assertEquals(15, world.learnedServers.size)
        assertEquals(16, world.probes.distinct().size)

        // Later lists cannot push the count up either.
        world.server("https://s1.example.com").advertised = (50..60).map { "https://s$it.example.com" }
        world.processRestarted()
        engine.refreshServers()
        settle()
        assertEquals(16, engine.state.value.servers.size)
        assertEquals(15, world.learnedServers.size)
    }

    @Test
    fun learnedServersAdvertiseFurtherServers() = runTest {
        val world = world()
        world.server(a).advertised = listOf(b)
        world.server(b).advertised = listOf(a, c)
        val engine = fleet(world, a)
        engine.refreshServers()
        settle()
        assertEquals(listOf("probe a", "probe b", "probe c"), world.log)
        assertEquals(listOf(a, b, c), engine.state.value.servers.map { it.url })
    }

    @Test
    fun tamperedLearnedListIsFilteredWhenRead() = runTest {
        val world = world()
        world.learnedServers = listOf("http://plain.example.com", "$b/path", "ftp://x.example.com", "https://user@evil.example.com", b, "garbage", a)
        val engine = fleet(world, a)
        assertEquals(listOf(a, b), engine.state.value.servers.map { it.url })
    }

    // ---- Refreshing the list ------------------------------------------------------------------------

    @Test
    fun refreshMeasuresEveryServerWhileIdle() = runTest {
        val world = world().apply { autoConnect = false }
        world.server(a).latencyMs = 40
        world.server(b).apiUp = false
        world.server(c).apply { latencyMs = 15; name = null; location = "Рига" }
        val engine = fleet(world, a, b, c)

        engine.refreshServers()
        settle(1_000)
        assertEquals(
            "every answer shows at once; still waiting for b",
            listOf(ServerStatus.AVAILABLE, ServerStatus.UNKNOWN, ServerStatus.AVAILABLE),
            engine.state.value.servers.map { it.status },
        )
        settle(3_100)
        assertEquals(
            listOf(
                ServerEntry(a, "Стрекоза", "Амстердам", 40, ServerStatus.AVAILABLE),
                ServerEntry(b, null, null, null, ServerStatus.DOWN),
                ServerEntry(c, null, "Рига", 15, ServerStatus.AVAILABLE),
            ),
            engine.state.value.servers.map { it.timeless },
        )
        assertEquals(Status.DISCONNECTED, engine.status)
        assertEquals(listOf("probe a", "probe b", "probe c"), world.log)

        // A second request while one is running does not double the traffic.
        world.clearHistory()
        engine.refreshServers()
        engine.refreshServers()
        settle(5_000)
        assertEquals(3, world.probes.size)
    }

    @Test
    fun refreshWhileATunnelIsUpMeasuresNothing() = runTest {
        val world = world()
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        world.clearHistory()
        val before = engine.state.value.servers

        // Probes would travel through the tunnel and say nothing about the direct path.
        engine.refreshServers()
        settle(10_000)
        assertEquals(emptyList<String>(), world.probes)
        assertEquals(before, engine.state.value.servers)
    }

    @Test
    fun openingTheAppWhileDisconnectedMeasuresOnce() = runTest {
        val world = world().apply { userDisconnected = true; lastServer = a }
        val engine = fleet(world, a, b)
        engine.setUiVisible(true)
        settle()
        // Asking the system about the consent would take the VPN away from another app.
        assertEquals(0, world.consentChecks)
        assertEquals(listOf("probe a", "probe b"), world.log)
        assertEquals(listOf(ServerStatus.AVAILABLE, ServerStatus.AVAILABLE), listOf(a, b).map { engine.statusOf(it) })

        // No periodic probing: coming back to the app, or leaving it open, measures nothing more.
        engine.setUiVisible(false)
        engine.setUiVisible(true)
        settle(3_600_000)
        assertEquals(2, world.probes.size)
        assertEquals(Status.DISCONNECTED, engine.status)
    }

    @Test
    fun connectingDuringARefreshStartsCleanly() = runTest {
        val world = world().apply { autoConnect = false }
        world.server(a).latencyMs = 2_000
        val engine = fleet(world, a, b)
        engine.refreshServers()
        settle(500)
        engine.connect()
        settle(3_000)
        assertEquals(Status.CONNECTED, engine.status)
        // FakeWorld would have noted a probe that was still in flight when the tunnel came up.
    }

    // ---- What does not move the client to another server ----------------------------------------------

    @Test
    fun userDisconnectDuringFailoverSticks() = runTest {
        // In the middle of waiting for the first server, for the second one, and for a tunnel after all.
        for ((afterMs, tried) in listOf(2_000L to listOf("enroll a"), 5_000L to listOf("enroll a", "enroll b"), 7_000L to listOf("enroll a", "enroll b", "up a"))) {
            val world = world()
            world.server(a).apply { latencyMs = 10; alive = false }
            world.server(b).apply { latencyMs = 30; alive = false }
            val engine = fleet(world, a, b)
            engine.connect()
            settle(afterMs)
            assertEquals(listOf("probe a", "probe b") + tried, world.log)

            engine.disconnect()
            settle(100)
            assertEquals(Status.DISCONNECTED, engine.status)
            assertTrue(world.userDisconnected)
            world.clearHistory()
            world.server(a).alive = true
            world.server(b).alive = true
            engine.onNetworkChanged()
            engine.setUiVisible(false)
            settle(3_600_000)
            assertEquals("no second server, no retry", emptyList<String>(), world.ops)
            assertEquals("not even a knock", emptyList<Pair<Long, String>>(), world.knocks)
            assertEquals(Status.DISCONNECTED, engine.status)
            assertFalse(engine.wantsAutoConnect())
        }
    }

    @Test
    fun userDisconnectDuringTheRetryPauseSticks() = runTest {
        val world = world()
        world.server(a).alive = false
        world.server(b).alive = false
        val engine = fleet(world, a, b)
        engine.connect()
        settle(18_000)
        assertEquals("all_servers_down", engine.error?.code)

        engine.disconnect()
        settle(100)
        world.clearHistory()
        world.server(a).alive = true
        settle(3_600_000)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertNull(engine.error)
        assertEquals(emptyList<String>(), world.log)
    }

    @Test
    fun troubleOnTheDeviceIsNotBlamedOnTheServer() = runTest {
        val world = world().apply { upFailure = VpnFailure(ErrorCode.TUNNEL, retryable = false) }
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle(60_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("tunnel", engine.error?.code)
        assertEquals(false, engine.error?.retrying)
        assertEquals("no point in trying the next server", listOf("probe a", "probe b", "enroll a", "up a"), world.log)

        // And a is not avoided afterwards.
        world.upFailure = null
        world.clearHistory()
        engine.connect()
        settle()
        assertEquals(listOf("probe a", "probe b", "up a"), world.log)
    }

    // ---- Protocol generations ---------------------------------------------------------------------------

    @Test
    fun serverOfANewerGenerationAsksForAnUpdateAndIsNotEnrolledWith() = runTest {
        val world = world()
        world.server(a).probeFailure = VpnFailure(ErrorCode.UPDATE_REQUIRED, retryable = false)
        val engine = fleet(world, a)
        engine.connect()
        settle(3_600_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("update_required", engine.error?.code)
        assertEquals("текст: update_required", engine.error?.message)
        assertEquals(false, engine.error?.retrying)
        assertEquals(listOf("probe a"), world.log)
    }

    @Test
    fun storedParametersAreNotUsedOnceTheServerMovedToANewerGeneration() = runTest {
        val world = world()
        val first = fleet(world, a)
        first.connect()
        settle()
        first.disconnect()
        settle(100)
        world.processRestarted()

        // Its tunnel takes the old parameters no more, which is what a new generation means.
        world.server(a).apply { alive = false; probeFailure = VpnFailure(ErrorCode.UPDATE_REQUIRED, retryable = false) }
        val engine = fleet(world, a)
        engine.connect()
        settle(6_500)
        assertEquals("update_required", engine.error?.code)
        assertEquals(false, engine.error?.retrying)
        settle(60_000)
        assertEquals("nothing but an update helps", listOf("probe a"), world.log)

        // Should it take them for a while longer, they are still not used for ever.
        world.server(a).alive = true
        world.processRestarted()
        world.sleptMs += 24 * 60 * 60_000L
        val later = fleet(world, a)
        later.connect()
        settle(60_000)
        assertEquals("update_required", later.error?.code)
        assertEquals(listOf("probe a"), world.log)
    }

    @Test
    fun enrollAnswerOfANewerGenerationIsFinalToo() = runTest {
        val world = world().apply { enrollFailure = VpnFailure(ErrorCode.UPDATE_REQUIRED, retryable = false) }
        val engine = fleet(world, a)
        engine.connect()
        settle(3_600_000)
        assertEquals("update_required", engine.error?.code)
        assertEquals(false, engine.error?.retrying)
        assertEquals(listOf("probe a", "enroll a"), world.log)
    }

    @Test
    fun oneOutdatedServerDoesNotStopTheOthers() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 10; probeFailure = VpnFailure(ErrorCode.UPDATE_REQUIRED, retryable = false) }
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
        assertEquals(ServerStatus.DOWN, engine.statusOf(a))
    }

    @Test
    fun serverThatIsNotAnAmneziaWgServerIsNotEnrolledWith() = runTest {
        val world = world()
        // What InfoClient reports for a server without "protocol": "amneziawg".
        world.server(a).probeFailure = VpnFailure(ErrorCode.BAD_RESPONSE, retryable = true)
        val engine = fleet(world, a)
        engine.connect()
        settle(1_000)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("bad_response", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
        assertEquals(listOf("probe a"), world.log)

        // The operator upgrades the server: the next cycle connects.
        world.server(a).probeFailure = null
        settle(5_000)
        assertEquals(Status.CONNECTED, engine.status)
    }

    // ---- Developer builds: the server the user entered ------------------------------------------------------

    @Test
    fun userEnteredServerBringsItsFleetAlong() = runTest {
        val world = world()
        world.server(a).apply { latencyMs = 50; advertised = listOf(a, b) }
        world.server(b).latencyMs = 10
        val engine = fleet(world)
        assertEquals(Status.SETUP, engine.status)

        engine.setServer("$a/#k=abc", "")
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.activeUrl)
        assertEquals("the fleet shares the key of the server it was learned from", ServerRef(b, "abc"), world.requests.single().server)
        assertEquals(listOf(a, b), engine.state.value.servers.map { it.url })

        // An invite for a server that is already known changes nothing about the fleet...
        world.clearHistory()
        engine.useServer(ServerRef(b, null))
        settle()
        assertEquals(ServerRef(a, "abc"), world.customServer)
        assertEquals(listOf(b), world.learnedServers)
        assertEquals(emptyList<String>(), world.log)

        // ...while a new server replaces all of it.
        world.pinnedServer = b
        engine.useServer(ServerRef(c, "other"))
        settle()
        assertEquals(ServerRef(c, "other"), world.customServer)
        assertEquals(emptyList<String>(), world.learnedServers)
        assertNull(world.pinnedServer)
        assertEquals(listOf(c), engine.state.value.servers.map { it.url })
        assertEquals(c, engine.activeUrl)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf(c), JSONObject(world.secrets.getValue(EnrollmentStore.SECRET)).getJSONObject("servers").keys().asSequence().toList())
    }

    // ---- Storage ---------------------------------------------------------------------------------------------

    @Test
    fun enrollmentsAreKeptPerServer() = runTest {
        val world = world()
        world.server(a).latencyMs = 10
        world.server(b).latencyMs = 30
        val engine = fleet(world, a, b)
        engine.connect()
        settle()
        engine.selectServer(b)
        settle()
        val stored = JSONObject(world.secrets.getValue(EnrollmentStore.SECRET))
        assertEquals(1, stored.getInt("v"))
        assertEquals(setOf(a, b), stored.getJSONObject("servers").keys().asSequence().toSet())
        assertNotNull(stored.getJSONObject("servers").getJSONObject(a).getJSONObject("awg"))
        assertEquals("one identity for all servers", 1, world.requests.map { it.publicKey }.distinct().size)
    }

    @Test
    fun singleServerEnrollmentOfAnOlderVersionIsMigrated() = runTest {
        val world = world()
        val identity = KeyPair()
        world.secrets[VpnEngine.SECRET_IDENTITY] = identity.privateKey.toBase64()
        world.secrets[EnrollmentStore.LEGACY_SECRET] =
            EnrollResponse.parse(world.enrollBody(world.server(a)), a, emptySet(), identity.publicKey.toBase64()).serialize()

        val engine = fleet(world, a, b)
        assertEquals("known before anything connects", "a.example.com:51820", engine.state.value.server.endpoint)
        assertFalse(world.secrets.containsKey(EnrollmentStore.LEGACY_SECRET))
        assertEquals(listOf(a), JSONObject(world.secrets.getValue(EnrollmentStore.SECRET)).getJSONObject("servers").keys().asSequence().toList())

        world.server(b).latencyMs = 500
        engine.connect()
        settle(1_500)
        assertEquals("no new enrollment needed", listOf("probe a", "probe b", "up a"), world.log)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun enrollmentFromBeforeAmneziaWgIsDroppedAndTheDeviceEnrollsAgainWithTheSameKey() = runTest {
        val world = world()
        val identity = KeyPair()
        world.secrets[VpnEngine.SECRET_IDENTITY] = identity.privateKey.toBase64()
        val plainWireGuard = JSONObject(EnrollResponse.parse(world.enrollBody(world.server(a)), a, emptySet(), identity.publicKey.toBase64()).serialize())
        plainWireGuard.remove("awg")
        world.secrets[EnrollmentStore.LEGACY_SECRET] = plainWireGuard.toString()

        val engine = fleet(world, a)
        engine.connect()
        settle()
        assertEquals("never a tunnel without obfuscation", listOf("probe a", "enroll a", "up a"), world.log)
        assertEquals(identity.publicKey.toBase64(), world.requests.single().publicKey)
        assertFalse(world.secrets.containsKey(EnrollmentStore.LEGACY_SECRET))
        assertTrue(JSONObject(world.secrets.getValue(EnrollmentStore.SECRET)).getJSONObject("servers").getJSONObject(a).has("awg"))
        assertEquals(Status.CONNECTED, engine.status)
    }
}
