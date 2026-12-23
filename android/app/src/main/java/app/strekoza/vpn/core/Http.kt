package app.strekoza.vpn.core

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.UnknownHostException

/** Reads a response body as UTF-8 text, refusing anything longer than [maxBytes]. */
internal fun InputStream.readBounded(maxBytes: Int): String {
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(4096)
    while (true) {
        val read = read(buffer)
        if (read < 0) break
        if (out.size() + read > maxBytes) throw IOException("response too large")
        out.write(buffer, 0, read)
    }
    return out.toString("UTF-8")
}

/**
 * Runs a blocking exchange on the IO dispatcher and closes the socket as soon as the calling
 * coroutine is cancelled, so "disconnect" (or a timeout) does not have to wait out the network.
 *
 * Closing a socket does not interrupt a name lookup, and on a network whose name servers are silent
 * that takes half a minute. So the name is looked up beforehand, where the wait for it can be given
 * up; the exchange then finds the answer in the system's cache.
 *
 * Every exchange gets a connection of its own. A kept-alive one may belong to a network, or to
 * the time before a tunnel, that is gone, and would make a healthy server look dead.
 */
internal suspend fun <T> HttpURLConnection.cancellable(
    lookUp: (String) -> Unit = { InetAddress.getAllByName(it) },
    block: HttpURLConnection.() -> T,
): T = coroutineScope {
    val closer = launch(start = CoroutineStart.UNDISPATCHED) {
        try {
            awaitCancellation()
        } finally {
            disconnect()
        }
    }
    try {
        setRequestProperty("Connection", "close")
        try {
            abandonable { lookUp(url.host) }
        } catch (_: UnknownHostException) {
            // Behind a proxy that is no obstacle. Everywhere else the exchange will say the same.
        }
        withContext(Dispatchers.IO) { block() }
    } catch (e: SecurityException) {
        // How Android reports that a firewall (MIUI has one, per app) denies this app the network.
        ensureActive()
        throw IOException(e)
    } catch (e: IOException) {
        // Closing the socket on cancellation makes the blocked call fail; that is not an error.
        ensureActive()
        throw e
    } finally {
        closer.cancel()
    }
}
