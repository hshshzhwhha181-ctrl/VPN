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
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress

/**
 * Where three things meet that know nothing of each other: a tunnel that is kept through a gap, the
 * white list, which wants a new tunnel whenever it changes, and the knock, without which there is no
 * new tunnel.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineSeamsTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"

    private val worlds = ArrayList<FakeWorld>()

    /** A phone with two servers it knows, two applications of the white list and some traffic. */
    private fun TestScope.world(prepare: FakeWorld.() -> Unit = {}) = FakeWorld(testScheduler).also { world ->
        worlds += world
        world.networkType = NetworkType.CELLULAR
        world.appTraffic = 500
        world.directList = DirectFixtures.list
        world.installedApps += listOf("ru.bank", "ru.shop")
        val keys = KeyPair()
        world.writeSecret(VpnEngine.SECRET_IDENTITY, keys.privateKey.toBase64())
        val store = EnrollmentStore(world, emptySet())
        for ((index, url) in listOf(a, b).withIndex()) {
            world.server(url).rttMs = 60L + 20 * index
            store.put(EnrollResponse.parse(world.enrollBody(world.server(url)), url, emptySet(), keys.publicKey.toBase64()))
        }
        world.lastServer = a
        world.askServersAt = world.wallMs() + 24 * 60 * MINUTE
        world.autoConnect = false
        world.knockTrust = 1
        world.prepare()
    }

    private fun TestScope.engine(world: FakeWorld, visible: Boolean = true) =
        VpnEngine(backgroundScope, world, world, world, listOf(a, b).map { ServerRef(it, "key") }, emptySet(), world).also {
            it.setUiVisible(visible)
            runCurrent()
        }

    private fun TestScope.connected(world: FakeWorld, visible: Boolean = true): VpnEngine {
        val engine = engine(world, visible)
        engine.connect()
        settle(MINUTE)
        assertEquals(Status.CONNECTED, engine.status)
        world.clearHistory()
        return engine
    }

    private fun TestScope.settle(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private val TestScope.now: Long get() = testScheduler.currentTime
    private val VpnEngine.status get() = state.value.status

    /** Everything the engine says from here on. */
    private fun TestScope.said(engine: VpnEngine) = ArrayList<Status>().also { said ->
        backgroundScope.launch { engine.state.map { it.status }.distinctUntilChanged().collect { said += it } }
        runCurrent()
    }

    private fun FakeWorld.silent(silent: Boolean = true) {
        for (url in listOf(a, b)) server(url).apply { alive = !silent; apiUp = !silent }
        sitesUp = if (silent) emptySet() else (SiteCheck.RUSSIAN + SiteCheck.FOREIGN).toSet()
    }

    private val FakeWorld.tunnels get() = log.filter { it == "down" || it.startsWith("up ") }

    private fun VpnEngine.install(world: FakeWorld, app: String) {
        world.installedApps += app
        onDirectChanged()
    }

    /** What makes the running tunnel an old one. */
    private val changes: Map<String, (FakeWorld, VpnEngine) -> Unit> = mapOf(
        "an application" to { world, engine -> engine.install(world, "ru.small") },
        "an own site" to { world, engine ->
            world.learned = DirectFixtures.learned("mine.example" to DirectFixtures.ips("45.60.0.1"))
            engine.setDirect(DirectChoice(own = listOf("mine.example")))
        },
        "the list switched off" to { _, engine -> engine.setDirect(DirectChoice(enabled = false)) },
        "no way past the VPN" to { world, engine -> world.lockdown = true; engine.onDirectChanged() },
        "no advertising" to { _, engine -> engine.setAdblock(true) },
    )

    @After
    fun nothingWentTheWrongWay() = worlds.forEach { it.assertNoViolations() }

    // ---- A tunnel that is kept --------------------------------------------------------------------

    /** The new tunnel would get no answer either, and then there would be no tunnel at all for a while. */
    @Test
    fun aChangeInAGapWaitsUntilTheServerAnswersAgain() = runTest {
        for (visible in listOf(true, false)) for ((what, change) in changes) for (after in listOf(5_000L, 25_000L)) {
            val name = "$what after $after ms, visible=$visible"
            val world = world()
            val engine = connected(world, visible)
            val old = world.options.last()
            val said = said(engine)
            world.silent()
            settle(after)
            change(world, engine)
            settle(40_000 - after)
            assertEquals(name, emptyList<String>(), world.tunnels)
            assertTrue(name, world.tunnelIsUp)
            world.silent(false)
            settle(10_000)
            assertEquals(name, listOf("down", "up a"), world.tunnels)
            assertTrue(name, world.options.last() != old)
            assertEquals(name, 1, said.count { it == Status.CONNECTED } - said.count { it == Status.CONNECTING })
            assertFalse("$name: $said", Status.ERROR in said)
            if (what != "no advertising") assertEquals("nobody has asked for it: $name", listOf(Status.CONNECTED), said)
            settle(5 * MINUTE)
            assertEquals("once is enough: $name", 2, world.tunnels.size)
            engine.disconnect()
            settle(1_000)
        }
    }

    @Test
    fun aChangeWithoutANetworkWaitsForOne() = runTest {
        for ((what, change) in changes) {
            val world = world()
            val engine = connected(world)
            val old = world.options.last()
            world.online = false
            engine.onNetworkChanged()
            settle(5_000)
            change(world, engine)
            settle(15_000)
            assertEquals(what, emptyList<String>(), world.tunnels)
            world.online = true
            engine.onNetworkChanged()
            settle(10_000)
            assertEquals(what, listOf("down", "up a"), world.tunnels)
            assertTrue(what, world.options.last() != old)
            assertEquals(what, Status.CONNECTED, engine.status)
            engine.disconnect()
            settle(1_000)
        }
    }

    @Test
    fun aChangeThatIsTakenBackInTheGapCostsNothing() = runTest {
        val world = world()
        val engine = connected(world)
        world.silent()
        settle(5_000)
        engine.install(world, "ru.small")
        settle(5_000)
        world.installedApps -= "ru.small"
        engine.onDirectChanged()
        settle(10_000)
        world.silent(false)
        settle(5 * MINUTE)
        assertEquals(emptyList<String>(), world.tunnels)
        assertEquals(Status.CONNECTED, engine.status)
    }

    /** A phone that restores its applications installs dozens of them in a row. */
    @Test
    fun manyChangesInAGapAreOneRestart() = runTest {
        val world = world()
        val engine = connected(world, visible = false)
        world.silent()
        repeat(15) {
            settle(2_000)
            engine.install(world, "ru.white.label.$it")
        }
        world.silent(false)
        settle(MINUTE)
        assertEquals(listOf("down", "up a"), world.tunnels)
        assertEquals(17, world.options.last().direct.apps.size)
    }

    /** The server is gone for good: its successor gets the change, and nothing is restarted for it again. */
    @Test
    fun aChangeWhileTheServersAreWeighedGoesIntoTheNextTunnel() = runTest {
        for (after in listOf(5_000L, 7_000L, 9_000L, 15_000L)) {
            val world = world()
            val engine = connected(world)
            world.server(a).apply { alive = false; apiUp = false }
            settle(after)
            engine.install(world, "ru.small")
            settle(MINUTE)
            assertEquals("after $after ms", Status.CONNECTED, engine.status)
            assertEquals("b", world.server(world.upServer!!).label)
            assertTrue("ru.small" in world.options.last().direct.apps)
            assertTrue("after $after ms: ${world.tunnels}", world.tunnels.count { it.startsWith("up ") } <= 2)
            val soFar = world.tunnels.size
            settle(10 * MINUTE)
            assertEquals("after $after ms", soFar, world.tunnels.size)
            engine.disconnect()
            settle(1_000)
        }
    }

    // ---- No tunnel, and nobody who answers ----------------------------------------------------------

    @Test
    fun aChangeDuringTheKnockIsInTheTunnelThatFollows() = runTest {
        for ((what, change) in changes) for (after in listOf(100L, 850L, 899L)) {
            val world = world { server(a).rttMs = 900; server(b).rttMs = 1_500 }
            val engine = engine(world)
            engine.connect()
            settle(after)
            assertEquals(what, emptyList<String>(), world.tunnels)
            change(world, engine)
            settle(10_000)
            assertEquals("$what after $after ms", listOf("up a"), world.tunnels)
            assertEquals(what, Status.CONNECTED, engine.status)
            assertEquals("$what after $after ms", world.directPlan(), world.options.single().direct)
            engine.disconnect()
            settle(1_000)
        }
    }

    @Test
    fun aChangeWhileNobodyAnswersStartsNoTunnelAndIsNotForgotten() = runTest {
        val world = world()
        val engine = connected(world)
        // The tunnel is given up, the key is gone, and only the web ports still answer.
        for (url in listOf(a, b)) world.server(url).alive = false
        settle(3 * MINUTE)
        assertEquals(Status.ERROR, engine.status)
        assertFalse(world.tunnelIsUp)
        world.clearHistory()
        repeat(20) {
            engine.install(world, "ru.white.label.$it")
            settle(3_000)
        }
        assertTrue("${world.tunnels}", world.tunnels.count { it.startsWith("up ") } <= 1)
        for (url in listOf(a, b)) world.server(url).alive = true
        settle(MINUTE)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(22, world.options.last().direct.apps.size)
    }

    @Test
    fun aChangeInAPauseWaitsForItsEnd() = runTest {
        val world = world()
        val engine = connected(world)
        engine.pause(5 * MINUTE)
        settle(MINUTE)
        world.clearHistory()
        engine.install(world, "ru.small")
        engine.setAdblock(true)
        settle(3 * MINUTE)
        assertEquals(emptyList<String>(), world.tunnels)
        assertEquals(emptyList<Pair<Long, String>>(), world.knocks)
        settle(2 * MINUTE)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("up a"), world.tunnels)
        assertTrue("ru.small" in world.options.last().direct.apps && world.options.last().adblock)
    }

    /**
     * A held tunnel keeps everything offline but what goes past it, so an application that is new on
     * the list has something to gain: it gets the next tunnel at once, and nobody gets a second one.
     */
    @Test
    fun aChangeWhileTheTunnelIsHeldLetsTheNewApplicationOut() = runTest {
        val world = world { holdOnBreak = true }
        val engine = connected(world)
        world.silent()
        settle(5 * MINUTE)
        assertTrue(world.tunnelIsUp)
        engine.install(world, "ru.small")
        settle(15_000)
        assertTrue(world.tunnelIsUp)
        assertTrue("ru.small" in world.options.last().direct.apps)
        val ups = world.options.size
        settle(2 * MINUTE)
        assertTrue("${world.options.size - ups} more in two minutes", world.options.size - ups <= 2 * 2)
        world.silent(false)
        settle(MINUTE)
        assertEquals(Status.CONNECTED, engine.status)
    }

    /** Under "Always-on VPN" as well, nothing comes through and the page would say that all is fine. */
    @Test
    fun aHeldTunnelThatFallsSilentSaysSoToo() = runTest {
        for (held in listOf<FakeWorld.() -> Unit>({ holdOnBreak = true }, { systemAlwaysOn = true; lockdown = true })) {
            val world = world(held)
            val engine = connected(world)
            world.silent()
            settle(25_000)
            assertEquals(Status.CONNECTED to Weak.SERVERS, engine.status to engine.state.value.weak)
            assertEquals(emptyList<String>(), world.tunnels)
            world.silent(false)
            settle(20_000)
            assertEquals(Status.CONNECTED to null, engine.status to engine.state.value.weak)
            engine.disconnect()
            settle(1_000)
        }
    }

    // ---- An application that is gone ------------------------------------------------------------------

    /** The answer to the knock still stands after a tunnel that could not be started for another reason. */
    @Test
    fun anApplicationThatDisappearsAtTheStartCostsNoSecondKnock() = runTest {
        val world = world { removedUnnoticed = "ru.shop" }
        val engine = engine(world)
        engine.connect()
        settle(3_000)
        assertEquals(Status.CONNECTED, engine.status)
        assertEquals(listOf("up a", "up a"), world.tunnels)
        assertEquals(listOf("a"), world.knocks.map { it.second })
        assertEquals(setOf("ru.bank"), world.options.single().direct.apps)
    }

    /** The second start is the one that breaks the promise of the knock, and it is found out as any other. */
    @Test
    fun aTunnelThatStaysSilentAfterSuchAStartIsLeftAsQuicklyAsAnyOther() = runTest {
        val took = listOf(null, "ru.shop").map { gone ->
            val world = world { removedUnnoticed = gone; server(a).alive = false }
            val engine = engine(world)
            // Everybody promises, and only b keeps it.
            world.knockFate = Knock.Answered(60)
            val from = now
            engine.connect()
            while (engine.status != Status.CONNECTED && now - from < 2 * MINUTE) settle(100)
            assertEquals("gone: $gone", Status.CONNECTED, engine.status)
            assertEquals("b", world.server(world.upServer!!).label)
            engine.disconnect()
            settle(1_000)
            now - from
        }
        assertTrue("$took", took[1] - took[0] <= 500)
    }

    // ---- The addresses of the sites ----------------------------------------------------------------------

    /** As VpnController wires it. Without a tunnel the questions would tell the operator what is on the list. */
    @Test
    fun addressesAreLookedUpOnlyBehindATunnel() = runTest {
        val world = world { for (url in listOf(a, b)) server(url).alive = false }
        val engine = engine(world)
        val asked = ArrayList<Pair<Long, Boolean>>()
        val names = object : SiteNames {
            var due = true
            override fun tunnel(): Any? = world.upServer
            override suspend fun resolve(tunnel: Any, host: String): List<InetAddress> {
                asked += now to (world.tunnelIsUp && world.lastHandshake != null)
                return DirectFixtures.ips("45.30.0.9")
            }
            override suspend fun due() = listOf("www.bank.ru", "api.bank.ru").takeIf { due }
            override suspend fun unknown(sites: List<String>) = sites.filterNot { world.learned.knows(it, today = 100) }
            override suspend fun learn(answers: Map<String, List<InetAddress>>, own: List<String>, round: Boolean) {
                if (round) due = false
                world.learned = world.learned.plus(answers, answers.keys, own, round, today = 100)
                engine.onDirectChanged()
            }
        }
        backgroundScope.launch {
            SiteLearner(names).run(
                connected = engine.state.map { it.status == Status.CONNECTED },
                own = engine.state.map { state -> state.direct?.takeIf { it.enabled && !it.blocked }?.own.orEmpty() },
            )
        }
        engine.setDirect(DirectChoice(own = listOf("mine.example")))
        engine.connect()
        settle(10 * MINUTE)
        assertEquals(Status.ERROR, engine.status)
        assertEquals("nobody answers, nobody is asked", 0, asked.size)

        for (url in listOf(a, b)) world.server(url).alive = true
        world.clearHistory()
        settle(3 * MINUTE)
        assertEquals(Status.CONNECTED, engine.status)
        assertTrue("$asked", asked.size >= 3 && asked.all { it.second })
        assertTrue("one tunnel, and at most one more for each of the two answers: ${world.tunnels}", world.tunnels.count { it == "down" } <= 2)
        val soFar = world.tunnels.size
        settle(60 * MINUTE)
        assertEquals("no loop of answers and tunnels", soFar, world.tunnels.size)
    }

    // ---- "Block connections without VPN" --------------------------------------------------------------------

    @Test
    fun withoutAWayPastTheVpnTheStartIsAsQuickAsEver() = runTest {
        val took = listOf(false, true).map { shut ->
            val world = world { lockdown = shut; systemAlwaysOn = shut }
            val engine = engine(world)
            val from = now
            engine.connect()
            while (engine.status != Status.CONNECTED && now - from < MINUTE) settle(10)
            assertEquals(shut, engine.state.value.direct?.blocked)
            assertEquals("no needless second tunnel", 1, world.options.size)
            now - from
        }
        assertEquals(took[0], took[1])
    }

    private companion object {
        const val MINUTE = 60_000L
    }
}
