package app.strekoza.vpn.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.util.Collections

@OptIn(ExperimentalCoroutinesApi::class)
class SiteCheckTest {
    private val asked = ArrayList<String>()

    /** A network that lets through only [sites]; to the others packets vanish without a word. */
    private fun network(vararg sites: String) = SiteProber { url ->
        asked += url
        if (url in sites) true else awaitCancellation()
    }

    @Test
    fun tellsTheThreeReasonsApart() = runTest {
        val (yandex, vk) = SiteCheck.RUSSIAN
        assertEquals(ErrorCode.OFFLINE, SiteCheck.run(network()))
        assertEquals(ErrorCode.WHITELIST, SiteCheck.run(network(yandex, vk)))
        assertEquals("one is enough", ErrorCode.WHITELIST, SiteCheck.run(network(vk)))
        assertNull("the servers are down, not the internet", SiteCheck.run(network(yandex, vk, SiteCheck.FOREIGN)))
        assertNull(SiteCheck.run(network(SiteCheck.FOREIGN)))
    }

    @Test
    fun asksEachSiteOnceAndAllAtTheSameTime() = runTest {
        SiteCheck.run(network())
        assertEquals((SiteCheck.RUSSIAN + SiteCheck.FOREIGN).sorted(), asked.sorted())
        assertEquals(SiteCheck.TIMEOUT_MS, currentTime)
        assertTrue(asked.all { it.startsWith("https://") })
    }

    @Test
    fun anyStatusIsAnAnswerAndNothingMoreIsRequested() = runBlocking {
        val seen = Collections.synchronizedList(ArrayList<String>())
        TestHttpServer(20_300..20_340) { request ->
            seen += "${request.method} ${request.path}"
            when (request.path) {
                "/ok" -> TestHttpServer.Response(200, "")
                "/moved" -> TestHttpServer.Response(302, "", mapOf("Location" to "/ok"))
                "/denied" -> TestHttpServer.Response(403, "")
                "/broken" -> TestHttpServer.Response(503, "")
                else -> null
            }
        }.use { server ->
            val client = SiteClient(timeoutMs = 2_000)
            for (path in listOf("/ok", "/moved", "/denied", "/broken")) assertTrue(path, client.answers("http://127.0.0.1:${server.port}$path"))
            assertEquals(listOf("HEAD /ok", "HEAD /moved", "HEAD /denied", "HEAD /broken"), seen.toList())
            assertFalse("a dropped connection is none", client.answers("http://127.0.0.1:${server.port}/dropped"))
            assertFalse("no TLS on the other side: somebody else is answering", client.answers("https://127.0.0.1:${server.port}/ok"))
        }
        // Bound, but nobody listens. The port of a closed server could belong to somebody else by now.
        Socket().use { dead ->
            dead.bind(InetSocketAddress("127.0.0.1", 0))
            assertFalse(SiteClient(timeoutMs = 2_000).answers("http://127.0.0.1:${dead.localPort}/"))
        }
        assertFalse(SiteClient().answers("nonsense"))
    }

    /** Android's own User-Agent names the model of the phone and the build of its system. */
    @Test
    fun theSitesLearnNothingAboutTheDevice() = runBlocking {
        val seen = Collections.synchronizedList(ArrayList<Map<String, String>>())
        TestHttpServer(20_341..20_380) { request ->
            seen += request.headers
            TestHttpServer.Response(200, "")
        }.use { server ->
            assertTrue(SiteClient(timeoutMs = 2_000).answers("http://127.0.0.1:${server.port}/"))
        }
        val headers = seen.single()
        assertEquals("Mozilla/5.0", headers["user-agent"])
        assertTrue("$headers", headers.keys.none { it == "cookie" || it == "referer" || it == "accept-language" })
    }

    @Test
    fun theWayPastTheTunnelIsUpToTheCaller() = runBlocking {
        TestHttpServer(20_341..20_380) { TestHttpServer.Response(200, "") }.use { server ->
            val opened = ArrayList<URL>()
            val client = SiteClient(timeoutMs = 2_000) { url -> opened += url; URL("http://127.0.0.1:${server.port}/").openConnection() }
            assertTrue(client.answers("https://ya.ru/"))
            assertEquals(listOf(URL("https://ya.ru/")), opened)
        }
        assertFalse("the network is gone", SiteClient { throw IOException("no network") }.answers("https://ya.ru/"))
    }
}
