package app.strekoza.vpn.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BackoffTest {
    @Test
    fun doublesUntilTheCap() {
        val backoff = Backoff(baseMs = 2_000, maxMs = 60_000)
        assertEquals(listOf(2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 60_000L, 60_000L), (0..6).map(backoff::delayMs))
    }

    @Test
    fun neverExceedsTheCapOrOverflows() {
        val backoff = Backoff()
        for (failures in listOf(-5, 0, 7, 31, 62, 63, 64, 1_000, Int.MAX_VALUE)) {
            assertTrue("failures=$failures", backoff.delayMs(failures) in 2_000..60_000)
        }
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsBaseAboveCap() {
        Backoff(baseMs = 10, maxMs = 5)
    }
}
