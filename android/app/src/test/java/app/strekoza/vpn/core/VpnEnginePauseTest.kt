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

/** The VPN switched off for some minutes: see [VpnEngine.pause]. */
@OptIn(ExperimentalCoroutinesApi::class)
class VpnEnginePauseTest {
    private val worlds = ArrayList<FakeWorld>()

    private fun TestScope.engine(world: FakeWorld, vararg urls: String = arrayOf(Fixtures.SERVER_URL)) =
        VpnEngine(backgroundScope, world, world, world, urls.map { ServerRef(it, "key") }, emptySet(), world).also { runCurrent() }

    private fun TestScope.settle(ms: Long = 1_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private fun TestScope.connected(setUp: FakeWorld.() -> Unit = {}): Pair<FakeWorld, VpnEngine> {
        val world = FakeWorld(testScheduler).apply(setUp).also { worlds += it }
        val engine = engine(world)
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.state.value.status)
        return world to engine
    }

    @After
    fun nothingWentTheWrongWay() = worlds.forEach { it.assertNoViolations() }

    @Test
    fun aPauseEndsByItself() = runTest {
        // It is what the user asked for, whatever the app does at its start.
        val (world, engine) = connected { autoConnect = false }
        val wanted = ArrayList<Boolean>()
        val waits = ArrayList<WaitReason?>()
        backgroundScope.launch { engine.wanted.collect { wanted += it } }
        backgroundScope.launch { engine.waiting.collect { waits += it } }
        runCurrent()

        val end = world.wallMs() + 5 * 60_000
        engine.pause(5 * 60_000)
        settle()
        assertFalse(world.tunnelIsUp)
        assertEquals(Status.DISCONNECTED, engine.state.value.status)
        assertEquals(end, engine.state.value.pausedUntil)
        settle(5 * 60_000 - 2_000)
        assertFalse(world.tunnelIsUp)

        settle(3_000)
        assertEquals(Status.CONNECTED, engine.state.value.status)
        assertNull(engine.state.value.pausedUntil)
        assertNull(world.pausedUntil)
        assertEquals("the process is needed all the time", listOf(true), wanted)
        assertEquals(listOf(null, WaitReason.PAUSE, null), waits)
    }

    /** Whether or not a break of the connection is meant to be covered: a pause is none. */
    @Test
    fun theEndGoesStraightToTheLastServer() = runTest {
        val a = "https://a.example.com"
        val b = "https://b.example.com"
        for (hold in listOf(false, true)) {
            val world = FakeWorld(testScheduler).also { worlds += it }
            world.holdOnBreak = hold
            world.systemAlwaysOn = hold
            val engine = engine(world, a, b)
            engine.connect()
            settle(60_000)
            assertEquals(a, engine.state.value.server.url)

            fun pause(): Long {
                world.clearHistory()
                engine.pause(5 * 60_000)
                settle(5 * 60_000 - 1)
                assertFalse(world.tunnelIsUp)
                return testScheduler.currentTime + 1
            }

            var end = pause()
            settle(500)
            assertEquals(Status.CONNECTED, engine.state.value.status)
            assertEquals(listOf("down", "up a"), world.log)
            assertEquals("after one knock and a rest", end + 20 + Handshake.REST_MS, world.timeline.last().first)

            // Should the server be gone by then, the other one takes over just as at any other start.
            world.server(b).latencyMs = 25
            end = pause()
            world.server(a).apply { alive = false; apiUp = false }
            settle(2_500)
            assertEquals(Status.CONNECTED, engine.state.value.status)
            assertEquals(b, engine.state.value.server.url)
            assertEquals(listOf("down", "enroll b", "up b"), world.log)
            engine.disconnect()
            settle()
        }
    }

    @Test
    fun theUserCanEndItEitherWay() = runTest {
        val (world, engine) = connected()
        engine.pause(15 * 60_000)
        settle()
        engine.connect()
        settle()
        assertEquals(Status.CONNECTED, engine.state.value.status)
        assertNull(engine.state.value.pausedUntil)
        settle(20 * 60_000)
        assertEquals("the end of the old pause means nothing any more", listOf("up", "down", "up"), world.ops - "enroll")

        engine.pause(15 * 60_000)
        settle()
        engine.disconnect()
        settle(60 * 60_000)
        assertEquals(Status.DISCONNECTED, engine.state.value.status)
        assertNull(engine.state.value.pausedUntil)
        assertFalse(world.tunnelIsUp)
        assertFalse(engine.wantsAutoConnect())
    }

    @Test
    fun nothingElseCutsItShort() = runTest {
        val (world, engine) = connected()
        engine.pause(15 * 60_000)
        settle()
        engine.setUiVisible(true)
        engine.onNetworkChanged()
        engine.onAlwaysOnTriggered()
        engine.setUiVisible(false)
        engine.autoStart()
        settle(60_000)
        assertFalse(world.tunnelIsUp)
        assertTrue(engine.state.value.pausedUntil != null)
    }

    /** Some switch the VPN off in order to use another one. */
    @Test
    fun anotherVpnAppIsNotThrownOutAtTheEnd() = runTest {
        val (world, engine) = connected()
        val waits = ArrayList<WaitReason?>()
        backgroundScope.launch { engine.waiting.collect { waits += it } }
        engine.pause(15 * 60_000)
        settle(60_000)
        val claims = world.consentChecks
        world.ownsSlot = false
        settle(20 * 60_000)
        assertFalse(world.tunnelIsUp)
        assertEquals("the slot is left to the other app", claims, world.consentChecks)
        assertEquals(Status.DISCONNECTED, engine.state.value.status)
        assertNull(engine.state.value.pausedUntil)
        assertNull("nothing is waited for any more", waits.last())
        assertFalse("as after any other revocation", engine.wantsAutoConnect())

        engine.connect()
        settle()
        assertEquals("the user can come back", Status.CONNECTED, engine.state.value.status)
    }

    @Test
    fun aSecondChoiceReplacesTheFirst() = runTest {
        val (world, engine) = connected()
        engine.pause(5 * 60_000)
        settle(60_000)
        engine.pause(60 * 60_000)
        settle(30 * 60_000)
        assertFalse(world.tunnelIsUp)
        settle(31 * 60_000)
        assertTrue(world.tunnelIsUp)
    }

    @Test
    fun timeAsleepCounts() = runTest {
        val (world, engine) = connected()
        engine.pause(60 * 60_000)
        settle(60_000)
        world.sleptMs += 2 * 60 * 60_000
        settle(16_000)
        assertEquals(Status.CONNECTED, engine.state.value.status)
    }

    @Test
    fun aClockSetBackDoesNotMakeItLonger() = runTest {
        val (world, engine) = connected()
        engine.pause(5 * 60_000)
        settle(60_000)
        world.sleptMs -= 24 * 60 * 60_000L
        settle(16_000)
        assertEquals(Status.CONNECTED, engine.state.value.status)
    }

    @Test
    fun itOutlivesTheProcess() = runTest {
        val (world, engine) = connected { autoConnect = false }
        engine.pause(15 * 60_000)
        settle()
        val until = engine.state.value.pausedUntil
        // Only this copy of the settings survives; the first engine is not told that it is dead.
        val later = FakeWorld(testScheduler).also { worlds += it }
        later.secrets += world.secrets
        later.lastServer = world.lastServer
        later.autoConnect = false
        later.pausedUntil = until

        val second = engine(later)
        assertEquals(until, second.state.value.pausedUntil)
        assertTrue("a boot starts the service that waits for the end", second.wantsAutoConnect())
        second.restoreAfterBoot(timeoutMs = 120_000, afterKill = true)
        settle(10 * 60_000)
        assertFalse(later.tunnelIsUp)
        settle(5 * 60_000)
        assertEquals(Status.CONNECTED, second.state.value.status)
    }

    @Test
    fun onePastItsEndIsMadeUpForAsSoonAsAVpnMayBeStarted() = runTest {
        val world = FakeWorld(testScheduler).also { worlds += it }
        world.autoConnect = false
        world.pausedUntil = world.wallMs() - 1
        val engine = engine(world)
        settle()
        assertNull(engine.state.value.pausedUntil)
        assertFalse("nobody has said that this process may start a VPN", world.tunnelIsUp)
        assertTrue(engine.wantsAutoConnect())
        engine.setUiVisible(true)
        settle()
        assertEquals(Status.CONNECTED, engine.state.value.status)
        assertNull(world.pausedUntil)
    }

    @Test
    fun withoutAVpnThereIsNothingToPause() = runTest {
        val world = FakeWorld(testScheduler).also { worlds += it }
        val engine = engine(world)
        engine.pause(5 * 60_000)
        settle(10 * 60_000)
        assertNull(engine.state.value.pausedUntil)
        assertEquals(emptyList<String>(), world.ops)
    }
}
