package app.strekoza.vpn.core

/**
 * Judges tunnel health from the age of the last handshake: the proof that a tunnel that just came
 * up works, and the safety net below [PathMonitor], which notices a dead path much earlier.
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
 * Notices within half a minute that a connected tunnel leads nowhere.
 *
 * Basis in the protocol: an alive server never leaves data unanswered. If it has nothing to say
 * itself, it confirms data with a keepalive after 10 s; if even that does not arrive, the engine
 * starts a new handshake 15 s after the unanswered data and repeats it every 5 s, and the
 * response counts as received bytes like everything else. So "data was sent and for 20 s not one
 * byte came back" proves a dead path, whatever any host on the internet does or does not answer.
 * After 10 s it is no more than likely, which is enough for a question that costs nothing: whether
 * that path is the tunnel's own or the whole network's is not for this class to tell.
 *
 * The monitor only watches the peer's byte counters. Silence alone means nothing (an idle tunnel
 * is silent for minutes), so before it is judged something has to be sent: either the device's own
 * traffic goes unanswered, or - only while the user is looking at the app - the caller is asked for
 * a poke, one small packet into the tunnel. Bytes that arrive settle the matter at any point -
 * except handshakes the server starts and never completes (see [isAnswer]). Several of those in a
 * row are a verdict of their own: the server is asking, and it hears no reply.
 *
 * Clocks: time is counted on the uptime clock, which stands still during deep sleep. A nap between
 * two observations starts everything over: the network needs a moment after waking up, and nothing
 * that was sent before counts against it.
 */
class PathMonitor(
    private val quietMs: Long = 10_000,
    private val verdictMs: Long = 20_000,
    private val idlePokeEveryMs: Long = 60_000,
) {
    enum class Verdict {
        /** Nothing to do. */
        NONE,

        /** Send one small packet into the tunnel; what matters is whether anything comes back. */
        POKE,

        /** The path is dead. */
        DEAD,
    }

    private var started = false
    private var rx = 0L
    private var tx = 0L
    private var handshakeAt: Long? = null
    private var wallAt = 0L
    private var uptimeAt = 0L

    /** Uptime at which something last arrived, or at which the watch (re)started. */
    var quietSince = 0L
        private set

    /** Uptime at which it was first seen that more than keepalives had gone out since then, while nothing came back. */
    var unansweredSince: Long? = null
        private set
    private var windowSince: Long? = null
    private var windowPoked = false
    private var lastPokeAt: Long? = null

    /** Handshakes the server started since one was last completed. */
    private var knocks = 0L

    /** The path deserves a check without waiting for silence: the network or the power state changed. */
    private var pokeSoon = false

    /** Real traffic moved between the last two observations. */
    var busy = false
        private set

    /** The last verdict is about a server that asks for this device and does not hear the reply. */
    var deaf = false
        private set

    /** Something is waiting for an answer, or a verdict is pending; the caller should look often. */
    val suspicious: Boolean get() = unansweredSince != null || windowSince != null

    /** Forgets what was observed so far, e.g. because the tunnel was replaced. */
    fun reset() {
        started = false
        windowSince = null
        unansweredSince = null
        busy = false
        knocks = 0
    }

    /** The device moved to another network: what went unanswered on the old one says nothing. */
    fun networkChanged() {
        reset()
        pokeSoon = true
    }

    /**
     * @param rxBytes received bytes; must not run backwards when the tunnel is restarted (see [TrafficCounter])
     * @param lastHandshakeMs when a handshake was last completed, by either side
     * @param keepaliveBytes size of a bare keepalive on the wire, which does not count as traffic
     * @param pokeWhenIdle whether an idle tunnel may be poked (at most once a minute): true while
     *   the user is looking, false in the background, where only unanswered traffic is a reason
     */
    fun observe(
        nowWallMs: Long,
        nowUptimeMs: Long,
        rxBytes: Long,
        txBytes: Long,
        lastHandshakeMs: Long?,
        keepaliveBytes: Int,
        pokeWhenIdle: Boolean,
    ): Verdict {
        deaf = false
        val elapsed = nowUptimeMs - uptimeAt
        val asleep = (nowWallMs - wallAt) - elapsed
        val sent = txBytes - tx
        val grown = rxBytes - rx
        val renewed = lastHandshakeMs != handshakeAt
        val received = isAnswer(grown) || renewed || sent < 0
        val first = !started
        // Not watched for a while: the device slept, or the whole process was frozen.
        val gap = !first && (asleep > MAX_SLEEP_MS || elapsed > MAX_GAP_MS)
        started = true
        rx = rxBytes
        tx = txBytes
        handshakeAt = lastHandshakeMs
        wallAt = nowWallMs
        uptimeAt = nowUptimeMs

        // Keepalives are some 25 s apart, so an interval may hold one more than its length suggests.
        val realTraffic = sent > keepaliveBytes * (1 + elapsed / KEEPALIVE_SPACING_MS)
        busy = !first && (received || realTraffic)
        if (gap) pokeSoon = true
        if (first || gap || renewed || sent < 0) {
            knocks = 0
        } else if (!isAnswer(grown)) {
            knocks += grown / INITIATION_BYTES
        }
        // Data may still be arriving, sent again and again by hosts that miss the confirmation.
        if (knocks >= MAX_KNOCKS) {
            reset()
            deaf = true
            return Verdict.DEAD
        }
        if (first || gap || received) {
            quietSince = nowUptimeMs
            unansweredSince = null
            windowSince = null
            if (received && !first && !gap) pokeSoon = false
            return Verdict.NONE
        }
        if (realTraffic && unansweredSince == null) unansweredSince = nowUptimeMs

        val since = windowSince
        if (since != null) {
            if (nowUptimeMs - since >= verdictMs) {
                windowSince = null
                // A poke that never left the device (no route, no network) proves nothing.
                return if (unansweredSince != null) Verdict.DEAD else Verdict.NONE
            }
            // The device's own traffic opened the window and may be a moment away from its answer.
            // It gets until this second look before anything is sent on top of it.
            return if (windowPoked) Verdict.NONE else poke(nowUptimeMs)
        }

        val pokeIdle = pokeWhenIdle && (pokeSoon || lastPokeAt.let { it == null || nowUptimeMs - it >= idlePokeEveryMs })
        if (nowUptimeMs - quietSince < quietMs && !(pokeWhenIdle && pokeSoon)) return Verdict.NONE
        if (unansweredSince == null && !pokeIdle) return Verdict.NONE
        windowSince = nowUptimeMs
        windowPoked = false
        return if (pokeIdle) poke(nowUptimeMs) else Verdict.NONE
    }

    private fun poke(now: Long): Verdict {
        windowPoked = true
        lastPokeAt = now
        pokeSoon = false
        return Verdict.POKE
    }

    companion object {
        private const val MAX_SLEEP_MS = 5_000L
        private const val MAX_GAP_MS = 30_000L
        private const val KEEPALIVE_SPACING_MS = 20_000L

        /** What the engine adds to its received bytes for a handshake that the server starts. */
        private const val INITIATION_BYTES = 148L

        /** From here on a multiple of that may be data as well, whose sizes are multiples of 16. */
        private const val AMBIGUOUS_BYTES = 4 * INITIATION_BYTES

        /**
         * The server starts asking after 15 s without this device and repeats that every 5 s. With
         * the third attempt it has missed this device for 25 s, which is no bad luck any more.
         */
        private const val MAX_KNOCKS = 3

        /**
         * Whether received bytes that grew by [grown] may show that the server hears this device.
         *
         * When only the way to the server is cut, the server misses this device in turn and starts
         * a handshake every 5 s, for as long as somebody sends data to this device. Those arrive,
         * but the reply is never heard: had it been, the server would have confirmed the new
         * session with a packet, which adds other bytes and renews the last handshake.
         */
        fun isAnswer(grown: Long): Boolean =
            grown != 0L && (grown % INITIATION_BYTES != 0L || grown >= AMBIGUOUS_BYTES)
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
