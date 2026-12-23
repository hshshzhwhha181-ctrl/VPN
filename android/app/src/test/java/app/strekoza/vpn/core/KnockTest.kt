package app.strekoza.vpn.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import org.amnezia.awg.crypto.Curve25519
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketException
import java.net.UnknownHostException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/** The knock over real sockets, against the other half of the handshake written for this test. */
class KnockTest {
    private val servers = ArrayList<Server>()

    @After
    fun tearDown() = servers.forEach(Server::close)

    /**
     * Answers like the engine, but only the questions with a number (from 1) that [answers] takes.
     *
     * @param elsewhere the answers come from another port
     */
    private inner class Server(address: String = "127.0.0.1", private val delayMs: Long = 0, elsewhere: Boolean = false, private val answers: (Int) -> Boolean = { true }) {
        private val socket = DatagramSocket(0, InetAddress.getByName(address))
        private val mouth = if (elsewhere) DatagramSocket(0, InetAddress.getByName(address)) else socket
        val port: Int = socket.localPort
        val questions = AtomicInteger()
        val callers = CopyOnWriteArrayList<Int>()

        init {
            servers += this
            thread(isDaemon = true) {
                val packet = DatagramPacket(ByteArray(2048), 2048)
                while (true) {
                    packet.length = 2048
                    try {
                        socket.receive(packet)
                    } catch (_: SocketException) {
                        return@thread
                    }
                    callers.addIfAbsent(packet.port)
                    val answer = packet.data.copyOf(packet.length).takeIf { it.size == S1 + 148 }?.let(::answer) ?: continue
                    if (!answers(questions.incrementAndGet())) continue
                    val back = DatagramPacket(answer, answer.size, packet.address, packet.port)
                    thread {
                        Thread.sleep(delayMs)
                        // Something else comes first, as it may on any port that is open to the world.
                        if (!socket.isClosed) socket.send(DatagramPacket(ByteArray(40), 40, back.address, back.port))
                        if (!socket.isClosed) mouth.send(back)
                    }
                }
            }
        }

        private fun shared(private: ByteArray, public: ByteArray) = ByteArray(32).also { Curve25519.eval(it, 0, private, public) }

        /** The other side of [Handshake], as WireGuard's paper has it. */
        private fun answer(datagram: ByteArray): ByteArray? {
            val m = datagram.copyOfRange(S1, datagram.size)
            val own = Fixtures.serverKeys
            val none = ByteArray(12)
            val e = m.copyOfRange(8, 40)
            var ck = Blake2s.hash("Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s".toByteArray())
            var h = Blake2s.hash(Blake2s.hash(ck, "WireGuard v1 zx2c4 Jason@zx2c4.com".toByteArray()), own.publicKey.bytes)
            h = Blake2s.hash(h, e)
            ck = Blake2s.derive(ck, e, 1)[0]
            var (next, key) = Blake2s.derive(ck, shared(own.privateKey.bytes, e), 2)
            val device = ChaChaPoly.open(key, none, m.copyOfRange(40, 88), h) ?: return null
            h = Blake2s.hash(h, m.copyOfRange(40, 88))
            val (after, keyOfTime) = Blake2s.derive(next, shared(own.privateKey.bytes, device), 2)
            ChaChaPoly.open(keyOfTime, none, m.copyOfRange(88, 116), h) ?: return null
            h = Blake2s.hash(h, m.copyOfRange(88, 116))

            val fresh = ByteArray(32).also(SecureRandom()::nextBytes)
            val visible = ByteArray(32).also { Curve25519.eval(it, 0, fresh, null) }
            ck = after
            for (secret in listOf(visible, shared(fresh, e), shared(fresh, device))) ck = Blake2s.derive(ck, secret, 1)[0]
            val (_, added, last) = Blake2s.derive(ck, org.amnezia.awg.crypto.Key.fromBase64(Fixtures.presharedKey).bytes, 3)
            h = Blake2s.hash(Blake2s.hash(h, visible), added)
            val body = ByteBuffer.allocate(S2 + 92).order(ByteOrder.LITTLE_ENDIAN).position(S2) as ByteBuffer
            body.putInt(1678580771).putInt(7).put(m, 4, 4).put(visible).put(ChaChaPoly.seal(last, none, ByteArray(0), h))
            val mac = Blake2s(16, key = Blake2s.hash("mac1----".toByteArray(), device)).update(body.array(), S2, S2 + 60).digest()
            return body.put(mac).array()
        }

        fun close() {
            socket.close()
            mouth.close()
        }
    }

    private val opened = CopyOnWriteArrayList<DatagramSocket>()

    private suspend fun knock(
        port: Int,
        timeoutMs: Long = 5_000,
        patient: Boolean = true,
        host: String = "127.0.0.1",
        lookUp: (String) -> List<InetAddress> = { InetAddress.getAllByName(it).asList() },
        prepare: (DatagramSocket) -> Boolean = { true },
    ): Knock = UdpKnock.run(
        Fixtures.deviceKeys,
        Fixtures.enrollment(Fixtures.response(server = { put("endpoint", "$host:$port") })),
        timeoutMs, patient, lookUp,
        prepare = { opened += it; prepare(it) },
    )

    /** No way out of a knock may leave a socket behind. */
    private fun assertAllClosed(count: Int) {
        assertEquals(count, opened.size)
        assertTrue(opened.all { it.isClosed })
    }

    @Test
    fun `a server that knows the device answers at once`() = runBlocking {
        val server = Server(delayMs = 80)
        val answer = knock(server.port)
        assertTrue("$answer", answer is Knock.Answered && answer.ms in 80..1_000)
        assertEquals(1, server.questions.get())
        assertAllClosed(1)
    }

    @Test
    fun `a lost question is asked again after a second, from the same port`() = runBlocking {
        val server = Server { it == 2 }
        val started = System.nanoTime()
        val answer = knock(server.port)
        val passed = (System.nanoTime() - started) / 1_000_000
        assertTrue("$answer after $passed", passed in 1_000..1_900)
        // One round trip, not the time that was spent waiting.
        assertTrue("$answer", answer is Knock.Answered && answer.ms < 500)
        assertEquals(1, server.callers.size)
        assertAllClosed(1)
    }

    @Test
    fun `a slow answer counts although the question has been asked again`() = runBlocking {
        val server = Server(delayMs = 1_300) { it == 1 }
        val answer = knock(server.port)
        assertTrue("$answer", answer is Knock.Answered && answer.ms in 1_300..2_000)
        assertEquals(2, server.questions.get())
    }

    @Test
    fun `silence ends when the time is up`() = runBlocking {
        val server = Server { false }
        val started = System.nanoTime()
        assertEquals(Knock.Silent, knock(server.port, timeoutMs = 1_200))
        assertTrue((System.nanoTime() - started) / 1_000_000 in 1_200..1_900)
        assertEquals(2, server.questions.get())
        assertAllClosed(1)
    }

    /** The engine does not care either: the answer proves who has made it. And only a socket without a peer sends as it does. */
    @Test
    fun `an answer counts wherever it comes from`() = runBlocking {
        assertTrue(knock(Server(elsewhere = true).port) is Knock.Answered)
    }

    /** Nor does the system say that nobody listens there. A server that starts right now would still be found. */
    @Test
    fun `a closed port is silence and nothing else`() = runBlocking {
        val port = DatagramSocket(0, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        assertEquals(Knock.Silent, knock(port, timeoutMs = 1_300))
        assertAllClosed(1)
    }

    @Test
    fun `cancelling closes the socket, and nothing is sent any more`() = runBlocking {
        val server = Server { false }
        val knock = CoroutineScope(Dispatchers.Default).async { knock(server.port) }
        while (server.questions.get() == 0) Thread.sleep(5)
        val started = System.nanoTime()
        knock.cancelAndJoin()
        assertTrue((System.nanoTime() - started) / 1_000_000 < 200)
        Thread.sleep(1_200)
        assertEquals(1, server.questions.get())
        assertAllClosed(1)
    }

    @Test
    fun `nothing goes out through a socket that cannot be kept out of the tunnel`() = runBlocking {
        val server = Server()
        assertEquals(Knock.Unsent, knock(server.port, prepare = { false }))
        assertEquals(0, server.questions.get())
        assertAllClosed(3)
    }

    @Test
    fun `a socket that is refused at first is tried again`() = runBlocking {
        val server = Server()
        assertTrue(knock(server.port, prepare = { opened.size > 1 }) is Knock.Answered)
        assertAllClosed(2)
    }

    @Test
    fun `a name that nobody knows cannot be asked`() = runBlocking {
        assertEquals(Knock.Unsent, knock(1, host = "vpn.example.com", lookUp = { throw UnknownHostException(it) }))
        assertAllClosed(0)
    }

    @Test
    fun `the address is chosen as by the engine, IPv4 first`() = runBlocking {
        val server = Server()
        val six = InetAddress.getByName("::1")
        val four = InetAddress.getByName("127.0.0.1")
        assertTrue(knock(server.port, host = "vpn.example.com", lookUp = { listOf(six, four) }) is Knock.Answered)
    }

    private companion object {
        /** Of [Fixtures.awg]. */
        const val S1 = 123
        const val S2 = 22
    }
}
