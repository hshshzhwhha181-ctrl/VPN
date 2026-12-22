package app.strekoza.vpn.core

import org.amnezia.awg.crypto.KeyPair
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * Checks the client against a real Strekoza server instead of a canned response. Skipped unless
 * STREKOZA_TEST_SERVER_URL is set, e.g. to a local server started with WG_BACKEND=mock:
 *
 *   STREKOZA_TEST_SERVER_URL=http://127.0.0.1:18290 STREKOZA_TEST_ENROLL_KEY=secret ./gradlew test
 *
 * STREKOZA_TEST_ENROLL_KEY must be given exactly when the server has ENROLL_KEY set. The suite
 * runs once per build type and makes about fifteen enroll calls in total, so the server needs
 * RATE_LIMIT_PER_MIN above its default of 10. The server must speak AmneziaWG (an `awg` object
 * in the enroll response, `protocol` and `awg` in /api/v1/info).
 */
class LiveServerContractTest {
    private val serverUrl = System.getenv("STREKOZA_TEST_SERVER_URL").orEmpty()
    private val enrollKey = System.getenv("STREKOZA_TEST_ENROLL_KEY")?.takeIf { it.isNotEmpty() }
    private val client = EnrollClient(attempts = 1)
    private val device = KeyPair()

    private fun request(key: String? = enrollKey, pin: String? = null): EnrollClient.Request {
        assumeTrue("STREKOZA_TEST_SERVER_URL is not set", serverUrl.isNotEmpty())
        val server = checkNotNull(Invite.parse(serverUrl)) { "STREKOZA_TEST_SERVER_URL is not a server address" }
        return EnrollClient.Request(server.copy(enrollKey = key), device.publicKey.toBase64(), "Contract test", setOfNotNull(pin))
    }

    private fun failureCode(request: EnrollClient.Request): ErrorCode = try {
        runBlocking { client.enroll(request) }
        fail("enroll succeeded")
        throw AssertionError()
    } catch (e: VpnFailure) {
        e.code
    }

    @Test
    fun enrollmentIsAcceptedIdempotentAndBuildsATunnel() {
        val first = runBlocking { client.enroll(request()) }
        val second = runBlocking { client.enroll(request()) }
        assertEquals("the same key gets the same parameters back", first, second)

        val config = TunnelConfig.build(device, first)
        assertEquals(1, config.peers.size)
        assertFalse(config.peers.single().allowedIps.isEmpty())
        assertEquals(first, EnrollResponse.restore(first.serialize(), first.serverUrl, emptySet(), device.publicKey.toBase64()))
        // The obfuscation parameters reach the engine's configuration text.
        assertTrue(config.`interface`.toAwgUserspaceString().contains("h1=${first.awg.h1}\n"))
    }

    @Test
    fun infoDescribesAnAmneziaWgServerOfAKnownGeneration() {
        val url = request().server.url
        val description = runBlocking { InfoClient().probe(url) }
        // Whatever the fleet list holds, every entry came through the origin grammar.
        assertTrue(description.servers.all { Invite.parseOrigin(it) == it })
    }

    @Test
    fun serverKeyPinIsEnforcedAgainstTheRealKey() {
        val enrollment = runBlocking { client.enroll(request()) }
        assertEquals(enrollment, runBlocking { client.enroll(request(pin = enrollment.serverPublicKey)) })
        assertEquals(ErrorCode.SERVER_KEY_MISMATCH, failureCode(request(pin = KeyPair().publicKey.toBase64())))
    }

    @Test
    fun enrollKeyErrorsUseTheContractCodes() {
        request() // Skips the test when no server is configured.
        assumeTrue("the server does not require an enroll key", enrollKey != null)
        assertEquals(ErrorCode.ENROLL_KEY_REQUIRED, failureCode(request(key = null)))
        assertEquals(ErrorCode.ENROLL_KEY_INVALID, failureCode(request(key = enrollKey + "x")))
    }
}
