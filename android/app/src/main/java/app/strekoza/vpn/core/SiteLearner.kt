package app.strekoza.vpn.core

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withTimeoutOrNull
import java.net.InetAddress

/** Where the addresses of the sites are asked for and kept. */
interface SiteNames {
    /**
     * The tunnel that is up, as a handle for [resolve], or null. Every name has to be asked for through
     * the tunnel: the network outside can answer whatever it likes, and each address it made up
     * would take a site out of the tunnel.
     */
    fun tunnel(): Any?

    /**
     * Asks the name servers of [tunnel] and nobody else.
     *
     * @return null when there was no answer; that is also what becomes of a question whose tunnel went down
     */
    suspend fun resolve(tunnel: Any, host: String): List<InetAddress>?

    /** The names of the listed services that are due, or null when today's round has been made. */
    suspend fun due(): List<String>?

    /** Those of the user's own [sites] that have never been looked up. */
    suspend fun unknown(sites: List<String>): List<String>

    /**
     * @param own the user's own sites among those that were asked for
     * @param round whether this was the round of the day
     */
    suspend fun learn(answers: Map<String, List<InetAddress>>, own: List<String>, round: Boolean)
}

/**
 * Looks up the addresses of the sites that go past the tunnel, once a day while it is up. What it
 * finds is used by the next tunnel: restarting this one would interrupt the user for a list that
 * hardly changes, and until then a site that has moved is reached through the tunnel. A site the
 * user has just added is looked up at once.
 */
class SiteLearner(private val names: SiteNames) {
    /**
     * @param connected whether the user's traffic goes through the tunnel; must be the state of the engine
     * @param own the user's own sites that are to go past the tunnel
     */
    suspend fun run(connected: Flow<Boolean>, own: Flow<List<String>>) =
        combine(connected, own) { up, sites -> sites.takeIf { up } }.distinctUntilChanged().collectLatest { sites ->
            if (sites == null) return@collectLatest
            // The first moments of a connection belong to the user.
            delay(FIRST_MS)
            for (attempt in 1..ATTEMPTS) {
                if (lookUp(emptyList(), names.unknown(sites), round = false)) break
                delay(AGAIN_MS)
            }
            delay(QUIET_MS)
            while (true) {
                val due = names.due()
                if (due != null) lookUp(due, sites, round = true) else lookUp(emptyList(), names.unknown(sites), round = false)
                delay(CHECK_EVERY_MS)
            }
        }

    /** @return whether the answers are worth something */
    private suspend fun lookUp(listed: List<String>, own: List<String>, round: Boolean): Boolean {
        if (listed.isEmpty() && own.isEmpty()) return true
        val tunnel = names.tunnel() ?: return false
        val answers = coroutineScope {
            val turns = Semaphore(AT_ONCE)
            (listed + own.flatMap(DirectPlan::namesOf)).distinct().map { host ->
                async { turns.withPermit { withTimeoutOrNull(ANSWER_MS) { names.resolve(tunnel, host) } }?.let { host to it } }
            }.awaitAll().filterNotNull().toMap()
        }
        // Of a site of the user's own only some of the names exist, and the site itself may be a typo.
        val answered = own.filter { site -> DirectPlan.namesOf(site).any { it in answers } }
        // Too few answers mean a bad moment, not that the sites are gone: ask again at the next check.
        val enough = if (listed.isEmpty()) answered.isNotEmpty() else listed.count { it in answers } * 2 >= listed.size
        if (!enough || names.tunnel() != tunnel) return false
        names.learn(answers, answered, round)
        return true
    }

    private companion object {
        const val FIRST_MS = 1_000L
        const val ATTEMPTS = 3
        const val AGAIN_MS = 5_000L
        const val QUIET_MS = 30_000L
        const val CHECK_EVERY_MS = 60 * 60_000L
        const val ANSWER_MS = 5_000L

        /** A page asks for more names than this at once. */
        const val AT_ONCE = 4
    }
}
