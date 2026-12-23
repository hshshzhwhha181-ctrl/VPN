package app.strekoza.vpn.core

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLConnection

/** Asks a well-known website for a sign of life, past the tunnel; in production this is [SiteClient.answers]. */
fun interface SiteProber {
    suspend fun answers(url: String): Boolean
}

/**
 * Why none of the VPN servers can be reached. In a "white list" regime a mobile operator lets only
 * chosen Russian sites through; from inside the app that looks like dead servers, or like no
 * internet at all. Three small requests tell these apart:
 *
 *  - none of the big Russian sites answers: there is no internet;
 *  - they answer, a big foreign one does not: a white list;
 *  - the foreign one answers as well: the internet is fine, the servers themselves are down.
 *
 * The last case is why a foreign site is asked at all. Without it, every outage of the servers
 * would be blamed on the user's operator.
 */
object SiteCheck {
    /** Both answered from behind a white list. */
    val RUSSIAN = listOf("https://ya.ru/", "https://vk.com/")

    /** Did not answer from behind a white list, and does on any other network. */
    const val FOREIGN = "https://www.cloudflare.com/"

    const val TIMEOUT_MS = 4_000L

    /** @return null when the internet works and the servers have to explain themselves */
    suspend fun run(prober: SiteProber): ErrorCode? = coroutineScope {
        val foreign = async { ask(prober, FOREIGN) }
        val russian = RUSSIAN.map { url -> async { ask(prober, url) } }.awaitAll().any { it }
        when {
            foreign.await() -> null
            russian -> ErrorCode.WHITELIST
            else -> ErrorCode.OFFLINE
        }
    }

    private suspend fun ask(prober: SiteProber, url: String): Boolean = withTimeoutOrNull(TIMEOUT_MS) { prober.answers(url) } ?: false
}

/**
 * One HEAD request. Any answer over HTTPS counts, whatever its status: it can only have come from
 * the site itself. Redirects are not followed, nothing is read, no cookies are kept.
 *
 * @param open makes the connection, e.g. one that keeps out of a tunnel. Nothing is sent by that yet.
 */
class SiteClient(
    private val timeoutMs: Int = SiteCheck.TIMEOUT_MS.toInt(),
    private val open: (URL) -> URLConnection = URL::openConnection,
) : SiteProber {
    override suspend fun answers(url: String): Boolean = coroutineScope {
        val connection = try {
            open(URL(url)) as HttpURLConnection
        } catch (_: IOException) {
            return@coroutineScope false
        }
        val closer = launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                awaitCancellation()
            } finally {
                connection.disconnect()
            }
        }
        try {
            abandonable {
                connection.connectTimeout = timeoutMs
                connection.readTimeout = timeoutMs
                connection.instanceFollowRedirects = false
                connection.useCaches = false
                connection.requestMethod = "HEAD"
                connection.setRequestProperty("Connection", "close")
                // By itself Android would name the model of the phone and its system build here.
                connection.setRequestProperty("User-Agent", USER_AGENT)
                connection.responseCode > 0
            }
        } catch (_: IOException) {
            ensureActive()
            false
        } catch (_: SecurityException) {
            // The network is denied to this app; see cancellable() in Http.kt.
            ensureActive()
            false
        } finally {
            closer.cancel()
        }
    }

    private companion object {
        /** What every browser begins with, and nothing about this device. */
        const val USER_AGENT = "Mozilla/5.0"
    }
}
