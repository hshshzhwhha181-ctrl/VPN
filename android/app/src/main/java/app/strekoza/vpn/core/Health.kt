package app.strekoza.vpn.core

/**
 * Judges tunnel health from the age of the last handshake.
 *
 * AmneziaWG keeps WireGuard's timers: a healthy peer with a persistent keepalive re-handshakes
 * about every two minutes and a session is rejected after 180 s, so an older handshake means no
 * traffic is flowing. The verdict only escalates to [Health.STALLED] after the tunnel has been
 * observed unhealthy for [graceMs] of *awake* time: right after the tunnel comes up, or after the
 * device wakes from deep sleep, the handshake is legitimately missing or old for a few seconds.
 */
class HandshakeMonitor(
    private val staleAfterMs: Long = 180_000,
    private val graceMs: Long = 15_000,
) {
    enum class Health { HEALTHY, SUSPECT, STALLED }

    private var unhealthySinceUptime: Long? = null

    /** Restarts the grace period, e.g. after the tunnel was restarted. */
    fun reset() {
        unhealthySinceUptime = null
    }

    /**
     * @param nowWallMs current epoch time (handshake timestamps are wall-clock)
     * @param nowUptimeMs monotonic clock that does not advance while the device sleeps
     * @param lastHandshakeMs epoch time of the last handshake, or null if there was none yet
     */
    fun observe(nowWallMs: Long, nowUptimeMs: Long, lastHandshakeMs: Long?): Health {
        if (lastHandshakeMs != null && nowWallMs - lastHandshakeMs <= staleAfterMs) {
            unhealthySinceUptime = null
            return Health.HEALTHY
        }
        val since = unhealthySinceUptime ?: nowUptimeMs.also { unhealthySinceUptime = it }
        return if (nowUptimeMs - since >= graceMs) Health.STALLED else Health.SUSPECT
    }
}

/**
 * Session traffic totals. amneziawg-go counts from zero every time the tunnel is (re)started,
 * while the UI shows totals for the whole session, so restarts are folded into a running base.
 */
class TrafficCounter {
    private var baseRx = 0L
    private var baseTx = 0L
    private var lastRx = 0L
    private var lastTx = 0L

    val rxBytes: Long get() = baseRx + lastRx
    val txBytes: Long get() = baseTx + lastTx

    /** Starts a new session from zero. */
    fun reset() {
        baseRx = 0; baseTx = 0; lastRx = 0; lastTx = 0
    }

    /** Call when the tunnel is restarted and its raw counters begin again from zero. */
    fun tunnelRestarted() {
        baseRx += lastRx; baseTx += lastTx; lastRx = 0; lastTx = 0
    }

    fun update(rawRx: Long, rawTx: Long) {
        lastRx = rawRx.coerceAtLeast(0)
        lastTx = rawTx.coerceAtLeast(0)
    }
}
