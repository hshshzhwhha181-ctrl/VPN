package app.strekoza.vpn.core

import app.strekoza.vpn.core.TestHttpServer.Response
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/** Exercises the real HTTP path against a local server (ports 18250-18299 are reserved for this). */
class EnrollClientTest {
    private lateinit var server: TestHttpServer
    private val seen = CopyOnWriteArrayList<TestHttpServer.Request>()
    private val hits = AtomicInteger()

    @Volatile
    private var respond: (hit: Int) -> Response? = { Response(200, Fixtures.response()) }

    private val client = EnrollClient(connectTimeoutMs = 2_000, readTimeoutMs = 600, attempts = 3, retryBackoff = Backoff(baseMs = 20, maxMs = 40))
    private val deviceKey = Fixtures.deviceKeys.publicKey.toBase64()

    @Before
    fun startServer() {
        server = TestHttpServer(18250..18299) { request ->
            seen += request
            respond(hits.incrementAndGet())
        }
    }

    @After
    fun stopServer() {
        server.close()
    }

    private fun apiError(code: String) = JSONObject().put("error", JSONObject().put("code", code).put("message", "x")).toString()

    private fun request(enrollKey: String? = null, pin: String? = null) = EnrollClient.Request(
        ServerRef("http://127.0.0.1:${server.port}", enrollKey),
        deviceKey,
        "Pixel 8 \"Стрекоза\"",
        setOfNotNull(pin),
    )

    private fun failure(request: EnrollClient.Request = request()): VpnFailure = try {
        runBlocking { client.enroll(request) }
        fail("enroll succeeded")
        throw AssertionError()
    } catch (e: VpnFailure) {
        e
    }

    @Test
    fun enrollsAndSendsTheContractRequest() {
        val enrollment = runBlocking { client.enroll(request(enrollKey = "s3cr3t")) }
        assertEquals("10.66.0.7/32", enrollment.address)
        assertEquals("http://127.0.0.1:${server.port}", enrollment.serverUrl)

        val sent = seen.single()
        assertEquals("POST", sent.method)
        assertEquals("/api/v1/enroll", sent.path)
        assertEquals("s3cr3t", sent.headers["x-enroll-key"])
        assertEquals("never a connection that outlives the exchange", "close", sent.headers["connection"]?.lowercase())
        assertTrue(sent.headers.getValue("content-type").startsWith("application/json"))
        val body = JSONObject(sent.body)
        assertEquals(setOf("publicKey", "deviceName", "platform"), body.keys().asSequence().toSet())
        assertEquals(deviceKey, body.getString("publicKey"))
        assertEquals("Pixel 8 \"Стрекоза\"", body.getString("deviceName"))
        assertEquals("android", body.getString("platform"))
    }

    @Test
    fun omitsTheKeyHeaderWhenThereIsNoKey() {
        runBlocking { client.enroll(request()) }
        assertNull(seen.single().headers["x-enroll-key"])
    }

    @Test
    fun truncatesLongDeviceNames() {
        runBlocking { client.enroll(request().copy(deviceName = "x".repeat(200))) }
        assertEquals(64, JSONObject(seen.single().body).getString("deviceName").length)
    }

    @Test
    fun enrollKeyErrorsAreFinal() {
        respond = { Response(401, apiError("enroll_key_required")) }
        failure().let {
            assertEquals(ErrorCode.ENROLL_KEY_REQUIRED, it.code)
            assertFalse(it.retryable)
        }
        respond = { Response(401, apiError("enroll_key_invalid")) }
        failure().let {
            assertEquals(ErrorCode.ENROLL_KEY_INVALID, it.code)
            assertFalse(it.retryable)
        }
        assertEquals("no retries for final errors", 2, hits.get())
    }

    @Test
    fun badRequestIsFinal() {
        respond = { Response(400, apiError("invalid_public_key")) }
        val failure = failure()
        assertEquals(ErrorCode.REJECTED, failure.code)
        assertFalse(failure.retryable)
    }

    @Test
    fun rateLimitCarriesRetryAfterAndIsNotHammered() {
        respond = { Response(429, apiError("rate_limited"), mapOf("Retry-After" to "7")) }
        val failure = failure()
        assertEquals(ErrorCode.RATE_LIMITED, failure.code)
        assertTrue(failure.retryable)
        assertEquals(7_000L, failure.retryAfterMs)
        assertEquals(1, hits.get())
    }

    @Test
    fun rateLimitWithoutHeaderGetsADefaultDelay() {
        respond = { Response(429, apiError("rate_limited")) }
        assertEquals(30_000L, failure().retryAfterMs)
        respond = { Response(429, apiError("rate_limited"), mapOf("Retry-After" to "999999")) }
        assertEquals(600_000L, failure().retryAfterMs)
    }

    @Test
    fun poolExhaustedIsRetriedSlowly() {
        respond = { Response(503, apiError("pool_exhausted")) }
        val failure = failure()
        assertEquals(ErrorCode.POOL_EXHAUSTED, failure.code)
        assertTrue(failure.retryable)
        assertTrue(failure.retryAfterMs > 0)
        assertEquals(1, hits.get())
    }

    @Test
    fun serverErrorsAreRetriedAndThenReported() {
        respond = { Response(500, apiError("internal")) }
        val failure = failure()
        assertEquals(ErrorCode.SERVER_ERROR, failure.code)
        assertTrue(failure.retryable)
        assertEquals(3, hits.get())
    }

    @Test
    fun recoversWhenARetrySucceeds() {
        respond = { hit -> if (hit < 3) Response(502, "bad gateway") else Response(200, Fixtures.response()) }
        assertEquals("10.66.0.7/32", runBlocking { client.enroll(request()) }.address)
        assertEquals(3, hits.get())
    }

    @Test
    fun garbageAndRedirectsAreBadResponses() {
        respond = { Response(200, "<html>Sign in to Wi-Fi</html>") }
        failure().let {
            assertEquals(ErrorCode.BAD_RESPONSE, it.code)
            assertTrue(it.retryable)
        }
        hits.set(0)
        seen.clear()
        respond = { Response(302, "", mapOf("Location" to "http://127.0.0.1:${server.port}/elsewhere")) }
        assertEquals(ErrorCode.BAD_RESPONSE, failure(request(enrollKey = "s3cr3t")).code)
        // The redirect is not followed, so the enroll key never travels to another location.
        assertTrue(seen.all { it.path == "/api/v1/enroll" })
    }

    @Test
    fun maliciousParametersAreRefused() {
        respond = { Response(200, Fixtures.response(server = { put("endpoint", "evil.example:51820\nPostUp = sh") })) }
        assertEquals(ErrorCode.BAD_RESPONSE, failure().code)
    }

    @Test
    fun responseWithoutObfuscationIsNeverAccepted() {
        respond = { Response(200, Fixtures.response(root = { remove("awg") })) }
        assertEquals(ErrorCode.BAD_RESPONSE, failure().code)
        respond = { Response(200, Fixtures.response(awg = { put("h2", "7\nendpoint=203.0.113.9:1") })) }
        assertEquals(ErrorCode.BAD_RESPONSE, failure().code)
    }

    @Test
    fun newerParameterGenerationIsFinalAndAsksForAnUpdate() {
        respond = { Response(200, Fixtures.response(awg = { put("v", 2) })) }
        val failure = failure()
        assertEquals(ErrorCode.UPDATE_REQUIRED, failure.code)
        assertEquals("update_required", failure.code.code)
        assertFalse(failure.retryable)
        assertEquals("not hammered: one request", 1, hits.get())
    }

    @Test
    fun pinnedServerKeyMismatchIsFinal() {
        val pin = org.amnezia.awg.crypto.KeyPair().publicKey.toBase64()
        val failure = failure(request(pin = pin))
        assertEquals(ErrorCode.SERVER_KEY_MISMATCH, failure.code)
        assertFalse(failure.retryable)
        assertEquals(1, hits.get())
        // The matching pin passes.
        runBlocking { client.enroll(request(pin = Fixtures.serverKeys.publicKey.toBase64())) }
    }

    @Test
    fun oversizedResponsesAreCutOff() {
        respond = { Response(200, "{\"pad\":\"" + "x".repeat(200_000) + "\"}") }
        val failure = failure()
        assertEquals(ErrorCode.NETWORK, failure.code)
    }

    @Test
    fun slowServerTimesOut() {
        respond = {
            Thread.sleep(1_500)
            Response(200, Fixtures.response())
        }
        val failure = failure()
        assertEquals(ErrorCode.NETWORK, failure.code)
        assertTrue(failure.retryable)
    }

    @Test
    fun droppedConnectionIsANetworkError() {
        respond = { null }
        val failure = failure()
        assertEquals(ErrorCode.NETWORK, failure.code)
        assertTrue(failure.retryable)
        // At least one request per attempt (the HTTP stack may add its own transparent retry).
        assertTrue(hits.get() >= 3)
    }

    @Test
    fun cancellationAbortsTheRequestPromptly() {
        val patient = EnrollClient(connectTimeoutMs = 2_000, readTimeoutMs = 30_000, attempts = 1)
        respond = {
            Thread.sleep(5_000)
            Response(200, Fixtures.response())
        }
        val elapsed = runBlocking {
            val job = launch { patient.enroll(request()) }
            while (hits.get() == 0) delay(10)
            val started = System.nanoTime()
            job.cancelAndJoin()
            (System.nanoTime() - started) / 1_000_000
        }
        assertTrue("cancel took $elapsed ms", elapsed < 2_000)
    }

    @Test
    fun networkDeniedByAFirewallIsAnOrdinaryNetworkError() {
        // Android answers a name lookup the app is not allowed to make with a SecurityException.
        val connection = object : HttpURLConnection(URL("http://127.0.0.1")) {
            override fun connect() = Unit
            override fun disconnect() = Unit
            override fun usingProxy() = false
        }
        try {
            runBlocking { connection.cancellable { throw SecurityException("Permission denied (missing INTERNET permission?)") } }
            fail("expected an exception")
        } catch (e: IOException) {
            assertTrue(generateSequence<Throwable>(e) { it.cause }.any { it is SecurityException })
        }
    }
}
