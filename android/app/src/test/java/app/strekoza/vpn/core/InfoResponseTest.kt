package app.strekoza.vpn.core

import app.strekoza.vpn.core.TestHttpServer.Response
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList

/** `GET /api/v1/info`: what the client accepts, and the real HTTP path against a local server. */
class InfoResponseTest {
    private fun failure(body: String): VpnFailure = try {
        InfoResponse.parse(body)
        fail("accepted: $body")
        error("unreachable")
    } catch (e: VpnFailure) {
        e
    }

    @Test
    fun describesAnAmneziaWgServer() {
        val info = InfoResponse.parse(Fixtures.info(servers = listOf("https://a.example.com", "https://b.example.com:8443")))
        assertEquals(ServerDescription("Стрекоза", "Амстердам", listOf("https://a.example.com", "https://b.example.com:8443")), info)
    }

    @Test
    fun protocolMustBeAmneziaWg() {
        // A server from before the switch, or something that is not a Strekoza server at all.
        for (protocol in listOf<Any?>(null, "wireguard", "AmneziaWG", "amneziawg ", "", 1, true, JSONObject.NULL)) {
            val e = failure(Fixtures.info { if (protocol == null) remove("protocol") else put("protocol", protocol) })
            assertEquals("protocol=$protocol", ErrorCode.BAD_RESPONSE, e.code)
            assertTrue("worth another look later", e.retryable)
        }
        for (garbage in listOf("", "<html>captive portal</html>", "[]", "null", "42")) {
            assertEquals(garbage, ErrorCode.BAD_RESPONSE, failure(garbage).code)
        }
    }

    @Test
    fun unknownGenerationAsksForAnUpdate() {
        for (generation in listOf<Any>(2, 0, 3, Long.MAX_VALUE)) {
            val e = failure(Fixtures.info { put("awg", generation) })
            assertEquals("awg=$generation", ErrorCode.UPDATE_REQUIRED, e.code)
            assertEquals("update_required", e.code.code)
            assertFalse("waiting will not help, only an update", e.retryable)
        }
        // Not a generation number at all: a broken answer, not a newer server.
        for (generation in listOf<Any?>(null, "1", 1.5, true, JSONObject.NULL, JSONObject())) {
            val e = failure(Fixtures.info { if (generation == null) remove("awg") else put("awg", generation) })
            assertEquals("awg=$generation", ErrorCode.BAD_RESPONSE, e.code)
        }
    }

    @Test
    fun fleetListIsNormalisedAndFiltered() {
        val body = Fixtures.info {
            put(
                "servers",
                JSONArray(
                    listOf<Any?>(
                        "https://A.Example.com/",
                        "  https://b.example.com:8443  ",
                        "https://a.example.com",
                        "http://plain.example.com",
                        "c.example.com",
                        "https://d.example.com/path",
                        "https://e.example.com/?x=1",
                        "https://user:pw@f.example.com",
                        "https://g.example.com/#k=key",
                        "strekoza://connect?server=https://h.example.com",
                        "https://i.example.com\nhttps://j.example.com",
                        "",
                        7,
                        JSONObject.NULL,
                        JSONObject().put("url", "https://k.example.com"),
                    )
                ),
            )
        }
        // Scheme required, origin only, duplicates folded. (http entries are valid origins here;
        // the engine is the one that refuses to learn them.)
        assertEquals(listOf("https://a.example.com", "https://b.example.com:8443", "http://plain.example.com"), InfoResponse.parse(body).servers)
    }

    @Test
    fun fleetListIsOptionalAndBounded() {
        assertEquals(emptyList<String>(), InfoResponse.parse(Fixtures.info { remove("servers") }).servers)
        assertEquals(emptyList<String>(), InfoResponse.parse(Fixtures.info { put("servers", "https://a.example.com") }).servers)
        assertEquals(emptyList<String>(), InfoResponse.parse(Fixtures.info { put("servers", JSONObject.NULL) }).servers)
        val many = InfoResponse.parse(Fixtures.info(servers = (1..500).map { "https://s$it.example.com" })).servers
        assertEquals(16, many.size)
        assertEquals("https://s1.example.com", many.first())
    }

    @Test
    fun labelsAreSanitised() {
        val info = InfoResponse.parse(Fixtures.info { put("name", "  Line1\nLine2\u0000\u001b[31m  "); put("location", "x".repeat(500)) })
        assertEquals("Line1Line2[31m", info.name)
        assertEquals(64, info.location?.length)
        val bare = InfoResponse.parse(Fixtures.info { put("name", 5); put("location", " \n ") })
        assertNull(bare.name)
        assertNull(bare.location)
    }

    // ---- Over HTTP (ports 18250-18299 are reserved for this) ----------------------------------------

    private lateinit var server: TestHttpServer
    private val seen = CopyOnWriteArrayList<TestHttpServer.Request>()

    @Volatile
    private var respond: () -> Response? = { Response(200, Fixtures.info(servers = listOf("https://b.example.com"))) }

    private val client = InfoClient(timeoutMs = 600)

    @Before
    fun startServer() {
        server = TestHttpServer(18250..18299) { request ->
            seen += request
            respond()
        }
    }

    @After
    fun stopServer() {
        server.close()
    }

    private fun probe(): ServerDescription = runBlocking { client.probe("http://127.0.0.1:${server.port}") }

    private fun probeFailure(): VpnFailure = try {
        probe()
        fail("the probe succeeded")
        error("unreachable")
    } catch (e: VpnFailure) {
        e
    }

    @Test
    fun probeAsksForInfoAndSendsNothingElse() {
        assertEquals(ServerDescription("Стрекоза", "Амстердам", listOf("https://b.example.com")), probe())
        val request = seen.single()
        assertEquals("GET", request.method)
        assertEquals("/api/v1/info", request.path)
        assertEquals("", request.body)
        assertFalse("no credentials go to a server that is only being measured", request.headers.containsKey("authorization"))
        assertFalse(request.headers.keys.any { it.startsWith("x-") })
    }

    @Test
    fun probeFailuresAreClassified() {
        respond = { Response(503, "busy") }
        assertEquals(ErrorCode.SERVER_ERROR, probeFailure().code)
        respond = { Response(404, "no such page") }
        assertEquals(ErrorCode.BAD_RESPONSE, probeFailure().code)
        respond = { Response(200, "<html>Sign in to Wi-Fi</html>") }
        assertEquals(ErrorCode.BAD_RESPONSE, probeFailure().code)
        respond = { Response(200, Fixtures.info { put("protocol", "wireguard") }) }
        assertEquals(ErrorCode.BAD_RESPONSE, probeFailure().code)
        respond = { Response(200, Fixtures.info { put("awg", 2) }) }
        assertEquals(ErrorCode.UPDATE_REQUIRED, probeFailure().code)
        respond = { Response(200, "{\"pad\":\"" + "x".repeat(200_000) + "\"}") }
        assertEquals("oversized answers are cut off", ErrorCode.NETWORK, probeFailure().code)
        assertEquals("one request per probe: an answer, whatever it says, is not retried", 6, seen.size)
    }

    @Test
    fun droppedConnectionIsANetworkFailure() {
        respond = { null }
        assertEquals(ErrorCode.NETWORK, probeFailure().code)
        // (The JDK's HTTP stack may repeat an unanswered GET once by itself.)
        assertTrue(seen.size in 1..2)
    }

    @Test
    fun probeDoesNotFollowRedirects() {
        respond = { Response(302, "", mapOf("Location" to "http://127.0.0.1:${server.port}/elsewhere")) }
        assertEquals(ErrorCode.BAD_RESPONSE, probeFailure().code)
        assertEquals(listOf("/api/v1/info"), seen.map { it.path })
    }

    @Test
    fun probeOfADeadPortFailsFast() {
        // Bound, but nobody listens: refused for certain. The port of a closed server is free for
        // anybody, for example for the same tests of the other build type, which run meanwhile.
        Socket().use { dead ->
            dead.bind(InetSocketAddress("127.0.0.1", 0))
            val startedAt = System.nanoTime()
            val failure = try {
                runBlocking { client.probe("http://127.0.0.1:${dead.localPort}") }
                null
            } catch (e: VpnFailure) {
                e
            }
            assertEquals(ErrorCode.NETWORK, failure?.code)
            assertTrue((System.nanoTime() - startedAt) / 1_000_000 < 3_000)
        }
    }

    @Test
    fun slowServerTimesOut() {
        respond = {
            Thread.sleep(1_500)
            Response(200, Fixtures.info())
        }
        val startedAt = System.nanoTime()
        assertEquals(ErrorCode.NETWORK, probeFailure().code)
        val tookMs = (System.nanoTime() - startedAt) / 1_000_000
        assertTrue("took $tookMs ms", tookMs in 500..1_400)
    }
}
