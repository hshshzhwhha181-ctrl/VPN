package app.strekoza.vpn.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket

/** What an attempt to measure the way to a host brought. */
sealed interface Ping {
    /** The host answered after [ms] milliseconds: one round trip. */
    data class Answered(val ms: Long) : Ping

    /** The question went out and nothing usable came back. */
    data object Silent : Ping

    /** The question could not be asked the way it has to be. That says nothing about the host. */
    data object Unmeasured : Ping
}

/**
 * Measures a round trip as the time a TCP connection takes to come about: SYN there, SYN-ACK back.
 * Nothing is sent over the connection. An ICMP echo would need the ping program, and many hosts do
 * not answer it; a VPN server answers on the port of its own HTTPS API in any case.
 *
 * A refusal does not count as an answer: this device's own firewall produces one as well, at once,
 * and that would look like a server next door.
 */
object TcpPing {
    /**
     * Finds the address of [host] and measures the way there. The lookup gets [timeoutMs] of its own,
     * because a network whose name servers are silent would keep it busy for half a minute. When it
     * brings nothing, that is no fault of the host: nobody has asked it yet.
     *
     * @param lookUp blocks; throws an [IOException] when the name is not known
     */
    suspend fun measure(
        host: String,
        port: Int,
        timeoutMs: Int,
        lookUp: (String) -> List<InetAddress>,
        prepare: (Socket) -> Boolean = { true },
    ): Ping {
        val address = try {
            withTimeoutOrNull(timeoutMs.toLong()) { abandonable { preferred(lookUp(host)) } }
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            // The network is denied to this app; see cancellable() in Http.kt.
            null
        } ?: return Ping.Unmeasured
        return measure(InetSocketAddress(address, port), timeoutMs, prepare)
    }

    /**
     * @param prepare sees the socket before it connects, e.g. to keep it out of a tunnel. When it
     *   returns false nothing is sent.
     */
    suspend fun measure(target: InetSocketAddress, timeoutMs: Int, prepare: (Socket) -> Boolean = { true }): Ping = coroutineScope {
        val socket = Socket()
        val closer = launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                awaitCancellation()
            } finally {
                try {
                    socket.close()
                } catch (_: IOException) {
                    // There is nothing to save.
                }
            }
        }
        try {
            abandonable {
                if (!prepare(socket)) return@abandonable Ping.Unmeasured
                val startedAt = System.nanoTime()
                socket.connect(target, timeoutMs)
                Ping.Answered((System.nanoTime() - startedAt + NANOS_PER_MS / 2) / NANOS_PER_MS)
            }
        } catch (_: SecurityException) {
            // The network is denied to this app; see cancellable() in Http.kt.
            ensureActive()
            Ping.Unmeasured
        } catch (_: IOException) {
            ensureActive()
            Ping.Silent
        } finally {
            closer.cancel()
        }
    }

    /**
     * The address of a host to measure, as the tunnel library picks the one it connects to: IPv4
     * where there is one, since IPv6 is often half broken.
     */
    fun preferred(addresses: List<InetAddress>): InetAddress? = addresses.firstOrNull { it is Inet4Address } ?: addresses.firstOrNull()

    private const val NANOS_PER_MS = 1_000_000L
}

/**
 * Runs something that blocks on a thread of its own, while the caller stays free to stop waiting
 * for it. A name lookup can take half a minute on a dead network, and nothing can interrupt it.
 */
internal suspend fun <T> abandonable(block: () -> T): T = blocking.async { block() }.await()

/** Threads apart from those of [Dispatchers.IO]: however many are stuck here, a tunnel can be started. */
private val blocking = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(64))
