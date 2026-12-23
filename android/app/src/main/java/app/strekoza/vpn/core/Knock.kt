package app.strekoza.vpn.core

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.amnezia.awg.crypto.KeyPair
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.SocketTimeoutException
import java.security.GeneralSecurityException

/**
 * What came of a knock: one real [Handshake] with a server, past the tunnel, to learn whether a
 * tunnel to it would work before there is one.
 */
sealed interface Knock {
    /** The server answered this device after [ms] milliseconds, one round trip of a handshake. */
    data class Answered(val ms: Long) : Knock

    /** The question went out and no answer came: another server, another key, a filter, no internet. */
    data object Silent : Knock

    /** The question could not be asked. That says nothing about the server. */
    data object Unsent : Knock
}

object UdpKnock {
    /**
     * When the question is repeated, in milliseconds after the one before. The engine in the tunnel
     * waits five seconds each time, but here somebody waits for the connection, and one packet is
     * easily lost. The pauses grow, because on 2G the answer may just take its time; it counts
     * whichever question it belongs to.
     */
    private val AGAIN_AFTER_MS = longArrayOf(1_000, 1_500, 2_500, 4_000)

    /** Right after the network has changed or a tunnel has gone down, the system may refuse to send anything for a moment. */
    private const val REFUSED_AGAIN_MS = 300L
    private const val LOST_AGAIN_MS = 4_000L
    private const val REFUSALS = 3

    /** Any answer is shorter. */
    private const val BUFFER = 2_048
    private const val NANOS_PER_MS = 1_000_000L

    /**
     * Knocks at the endpoint of [enrollment] and waits up to [timeoutMs] for an answer. Whoever
     * cancels this can be sure that nothing is sent any more.
     *
     * @param patient whether the question is repeated until then
     * @param lookUp blocks; throws an [IOException] when the name is not known
     * @param prepare sees the socket before anything is sent, to keep it out of a tunnel. When it
     *   returns false nothing is sent.
     * @param wallMs the time of day, which is part of the question
     */
    suspend fun run(
        identity: KeyPair,
        enrollment: Enrollment,
        timeoutMs: Long,
        patient: Boolean,
        lookUp: (String) -> List<InetAddress> = { InetAddress.getAllByName(it).asList() },
        prepare: (DatagramSocket) -> Boolean = { true },
        wallMs: () -> Long = System::currentTimeMillis,
    ): Knock {
        val startedAt = System.nanoTime()
        fun passed() = (System.nanoTime() - startedAt) / NANOS_PER_MS
        val endpoint = NetAddr.parseHostPort(enrollment.endpoint) ?: return Knock.Unsent
        val address = try {
            withTimeoutOrNull(timeoutMs) { abandonable { TcpPing.preferred(lookUp(endpoint.host)) } }
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            // The network is denied to this app; see cancellable() in Http.kt.
            null
        } ?: return Knock.Unsent
        return ask(identity, enrollment, InetSocketAddress(address, endpoint.port), timeoutMs - passed(), if (patient) AGAIN_AFTER_MS else LongArray(0), prepare, wallMs)
    }

    private suspend fun ask(
        identity: KeyPair,
        enrollment: Enrollment,
        target: InetSocketAddress,
        timeoutMs: Long,
        againAfterMs: LongArray,
        prepare: (DatagramSocket) -> Boolean,
        wallMs: () -> Long,
    ): Knock = coroutineScope {
        val line = Line(target, prepare)
        val closer = launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                awaitCancellation()
            } finally {
                line.close()
            }
        }
        try {
            abandonable {
                val handshake = try {
                    Handshake(identity, enrollment)
                } catch (_: GeneralSecurityException) {
                    return@abandonable Knock.Unsent
                }
                try {
                    converse(handshake, line, timeoutMs, againAfterMs, wallMs)
                } finally {
                    handshake.wipe()
                    line.close()
                }
            }
        } finally {
            closer.cancel()
        }
    }

    /** Blocks until there is an answer, the time is up or the line has been closed. */
    private fun converse(handshake: Handshake, line: Line, timeoutMs: Long, againAfterMs: LongArray, wallMs: () -> Long): Knock {
        val startedAt = System.nanoTime()
        fun passed() = (System.nanoTime() - startedAt) / NANOS_PER_MS
        val answer = DatagramPacket(ByteArray(BUFFER), BUFFER)
        var asked = 0
        var refused = 0
        var nextAt = 0L
        while (!line.closed) {
            val now = passed()
            if (now >= timeoutMs) break
            if (now >= nextAt) {
                val question = handshake.ask(wallMs())
                // Not before the arithmetic is done: what is measured is the way.
                question.sentAt = passed()
                if (line.send(question.datagrams)) {
                    nextAt = againAfterMs.getOrNull(asked++)?.let { passed() + it } ?: Long.MAX_VALUE
                } else if (asked == 0) {
                    line.reopen()
                    if (++refused == REFUSALS) return Knock.Unsent
                    nextAt = now + REFUSED_AGAIN_MS
                } else {
                    // It has worked before, so it is the network that has gone. An answer may still come.
                    nextAt = now + LOST_AGAIN_MS
                }
            }
            val waitMs = minOf(nextAt, timeoutMs) - passed()
            if (waitMs > 0 && line.receive(answer, waitMs)) {
                val cameAt = passed()
                handshake.answered(answer.data, answer.length)?.let { return Knock.Answered(cameAt - it.sentAt) }
            }
        }
        return if (asked == 0) Knock.Unsent else Knock.Silent
    }

    /**
     * The socket of one conversation. It may be closed from another thread at any moment. As that of the
     * engine it is not connected: the system would number the packets of a connected one differently.
     */
    private class Line(private val target: InetSocketAddress, private val prepare: (DatagramSocket) -> Boolean) {
        private var socket: DatagramSocket? = null

        @Volatile
        var closed = false
            private set

        /** Whether everything went out. */
        fun send(datagrams: List<ByteArray>): Boolean = try {
            val socket = socket ?: opened()
            for (data in datagrams) socket.send(DatagramPacket(data, data.size, target))
            true
        } catch (_: IOException) {
            false
        } catch (_: SecurityException) {
            // The network is denied to this app; see cancellable() in Http.kt.
            false
        }

        /** A socket that was refused may be tied to a network that is gone, so only one that works is kept. */
        @Throws(IOException::class)
        private fun opened(): DatagramSocket {
            val fresh = DatagramSocket()
            var good = false
            try {
                if (!prepare(fresh)) throw IOException("not past the tunnel")
                synchronized(this) {
                    if (closed) throw IOException("closed")
                    socket = fresh
                }
                good = true
                return fresh
            } finally {
                if (!good) fresh.close()
            }
        }

        fun reopen() {
            synchronized(this) { socket.also { socket = null } }?.close()
        }

        /** Waits for one datagram. False when none came, for whatever reason, after [waitMs] at the most. */
        fun receive(into: DatagramPacket, waitMs: Long): Boolean {
            val socket = socket
            try {
                if (socket != null) {
                    socket.soTimeout = waitMs.toInt()
                    into.length = into.data.size
                    socket.receive(into)
                    return true
                }
            } catch (_: SocketTimeoutException) {
                return false
            } catch (_: IOException) {
                // Closed, or broken: the pause keeps this from going round in circles.
            }
            if (!closed) Thread.sleep(minOf(waitMs, REFUSED_AGAIN_MS))
            return false
        }

        fun close() {
            closed = true
            synchronized(this) { socket }?.close()
        }
    }
}
