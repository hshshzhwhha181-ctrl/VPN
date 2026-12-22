package app.strekoza.vpn.core

import app.strekoza.vpn.core.HandshakeMonitor.Health
import org.junit.Assert.assertEquals
import org.junit.Test

class HealthTest {
    private val wall = 1_800_000_000_000L

    @Test
    fun freshHandshakeIsHealthy() {
        val monitor = HandshakeMonitor()
        assertEquals(Health.HEALTHY, monitor.observe(wall, 0, wall - 1_000))
        assertEquals(Health.HEALTHY, monitor.observe(wall, 10, wall - 180_000))
    }

    @Test
    fun newTunnelGetsAGracePeriodThenStalls() {
        val monitor = HandshakeMonitor()
        assertEquals(Health.SUSPECT, monitor.observe(wall, 1_000, null))
        assertEquals(Health.SUSPECT, monitor.observe(wall + 14_000, 15_000, null))
        assertEquals(Health.STALLED, monitor.observe(wall + 15_000, 16_000, null))
    }

    @Test
    fun staleHandshakeStallsOnlyAfterGrace() {
        val monitor = HandshakeMonitor()
        val handshake = wall - 181_000
        assertEquals(Health.SUSPECT, monitor.observe(wall, 50_000, handshake))
        assertEquals(Health.SUSPECT, monitor.observe(wall + 10_000, 60_000, handshake))
        assertEquals(Health.STALLED, monitor.observe(wall + 15_000, 65_000, handshake))
    }

    @Test
    fun deepSleepDoesNotCountTowardsTheGrace() {
        val monitor = HandshakeMonitor()
        // Healthy, then the device sleeps for an hour: wall time jumps, uptime barely moves.
        assertEquals(Health.HEALTHY, monitor.observe(wall, 100_000, wall - 5_000))
        val afterSleep = wall + 3_600_000
        assertEquals(Health.SUSPECT, monitor.observe(afterSleep, 100_500, wall - 5_000))
        // WireGuard re-handshakes moments after waking up.
        assertEquals(Health.HEALTHY, monitor.observe(afterSleep + 2_000, 102_500, afterSleep + 1_500))
    }

    @Test
    fun recoveryAndResetRestartTheGrace() {
        val monitor = HandshakeMonitor()
        monitor.observe(wall, 0, null)
        assertEquals(Health.STALLED, monitor.observe(wall + 20_000, 20_000, null))
        monitor.reset()
        assertEquals(Health.SUSPECT, monitor.observe(wall + 21_000, 21_000, null))
        assertEquals(Health.STALLED, monitor.observe(wall + 36_000, 36_000, null))
        assertEquals(Health.HEALTHY, monitor.observe(wall + 37_000, 37_000, wall + 36_500))
        assertEquals(Health.SUSPECT, monitor.observe(wall + 400_000, 400_000, wall + 36_500))
    }

    @Test
    fun trafficTotalsSurviveTunnelRestarts() {
        val counter = TrafficCounter()
        counter.update(1_000, 200)
        assertEquals(1_000L, counter.rxBytes)
        assertEquals(200L, counter.txBytes)

        counter.tunnelRestarted()
        assertEquals(1_000L, counter.rxBytes)
        counter.update(50, 5)
        assertEquals(1_050L, counter.rxBytes)
        assertEquals(205L, counter.txBytes)

        counter.tunnelRestarted()
        counter.update(-1, -1)
        assertEquals(1_050L, counter.rxBytes)

        counter.reset()
        assertEquals(0L, counter.rxBytes)
        assertEquals(0L, counter.txBytes)
    }
}
