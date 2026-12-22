package app.strekoza.vpn.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The `awg` object decides what the tunnel library writes into the engine's line-based
 * configuration, so every rule of the validation table is pinned down here, and with it every
 * way a hostile server could try to smuggle extra configuration lines through.
 */
class AwgParamsTest {
    private fun parse(mtu: Int = 1280, change: JSONObject.() -> Unit = {}): AwgParams =
        AwgParams.parse(Fixtures.awg().apply(change), mtu)

    private fun assertRejected(what: String, mtu: Int = 1280, change: JSONObject.() -> Unit) {
        try {
            parse(mtu, change)
            fail("accepted: $what")
        } catch (e: InvalidEnrollmentException) {
            assertEquals(what, InvalidEnrollmentException.Reason.MALFORMED, e.reason)
        }
    }

    @Test
    fun acceptsTheSpecExample() {
        val awg = parse()
        assertEquals(4, awg.jc)
        assertEquals(24, awg.jmin)
        assertEquals(87, awg.jmax)
        assertEquals(listOf(123, 22, 40, 12), listOf(awg.s1, awg.s2, awg.s3, awg.s4))
        assertEquals("722277631-946167158", awg.h1)
        assertEquals("1678580771-1828181429", awg.h2)
        assertEquals("1459572522-1563351361", awg.h3)
        assertEquals("119074661-286572083", awg.h4)
        assertEquals(List<String?>(5) { null }, awg.special)
        assertEquals(Fixtures.awg().toString(), awg.toJson().toString())
    }

    @Test
    fun everyRequiredFieldIsRequired() {
        for (key in listOf("v", "jc", "jmin", "jmax", "s1", "s2", "s3", "s4", "h1", "h2", "h3", "h4")) {
            assertRejected("without $key") { remove(key) }
            assertRejected("$key = null") { put(key, JSONObject.NULL) }
        }
    }

    @Test
    fun unknownKeysAreRefused() {
        // A newer server must announce a new generation, not slip extra keys into this one.
        for (key in listOf("i6", "i0", "H1", "header_protection_key", "random_trailers", "private_key", "")) {
            assertRejected("extra key '$key'") { put(key, "1") }
        }
    }

    @Test
    fun generationMustBeExactlyOne() {
        for (generation in listOf<Any>(0, 2, -1, 100)) {
            try {
                parse { put("v", generation) }
                fail("accepted generation $generation")
            } catch (e: InvalidEnrollmentException) {
                assertEquals(InvalidEnrollmentException.Reason.UPDATE_REQUIRED, e.reason)
            }
        }
        for (generation in listOf<Any>("1", 1.0, 1.5, true)) assertRejected("v = $generation") { put("v", generation) }
    }

    @Test
    fun integersMustBeJsonIntegers() {
        for (key in listOf("jc", "jmin", "jmax", "s1", "s2", "s3", "s4")) {
            for (value in listOf<Any>("5", 5.5, true, JSONObject(), Long.MAX_VALUE, -1)) {
                assertRejected("$key = $value (${value.javaClass.simpleName})") { put(key, value) }
            }
        }
        // As they arrive on the wire: floats and exponents are not integers, even when whole.
        for (literal in listOf("4.0", "4e0", "\"4\"", "4.5", "0x4", "[4]")) {
            val text = Fixtures.awg().toString().replace("\"jc\":4", "\"jc\":$literal")
            try {
                AwgParams.parse(JSONObject(text), 1280)
                fail("accepted jc: $literal")
            } catch (e: InvalidEnrollmentException) {
                assertEquals(InvalidEnrollmentException.Reason.MALFORMED, e.reason)
            } catch (e: org.json.JSONException) {
                // Not even JSON (0x4): rejected one layer earlier.
            }
        }
    }

    @Test
    fun junkPacketRanges() {
        assertEquals(1, parse { put("jc", 1) }.jc)
        assertEquals(16, parse { put("jc", 16) }.jc)
        assertRejected("jc 0") { put("jc", 0) }
        assertRejected("jc 17") { put("jc", 17) }

        val widest = parse { put("jmin", 1); put("jmax", 1280) }
        assertEquals(1, widest.jmin)
        assertEquals(1280, widest.jmax)
        assertRejected("jmin 0") { put("jmin", 0) }
        assertRejected("jmax 1281") { put("jmax", 1281) }
        assertRejected("jmin = jmax") { put("jmin", 87) }
        assertRejected("jmin > jmax") { put("jmin", 88) }
    }

    @Test
    fun paddingRanges() {
        val zero = parse { put("s1", 0); put("s2", 1); put("s3", 0); put("s4", 0) }
        assertEquals(listOf(0, 1, 0, 0), listOf(zero.s1, zero.s2, zero.s3, zero.s4))
        val max = parse(mtu = 1280) { put("s1", 150); put("s2", 149); put("s3", 64); put("s4", 32) }
        assertEquals(listOf(150, 149, 64, 32), listOf(max.s1, max.s2, max.s3, max.s4))
        assertRejected("s1 151") { put("s1", 151) }
        assertRejected("s2 151") { put("s2", 151) }
        assertRejected("s3 65") { put("s3", 65) }
        assertRejected("s4 33") { put("s4", 33) }
        for (key in listOf("s1", "s2", "s3", "s4")) assertRejected("$key negative") { put(key, -1) }
    }

    @Test
    fun handshakeMessageSizesMustDiffer() {
        // 148 + S1, 92 + S2 and 64 + S3 are how the receiver tells the messages apart.
        assertRejected("init = response") { put("s1", 0); put("s2", 56) }
        assertRejected("init = response (legacy rule S1 + 56 != S2)") { put("s1", 10); put("s2", 66) }
        assertRejected("response = cookie") { put("s2", 2); put("s3", 30) }
        assertRejected("init = cookie") { put("s1", 0); put("s3", 84).also { put("s3", 64); put("s1", -20) } }
        assertEquals(57, parse { put("s1", 0); put("s2", 57) }.s2)
    }

    @Test
    fun transportPaddingMustFitTheMtu() {
        // MTU + S4 + 80 bytes of headers has to fit a 1500-byte path.
        assertEquals(12, parse(mtu = 1408).s4)
        assertRejected("mtu 1409 with s4 12", mtu = 1409) {}
        assertEquals(32, parse(mtu = 1388) { put("s4", 32) }.s4)
        assertRejected("mtu 1389 with s4 32", mtu = 1389) { put("s4", 32) }
        assertEquals(0, parse(mtu = 1420) { put("s4", 0) }.s4)
    }

    @Test
    fun headersAreSingleValuesOrRanges() {
        val awg = parse { put("h1", "0"); put("h2", "1"); put("h3", "4294967295"); put("h4", "2-4294967294") }
        assertEquals(listOf("0", "1", "4294967295", "2-4294967294"), listOf(awg.h1, awg.h2, awg.h3, awg.h4))
        assertEquals("7-7", parse { put("h1", "7-7") }.h1)

        val bad = listOf(
            "", " ", "-", "5-", "-5", "1-2-3", "01", "007", "5-06", "4294967296", "1-4294967296", "99999999999",
            "10-5", "0x10", "1e3", "1.5", "+5", "5 ", " 5", "5 - 6", "5–6", "abc", "１２３", "٣",
        )
        for (value in bad) assertRejected("h1 = '$value'") { put("h1", value) }
        for (value in listOf<Any>(5, 5L, true, JSONObject())) assertRejected("h1 = $value (not a string)") { put("h1", value) }
    }

    @Test
    fun headerRangesMustNotOverlap() {
        assertRejected("equal single values") { put("h1", "5"); put("h2", "5") }
        assertRejected("value inside a range") { put("h1", "100-200"); put("h3", "150") }
        assertRejected("ranges sharing an end") { put("h2", "100-200"); put("h4", "200-300") }
        assertRejected("range containing a range") { put("h3", "1-4000000000"); put("h1", "10-20") }
        // Adjacent is fine.
        val awg = parse { put("h1", "1-10"); put("h2", "11-20"); put("h3", "21"); put("h4", "22-30") }
        assertEquals("11-20", awg.h2)
    }

    @Test
    fun specialPacketsUseTheCommonTagGrammar() {
        val all = "<b 0x0102ff><t><r 16><rc 8><rd 4>"
        val awg = parse { put("i1", all); put("i3", "<t>"); put("i5", "<b 0x00>") }
        assertEquals(listOf(all, null, "<t>", null, "<b 0x00>"), awg.special)
        assertEquals(all, awg.toJson().getString("i1"))
        assertFalse(awg.toJson().has("i2"))

        val bad = listOf(
            "", " ", "<b 0x0>", "<b 0x012>", "<b 0102>", "<b 0xZZ>", "<b 0xAB>", "<b  0x01>", "<b 0x01 >", "<c>", "<d>", "<ds>", "<dz 4>",
            "<r 0>", "<r 01>", "<r 1000>", "<r -1>", "<r>", "<rc>", "<t 4>", "<t><t", "x<t>", "<t>x", "<t> <t>", "<T>", "<r 1.5>", "<r １>",
        )
        for (value in bad) assertRejected("i1 = '$value'") { put("i1", value) }
        for (value in listOf<Any>(5, true, JSONObject.NULL)) assertRejected("i2 = $value (not a string)") { put("i2", value) }
    }

    @Test
    fun specialPacketsAreBounded() {
        // 600 characters at most.
        val long = "<b 0x" + "ab".repeat(256) + ">"
        assertEquals(518, long.length)
        assertEquals(long, parse { put("i1", long) }.special[0])
        assertRejected("601 characters") { put("i1", "<t>".repeat(200) + "x") }
        assertRejected("over 600 characters of valid tags") { put("i1", long + "<r 999>".repeat(12)) }
        assertRejected("257 hex bytes in one tag") { put("i1", "<b 0x" + "ab".repeat(257) + ">") }

        // The datagram the tags describe may not exceed 1200 bytes.
        assertEquals("<r 999><r 201>", parse { put("i2", "<r 999><r 201>") }.special[1])
        assertRejected("1201 bytes") { put("i2", "<r 999><r 202>") }
        assertRejected("1201 bytes with a timestamp") { put("i2", "<r 999><rc 198><t>") }
        assertEquals("<r 999><rd 197><t>", parse { put("i2", "<r 999><rd 197><t>") }.special[1])
    }

    /**
     * The tunnel library concatenates H1..H4 and I1..I5 into "key=value\n" lines without looking
     * at them. A value that could end a line, start a comment or carry another assignment would
     * rewrite the tunnel configuration (private key, peer, endpoint), so none may get through.
     */
    @Test
    fun configurationInjectionIsRejectedInEveryStringField() {
        val payloads = listOf(
            "5\nprivate_key=0000000000000000000000000000000000000000000000000000000000000000",
            "5\npublic_key=aa\nendpoint=203.0.113.9:51820\nallowed_ip=0.0.0.0/0",
            "5\r\nlisten_port=1",
            "5\rjc=0",
            "5\u2028h2=6",
            "5\u0085h2=6",
            "5\u0000",
            "5\u000bh2=6",
            "5\ttrailing",
            "5 # comment",
            "5#",
            "#5",
            "5=6",
            "h2=5",
            "5;6",
            "5,6",
            "5\\n6",
            "５",
            "5\u200b",
            "5é",
            "٥",
            "5\n",
            "\n5",
            " 5",
            "5 ",
        )
        for (key in listOf("h1", "h2", "h3", "h4")) {
            for (payload in payloads) assertRejected("$key = ${JSONObject.quote(payload)}") { put(key, payload) }
        }
        for (key in listOf("i1", "i2", "i3", "i4", "i5")) {
            for (payload in payloads) {
                assertRejected("$key = ${JSONObject.quote(payload)}") { put(key, payload) }
                // The same payloads hidden behind, inside and in front of well-formed tags.
                assertRejected("$key = <t> + payload") { put(key, "<t>$payload") }
                assertRejected("$key = payload + <t>") { put(key, "$payload<t>") }
                assertRejected("$key = payload inside a tag") { put(key, "<b 0x01$payload>") }
                assertRejected("$key = payload as a count") { put(key, "<r $payload>") }
            }
            assertRejected("$key with a line break between tags") { put(key, "<t>\n<t>") }
            assertRejected("$key ending in a line break") { put(key, "<t>\n") }
        }
    }

    @Test
    fun whatIsAcceptedContainsOnlyHarmlessCharacters() {
        val awg = parse { put("i1", "<b 0x0102ff><t><r 16><rc 8><rd 4>"); put("h1", "1-2") }
        val strings = listOf(awg.h1, awg.h2, awg.h3, awg.h4) + awg.special.filterNotNull()
        for (text in strings) {
            assertTrue(text, text.all { it in "0123456789-<> abcdefrtx" })
            assertFalse(text, text.any { it == '\n' || it == '\r' || it == '=' || it == '#' || it.code > 0x7e })
        }
    }
}
