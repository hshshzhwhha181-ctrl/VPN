package app.strekoza.vpn.core

import app.strekoza.vpn.core.ServerRanking.Candidate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FailoverTest {
    private val minute = 60_000L

    // ---- Cooldown -------------------------------------------------------------------------------

    @Test
    fun cooldownStartsAtTwoMinutesAndDoublesUpToThirty() {
        val cooldown = Cooldown()
        assertFalse(cooldown.isActive(0))
        val durations = (1..8).map { cooldown.fail(nowMs = 0) }
        assertEquals(listOf(2, 4, 8, 16, 30, 30, 30, 30).map { it * minute }, durations)
        assertEquals(8, cooldown.failures)
    }

    @Test
    fun cooldownIsActiveUntilItsEndAndNotAMillisecondLonger() {
        val cooldown = Cooldown()
        cooldown.fail(nowMs = 1_000)
        assertTrue(cooldown.isActive(1_000))
        assertTrue(cooldown.isActive(1_000 + 2 * minute - 1))
        assertFalse(cooldown.isActive(1_000 + 2 * minute))

        // The second failure in a row, whenever it happens, costs four minutes from then on.
        cooldown.fail(nowMs = 10 * minute)
        assertTrue(cooldown.isActive(14 * minute - 1))
        assertFalse(cooldown.isActive(14 * minute))
    }

    @Test
    fun successResetsTheCooldown() {
        val cooldown = Cooldown()
        repeat(4) { cooldown.fail(nowMs = 0) }
        assertTrue(cooldown.isActive(15 * minute))
        cooldown.clear()
        assertFalse(cooldown.isActive(0))
        assertEquals(0, cooldown.failures)
        assertEquals("back to the start", 2 * minute, cooldown.fail(nowMs = 0))
    }

    @Test
    fun pauseRequestedByTheServerIsNotAFailure() {
        val cooldown = Cooldown()
        cooldown.holdOff(nowMs = 0, durationMs = 90_000)
        assertTrue(cooldown.isActive(89_999))
        assertFalse(cooldown.isActive(90_000))
        assertEquals(0, cooldown.failures)
        assertEquals(2 * minute, cooldown.fail(nowMs = 90_000))

        // Neither a pause nor a failure ever shortens a cooldown that is already running.
        val long = Cooldown()
        repeat(3) { long.fail(nowMs = 0) }
        long.holdOff(nowMs = 0, durationMs = 1_000)
        assertTrue(long.isActive(8 * minute - 1))
        long.clear()
        long.holdOff(nowMs = 0, durationMs = 10 * minute)
        long.fail(nowMs = 0)
        assertTrue(long.isActive(10 * minute - 1))
    }

    // ---- Ranking ----------------------------------------------------------------------------------

    private fun candidate(url: String, latencyMs: Long?, hasEnrollment: Boolean = false, coolingDown: Boolean = false) =
        Candidate(url, latencyMs, hasEnrollment, coolingDown)

    @Test
    fun reachableServersAreRankedByLatency() {
        val order = ServerRanking.order(listOf(candidate("a", 300), candidate("b", 20), candidate("c", null), candidate("d", 110)), online = true)
        assertEquals(listOf("b", "d", "a"), order)
    }

    @Test
    fun tiesKeepTheKnownOrder() {
        val order = ServerRanking.order(listOf(candidate("z", 50), candidate("a", 50), candidate("m", 50), candidate("b", 10)), online = true)
        assertEquals(listOf("b", "z", "a", "m"), order)
    }

    @Test
    fun serversInACooldownAreSkipped() {
        val order = ServerRanking.order(
            listOf(candidate("a", 10, coolingDown = true), candidate("b", 90), candidate("c", null, hasEnrollment = true, coolingDown = true)),
            online = true,
        )
        assertEquals(listOf("b"), order)
    }

    @Test
    fun whenAllAreInACooldownTheCooldownsAreIgnored() {
        val order = ServerRanking.order(
            listOf(candidate("a", 70, coolingDown = true), candidate("b", 30, coolingDown = true), candidate("c", null, coolingDown = true)),
            online = true,
        )
        assertEquals(listOf("b", "a"), order)
        // One server that is not cooling down is enough for the rule not to apply.
        assertEquals(
            listOf("c"),
            ServerRanking.order(listOf(candidate("a", 70, coolingDown = true), candidate("b", 30, coolingDown = true), candidate("c", 500)), online = true),
        )
    }

    @Test
    fun silentServersWithStoredParametersComeLast() {
        val candidates = listOf(
            candidate("blocked-api", null, hasEnrollment = true),
            candidate("slow", 900),
            candidate("never-enrolled", null),
            candidate("fast", 15),
            candidate("blocked-api-2", null, hasEnrollment = true),
        )
        assertEquals(listOf("fast", "slow", "blocked-api", "blocked-api-2"), ServerRanking.order(candidates, online = true))
        // Without any network such an attempt could only fail.
        assertEquals(listOf("fast", "slow"), ServerRanking.order(candidates, online = false))
    }

    @Test
    fun nothingToTry() {
        assertEquals(emptyList<String>(), ServerRanking.order(emptyList(), online = true))
        assertEquals(emptyList<String>(), ServerRanking.order(listOf(candidate("a", null), candidate("b", null, coolingDown = true)), online = true))
    }
}
