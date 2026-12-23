package app.strekoza.vpn.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * How long the way to "connected" may take, with the costs measured on a phone and on real networks.
 * The limits are made of what cannot be avoided: round trips, the start and stop of the VPN service,
 * and the patience that a lost packet deserves.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEngineSpeedTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"

    /**
     * A way to the servers: [rttMs] to a, a little more to b. When [lossy], the first message of
     * every knock and of every tunnel is lost, and nothing but the engine in the tunnel can make up
     * for the latter.
     */
    private class Path(val rttMs: Long, val lossy: Boolean) {
        val farMs = rttMs * 13 / 10

        private val knockMs = farMs + if (lossy) FakeWorld.KNOCKS_AT_MS[1] else 0

        /** From the first knock until the handshake of the tunnel has been noticed. */
        val tunnelMs = knockMs + SERVICE_MS + farMs + if (lossy) LOST_MS + 300 else 100

        /** For as long a server that does not answer is alone in being knocked at. */
        val headStartMs = 320L

        /** From the first knock at a server that is dead, while another one is not that has never been used, to the end of the attempt. */
        val deadMs = maxOf(1_500, 3 * farMs) + 100

        /** The same for one that can be reached, but does not answer a knock. */
        val muteMs = 2_700 + 2 * farMs + 100

        /** A question to all servers; [enrollMs] is one to a single server. */
        val askMs = 2 * farMs
        val enrollMs = 2 * farMs

        override fun toString() = "$rttMs ms" + if (lossy) ", lossy" else ""
    }

    private fun onEveryPath(test: suspend TestScope.(Path) -> Unit) {
        for (lossy in listOf(false, true)) for (rttMs in listOf(40L, 120L, 700L)) runTest { test(Path(rttMs, lossy)) }
    }

    private fun TestScope.world(path: Path) = FakeWorld(testScheduler).apply {
        server(a).rttMs = path.rttMs
        server(b).rttMs = path.farMs
        upCostMs = SERVICE_MS
        downCostMs = SERVICE_MS
        if (path.lossy) firstLostRetryMs = LOST_MS
    }

    private fun TestScope.settle(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private var process: Job? = null

    private fun TestScope.engine(world: FakeWorld, vararg urls: String = arrayOf(a, b)): VpnEngine {
        val job = Job(backgroundScope.coroutineContext.job).also { process = it }
        return VpnEngine(CoroutineScope(backgroundScope.coroutineContext + job), world, world, world, urls.map { ServerRef(it, "key") }, emptySet(), world).also { runCurrent() }
    }

    /** An engine that is connected to a and, if [both], holds parameters for b as well. */
    private fun TestScope.connected(world: FakeWorld, both: Boolean = true, vararg urls: String = arrayOf(a, b)): VpnEngine {
        val engine = engine(world, *urls)
        if (both && urls.size > 1) {
            engine.selectServer(b)
            engine.connect()
            settle(20_000)
            engine.disconnect()
            engine.selectServer(null)
            settle(1_000)
            world.lastServer = a
        }
        engine.connect()
        settle(30_000)
        assertEquals(Status.CONNECTED, engine.state.value.status)
        assertEquals(a, engine.state.value.server.url)
        return engine
    }

    /** The app is started after its process has been gone for a while. */
    private fun TestScope.restarted(world: FakeWorld, vararg urls: String = arrayOf(a, b)): VpnEngine {
        process!!.cancel()
        settle(1_000)
        world.processRestarted()
        settle(10 * 60_000)
        return engine(world, *urls)
    }

    private fun FakeWorld.kill(url: String) = server(url).run { alive = false; apiUp = false }

    /** The server has lost its list of devices: nothing works until this one enrolls again. */
    private fun FakeWorld.forget(url: String) = server(url).run { alive = false; onEnrolled = { alive = true } }

    /** Checks that [start] leads to a connection with [server] within [limitMs], and that nothing was sent into a tunnel. */
    private fun TestScope.assertFast(path: Path, limitMs: Long, world: FakeWorld, engine: VpnEngine, server: String, start: () -> Unit) {
        world.clearHistory()
        val from = testScheduler.currentTime
        start()
        runCurrent()
        while (engine.state.value.run { status != Status.CONNECTED || this.server.url != server } && testScheduler.currentTime - from < 60_000) settle(10)
        val tookMs = testScheduler.currentTime - from
        val log = world.timeline.joinToString { (at, entry) -> "${at - from} $entry" }
        assertTrue("$path: $tookMs ms instead of $limitMs ($log)", tookMs <= limitMs)
        world.assertNoViolations()
    }

    @Test
    fun theFirstStartEverTakesAFewRoundTrips() = onEveryPath { path ->
        val world = world(path)
        val engine = engine(world)
        assertFast(path, path.askMs + path.enrollMs + path.tunnelMs, world, engine, a) { engine.connect() }
    }

    @Test
    fun aDeadServerHoldsUpTheFirstStartForAMomentOnly() = onEveryPath { path ->
        val world = world(path)
        world.kill(b)
        val engine = engine(world)
        assertFast(path, path.askMs + maxOf(400, path.askMs) + path.enrollMs + path.tunnelMs, world, engine, a) { engine.connect() }
    }

    @Test
    fun everyOtherStartGoesStraightToTheLastServer() = onEveryPath { path ->
        for (otherIsDead in listOf(false, true)) {
            val world = world(path)
            val before = connected(world)
            if (otherIsDead) world.kill(b)
            before.disconnect()
            settle(3_000)
            assertFast(path, path.tunnelMs, world, before, a) { before.connect() }

            val engine = restarted(world)
            assertFast(path, path.tunnelMs, world, engine, a) { engine.setUiVisible(true) }
            assertEquals("nobody has been asked anything", emptyList<String>(), world.probes + world.requests.map { it.server.url })
            engine.disconnect()
            settle(1_000)
        }
    }

    /** The servers are being measured then, and that must not hold up the tap. */
    @Test
    fun aTapRightAfterOpeningTheAppIsNoSlower() = onEveryPath { path ->
        val world = world(path)
        connected(world).disconnect()
        settle(1_000)
        val engine = restarted(world)
        engine.setUiVisible(true)
        settle(500)
        assertFast(path, path.tunnelMs, world, engine, a) { engine.connect() }
    }

    @Test
    fun aDeadServerIsLeftAtOnce() = onEveryPath { path ->
        for (both in listOf(true, false)) {
            val world = world(path)
            connected(world, both)
            world.kill(a)
            val engine = restarted(world)
            assertFast(path, (if (both) path.headStartMs else path.deadMs + path.enrollMs) + path.tunnelMs, world, engine, b) { engine.setUiVisible(true) }
            engine.disconnect()
            settle(1_000)
        }
    }

    @Test
    fun aServerWhoseTunnelPortIsBlockedIsLeftAtOnce() = onEveryPath { path ->
        val world = world(path)
        connected(world)
        world.server(a).alive = false
        val engine = restarted(world)
        assertFast(path, path.headStartMs + path.tunnelMs, world, engine, b) { engine.setUiVisible(true) }
    }

    @Test
    fun aServerWhoseWebPortIsBlockedIsNotMissedThere() = onEveryPath { path ->
        val world = world(path)
        connected(world)
        world.server(a).apiUp = false
        val engine = restarted(world)
        assertFast(path, path.tunnelMs, world, engine, a) { engine.setUiVisible(true) }
    }

    @Test
    fun aServerThatHasForgottenTheDeviceDoesNotKeepItWaiting() = onEveryPath { path ->
        val world = world(path)
        connected(world)
        world.forget(a)
        val engine = restarted(world)
        assertFast(path, path.headStartMs + path.tunnelMs, world, engine, b) { engine.setUiVisible(true) }
        engine.disconnect()
        settle(1_000)

        // With nobody else to go to it is asked for new parameters.
        val alone = world(path)
        connected(alone, urls = arrayOf(a))
        alone.forget(a)
        val single = restarted(alone, a)
        assertFast(path, path.muteMs + path.askMs + path.enrollMs + path.tunnelMs, alone, single, a) { single.setUiVisible(true) }
        single.disconnect()
        settle(1_000)

        // The operator has set up all of them anew. Both are asked, and their round trips measured.
        val fleet = world(path)
        connected(fleet)
        fleet.forget(a)
        fleet.forget(b)
        val all = restarted(fleet)
        assertFast(path, path.muteMs + path.askMs + 300 + path.enrollMs + path.tunnelMs, fleet, all, b) { all.setUiVisible(true) }
    }

    @Test
    fun aChoiceByHandIsMadeAtOnce() = onEveryPath { path ->
        for (both in listOf(true, false)) {
            val world = world(path)
            val engine = connected(world, both)
            assertFast(path, SERVICE_MS + (if (both) 0 else path.enrollMs) + path.tunnelMs, world, engine, b) { engine.selectServer(b) }
            engine.disconnect()
            settle(1_000)
        }
    }

    private companion object {
        /** Starting or stopping the VPN service. */
        const val SERVICE_MS = 150L

        /** When the engine in the tunnel repeats a message that got no answer. */
        const val LOST_MS = 5_170L
    }
}
