package app.strekoza.vpn.core

import org.amnezia.awg.crypto.KeyPair
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Test

class EnrollResponseTest {
    private val ownKey = Fixtures.deviceKeys.publicKey.toBase64()

    private fun parse(body: String, vararg pins: String) = EnrollResponse.parse(body, Fixtures.SERVER_URL, pins.toSet(), ownKey)

    private fun restore(stored: String, url: String = Fixtures.SERVER_URL, vararg pins: String) =
        EnrollResponse.restore(stored, url, pins.toSet(), ownKey)

    private fun assertMalformed(body: String) {
        try {
            parse(body)
            fail("accepted: $body")
        } catch (e: InvalidEnrollmentException) {
            assertEquals(body, InvalidEnrollmentException.Reason.MALFORMED, e.reason)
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
        // S4 is added to every packet, so the largest MTU depends on it: MTU + S4 <= 1420.
        assertEquals(1408, parse(Fixtures.response(peer = { put("mtu", 1408) })).mtu)
        assertMalformed(Fixtures.response(peer = { put("mtu", 1409) }))
        assertEquals(1420, parse(Fixtures.response(peer = { put("mtu", 1420) }, awg = { put("s4", 0) })).mtu)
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
            assertEquals(InvalidEnrollmentException.Reason.KEY_MISMATCH, e.reason)
        }
        // Without a pin the same response is acceptable.
        parse(impostor)
    }

    @Test
    fun anyKeyOfThePinSetIsAccepted() {
        val first = Fixtures.serverKeys.publicKey.toBase64()
        val second = KeyPair().publicKey.toBase64()
        assertEquals(first, parse(Fixtures.response(), second, first).serverPublicKey)
        assertEquals(second, parse(Fixtures.response(server = { put("publicKey", second) }), second, first).serverPublicKey)
        try {
            parse(Fixtures.response(server = { put("publicKey", KeyPair().publicKey.toBase64()) }), second, first)
            fail("accepted a server key outside the pin set")
        } catch (e: InvalidEnrollmentException) {
            assertEquals(InvalidEnrollmentException.Reason.KEY_MISMATCH, e.reason)
        }
    }

    @Test
    fun obfuscationParametersAreMandatory() {
        // A response without them would mean a tunnel any DPI box recognises: never connect like that.
        assertMalformed(Fixtures.response(root = { remove("awg") }))
        assertMalformed(Fixtures.response(root = { put("awg", JSONObject.NULL) }))
        assertMalformed(Fixtures.response(root = { put("awg", "v1") }))
        assertMalformed(Fixtures.response(root = { put("awg", JSONObject()) }))
        assertMalformed(Fixtures.response(awg = { remove("h3") }))

        val awg = parse(Fixtures.response()).awg
        assertEquals(listOf(4, 24, 87), listOf(awg.jc, awg.jmin, awg.jmax))
        assertEquals(listOf(123, 22, 40, 12), listOf(awg.s1, awg.s2, awg.s3, awg.s4))
        assertEquals("722277631-946167158", awg.h1)
        assertEquals("119074661-286572083", awg.h4)
        assertEquals(List<String?>(5) { null }, awg.special)
    }

    @Test
    fun unknownParameterGenerationAsksForAnUpdate() {
        for (generation in listOf<Any>(2, 0, 7, Long.MAX_VALUE)) {
            try {
                parse(Fixtures.response(awg = { put("v", generation) }))
                fail("accepted generation $generation")
            } catch (e: InvalidEnrollmentException) {
                assertEquals("v=$generation", InvalidEnrollmentException.Reason.UPDATE_REQUIRED, e.reason)
            }
        }
        // A future generation wins over everything else that may have changed with it.
        try {
            parse(Fixtures.response(awg = { put("v", 2); put("hpk", "x"); remove("h1") }, peer = { remove("mtu") }))
            fail("accepted a future response")
        } catch (e: InvalidEnrollmentException) {
            assertEquals(InvalidEnrollmentException.Reason.UPDATE_REQUIRED, e.reason)
        }
        // A generation that is not a number at all is just a malformed response.
        for (generation in listOf<Any>("1", 1.5, true, JSONObject.NULL)) {
            assertMalformed(Fixtures.response(awg = { put("v", generation) }))
        }
        assertMalformed(Fixtures.response(awg = { remove("v") }))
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
        assertEquals(original, restore(original.serialize()))
        assertEquals(Fixtures.awg().toString(), JSONObject(original.serialize()).getJSONObject("awg").toString())

        val minimal = parse(Fixtures.response(peer = { put("address6", JSONObject.NULL) }, server = { remove("name") }, root = { remove("presharedKey") }))
        assertEquals(minimal, restore(minimal.serialize()))

        val special = parse(Fixtures.response(awg = { put("i1", "<b 0x0102><t>"); put("i4", "<r 16>") }))
        assertEquals(listOf("<b 0x0102><t>", null, null, "<r 16>", null), special.awg.special)
        assertEquals(special, restore(special.serialize()))
    }

    @Test
    fun storedEnrollmentIsDroppedWhenItNoLongerApplies() {
        val stored = parse(Fixtures.response()).serialize()
        // Another server is configured now.
        assertNull(restore(stored, "https://other.example.com"))
        // The build pins a different server key.
        assertNull(restore(stored, Fixtures.SERVER_URL, KeyPair().publicKey.toBase64()))
        // Corrupted or tampered storage.
        assertNull(restore("garbage"))
        val tampered = JSONObject(stored).apply { getJSONObject("peer").put("mtu", 9000) }.toString()
        assertNull(restore(tampered))
        val injected = JSONObject(stored).apply { getJSONObject("awg").put("h1", "5\nprivate_key=00") }.toString()
        assertNull(restore(injected))
        // Stored before the switch to AmneziaWG: unusable, the device enrolls again.
        val legacy = JSONObject(stored).apply { remove("awg") }.toString()
        assertNull(restore(legacy))
    }

    @Test
    fun pokeAddressIsADnsServerBehindTheTunnel() {
        assertEquals("1.1.1.1", Fixtures.enrollment().pokeAddress)
        fun allowed(vararg ranges: String) =
            Fixtures.enrollment(Fixtures.response(server = { put("allowedIPs", JSONArray(ranges.toList())) })).pokeAddress
        assertEquals("the first one that is reached through it", "1.0.0.1", allowed("10.66.0.0/24", "1.0.0.0/24"))
        assertNull("nowhere to poke", allowed("10.66.0.0/24"))
    }
}
