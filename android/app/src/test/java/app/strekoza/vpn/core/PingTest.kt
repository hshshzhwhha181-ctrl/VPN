package app.strekoza.vpn.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.UnknownHostException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** [TcpPing], [abandonable] and [cancellable] on the real sockets of this machine. */
class PingTest {
    private val loopback: InetAddress = InetAddress.getByName("127.0.0.1")

    @Test
    fun aListeningPortAnswersAndTheSocketIsClosed() = runBlocking {
        ServerSocket(0, 5, loopback).use { server ->
            val sockets = ArrayList<Socket>()
            val result = TcpPing.measure(InetSocketAddress(loopback, server.localPort), 2_000) { sockets.add(it) }
            assertTrue("$result", result is Ping.Answered && result.ms in 0..1_000)
            // Nothing is sent: the server sees a connection that ends.
            server.accept().use { assertEquals(-1, it.getInputStream().read()) }
            assertTrue(sockets.single().isClosed)
        }
    }

    @Test
    fun aRefusalIsNoAnswer() = runBlocking {
        // Bound, but nobody listens. The port of a closed server could belong to somebody else by now.
        Socket().use { dead ->
            dead.bind(InetSocketAddress(loopback, 0))
            assertEquals(Ping.Silent, TcpPing.measure(InetSocketAddress(loopback, dead.localPort), 2_000))
        }
    }

    @Test
    fun nothingIsSentWhenTheSocketCannotBePrepared() = runBlocking {
        ServerSocket(0, 5, loopback).use { server ->
            server.soTimeout = 200
            assertEquals(Ping.Unmeasured, TcpPing.measure(InetSocketAddress(loopback, server.localPort), 2_000) { false })
            assertNull(runCatching { server.accept() }.getOrNull())
        }
    }

    @Test
    fun aDeniedNetworkSaysNothingAboutTheHost() = runBlocking {
        assertEquals(Ping.Unmeasured, TcpPing.measure(InetSocketAddress(loopback, 9), 2_000) { throw SecurityException("firewall") })
    }

    @Test
    fun cancellationDoesNotWaitForWhateverBlocks() = runBlocking {
        val entered = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        val ping = async(Dispatchers.Default) {
            TcpPing.measure(InetSocketAddress(loopback, 9), 2_000) {
                entered.complete(Unit)
                release.await(30, TimeUnit.SECONDS)
            }
        }
        entered.await()
        withTimeout(5_000) {
            ping.cancel()
            ping.join()
        }
        assertNull(withContext(Dispatchers.Default) { withTimeoutOrNull(100) { abandonable { release.await(30, TimeUnit.SECONDS) } } })
        release.countDown()
    }

    @Test
    fun theLookupOfTheNameHasALimitToo() = runBlocking {
        val release = CountDownLatch(1)
        val startedAt = System.nanoTime()
        val result = TcpPing.measure("vpn.example.com", 443, timeoutMs = 200, lookUp = { release.await(30, TimeUnit.SECONDS); listOf(loopback) })
        assertEquals(Ping.Unmeasured, result)
        assertTrue(System.nanoTime() - startedAt < TimeUnit.SECONDS.toNanos(5))
        release.countDown()
    }

    @Test
    fun withoutAnAddressTheServerIsNotToBlame() = runBlocking {
        for (lookUp in listOf<(String) -> List<InetAddress>>({ throw UnknownHostException(it) }, { throw SecurityException("firewall") }, { emptyList() })) {
            assertEquals(Ping.Unmeasured, TcpPing.measure("vpn.example.com", 443, 2_000, lookUp))
        }
        ServerSocket(0, 5, loopback).use { server ->
            val result = TcpPing.measure("vpn.example.com", server.localPort, 2_000, { listOf(loopback) })
            assertTrue("$result", result is Ping.Answered)
        }
    }

    @Test
    fun manyStuckLookupsLeaveTheOtherThreadsAlone() = runBlocking {
        val release = CountDownLatch(1)
        val stuck = List(200) { async(Dispatchers.Default) { TcpPing.measure("vpn.example.com", 443, 100, { release.await(30, TimeUnit.SECONDS); emptyList() }) } }
        assertTrue(stuck.awaitAll().all { it == Ping.Unmeasured })
        assertEquals("a tunnel is started on one of these", 1, withTimeout(5_000) { withContext(Dispatchers.IO) { 1 } })
        release.countDown()
    }

    @Test
    fun aRequestIsGivenUpDuringTheLookupAsWell() = runBlocking {
        val entered = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        var sent = false
        val connection = URL("http://127.0.0.1:9/").openConnection() as HttpURLConnection
        val request = async(Dispatchers.Default) {
            connection.cancellable(lookUp = { entered.complete(Unit); release.await(30, TimeUnit.SECONDS) }) { sent = true }
        }
        entered.await()
        withTimeout(5_000) {
            request.cancel()
            request.join()
        }
        release.countDown()
        delay(100)
        assertFalse("nobody waits for it any more, so it must not go out later either", sent)

        // A name that only a proxy can resolve does not stop the request.
        val answer = (URL("http://127.0.0.1:9/").openConnection() as HttpURLConnection).cancellable(lookUp = { throw UnknownHostException(it) }) { "sent" }
        assertEquals("sent", answer)
    }

    @Test
    fun ipv4IsPreferredAsTheTunnelDoes() {
        val v6 = InetAddress.getByName("2001:db8::1")
        val v4 = InetAddress.getByName("203.0.113.1")
        assertEquals(v4, TcpPing.preferred(listOf(v6, v4)))
        assertEquals(v6, TcpPing.preferred(listOf(v6)))
        assertNull(TcpPing.preferred(emptyList()))
    }
}
