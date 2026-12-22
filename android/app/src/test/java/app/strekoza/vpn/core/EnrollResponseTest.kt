package app.strekoza.vpn.core

import com.wireguard.crypto.KeyPair
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class EnrollResponseTest {
    private val ownKey = Fixtures.deviceKeys.publicKey.toBase64()

    private fun parse(body: String, pin: String? = null) = EnrollResponse.parse(body, Fixtures.SERVER_URL, pin, ownKey)

    private fun assertMalformed(body: String) {
        try {
            parse(body)
            fail("accepted: $body")
        } catch (e: InvalidEnrollmentException) {
            assertFalse(body, e.keyMismatch)
        }
    }

    @Test
    fun acceptsTheContractExample() {
        val e = parse(Fixtures.response())
        assertEquals(Fixtures.SERVER_URL, e.serverUrl)
        assertEquals("10.66.0.7/32", e.address)
        assertEquals("10.66.0.7", e.assignedIp)
        assertEquals("fd66:6666:6666::7/128", e.address6)
        assertEquals(listOf("1.1.1.1", "1.0.0.1"), e.dns)
        assertEquals(1280, e.mtu)
        assertEquals(Fixtures.serverKeys.publicKey.toBase64(), e.serverPublicKey)
        assertEquals("vpn.example.com:51820", e.endpoint)
        assertEquals(listOf("0.0.0.0/0", "::/0"), e.allowedIps)
        assertEquals(25, e.persistentKeepalive)
        assertEquals("Стрекоза", e.serverName)
        assertEquals("Амстердам", e.serverLocation)
        assertEquals(Fixtures.presharedKey, e.presharedKey)
    }

    @Test
    fun optionalFieldsMayBeNullOrAbsent() {
        val e = parse(
            Fixtures.response(
                peer = { put("address6", JSONObject.NULL) },
                server = { remove("name"); put("location", JSONObject.NULL) },
                root = { put("presharedKey", JSONObject.NULL) },
            )
        )
        assertNull(e.address6)
        assertNull(e.serverName)
        assertNull(e.serverLocation)
        assertNull(e.presharedKey)
        assertNull(parse(Fixtures.response(root = { remove("presharedKey") })).presharedKey)
    }

    @Test
    fun ipEndpointsAreAccepted() {
        assertEquals("203.0.113.5:51820", parse(Fixtures.response(server = { put("endpoint", "203.0.113.5:51820") })).endpoint)
        assertEquals("[2001:db8::1]:51820", parse(Fixtures.response(server = { put("endpoint", "[2001:db8::1]:51820") })).endpoint)
    }

    @Test
    fun rejectsNonJsonAndWrongShapes() {
        for (body in listOf("", "null", "[]", "42", "\"text\"", "<html>captive portal</html>", "{}", "{\"peer\":{}}", "{\"peer\":[],\"server\":{}}")) {
            assertMalformed(body)
        }
        assertMalformed(Fixtures.response(root = { put("peer", "10.66.0.7/32") }))
        assertMalformed(Fixtures.response(root = { remove("server") }))
    }

    @Test
    fun rejectsBadAddresses() {
        for (address in listOf("10.66.0.7", "10.66.0.7/24", "10.66.0.7/0", "10.66.0.999/32", "fd66::7/128", "", "10.66.0.7/32, 0.0.0.0/0", "10.66.0.7/32\nDNS = 6.6.6.6")) {
            assertMalformed(Fixtures.response(peer = { put("address", address) }))
        }
        assertMalformed(Fixtures.response(peer = { put("address", 5) }))
        assertMalformed(Fixtures.response(peer = { remove("address") }))
        for (address6 in listOf("fd66::7", "fd66::7/64", "10.66.0.7/32", "fd66::7/128 ", "")) {
            assertMalformed(Fixtures.response(peer = { put("address6", address6) }))
        }
    }

    @Test
    fun rejectsBadDns() {
        val bad = listOf(
            JSONArray(),
            JSONArray(listOf("dns.example.com")),
            JSONArray(listOf("1.1.1.1", "evil.example")),
            JSONArray(listOf("1.1.1.1, 6.6.6.6")),
            JSONArray(listOf("1.1.1.1", 8)),
            JSONArray(List(5) { "1.1.1.$it" }),
        )
        for (dns in bad) assertMalformed(Fixtures.response(peer = { put("dns", dns) }))
        assertMalformed(Fixtures.response(peer = { put("dns", "1.1.1.1") }))
        assertEquals(listOf("2606:4700:4700::1111"), parse(Fixtures.response(peer = { put("dns", JSONArray(listOf("2606:4700:4700::1111"))) })).dns)
    }

    @Test
    fun rejectsBadMtu() {
        for (mtu in listOf<Any>(0, -1, 576, 1279, 1501, 65535, 1280.5, "1280", true, Long.MAX_VALUE)) {
            assertMalformed(Fixtures.response(peer = { put("mtu", mtu) }))
        }
        assertEquals(1420, parse(Fixtures.response(peer = { put("mtu", 1420) })).mtu)
    }

    @Test
    fun rejectsBadServerKeys() {
        val zeroKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        for (key in listOf("", "short", zeroKey, "!".repeat(44), Fixtures.serverKeys.publicKey.toBase64() + "A", Fixtures.serverKeys.publicKey.toHex())) {
            assertMalformed(Fixtures.response(server = { put("publicKey", key) }))
        }
        // A "server" that presents this device's own public key.
        assertMalformed(Fixtures.response(server = { put("publicKey", ownKey) }))
    }

    @Test
    fun pinnedServerKeyMustMatch() {
        val pin = Fixtures.serverKeys.publicKey.toBase64()
        assertEquals(pin, parse(Fixtures.response(), pin).serverPublicKey)

        val impostor = Fixtures.response(server = { put("publicKey", KeyPair().publicKey.toBase64()) })
        try {
            parse(impostor, pin)
            fail("accepted a response signed for another server key")
        } catch (e: InvalidEnrollmentException) {
            assertTrue(e.keyMismatch)
        }
        // Without a pin the same response is acceptable.
        parse(impostor)
    }

    @Test
    fun rejectsBadEndpoints() {
        for (endpoint in listOf("", "vpn.example.com", "vpn.example.com:0", "vpn.example.com:70000", "vpn.example.com:51820/path", "http://vpn.example.com:51820", "vpn.example.com:51820\nAllowedIPs = 0.0.0.0/0", "a b:51820", "2001:db8::1:51820", "vpn.example.com:51820, evil.example:1")) {
            assertMalformed(Fixtures.response(server = { put("endpoint", endpoint) }))
        }
    }

    @Test
    fun rejectsBadAllowedIps() {
        val bad = listOf(
            JSONArray(),
            JSONArray(listOf("0.0.0.0")),
            JSONArray(listOf("0.0.0.0/33")),
            JSONArray(listOf("0.0.0.0/0", "everything")),
            JSONArray(listOf("0.0.0.0/0, ::/0")),
            JSONArray(listOf(0)),
            JSONArray(List(65) { "10.0.$it.0/24" }),
        )
        for (allowed in bad) assertMalformed(Fixtures.response(server = { put("allowedIPs", allowed) }))
    }

    @Test
    fun rejectsBadKeepaliveAndPresharedKey() {
        for (keepalive in listOf<Any>(-1, 601, "25", 25.5)) {
            assertMalformed(Fixtures.response(server = { put("persistentKeepalive", keepalive) }))
        }
        assertEquals(0, parse(Fixtures.response(server = { put("persistentKeepalive", 0) })).persistentKeepalive)
        for (psk in listOf<Any>("", "not-a-key", 7, true)) {
            assertMalformed(Fixtures.response(root = { put("presharedKey", psk) }))
        }
    }

    @Test
    fun labelsAreSanitised() {
        val e = parse(
            Fixtures.response(server = {
                put("name", "  Line1\nLine2\u0000\u001b[31m  ")
                put("location", "x".repeat(500))
            })
        )
        assertEquals("Line1Line2[31m", e.serverName)
        assertEquals(64, e.serverLocation?.length)
        assertNull(parse(Fixtures.response(server = { put("name", " \n ") })).serverName)
        assertMalformed(Fixtures.response(server = { put("name", 5) }))
    }

    @Test
    fun storedEnrollmentRoundTrips() {
        val original = parse(Fixtures.response())
        assertEquals(original, EnrollResponse.restore(original.serialize(), Fixtures.SERVER_URL, null, ownKey))

        val minimal = parse(Fixtures.response(peer = { put("address6", JSONObject.NULL) }, server = { remove("name") }, root = { remove("presharedKey") }))
        assertEquals(minimal, EnrollResponse.restore(minimal.serialize(), Fixtures.SERVER_URL, null, ownKey))
    }

    @Test
    fun storedEnrollmentIsDroppedWhenItNoLongerApplies() {
        val stored = parse(Fixtures.response()).serialize()
        // Another server is configured now.
        assertNull(EnrollResponse.restore(stored, "https://other.example.com", null, ownKey))
        // The build pins a different server key.
        assertNull(EnrollResponse.restore(stored, Fixtures.SERVER_URL, KeyPair().publicKey.toBase64(), ownKey))
        // Corrupted or tampered storage.
        assertNull(EnrollResponse.restore("garbage", Fixtures.SERVER_URL, null, ownKey))
        val tampered = JSONObject(stored).apply { getJSONObject("peer").put("mtu", 9000) }.toString()
        assertNull(EnrollResponse.restore(tampered, Fixtures.SERVER_URL, null, ownKey))
    }
}
