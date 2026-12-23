package app.strekoza.vpn.core

/**
 * How long automatic selection passes over a server that just failed: 2 minutes, doubled for
 * every further consecutive failure, 30 minutes at most. A successful connection clears it.
 * All times are on the uptime clock.
 */
class Cooldown(private val schedule: Backoff = Backoff(baseMs = 2 * 60_000L, maxMs = 30 * 60_000L)) {
    /** Consecutive failures since the last success. */
    var failures = 0
        private set

    var untilMs = 0L
        private set

    fun isActive(nowMs: Long): Boolean = nowMs < untilMs

    /** Records one more consecutive failure and returns the length of the cooldown it starts. */
    fun fail(nowMs: Long): Long {
        val duration = schedule.delayMs(failures++)
        untilMs = maxOf(untilMs, nowMs + duration)
        return duration
    }

    /**
     * A pause the server itself asked for (Retry-After). The server is alive, so this does not
     * count as a failure and does not lengthen later cooldowns.
     */
    fun holdOff(nowMs: Long, durationMs: Long) {
        untilMs = maxOf(untilMs, nowMs + durationMs)
    }

    fun clear() {
        failures = 0
        untilMs = 0
    }
}

/** Decides in which order automatic selection tries the known servers. */
object ServerRanking {
    /**
     * One known server after a probe round.
     *
     * @param latencyMs round trip to a server that answered the probe; null when it did not
     * @param hasEnrollment the device already holds tunnel parameters for this server
     * @param coolingDown the server was in a cooldown when the round started
     */
    data class Candidate(val url: String, val latencyMs: Long?, val hasEnrollment: Boolean, val coolingDown: Boolean)

    /**
     * Fastest reachable server first. Servers in a cooldown are left out - unless every known
     * server is in one, in which case the cooldowns are ignored: the client must never sit idle
     * while there is something it has not tried.
     *
     * After the reachable servers come those that did not answer the probe but for which the
     * device already holds parameters: the HTTPS API may be blocked while the tunnel's UDP port
     * is not, and a tunnel attempt needs nothing from the API. They are skipped while the device
     * has no network at all ([online] false), when the attempt could only fail.
     */
    fun order(candidates: List<Candidate>, online: Boolean): List<String> {
        val eligible = if (candidates.all { it.coolingDown }) candidates else candidates.filterNot { it.coolingDown }
        // sortedBy is stable: equally fast servers keep the order in which they are known.
        val reachable = eligible.filter { it.latencyMs != null }.sortedBy { it.latencyMs }
        val unreachable = if (online) eligible.filter { it.latencyMs == null && it.hasEnrollment } else emptyList()
        return (reachable + unreachable).map { it.url }
    }
}
