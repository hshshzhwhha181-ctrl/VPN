package app.strekoza.vpn.core

import app.strekoza.vpn.core.PathMonitor.Verdict
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PathMonitorTest {
    private val keepalive = 44
    private val monitor = PathMonitor()
    private var wall = 1_800_000_000_000L
    private var uptime = 500_000L
    private var rx = 10_000L
    private var tx = 5_000L
    private var handshake: Long? = wall

    private fun look(afterMs: Long = 2_000, visible: Boolean = false, received: Long = 0, sent: Long = 0): Verdict {
        wall += afterMs
        uptime += afterMs
        rx += received
        tx += sent
        return monitor.observe(wall, uptime, rx, tx, handshake, keepalive, pokeWhenIdle = visible)
    }

    /** Looks every two seconds for [ms] and returns every verdict that asks for something, with its time. */
    private fun watch(ms: Long, visible: Boolean = false, sentEachTime: Long = 0, pokeBytes: Long = 0): List<Pair<Long, Verdict>> {
        val verdicts = ArrayList<Pair<Long, Verdict>>()
        val start = uptime
        while (uptime - start < ms) {
            val verdict = look(visible = visible, sent = sentEachTime)
            if (verdict == Verdict.POKE) tx += pokeBytes
            if (verdict != Verdict.NONE) verdicts += (uptime - start) to verdict
        }
        return verdicts
    }

    @Test
    fun unansweredTrafficIsPokedOnceAndCondemnedTwentySecondsLater() {
        look()
        val verdicts = watch(32_000, sentEachTime = 500, pokeBytes = 92)
        assertEquals(listOf(12_000L to Verdict.POKE, 30_000L to Verdict.DEAD), verdicts)
        assertFalse("whose fault that is, nobody can tell from here", monitor.deaf)
        assertEquals("counted from the first data that went unanswered", 30_000L, uptime - monitor.unansweredSince!!)
    }

    @Test
    fun anythingReceivedEndsTheWindow() {
        look()
        assertEquals(listOf(12_000L to Verdict.POKE), watch(28_000, sentEachTime = 500))
        assertTrue(monitor.suspicious)
        assertEquals(Verdict.NONE, look(received = 1, sent = 500))
        assertFalse(monitor.suspicious)
        // Silence is measured from there again: ten seconds, then the window.
        assertEquals(listOf(12_000L to Verdict.POKE), watch(28_000, sentEachTime = 500))
    }

    @Test
    fun handshakesTheServerStartsInVainAreNoAnswer() {
        look()
        // Only the way to the server is cut: it misses this device and asks for it every few seconds.
        assertEquals(Verdict.NONE, look(sent = 500))
        val verdicts = (1..14).map { look(received = if (it == 8 || it == 11) 148 else 0, sent = 500) }
        assertEquals(1, verdicts.count { it == Verdict.POKE })
        assertEquals("30 s after the last answer, as if nothing had arrived", Verdict.DEAD, verdicts.last())
    }

    @Test
    fun serverThatKeepsAskingInVainIsCondemnedWhateverElseArrives() {
        look()
        // A download: its hosts keep sending what was never confirmed, the server keeps asking.
        val verdicts = (1..8).map { look(received = if (it % 3 == 2) 148 else 1_280, sent = 72) }
        assertEquals(listOf(7), verdicts.indices.filter { verdicts[it] == Verdict.DEAD })
        assertTrue("it is there and does not hear this device", monitor.deaf)
        assertFalse(monitor.suspicious)
        look()
        assertFalse(monitor.deaf)
    }

    @Test
    fun handshakesTheServerCompletesAreNeverHeldAgainstIt() {
        look()
        repeat(100) {
            // Two attempts are lost on the way, the third one succeeds; so it goes all day.
            repeat(2) { assertEquals(Verdict.NONE, look(received = 148, sent = 100)) }
            handshake = wall
            assertEquals(Verdict.NONE, look(received = 32, sent = 0))
            assertFalse(monitor.suspicious)
            repeat(5) { assertEquals(Verdict.NONE, look(received = 1_280, sent = 72)) }
        }
    }

    @Test
    fun keepalivesAreNotTraffic() {
        look()
        repeat(200) { assertEquals(Verdict.NONE, look(afterMs = 25_000, sent = keepalive.toLong())) }
        // Looking less often than keepalives are sent makes no difference.
        assertEquals(Verdict.NONE, look(afterMs = 29_000, sent = 2L * keepalive))
        assertFalse(monitor.busy)
    }

    @Test
    fun idleTunnelIsPokedOnlyWhileTheUserIsLookingAndOnceAMinute() {
        look()
        assertEquals(emptyList<Any>(), watch(600_000, visible = false))
        val pokes = ArrayList<Long>()
        repeat(300) {
            // A live server answers the poke before the next look.
            if (look(visible = true) == Verdict.POKE) {
                pokes += uptime
                rx += 120
                tx += 92
            }
        }
        assertTrue("$pokes", pokes.size in 9..10)
        assertTrue("$pokes", pokes.zipWithNext().all { (one, next) -> next - one >= 60_000 })
    }

    @Test
    fun pokeThatNeverLeftTheDeviceProvesNothing() {
        look()
        val verdicts = watch(180_000, visible = true, pokeBytes = 0)
        assertTrue("$verdicts", verdicts.none { it.second == Verdict.DEAD })
    }

    @Test
    fun unansweredPokeOfAnIdleTunnelIsEnough() {
        look()
        assertEquals(listOf(10_000L to Verdict.POKE, 30_000L to Verdict.DEAD), watch(30_000, visible = true, pokeBytes = 92))
    }

    @Test
    fun answerThatArrivesBetweenTwoLooksNeedsNoPoke() {
        look()
        watch(60_000)
        assertEquals("the first packet after a quiet time", Verdict.NONE, look(sent = 500))
        assertEquals(Verdict.NONE, look(received = 500))
        assertFalse(monitor.suspicious)
    }

    @Test
    fun deepSleepStartsEverythingOver() {
        look()
        watch(20_000, sentEachTime = 500)
        assertTrue(monitor.suspicious)
        wall += 3_600_000
        assertEquals(Verdict.NONE, look())
        assertFalse(monitor.suspicious)
        // On the uptime clock the sleep was no time at all; the full patience applies again.
        assertEquals(listOf(12_000L to Verdict.POKE, 30_000L to Verdict.DEAD), watch(30_000, sentEachTime = 500))
    }

    @Test
    fun frozenProcessStartsEverythingOver() {
        look()
        watch(20_000, sentEachTime = 500)
        assertEquals(Verdict.NONE, look(afterMs = 60_000, sent = 5_000))
        assertFalse(monitor.suspicious)
    }

    @Test
    fun clockSetBackOrForwardDoesNotCondemnAnything() {
        look()
        wall -= 7 * 86_400_000L
        assertEquals(Verdict.NONE, look())
        wall += 30 * 86_400_000L
        assertEquals(Verdict.NONE, look())
        assertEquals(emptyList<Any>(), watch(300_000))
    }

    @Test
    fun networkSwitchForgetsTheOldNetworkAndAsksAtOnceWhileVisible() {
        look()
        watch(28_000, sentEachTime = 500)
        monitor.networkChanged()
        assertEquals(Verdict.NONE, look(visible = true, sent = 500))
        assertEquals(Verdict.POKE, look(visible = true, sent = 500))
        assertEquals("and only once", listOf(20_000L to Verdict.DEAD), watch(20_000, visible = true, sentEachTime = 500))
    }

    @Test
    fun networkSwitchInTheBackgroundSendsNothing() {
        look()
        monitor.networkChanged()
        assertEquals(emptyList<Any>(), watch(300_000))
    }

    @Test
    fun countersThatRunBackwardsStartOver() {
        look()
        watch(28_000, sentEachTime = 500)
        tx = 0
        assertEquals(Verdict.NONE, look())
        assertFalse(monitor.suspicious)
    }
}
