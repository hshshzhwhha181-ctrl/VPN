package app.strekoza.vpn.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.mapLatest
import org.amnezia.awg.crypto.KeyPair

/**
 * The knocks (see [Knock]) of the [VpnEngine]: which servers are being asked, which have answered,
 * and whether the answers are to be believed on this device and this network. There is never more
 * than one question to a server at a time, because it takes them only one after the other.
 *
 * Runs where the engine runs, on one thread at a time.
 *
 * @param network a number that changes with the network
 */
internal class Knocks(private val scope: CoroutineScope, private val platform: VpnPlatform, private val network: StateFlow<Int>) {
    /** A knock under way, or its result, since [sinceUptime]. */
    class Asking(val enrollment: Enrollment, val sinceUptime: Long, val result: Deferred<Knock>)

    private class Opening(val enrollment: Enrollment, val network: Int, val atUptime: Long, val answer: Knock.Answered)

    private val asking = HashMap<String, Asking>()
    private val open = HashMap<String, Opening>()

    /** Where and when the knocks and a tunnel had different answers. */
    private var misled: Pair<Int, Long>? = null

    /** Since when the knocks have stayed without an answer, whoever they went to. Null after an answer. */
    var silentSince: Long? = null
        private set

    /** Whether an answer has been received on this device before, so that silence means something. */
    val proven: Boolean get() = platform.knockTrust > 0

    /** Whether an answer means anything on this network. */
    val telling: Boolean get() = misled.let { it == null || it.first != network.value || platform.uptimeMs() - it.second > MISLED_MS }

    /** Whether to go by them: silence means something as well. */
    val reliable: Boolean get() = telling && platform.knockTrust > -DOUBTS

    /** Knocks at the server until it answers or [TIMEOUT_MS] are over, on whatever network there is meanwhile. */
    fun at(identity: KeyPair, enrollment: Enrollment): Asking {
        val url = enrollment.serverUrl
        val now = platform.uptimeMs()
        opening(enrollment)?.let { return Asking(enrollment, now, CompletableDeferred(it.answer)) }
        asking[url]?.takeIf { it.enrollment == enrollment && it.result.isActive }?.let { return it }
        stop(url)
        return Asking(enrollment, now, scope.async { ask(identity, enrollment, TIMEOUT_MS, patient = true) }).also { asking[url] = it }
    }

    /** One question only, for whoever will ask again later. A server that is being asked already is waited for as long. */
    suspend fun once(identity: KeyPair, enrollment: Enrollment): Boolean {
        val url = enrollment.serverUrl
        if (opening(enrollment) != null) return true
        val asked = asking[url]?.takeIf { it.enrollment == enrollment && it.result.isActive }
            ?: Asking(enrollment, platform.uptimeMs(), scope.async { ask(identity, enrollment, ONCE_MS, patient = false) }).also { asking[url] = it }
        return try {
            asked.result.await() is Knock.Answered
        } finally {
            if (asked.result.isActive) stop(url)
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun ask(identity: KeyPair, enrollment: Enrollment, timeoutMs: Long, patient: Boolean): Knock {
        // A socket belongs to the network it was opened on, and without one there is nobody to ask.
        val answer = network.mapLatest {
            if (!platform.online) awaitCancellation()
            try {
                platform.knock(identity, enrollment, timeoutMs, patient)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Whatever is wrong with the knock, the tunnel does not need it.
                platform.log("Unexpected knock failure", e)
                Knock.Unsent
            }
        }.first()
        if (answer is Knock.Answered) {
            silentSince = null
            open[enrollment.serverUrl] = Opening(enrollment, network.value, platform.uptimeMs(), answer)
            if (!proven) platform.knockTrust = 1
        } else if (answer == Knock.Silent && silentSince == null) silentSince = platform.uptimeMs()
        return answer
    }

    private fun opening(enrollment: Enrollment): Opening? =
        open[enrollment.serverUrl]?.takeIf { it.enrollment == enrollment && it.network == network.value && platform.uptimeMs() - it.atUptime <= VALID_MS }

    fun running(url: String): Asking? = asking[url]?.takeIf { it.result.isActive }

    /** Whether the server of [enrollment] has answered a moment ago. */
    fun answered(enrollment: Enrollment): Boolean = opening(enrollment) != null

    /**
     * A tunnel to that server is about to come up: it is not asked any more, because it would send
     * the traffic of the tunnel to whoever has spoken last. And the engine in the tunnel begins with
     * a question of its own, for which the server needs its rest (see [Handshake.REST_MS]). How long
     * the answer took does not count towards that: the question may have waited for the radio to wake
     * up, or been repeated just before the answer to the first one came.
     */
    suspend fun makeWay(enrollment: Enrollment) {
        val url = enrollment.serverUrl
        val opening = opening(enrollment)
        val unanswered = asking[url]?.result?.isActive == true
        stop(url)
        open -= url
        when {
            opening != null -> delay(opening.atUptime + Handshake.REST_MS - platform.uptimeMs())
            unanswered -> delay(Handshake.REST_MS)
        }
    }

    fun stop(url: String) {
        asking.remove(url)?.result?.cancel()
    }

    fun stop() {
        for (one in asking.values) one.result.cancel()
        asking.clear()
    }

    /** The tunnel got no answer from a server that had answered the knock. Here only a tunnel can tell. */
    fun promisedTooMuch() {
        misled = network.value to platform.uptimeMs()
    }

    /** The tunnel works, and nobody had answered the knock. After some of these in a row they are given up on this device. */
    fun missedIt() {
        promisedTooMuch()
        platform.knockTrust = minOf(platform.knockTrust, 0) - 1
    }

    companion object {
        /** As long as a tunnel gets for its first handshake. */
        private const val TIMEOUT_MS = 12_000L
        private const val ONCE_MS = 3_000L

        /** How long an answer is good for. */
        private const val VALID_MS = 10_000L
        private const val DOUBTS = 2

        /** How long they are not asked where they have misled. It may have been two lost packets. */
        private const val MISLED_MS = 10 * 60_000L
    }
}
