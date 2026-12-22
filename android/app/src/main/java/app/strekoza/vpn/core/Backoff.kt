package app.strekoza.vpn.core

/** Exponential backoff: [baseMs], doubled per failed attempt, never above [maxMs]. */
class Backoff(private val baseMs: Long = 2_000, private val maxMs: Long = 60_000) {
    init {
        require(baseMs in 1..maxMs)
    }

    /** Delay before the retry that follows [failures] consecutive failures (0-based). */
    fun delayMs(failures: Int): Long {
        val shift = failures.coerceIn(0, 30)
        return (baseMs shl shift).coerceIn(baseMs, maxMs)
    }
}
