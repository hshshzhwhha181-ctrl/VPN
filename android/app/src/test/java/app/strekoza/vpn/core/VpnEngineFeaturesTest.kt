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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What version 1.1 added around the connection: live ping, the test of all servers, the
 * advertising filter, the white list, the running step, and the reason why no
 * server answers.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineFeaturesTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"
    private val c = "https://c.example.com"
    private val filter = listOf("94.140.14.14", "94.140.15.15")

    private val worlds = ArrayList<FakeWorld>()

    private fun TestScope.world() = FakeWorld(testScheduler).also {
        worlds += it
        it.server(a).latencyMs = 10
        it.server(b).latencyMs = 30
        it.server(c).latencyMs = 50
    }

    private fun TestScope.engine(world: FakeWorld, vararg urls: String = arrayOf(a, b, c)) =
        VpnEngine(backgroundScope, world, world, world, urls.map { ServerRef(it, "key") }, emptySet(), world).also { runCurrent() }

    /** Leaves the parameters of [url] on the device, as an earlier connection does. */
    private fun TestScope.connected(world: FakeWorld, url: String) {
        val engine = engine(world, url)
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        engine.disconnect()
        settle()
        world.userDisconnected = false
        world.clearHistory()
    }

    private fun TestScope.connected(world: FakeWorld, visible: Boolean = false, vararg urls: String = arrayOf(a, b, c)): VpnEngine {
        val engine = engine(world, *urls)
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(a, engine.state.value.server.url)
        if (visible) engine.setUiVisible(true)
        runCurrent()
        world.clearHistory()
        return engine
    }

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private val VpnEngine.status get() = state.value.status
    private val VpnEngine.error get() = state.value.error
    private fun VpnEngine.entry(url: String) = state.value.servers.single { it.url == url }

    private fun TestScope.states(engine: VpnEngine): List<VpnState> {
        val seen = ArrayList<VpnState>()
        backgroundScope.launch { engine.state.collect { seen += it } }
        runCurrent()
        return seen
    }

    /** Lets time pass until the client has just reached [status]. */
    private fun TestScope.settleUntil(engine: VpnEngine, status: Status) {
        val limit = testScheduler.currentTime + 60 * 60_000
        fun step() = settle(500).also { check(testScheduler.currentTime < limit) { "never $status" } }
        while (engine.status == status) step()
        while (engine.status != status) step()
    }

    private fun TestScope.waits(engine: VpnEngine): List<WaitReason?> {
        val seen = ArrayList<WaitReason?>()
        backgroundScope.launch { engine.waiting.collect { seen += it } }
        runCurrent()
        return seen
    }

    /** Behind a white list: the network is there, the servers and everything foreign are not. */
    private fun FakeWorld.whitelist() {
        networkType = NetworkType.CELLULAR
        for (url in listOf(a, b, c)) server(url).apply { alive = false; apiUp = false }
        sitesUp = SiteCheck.RUSSIAN.toSet()
    }

    @After
    fun nothingWentTheWrongWay() = worlds.forEach { it.assertNoViolations() }

    // ---- Live ping --------------------------------------------------------------------------------

    @Test
    fun livePingRunsEveryTwoSecondsWhileSomebodyIsLooking() = runTest {
        val world = world()
        val engine = connected(world, visible = true)
        val seen = states(engine)
        settle(20_000)
        assertTrue("${world.livePings}", world.livePings.size in 10..11)
        assertTrue("${world.livePings}", world.livePings.zipWithNext().all { (one, next) -> next.first - one.first == 2_000L })
        assertEquals("the first name server of the enrollment", setOf("1.1.1.1"), world.livePings.map { it.second }.toSet())
        assertEquals(34L, engine.state.value.pingMs)
        // Every sample is new, even when its value is not.
        assertTrue(seen.mapNotNull { it.pingAt }.distinct().size >= 9)
        assertTrue(seen.all { it.status == Status.CONNECTED })

        engine.setUiVisible(false)
        settle(3_000)
        world.clearHistory()
        settle(3_600_000)
        assertEquals(emptyList<Any>(), world.livePings)

        engine.setUiVisible(true)
        settle(100)
        assertEquals("at once, not after two seconds", 1, world.livePings.size)
        engine.disconnect()
        settle()
        assertNull(engine.state.value.pingMs)
        assertNull(engine.state.value.pingAt)
        world.clearHistory()
        settle(60_000)
        assertEquals(emptyList<Any>(), world.livePings)
    }

    @Test
    fun aLostSampleIsShownAsSuchAndNeverOverlapsTheNext() = runTest {
        val world = world().apply { dnsAnswers = false }
        val engine = connected(world, visible = true)
        settle(30_000)
        assertNull(engine.state.value.pingMs)
        assertTrue("a new sample all the same", engine.state.value.pingAt != null)
        assertTrue("${world.livePings}", world.livePings.zipWithNext().all { (one, next) -> next.first - one.first >= 3_000 })
        assertEquals("a silent name server is no broken tunnel", Status.CONNECTED, engine.status)

        world.dnsAnswers = true
        settle(4_000)
        assertEquals(34L, engine.state.value.pingMs)
    }

    // ---- Testing the servers ------------------------------------------------------------------------

    @Test
    fun testWhileDisconnectedMeasuresAllAndShowsEachResultAtOnce() = runTest {
        val world = world().apply { server(b).apiUp = false; server(c).name = "Третий" }
        val engine = engine(world)
        engine.testServers()
        settle(500)
        assertTrue(engine.state.value.testing)
        assertEquals(10L, engine.entry(a).latencyMs)
        assertEquals("Третий", engine.entry(c).name)
        assertNull(engine.entry(b).latencyMs)
        assertEquals(3, world.serverPings.count { it == a })

        // A second tap while the test is running does not start another.
        engine.testServers()
        settle(5_000)
        assertFalse(engine.state.value.testing)
        assertEquals(listOf(ServerStatus.AVAILABLE, ServerStatus.DOWN, ServerStatus.AVAILABLE), engine.state.value.servers.map { it.status })
        assertEquals(1, world.log.count { it == "probe a" })
        assertEquals(Status.DISCONNECTED, engine.status)
    }

    @Test
    fun theBestOfThreeRoundTripsCounts() = runTest {
        val world = world()
        world.server(a).nextPings += listOf(Ping.Answered(180), Ping.Answered(41), Ping.Answered(44))
        world.server(b).nextPings += listOf(Ping.Answered(70), Ping.Silent)
        val engine = engine(world, a, b)
        engine.testServers()
        settle(5_000)
        assertEquals(41L, engine.entry(a).latencyMs)
        assertEquals(70L, engine.entry(b).latencyMs)
        assertEquals("silence is not asked again", 2, world.serverPings.count { it == b })
    }

    @Test
    fun testWhileConnectedLeavesTheTunnelAndTheChoiceAlone() = runTest {
        val world = world()
        val engine = connected(world)
        val seen = states(engine)
        world.server(a).latencyMs = 90
        world.server(b).latencyMs = 5
        world.server(c).apiUp = false
        engine.testServers()
        settle(5_000)
        assertFalse(engine.state.value.testing)
        assertTrue(seen.any { it.testing })
        assertEquals(90L, engine.entry(a).latencyMs)
        assertEquals(5L, engine.entry(b).latencyMs)
        assertEquals(ServerStatus.ACTIVE, engine.entry(a).status)
        assertEquals(ServerStatus.DOWN, engine.entry(c).status)
        // Nothing was asked over HTTP: that would have gone through the tunnel.
        assertEquals(emptyList<String>(), world.log)
        assertTrue(seen.all { it.status == Status.CONNECTED && it.server.url == a })
    }

    @Test
    fun withoutAWayPastTheTunnelNoFalseValuesAreShown() = runTest {
        val world = world()
        val engine = connected(world, visible = true)
        settle(3_000)
        world.canPingOutside = false
        world.server(b).latencyMs = 999
        engine.testServers()
        settle(5_000)
        assertFalse(engine.state.value.testing)
        // What was measured before connecting stays; the tunnel's own ping is at hand for the active one.
        assertEquals(30L, engine.entry(b).latencyMs)
        assertEquals(ServerStatus.AVAILABLE, engine.entry(b).status)
        assertEquals(34L, engine.entry(a).latencyMs)
        assertEquals(ServerStatus.ACTIVE, engine.entry(a).status)
    }

    @Test
    fun testResultsNeverMakeAServerUnusable() = runTest {
        val world = world()
        val engine = connected(world)
        for (url in listOf(a, b, c)) world.server(url).apiUp = false
        engine.testServers()
        settle(5_000)
        assertEquals(ServerStatus.DOWN, engine.entry(b).status)
        // The active server dies for real; the others are asked again before they are judged.
        world.server(a).alive = false
        world.server(b).apiUp = true
        world.appTraffic = 500
        settle(4 * 60_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.state.value.server.url)
    }

    @Test
    fun connectingDuringATestEndsIt() = runTest {
        val world = world().apply { server(b).apiUp = false }
        val engine = engine(world, a, b)
        engine.testServers()
        settle(200)
        engine.connect()
        settle(10_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertFalse(engine.state.value.testing)
    }

    @Test
    fun testWithoutNetworkEndsAndBlamesNobodyWhileConnected() = runTest {
        val world = world()
        val engine = connected(world)
        world.online = false
        engine.testServers()
        settle(500)
        assertFalse(engine.state.value.testing)
        assertTrue(engine.state.value.servers.none { it.status == ServerStatus.DOWN })
    }

    @Test
    fun withoutServersThereIsNothingToTest() = runTest {
        val engine = engine(world(), *emptyArray())
        engine.testServers()
        settle()
        assertFalse(engine.state.value.testing)
        assertEquals(Status.SETUP, engine.status)
    }

    private fun VpnEngine.measuredAt(url: String): Long? = entry(url).latencyAt?.let { it - FakeWorld.WALL_EPOCH }

    @Test
    fun everyFigureSaysWhenItWasMeasured() = runTest {
        val world = world().apply { server(b).apiUp = false }
        val engine = engine(world)
        assertTrue(engine.state.value.servers.all { it.latencyAt == null })
        engine.testServers()
        settle(5_000)
        assertTrue("${engine.measuredAt(a)}", engine.measuredAt(a)!! in 10L..100L)
        assertTrue("${engine.measuredAt(c)}", engine.measuredAt(c)!! in 50L..200L)
        assertEquals("silence is known when the time for an answer is over", 4_000L, engine.measuredAt(b))

        world.server(b).apiUp = true
        world.server(c).apiUp = false
        settle(60_000)
        engine.testServers()
        settle(5_000)
        assertTrue("the same figure, measured anew", engine.entry(a).latencyMs == 10L && engine.measuredAt(a)!! >= 65_000)
        assertTrue("${engine.measuredAt(b)}", engine.entry(b).latencyMs == 30L && engine.measuredAt(b)!! >= 65_000)
        assertTrue("${engine.measuredAt(c)}", engine.entry(c).latencyMs == null && engine.measuredAt(c)!! >= 65_000)
    }

    @Test
    fun aFigureThatIsOnlyKeptKeepsItsTime() = runTest {
        val world = world()
        val engine = connected(world)
        val before = engine.state.value.servers
        assertTrue("$before", before.all { it.latencyAt != null })
        world.canPingOutside = false
        settle(60_000)
        engine.testServers()
        settle(5_000)
        assertEquals("nobody could be measured", before, engine.state.value.servers)

        // On screen the tunnel's own ping measures the active server.
        engine.setUiVisible(true)
        settle(61_000)
        engine.testServers()
        settle(100)
        assertEquals(34L, engine.entry(a).latencyMs)
        assertEquals(engine.state.value.pingAt, engine.entry(a).latencyAt)
        assertEquals(before.drop(1), engine.state.value.servers.drop(1))

        world.canPingOutside = true
        world.server(c).apiUp = false
        val asked = testScheduler.currentTime
        engine.testServers()
        settle(5_000)
        assertTrue("${engine.measuredAt(b)}", engine.measuredAt(b)!! >= asked)
        assertEquals("a ping gives up after 3 s", asked + 3_000, engine.measuredAt(c))
    }

    // ---- The running step ------------------------------------------------------------------------------

    /** Every (status, step) the page got to see, without repetitions. */
    private fun steps(seen: List<VpnState>): List<Pair<Status, Step?>> =
        seen.map { it.status to it.step }.fold(emptyList()) { all, one -> if (all.lastOrNull() == one) all else all + one }

    @Test
    fun theStepIsTheOneThatIsReallyRunning() = runTest {
        val world = world().apply { enrollDelayMs = 700; handshakeDelayMs = 900 }
        val engine = engine(world)
        val seen = states(engine)
        engine.connect()
        settle(5)
        assertEquals(Step.SERVERS, engine.state.value.step)
        settle(500)
        assertEquals("enroll a", world.log.last())
        assertEquals(Step.KEY, engine.state.value.step)
        settle(500)
        assertEquals("a knock comes first", "enroll a", world.log.last())
        assertEquals(Step.HANDSHAKE, engine.state.value.step)
        settle(900)
        assertEquals("up a", world.log.last())
        assertEquals(Step.HANDSHAKE, engine.state.value.step)
        settle(2_000)
        assertEquals(
            listOf(
                Status.DISCONNECTED to null, Status.CONNECTING to Step.SERVERS, Status.CONNECTING to Step.KEY,
                Status.CONNECTING to Step.HANDSHAKE, Status.CONNECTED to null,
            ),
            steps(seen) - (Status.CONNECTING to null),
        )

        // The next time the parameters are there already, and a pinned server is not looked for.
        engine.selectServer(a)
        engine.disconnect()
        settle()
        val again = states(engine)
        engine.connect()
        settle(2_000)
        assertEquals(
            listOf(Status.DISCONNECTED to null, Status.CONNECTING to Step.HANDSHAKE, Status.CONNECTED to null),
            steps(again) - (Status.CONNECTING to null),
        )
    }

    @Test
    fun aRepairShowsItsStepsAndAPauseHasNone() = runTest {
        val world = world()
        world.holdOnBreak = true
        val engine = connected(world, visible = false, a)
        world.appTraffic = 500
        val seen = states(engine)
        world.server(a).alive = false
        while (engine.status != Status.ERROR) settle(100)
        assertEquals(
            listOf(
                Status.CONNECTED to null,
                Status.CONNECTING to Step.SERVERS, Status.CONNECTING to Step.HANDSHAKE,
                Status.CONNECTING to Step.KEY, Status.CONNECTING to Step.HANDSHAKE,
                Status.ERROR to null,
            ),
            steps(seen),
        )
        assertTrue("a held tunnel promises nothing", world.tunnelIsUp && engine.state.value.step == null)

        // No network, nothing to wait for but the network.
        world.server(a).alive = true
        settle(60_000)
        assertEquals(Status.CONNECTED, engine.status)
        world.online = false
        engine.onNetworkChanged()
        settle(30_000)
        assertEquals(Status.CONNECTING, engine.status)
        assertNull(engine.state.value.step)
    }

    // ---- Advertising filter ----------------------------------------------------------------------------

    @Test
    fun filterRestartsTheRunningTunnelWithTheSameParameters() = runTest {
        val world = world()
        val engine = connected(world)
        val seen = states(engine)
        val restarted = world.options.size
        engine.setAdblock(true)
        settle(1_000)
        assertEquals("no request, no other server", listOf("down", "up a"), world.log)
        assertEquals(TunnelOptions(adblock = true), world.options.last())
        assertEquals(restarted + 1, world.options.size)
        assertEquals(Status.CONNECTED, engine.status)
        assertTrue(world.adblock && engine.state.value.adblock)
        assertTrue("never an error on the way", seen.none { it.status == Status.ERROR || it.status == Status.DISCONNECTED })

        engine.setAdblock(false)
        settle(1_000)
        assertEquals(TunnelOptions(), world.options.last())
        assertFalse(engine.state.value.adblock)
    }

    @Test
    fun settingTheSameValueAgainTouchesNothing() = runTest {
        val world = world()
        val engine = connected(world)
        engine.setAdblock(false)
        engine.setAdblock(true)
        engine.setAdblock(false)
        settle(10_000)
        assertTrue("${world.log}", world.log.size <= 4 && world.options.last() == TunnelOptions())
        world.clearHistory()
        engine.setAdblock(false)
        settle(10_000)
        assertEquals(emptyList<String>(), world.log)
    }

    @Test
    fun filterIsRememberedAndUsedByTheNextConnection() = runTest {
        val world = world()
        val engine = engine(world)
        engine.setAdblock(true)
        settle()
        assertEquals("nothing is started for it", emptyList<String>(), world.log)
        assertEquals(Status.DISCONNECTED, engine.status)
        engine.connect()
        settle()
        assertEquals(TunnelOptions(adblock = true), world.options.single())
        assertEquals(filter, TunnelConfig.build(org.amnezia.awg.crypto.KeyPair(), Fixtures.enrollment(), world.options.single()).`interface`.dnsServers.map { it.hostAddress })

        val restarted = engine(world)
        assertTrue(restarted.state.value.adblock)
    }

    @Test
    fun changingSettingsIsNotMistakenForAnUnreliableServer() = runTest {
        val world = world()
        val engine = connected(world)
        repeat(12) {
            engine.setAdblock(it % 2 == 0)
            settle(5_000)
            assertEquals(Status.CONNECTED, engine.status)
        }
        assertEquals(a, engine.state.value.server.url)
        assertTrue("${world.log}", world.log.none { it.startsWith("enroll") || it.startsWith("probe") })
        assertTrue(engine.state.value.servers.none { it.status == ServerStatus.DOWN })
    }

    // ---- White list ----------------------------------------------------------------------------------

    /** Three applications and two sites of the list are there, and one application that is not on it. */
    private fun TestScope.directWorld() = world().apply {
        directList = DirectFixtures.list
        installedApps += listOf("ru.bank", "ru.shop", "ru.chat", "ru.other")
    }

    private val DirectPlan.leaving get() = routes(ipv6 = true, never = emptyList()).leaving

    @Test
    fun theListIsAppliedToTheFirstTunnel() = runTest {
        val world = directWorld()
        val engine = connected(world)
        val direct = world.options.single().direct
        assertEquals(setOf("ru.bank", "ru.shop", "ru.chat"), direct.apps)
        assertTrue(DirectFixtures.block("45.10.0.0/19") in direct.leaving)
        assertEquals(DirectInfo(enabled = true, apps = 3, sites = 5), engine.state.value.direct)
    }

    @Test
    fun aListThatIsNotReadyDelaysNothingButTheTunnel() = runTest {
        val world = directWorld().apply { planMs = 400 }
        val engine = VpnEngine(backgroundScope, world, world, world, listOf(ServerRef(a, "key")), emptySet(), world)
        val seen = states(engine)
        assertNull("not known yet", engine.state.value.direct)
        engine.connect()
        settle(100)
        assertEquals("the servers are asked all the same", Status.CONNECTING, engine.status)
        assertTrue("${world.log}", world.log.any { it.startsWith("enroll") })
        settle(2_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(3, world.options.single().direct.apps.size)
        assertTrue(seen.none { it.status == Status.ERROR })
    }

    @Test
    fun aChoiceIsAppliedOnceTheUserHasStoppedChoosing() = runTest {
        val world = directWorld()
        val engine = connected(world)
        val choices = listOf(DirectChoice(apps = mapOf("ru.bank" to false)), DirectChoice(groups = setOf(DirectGroup.MAX)), DirectChoice(groups = setOf(DirectGroup.MAX), apps = mapOf("ru.other" to true)))
        for ((choice, apps) in choices.zip(listOf(2, 1, 2))) {
            engine.setDirect(choice)
            settle(700)
            assertEquals("shown at once", apps, engine.state.value.direct?.apps)
        }
        assertEquals("not a restart per tick", emptyList<String>(), world.log)
        settle(2_000)
        assertEquals(listOf("down", "up a"), world.log)
        assertEquals(setOf("ru.chat", "ru.other"), world.options.last().direct.apps)
        assertEquals(DirectFixtures.blocks("45.10.0.0/19"), world.options.last().direct.leaving)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("kept for the next start", choices.last(), world.direct)
    }

    @Test
    fun switchedOffTheListIsKeptAndEverythingGoesThroughTheTunnel() = runTest {
        val world = directWorld()
        val engine = connected(world)
        engine.setDirect(DirectChoice(enabled = false, own = listOf("mine.example")))
        settle(3_000)
        assertEquals(TunnelOptions(), world.options.last())
        assertEquals(DirectInfo(enabled = false, own = listOf("mine.example")), engine.state.value.direct)
        world.clearHistory()
        engine.setDirect(DirectChoice(enabled = false, groups = emptySet()))
        settle(3_000)
        assertEquals("a change without effect", emptyList<String>(), world.log)
    }

    @Test
    fun anApplicationInstalledMeanwhileGoesPastTheTunnelWithoutAnybodyNoticing() = runTest {
        val world = directWorld()
        val engine = connected(world)
        val since = engine.state.value.connectedSince
        val seen = states(engine)
        world.installedApps += "ru.small"
        engine.onDirectChanged()
        settle(3_000)
        assertEquals("one restart", listOf("down", "up a"), world.log)
        assertEquals(setOf("ru.bank", "ru.shop", "ru.chat", "ru.small"), world.options.last().direct.apps)
        assertEquals(4, engine.state.value.direct?.apps)
        assertEquals("shown as connected all the time", setOf(Status.CONNECTED), seen.map { it.status }.toSet())
        assertEquals(since, engine.state.value.connectedSince)

        world.clearHistory()
        world.installedApps += "org.example.unknown"
        engine.onDirectChanged()
        settle(60_000)
        assertEquals("one that is not concerned", emptyList<String>(), world.log)
    }

    @Test
    fun aRestartThatTakesLongIsShownAndRepaired() = runTest {
        val world = directWorld()
        val engine = connected(world)
        world.installedApps += "ru.small"
        world.server(a).alive = false
        engine.onDirectChanged()
        settle(2_900)
        assertEquals(Status.CONNECTED, engine.status)
        settle(1_500)
        assertEquals(Status.CONNECTING, engine.status)
        settle(60_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals("another server has taken over", b, engine.state.value.server.url)
    }

    /** Android refuses a tunnel that names an application it does not know, and says so before it tells anybody of the removal. */
    @Test
    fun anApplicationRemovedThisVeryMomentHoldsUpNoTunnel() = runTest {
        val world = directWorld().apply { removedUnnoticed = "ru.shop" }
        val engine = engine(world)
        val seen = states(engine)
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(setOf("ru.bank", "ru.chat"), world.options.single().direct.apps)
        world.installedApps += "ru.small"
        world.removedUnnoticed = "ru.chat"
        engine.onDirectChanged()
        settle(3_000)
        assertEquals(setOf("ru.bank", "ru.small"), world.options.last().direct.apps)
        assertTrue(seen.none { it.status == Status.ERROR })
        world.clearHistory()
        engine.onDirectChanged(removed = "ru.chat")
        settle(5_000)
        assertEquals("nothing is left to do once the news arrives", emptyList<String>(), world.log)
    }

    @Test
    fun aPhoneBeingSetUpCostsOneRestart() = runTest {
        val world = directWorld()
        val engine = connected(world)
        for (n in 0 until 120) {
            world.installedApps += "ru.white.label.app$n"
            engine.onDirectChanged()
            settle(1_000)
        }
        settle(5_000)
        assertEquals(listOf("down", "up a"), world.log)
        assertEquals(123, world.options.last().direct.apps.size)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun aRemovedApplicationCostsNoRestartUnlessItComesBack() = runTest {
        val world = directWorld()
        val engine = connected(world)
        world.installedApps -= "ru.bank"
        engine.onDirectChanged(removed = "ru.bank")
        settle(5_000)
        assertEquals(emptyList<String>(), world.log)
        assertEquals("but it is not counted any more", 2, engine.state.value.direct?.apps)
        world.installedApps += "ru.bank"
        engine.onDirectChanged()
        settle(5_000)
        assertEquals("Android takes it for another one now", listOf("down", "up a"), world.log)
        assertTrue("ru.bank" in world.options.last().direct.apps)
    }

    @Test
    fun anOwnSiteCostsOneRestartOnceItIsFound() = runTest {
        val world = directWorld()
        val engine = connected(world)
        engine.setDirect(DirectChoice(own = listOf("mine.example")))
        settle(1_100)
        assertEquals("it is not known where it is", 5, engine.state.value.direct?.sites)
        world.learned = DirectFixtures.learned("mine.example" to DirectFixtures.ips("188.40.1.1"))
        engine.onDirectChanged()
        settle(100)
        assertEquals(6, engine.state.value.direct?.sites)
        settle(5_000)
        assertEquals(listOf("down", "up a"), world.log)
        assertTrue(DirectFixtures.block("188.40.1.1") in world.options.last().direct.leaving)

        world.clearHistory()
        world.learned = DirectFixtures.learned("mine.example" to DirectFixtures.ips("188.40.1.2"), "api.bank.ru" to DirectFixtures.ips("45.60.0.1"))
        engine.onDirectChanged()
        settle(60_000)
        assertEquals("other addresses of the same sites wait for the next tunnel", emptyList<String>(), world.log)
    }

    @Test
    fun nothingGoesPastTheTunnelUnderLockdown() = runTest {
        val world = directWorld()
        val engine = connected(world)
        world.lockdown = true
        engine.onDirectChanged()
        settle(5_000)
        assertEquals("the system would cut off whatever went past it", TunnelOptions(), world.options.last())
        assertEquals("one restart", listOf("down", "up a"), world.log)
        assertEquals(DirectInfo(enabled = true, blocked = true), engine.state.value.direct)
        world.lockdown = false
        engine.onDirectChanged()
        settle(5_000)
        assertEquals("and back again", 3, world.options.last().direct.apps.size)
        assertEquals(DirectInfo(enabled = true, apps = 3, sites = 5), engine.state.value.direct)
    }

    @Test
    fun lockdownChangesNothingWhenNothingGoesPastTheTunnel() = runTest {
        val world = directWorld().apply { direct = DirectChoice(enabled = false) }
        val engine = connected(world)
        world.lockdown = true
        engine.onDirectChanged()
        settle(5_000)
        assertEquals(emptyList<String>(), world.log)
    }

    @Test
    fun aChangeWithoutAnyTunnelStartsNone() = runTest {
        val world = directWorld()
        val engine = engine(world)
        world.installedApps += "ru.small"
        engine.onDirectChanged()
        engine.setDirect(DirectChoice(own = listOf("mine.example")))
        settle(5_000)
        assertEquals(emptyList<String>(), world.log)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertEquals(4, engine.state.value.direct?.apps)
    }

    // ---- Why no server answers -----------------------------------------------------------------------------

    @Test
    fun whiteListIsRecognisedAndTheClientKeepsTrying() = runTest {
        val world = world().apply { whitelist() }
        val engine = engine(world)
        engine.connect()
        // Four seconds for the servers, four more for the sites.
        settle(8_500)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("whitelist", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
        assertEquals(NetworkType.CELLULAR, engine.state.value.networkType)
        assertEquals((SiteCheck.RUSSIAN + SiteCheck.FOREIGN).sorted(), world.siteRequests.map { it.second }.sorted())

        // The operator lets everything through again.
        for (url in listOf(a, b, c)) world.server(url).apply { alive = true; apiUp = true }
        settle(3 * 60_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertNull(engine.error)
    }

    @Test
    fun whiteListThatStartsDuringASessionIsRecognisedToo() = runTest {
        val world = world()
        val engine = connected(world, visible = true)
        world.appTraffic = 500
        settle(30_000)
        world.whitelist()
        settle(90_000)
        assertEquals("whitelist", engine.error?.code)
    }

    @Test
    fun lookingForTheReasonLeavesTheDeviceCovered() = runTest {
        val world = world()
        world.holdOnBreak = true
        val engine = connected(world)
        world.appTraffic = 500
        settle(30_000)
        world.whitelist()
        world.clearHistory()
        settle(10 * 60_000)
        val asked = world.siteRequests.map { it.first }.distinct()
        assertTrue("$asked", asked.size >= 5)
        for (at in asked) {
            val last = world.timeline.last { it.first <= at }
            assertEquals("the tunnel is held before anybody is asked, at $at", "up a", last.second)
        }
        // The reason is all the user gets to see: no other error flashes up in between.
        assertEquals(setOf("State: error (whitelist, retrying) $a"), world.logged.filterTo(HashSet()) { it.startsWith("State: error") })
        assertEquals("whitelist", engine.error?.code)
    }

    /** The usual case: opened under a white list, never connected, and put back into the pocket. */
    /** The service that keeps the process alive hangs on this (see StrekozaApp). */
    @Test
    fun whoeverAsksLateStillLearnsThatTheProcessHasToBeKept() = runTest {
        val world = world()
        val engine = engine(world, a)
        val early = ArrayList<Boolean>()
        backgroundScope.launch { engine.wanted.collect { early += it } }
        runCurrent()
        assertEquals("nothing has happened yet", emptyList<Boolean>(), early)

        engine.setUiVisible(true)
        runCurrent()
        val late = ArrayList<Boolean>()
        backgroundScope.launch { engine.wanted.collect { late += it } }
        settle()
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf(true), early)
        assertEquals(listOf(true), late)

        engine.disconnect()
        settle()
        assertEquals(listOf(true, false), early)
        assertEquals(listOf(true, false), late)
    }

    @Test
    fun waitingUnseenIsAnnouncedUntilTheConnectionIsThere() = runTest {
        val world = world().apply { whitelist() }
        val engine = engine(world)
        val waits = waits(engine)
        engine.setUiVisible(true)
        engine.connect()
        settle(9_000)
        assertEquals("whitelist", engine.error?.code)
        assertEquals("on screen the page says it", listOf<WaitReason?>(null), waits)

        engine.setUiVisible(false)
        settle(100)
        assertEquals(WaitReason.WHITELIST, waits.last())
        // Attempts come and go; what is being waited for stays.
        settle(60 * 60_000)
        assertEquals(listOf(null, WaitReason.WHITELIST), waits)
        assertTrue("${world.probes.size}", world.probes.size > 100)

        for (url in listOf(a, b, c)) world.server(url).apply { alive = true; apiUp = true }
        settle(61_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf(null, WaitReason.WHITELIST, null), waits)
    }

    /** How long a tunnel was up between [from] and now. */
    private fun FakeWorld.covered(from: Long): Long {
        var upSince: Long? = null
        var total = 0L
        for ((at, what) in timeline) {
            if (what.startsWith("up ")) upSince = at
            if (what == "down") total += at - maxOf(upSince!!, from).coerceAtMost(at)
        }
        return total
    }

    /** What works under a white list must go on working while the client waits for its end. */
    @Test
    fun waitingUnseenLeavesTheOtherAppsAlone() = runTest {
        for (pinned in listOf(null, a)) {
            val world = world()
            // All servers have been used before, so there is something to try although none answers.
            for (url in listOf(c, b, a)) connected(world, url)
            world.whitelist()
            world.pinnedServer = pinned
            world.processRestarted()

            val engine = engine(world)
            engine.setUiVisible(true)
            settle(3 * 60_000)
            assertEquals("a white list is not tried out with a tunnel: ${world.log}", 0, world.log.count { it.startsWith("up ") })

            settleUntil(engine, Status.ERROR)
            assertEquals("whitelist", engine.error?.code)
            engine.setUiVisible(false)
            val from = testScheduler.currentTime
            settle(60 * 60_000)
            // Should it be the knocks that are broken, one tunnel to every server finds that out.
            assertTrue("$pinned: ${world.covered(from)} ms", world.covered(from) <= (if (pinned == null) 3 else 1) * 13_000)
            assertTrue("it keeps looking: ${world.probes.size}", world.probes.size > 40)

            // It ends in the middle of the longest pause between two attempts.
            settleUntil(engine, Status.ERROR)
            for (url in listOf(a, b, c)) world.server(url).apply { alive = true; apiUp = true }
            settle(66_000)
            assertEquals("$pinned", Status.CONNECTED, engine.status)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun aNewNetworkIsAReasonToTryEverythingAgain() = runTest {
        val world = world()
        connected(world, a)
        world.whitelist()
        world.processRestarted()
        val engine = engine(world, a)
        engine.connect()
        settle(5 * 60_000)
        settleUntil(engine, Status.ERROR)
        assertEquals("whitelist", engine.error?.code)
        world.clearHistory()
        settle(2 * 60_000)
        assertEquals("only looking", emptyList<String>(), world.log.filterNot { it == "probe a" })

        // Another network, where only the web port of the server is blocked.
        world.server(a).alive = true
        engine.onNetworkChanged()
        settle(10_000)
        assertEquals(Status.CONNECTED, engine.status)
    }

    /** The servers answer, their tunnel port does not: no reason to cut the device off every minute either. */
    @Test
    fun aBlockedTunnelPortIsNotTriedOverAndOverUnseen() = runTest {
        val world = world()
        for (url in listOf(a, b, c)) world.server(url).alive = false
        val engine = engine(world)
        engine.connect()
        settle(5 * 60_000)
        assertEquals("one tunnel to each, in case it is only the knocks", 1, world.log.count { it == "up a" })
        assertTrue("a passing disturbance is not waited out for long: ${world.knocks}", world.knocks.count { it.second == "a" } >= 4)
        settle(25 * 60_000)
        val from = testScheduler.currentTime
        settle(60 * 60_000)
        // Every ten minutes or so each server gets 5.5 s.
        assertTrue("${world.covered(from)} ms", world.covered(from) in 1..6 * 18_000L)

        // Once it is on screen again, every retry is a full one.
        engine.setUiVisible(true)
        world.clearHistory()
        settle(3 * 60_000)
        assertTrue("${world.knocks}", world.knocks.count { it.second == "a" } >= 2)
    }

    /** A server far away answers now before and now after the fast ones have used up their patience. That is no news. */
    @Test
    fun aServerThatIsLateNowAndThenIsNoReasonToTryAgain() = runTest {
        val world = world()
        world.server(b).latencyMs = 380
        for (url in listOf(a, b)) world.server(url).alive = false
        val engine = engine(world, a, b)
        engine.connect()
        settle(30 * 60_000)
        val from = testScheduler.currentTime
        repeat(60) {
            world.server(b).latencyMs = if (it % 2 == 0) 460 else 380
            settle(60_000)
        }
        assertTrue("${world.covered(from)} ms", world.covered(from) in 1..6 * 48_000L)
    }

    /** What is still being asked past the tunnel by then has no meaning any more. */
    @Test
    fun aRevocationIsNotHeldUpByServersThatDoNotAnswer() = runTest {
        val world = world()
        val engine = enrolled(world, a, b)
        world.server(b).apply { alive = false; apiUp = false }
        engine.connect()
        settle(400)
        assertEquals(Status.CONNECTED, engine.status)
        world.tunnelIsUp = false
        engine.onTunnelRevoked()
        settle(100)
        assertEquals(Status.DISCONNECTED, engine.status)
    }

    @Test
    fun waitingEndsWithTheSession() = runTest {
        val world = world().apply { online = false; networkType = null }
        val engine = engine(world)
        val waits = waits(engine)
        engine.connect()
        settle(20_000)
        assertEquals(WaitReason.OFFLINE, waits.last())
        engine.disconnect()
        settle()
        assertNull(waits.last())

        // Refused for good: the user has to act, waiting would not help.
        world.online = true
        world.enrollFailure = VpnFailure(ErrorCode.POOL_EXHAUSTED, retryable = true)
        engine.connect()
        settle(2_000)
        assertEquals(WaitReason.SERVERS, waits.last())
        world.enrollFailure = VpnFailure(ErrorCode.ENROLL_KEY_INVALID, retryable = false)
        settle(3 * 60_000)
        assertEquals("enroll_key_invalid", engine.error?.code)
        assertNull(waits.last())
    }

    @Test
    fun aHeldTunnelKeepsTheProcessAliveByItself() = runTest {
        val world = world()
        world.holdOnBreak = true
        val engine = connected(world)
        val waits = waits(engine)
        world.appTraffic = 500
        world.whitelist()
        settle(10 * 60_000)
        assertEquals("whitelist", engine.error?.code)
        assertTrue(world.tunnelIsUp)
        assertEquals(listOf<WaitReason?>(null), waits)

        // The system would not let it be held: from here on nothing but the notice keeps it going.
        world.upFailure = VpnFailure(ErrorCode.TUNNEL, retryable = true)
        settle(2 * 60_000)
        assertFalse(world.tunnelIsUp)
        assertNotNull(waits.last())
    }

    /** Under a white list people try what else they have. The client must not take the slot back every minute. */
    @Test
    fun waitingEndsWhenTheUserSwitchesToAnotherVpnApp() = runTest {
        val world = world().apply { whitelist() }
        val engine = engine(world)
        val waits = waits(engine)
        engine.connect()
        settle(5 * 60_000)
        assertEquals(WaitReason.WHITELIST, waits.last())

        val claims = world.consentChecks
        world.ownsSlot = false
        settle(90_000)
        assertEquals(Status.DISCONNECTED, engine.status)
        assertEquals("the slot is left to the other app", claims, world.consentChecks)
        assertNull(waits.last())
        assertTrue("as after any other revocation", world.userDisconnected)

        engine.connect()
        settle(9_000)
        assertEquals("the user can come back", "whitelist", engine.error?.code)
    }

    @Test
    fun aSystemThatCannotTellWhoOwnsTheSlotDoesNotEndTheWait() = runTest {
        val world = world().apply { whitelist(); knowsSlot = false }
        val engine = engine(world)
        engine.connect()
        settle(10 * 60_000)
        for (url in listOf(a, b, c)) world.server(url).apply { alive = true; apiUp = true }
        settle(90_000)
        assertEquals(Status.CONNECTED, engine.status)
    }

    @Test
    fun aRevocationDuringTheSearchForTheReasonIsJudgedByWhenItCame() = runTest {
        for ((after, ends) in listOf(100L to false, 5_200L to true)) {
            val world = world()
            world.holdOnBreak = true
            val engine = connected(world)
            world.appTraffic = 500
            world.whitelist()
            world.siteRefusals = 3
            // The tunnel has just been replaced by the one that is held, and the sites are being asked.
            while (world.siteRequests.isEmpty()) settle(100)
            settle(after)
            assertEquals("still searching", Status.CONNECTING, engine.status)
            engine.onTunnelRevoked()
            settle(6_000 - after)
            // The first is the echo of our own restart, although it is read when that is long past.
            assertEquals("$after", ends, world.userDisconnected)
            assertEquals("$after", if (ends) Status.DISCONNECTED else Status.ERROR, engine.status)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun deadServersAreNotBlamedOnTheOperator() = runTest {
        val world = world().apply { whitelist(); sitesUp = (SiteCheck.RUSSIAN + SiteCheck.FOREIGN).toSet() }
        val engine = engine(world)
        engine.connect()
        settle(10_000)
        assertEquals(Status.ERROR, engine.status)
        assertNotEquals("whitelist", engine.error?.code)
        assertNotEquals("offline", engine.error?.code)
    }

    @Test
    fun wifiThatLeadsNowhereIsNoInternet() = runTest {
        val world = world().apply { whitelist(); networkType = NetworkType.WIFI; sitesUp = emptySet() }
        val engine = engine(world)
        engine.connect()
        // It might be a slow one, so the servers get ten seconds more after the first four.
        settle(15_000)
        assertEquals("offline", engine.error?.code)
        assertEquals(true, engine.error?.retrying)
    }

    @Test
    fun withoutAnyNetworkNobodyIsAsked() = runTest {
        val world = world().apply { online = false; networkType = null }
        val engine = engine(world)
        engine.connect()
        settle(20_000)
        assertEquals("offline", engine.error?.code)
        assertEquals(emptyList<Any>(), world.siteRequests)
    }

    @Test
    fun theSitesAreAskedAtMostOnceAMinute() = runTest {
        val world = world().apply { whitelist() }
        val engine = engine(world)
        engine.connect()
        repeat(120) {
            settle(5_000)
            // Impatience: every tap starts over, and the answer stays the same.
            if (it % 4 == 0) engine.connect()
        }
        val foreign = world.siteRequests.filter { it.second == SiteCheck.FOREIGN }.map { it.first }
        assertTrue("$foreign", foreign.size in 2..11)
        assertTrue("$foreign", foreign.zipWithNext().all { (one, next) -> next - one >= 60_000 })
        assertEquals("whitelist", engine.error?.code)
    }

    @Test
    fun aVerdictAboutOneNetworkSaysNothingAboutTheNext() = runTest {
        val world = world().apply { whitelist() }
        val engine = engine(world)
        engine.connect()
        settle(8_500)
        assertEquals("whitelist", engine.error?.code)

        // From the mobile network to a Wi-Fi on which the servers do not answer for another reason.
        world.networkType = NetworkType.WIFI
        world.sitesUp = (SiteCheck.RUSSIAN + SiteCheck.FOREIGN).toSet()
        val seen = states(engine)
        engine.onNetworkChanged()
        settle(30_000)
        assertEquals(NetworkType.WIFI, engine.state.value.networkType)
        // The first state is the one before the change.
        val codes = seen.dropWhile { it.error?.code == "whitelist" }.mapNotNull { it.error?.code }
        assertTrue("$codes", codes.isNotEmpty() && "whitelist" !in codes)
    }

    @Test
    fun errorsThatHaveAReasonOfTheirOwnAreNotLookedInto() = runTest {
        val world = world().apply { enrollFailure = VpnFailure(ErrorCode.POOL_EXHAUSTED, retryable = true) }
        val engine = engine(world, a)
        engine.connect()
        settle(20_000)
        assertEquals("pool_exhausted", engine.error?.code)
        assertEquals(emptyList<Any>(), world.siteRequests)
    }

    // ---- The reason, before every server has been tried ----------------------------------------------------

    /** The parameters of all [urls] are on the device, and the process has just been started. */
    private fun TestScope.enrolled(world: FakeWorld, vararg urls: String): VpnEngine {
        for (url in urls.reversed()) connected(world, url)
        settle(60_000)
        world.processRestarted()
        return engine(world, *urls)
    }

    /** What happened to the tunnel since [from], with the time that had passed. */
    private fun FakeWorld.tunnelSince(from: Long) =
        timeline.filter { it.second.startsWith("up") || it.second == "down" }.map { it.first - from to it.second }

    private fun shown(seen: List<VpnState>): List<String> =
        seen.map { it.error?.code ?: it.status.wire }.fold(emptyList()) { all, one -> if (all.lastOrNull() == one) all else all + one }

    @Test
    fun aWhiteListIsExplainedLongBeforeTheLastServerHasBeenTried() = runTest {
        for (urls in listOf(arrayOf(a), arrayOf(a, b, c))) for (trust in listOf(1, 0)) {
            val world = world()
            val engine = enrolled(world, *urls)
            world.knockTrust = trust
            world.whitelist()
            val seen = states(engine)
            val from = testScheduler.currentTime
            // Until a knock has been answered on this device a tunnel follows the ones that were in vain.
            val blindMs = if (trust > 0) 0L else 2_700L
            engine.connect()
            settle(blindMs + 6_900)
            assertEquals(Status.CONNECTING, engine.status)
            settle(200)
            assertEquals(Status.ERROR, engine.status)
            assertEquals("whitelist", engine.error?.code)
            assertEquals(true, engine.error?.retrying)

            // The system's VPN key goes with the attempt, and the rounds that follow only look.
            settle(4_800)
            assertEquals(if (trust > 0) emptyList() else listOf(blindMs + 30 to "up a", blindMs + 7_000L to "down"), world.tunnelSince(from))
            assertEquals("the reason stays", listOf("disconnected", "connecting", "whitelist"), shown(seen))
            settle(200)
            assertEquals(Status.CONNECTING, engine.status)
            assertEquals(Step.SERVERS, engine.state.value.step)
            assertEquals(1, world.probes.count { it == a })
            assertEquals("asked once, all at the same time", listOf(3_000L), world.siteRequests.map { it.first - from }.distinct())

            for (url in urls) world.server(url).apply { alive = true; apiUp = true }
            settle(60_000)
            assertEquals(Status.CONNECTED, engine.status)
            // Nobody is looking, so the round that had just begun only asks the servers (see [VpnEngine.waiting]).
            assertEquals("connected", shown(seen).last())
            assertEquals(setOf("disconnected", "connecting", "whitelist", "connected"), shown(seen).toSet())
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun noInternetIsExplainedOnceOneAttemptHasHadItsTime() = runTest {
        for (trust in listOf(1, 0)) {
            val world = world()
            val engine = enrolled(world, a, b, c)
            world.knockTrust = trust
            world.whitelist()
            world.sitesUp = emptySet()
            val from = testScheduler.currentTime
            val blindMs = if (trust > 0) 0L else 2_700L
            engine.connect()
            // The sites may just have been too slow, as on a 2G network.
            settle(blindMs + 11_900)
            assertEquals(Status.CONNECTING, engine.status)
            settle(200)
            assertEquals("offline", engine.error?.code)
            assertEquals(true, engine.error?.retrying)
            assertEquals(if (trust > 0) emptyList() else listOf(blindMs + 30 to "up a", blindMs + 12_000L to "down"), world.tunnelSince(from))
        }

        // Without any network there is nobody to ask and nothing to try.
        val nowhere = world()
        val stranded = enrolled(nowhere, a, b, c)
        nowhere.online = false
        stranded.connect()
        settle(1_000)
        assertEquals("offline", stranded.error?.code)
        assertEquals(emptyList<Any>(), nowhere.siteRequests)
        assertEquals(emptyList<String>(), nowhere.ops)
    }

    /** On some networks a filter takes every connection, and only a question shows that nobody is behind it. */
    @Test
    fun aFilterThatAnswersForTheServersDoesNotHideTheWhiteList() = runTest {
        for (urls in listOf(arrayOf(a), arrayOf(a, b, c))) for (knocks in listOf(true, false)) {
            val world = world()
            if (!knocks) world.knockFate = Knock.Unsent
            val engine = enrolled(world, *urls)
            world.whitelist()
            world.pingsAnsweredByOthers = true
            val from = testScheduler.currentTime
            engine.connect()
            settle(14_000)
            assertEquals("whitelist", engine.error?.code)
            assertEquals("one tunnel is enough to find out, if any", if (knocks) emptyList() else listOf(0L to "up a", 5_750L to "down"), world.tunnelSince(from))

            // No server is blamed for it.
            for (url in urls) world.server(url).apply { alive = true; apiUp = true }
            world.pingsAnsweredByOthers = false
            engine.onNetworkChanged()
            settle(2_000)
            assertEquals(Status.CONNECTED, engine.status)
            assertEquals(a, engine.state.value.server.url)
            engine.disconnect()
            settle()
        }
    }

    /** Some networks block the servers' web ports only. They must not notice that anybody is looking for reasons. */
    @Test
    fun aTunnelThatGetsThroughNeedsNoExplanation() = runTest {
        for (sites in listOf(SiteCheck.RUSSIAN + SiteCheck.FOREIGN, SiteCheck.RUSSIAN, emptyList())) {
            for (handshakeMs in listOf(300L, 3_000L)) {
                val world = world()
                val engine = enrolled(world, a, b, c)
                for (url in listOf(a, b, c)) world.server(url).apiUp = false
                world.sitesUp = sites.toSet()
                world.handshakeDelayMs = handshakeMs
                val seen = states(engine)
                val from = testScheduler.currentTime
                engine.connect()
                settle(2 * handshakeMs + 500)
                assertEquals("$sites", Status.CONNECTED, engine.status)
                settle(60_000)
                assertEquals("no other tunnel, no restart", listOf((if (handshakeMs > 300) handshakeMs else 10L) + Handshake.REST_MS to "up a"), world.tunnelSince(from))
                assertEquals("$sites", listOf("disconnected", "connecting", "connected"), shown(seen))
                engine.disconnect()
                settle()
            }
        }
    }

    /** The first message of a tunnel is easily lost, and the engine in the tunnel repeats it after five seconds only. */
    @Test
    fun aLostFirstMessageIsNotTheEndOfTheAttempt() = runTest {
        // Straight to the last server, and after asking everybody.
        for (direct in listOf(true, false)) {
            val world = world()
            val engine = enrolled(world, a, b, c)
            for (url in listOf(a, b, c)) world.server(url).apiUp = false
            world.sitesUp = SiteCheck.RUSSIAN.toSet()
            for (url in listOf(a, b, c)) world.server(url).rttMs = 300
            world.firstLostRetryMs = 5_170
            if (!direct) world.askServersAt = null
            val seen = states(engine)
            engine.connect()
            // The knock is late by a second as well.
            settle(if (direct) 7_200 else 11_200)
            assertEquals("$direct", listOf("disconnected", "connecting", "connected"), shown(seen))
            engine.disconnect()
            settle()
        }
    }

    /** Nobody is in a hurry to read the same explanation again, so a very slow tunnel gets through at the next attempt. */
    @Test
    fun oneThatIsExplainedAlreadyIsWaitedForInFull() = runTest {
        val world = world()
        val engine = enrolled(world, a, b, c)
        for (url in listOf(a, b, c)) world.server(url).apiUp = false
        world.sitesUp = SiteCheck.RUSSIAN.toSet()
        world.handshakeDelayMs = 10_700
        engine.connect()
        settle(9_800)
        assertEquals("whitelist", engine.error?.code)
        settle(11 * 60_000)
        assertEquals(Status.CONNECTED, engine.status)
    }

    /** With an attempt a round, the one server the network lets a tunnel through to must not wait behind the others for ever. */
    @Test
    fun everyServerGetsItsTurnBehindAnExplanation() = runTest {
        for (tapping in listOf(true, false)) {
            // Where one can knock, that server is found at the first attempt (see [VpnEngineKnockTest]).
            val world = world().apply { knockFate = Knock.Unsent }
            val engine = enrolled(world, a, b, c)
            world.whitelist()
            world.server(b).alive = true
            engine.connect()
            settleUntil(engine, Status.ERROR)
            assertEquals("whitelist", engine.error?.code)
            if (tapping) {
                engine.connect()
                settle(5_000)
            } else {
                settle(11 * 60_000)
            }
            assertEquals("$tapping: ${world.log}", Status.CONNECTED, engine.status)
            assertEquals(b, engine.state.value.server.url)
            assertEquals(listOf("up a", "up b"), world.log.filter { it.startsWith("up ") })
            engine.disconnect()
            settle()
        }
    }

    /** Only while the device is meant to stay covered: otherwise the key would contradict the error. */
    @Test
    fun aHeldConnectionMayComeBackBehindTheExplanation() = runTest {
        val world = world()
        world.holdOnBreak = true
        val engine = enrolled(world, a, b, c)
        world.whitelist()
        world.server(b).alive = true
        world.server(a).alive = true
        engine.connect()
        settle(5_000)
        assertEquals(a, engine.state.value.server.url)
        world.appTraffic = 500
        world.server(a).alive = false
        val seen = states(engine)
        settle(3 * 60_000)
        assertEquals(listOf("connected", "connecting", "whitelist"), shown(seen).filterIndexed { i, s -> i < 3 || s !in listOf("connecting", "whitelist", "connected") })
        settle(60_000)
        assertEquals(Status.CONNECTED, engine.status)
        val state = engine.state.value
        assertEquals(b, state.server.url)
        assertNotNull(state.connectedSince)
        assertNotNull(state.lastHandshake)
        assertNull(state.error)
    }

    /** Slow, but the internet is there: then the error is none until the servers have all failed. */
    @Test
    fun withTheInternetThereEveryServerGetsItsChanceFirst() = runTest {
        val world = world()
        val engine = enrolled(world, a, b)
        for (url in listOf(a, b)) world.server(url).apply { alive = false; apiUp = false }
        val seen = states(engine)
        engine.connect()
        // Both are knocked at, the second one a moment later.
        settle(12_200)
        assertEquals(listOf("disconnected", "connecting"), shown(seen))
        settle(500)
        assertEquals("all_servers_down", engine.error?.code)
    }

    @Test
    fun anExplanationIsAboutTheNetworkTheDeviceIsOn() = runTest {
        // Before the sites have been heard: what they say is not about the new network.
        val world = world()
        val engine = enrolled(world, a, b, c)
        world.whitelist()
        val seen = states(engine)
        engine.connect()
        settle(5_000)
        world.networkType = NetworkType.WIFI
        engine.onNetworkChanged()
        settle(6_500)
        assertEquals(listOf("disconnected", "connecting"), shown(seen))
        assertEquals(Status.CONNECTING, engine.status)
        // Here the servers can be reached; the next knock is answered.
        for (url in listOf(a, b, c)) world.server(url).apply { alive = true; apiUp = true }
        settle(3_500)
        assertEquals(Status.CONNECTED, engine.status)

        // And after: another network is a reason to try again at once.
        val other = world()
        val client = enrolled(other, a, b, c)
        other.whitelist()
        val from = testScheduler.currentTime
        client.connect()
        settle(10_000)
        assertEquals("whitelist", client.error?.code)
        assertEquals(emptyList<Any>(), other.tunnelSince(from))
        other.server(a).alive = true
        client.onNetworkChanged()
        settle(100)
        assertEquals(Status.CONNECTING, client.status)
        assertEquals(Step.SERVERS, client.state.value.step)
        assertNull(client.error)
        settle(5_000)
        assertEquals(Status.CONNECTED, client.status)
        assertEquals(a, client.state.value.server.url)
    }

    @Test
    fun disconnectingEndsTheSearchForTheReason() = runTest {
        for (after in listOf(3_000L, 6_000L, 10_000L)) {
            val world = world()
            val engine = enrolled(world, a, b, c)
            world.whitelist()
            engine.connect()
            settle(after)
            engine.disconnect()
            settle(100)
            assertFalse(world.tunnelIsUp)
            val seen = states(engine)
            val asked = world.siteRequests.size
            val done = world.log.size
            settle(2 * 60_000)
            assertEquals("$after", listOf("disconnected"), shown(seen))
            assertEquals("$after", asked, world.siteRequests.size)
            assertEquals("$after", done, world.log.size)
        }
    }

    @Test
    fun whoComesBackAtOnceGetsTheAnswerWithoutAskingTwice() = runTest {
        val world = world()
        val engine = enrolled(world, a, b, c)
        world.whitelist()
        engine.connect()
        settle(6_000)
        engine.disconnect()
        settle(500)
        engine.connect()
        // Nobody is known to answer now, so all are asked first, for 4 s.
        settle(4_000 + 7_100)
        assertEquals("whitelist", engine.error?.code)
        assertEquals(3, world.siteRequests.size)
    }

    @Test
    fun onlyTheUserStartsATunnelBehindAnExplanation() = runTest {
        val world = world()
        val engine = enrolled(world, a, b, c)
        // As long as nobody has answered a knock on this device. After that there is none at all.
        world.knockTrust = 0
        world.whitelist()
        engine.setUiVisible(true)
        settle(9_800)
        assertEquals("whitelist", engine.error?.code)
        world.clearHistory()
        // A look at another app and back: the servers are asked again, and that is all.
        repeat(4) {
            engine.setUiVisible(false)
            settle(1_000)
            engine.setUiVisible(true)
            settle(1_000)
        }
        settleUntil(engine, Status.ERROR)
        assertEquals("whitelist", engine.error?.code)
        assertEquals(emptyList<String>(), world.ops)

        engine.connect()
        settle(100)
        assertEquals(Status.CONNECTING, engine.status)
        assertEquals(Step.SERVERS, engine.state.value.step)
        settle(7_000)
        assertEquals("whoever asks gets a real attempt", listOf("up"), world.ops)
        settle(6_800)
        assertEquals("whitelist", engine.error?.code)
        assertEquals(listOf("up", "down"), world.ops)
        assertEquals("the sites are not asked again within a minute", emptyList<Any>(), world.siteRequests)
    }

    @Test
    fun thePinnedServerIsTheOnlyOneTriedAndExplainedAsWell() = runTest {
        val world = world()
        val engine = enrolled(world, a, b, c)
        engine.selectServer(b)
        world.whitelist()
        val seen = states(engine)
        val done = world.log.size
        engine.connect()
        settle(8_100)
        assertEquals("whitelist", engine.error?.code)
        assertEquals(b, engine.state.value.server.url)
        settle(50_000)
        assertEquals(setOf("disconnected", "connecting", "whitelist"), shown(seen).toSet())
        assertEquals(setOf("probe b"), world.log.drop(done).toSet())
        assertEquals(setOf("b"), world.knocks.map { it.second }.toSet())
        assertEquals(3, world.siteRequests.size)

        world.server(b).apply { alive = true; apiUp = true }
        settle(60_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(b, engine.state.value.server.url)
    }

    /** Nobody asks the pinned server before the tunnel, so its silence has to show first. */
    @Test
    fun aPinnedServerThatAnswersIsNoReasonToAskTheSites() = runTest {
        val world = world()
        val engine = enrolled(world, a, b)
        engine.selectServer(b)
        world.handshakeDelayMs = 3_000
        world.server(b).latencyMs = 3_000
        engine.connect()
        settle(6_500)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(emptyList<Any>(), world.siteRequests)
        engine.disconnect()
        settle()

        // It hands out parameters and then its tunnel port is silent: that is the server's own fault.
        val fresh = world().apply { server(b).alive = false; enrollDelayMs = 6_000; sitesUp = SiteCheck.RUSSIAN.toSet(); pinnedServer = b }
        val client = engine(fresh, a, b)
        val seen = states(client)
        client.connect()
        settle(30_000)
        assertTrue("${shown(seen)}", "whitelist" !in shown(seen) && "no_handshake" in shown(seen))
    }

    /** The parameters were confirmed minutes ago, so the attempt ends without asking the server once more. */
    @Test
    fun theReasonDoesNotChangeWhenTheAttemptIsOver() = runTest {
        val world = world()
        val engine = connected(world, visible = false, b, a)
        engine.selectServer(a)
        engine.disconnect()
        settle(30_000)
        world.whitelist()
        val seen = states(engine)
        engine.connect()
        settle(5 * 60_000)
        assertEquals(setOf("disconnected", "connecting", "whitelist"), shown(seen).toSet())
    }
}
