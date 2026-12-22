package app.strekoza.vpn.core

import org.amnezia.awg.crypto.KeyPair
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.ConnectException

class DiagnosticsTest {
    private val redactor = Redactor(keepHosts = setOf("203.0.113.10", "vpn.example.com", "2001:db8::10"), secrets = listOf("s3cret-invite", ""))

    @Test
    fun keysOfEveryKindAreRemoved() {
        val keys = KeyPair()
        val hex = keys.privateKey.toHex()
        val base64 = keys.publicKey.toBase64()
        val text = redactor.redact("private_key=$hex preshared_key=${hex.uppercase()} peer $base64, \"$base64\" X-Enroll-Key: s3cret-invite")
        assertEquals("private_key=<ключ> preshared_key=<ключ> peer <ключ>, \"<ключ>\" X-Enroll-Key: <ключ>", text)
    }

    @Test
    fun manyRandomKeysNeverSurvive() {
        repeat(500) {
            val key = KeyPair().privateKey
            for (form in listOf(key.toBase64(), key.toBase64().trimEnd('='), key.toBase64().replace('+', '-').replace('/', '_'), key.toHex())) {
                val text = redactor.redact("key=$form;")
                assertFalse(text, form.take(12) in text)
            }
        }
    }

    @Test
    fun engineLogLinesLoseThePeerButKeepTheirMeaning() {
        assertEquals(
            "D/AmneziaWG/strekoza( 4211): peer - Received handshake response",
            redactor.redact("D/AmneziaWG/strekoza( 4211): peer(AbCd…wxyZ) - Received handshake response"),
        )
        assertEquals(
            "UAPI: Updating endpoint 203.0.113.10:51820",
            redactor.redact("UAPI: Updating endpoint 203.0.113.10:51820"),
        )
    }

    @Test
    fun onlyTheServersKeepTheirAddresses() {
        assertEquals(
            "failed to connect to /203.0.113.10 (port 8080) from /<ip> (port 40312) after 4000ms",
            redactor.redact("failed to connect to /203.0.113.10 (port 8080) from /192.168.1.23 (port 40312) after 4000ms"),
        )
        assertEquals("from <ip>:5353, <ip>.", redactor.redact("from 198.51.100.7:5353, 198.51.100.8."))
        assertEquals("[2001:db8::10]:51820 from [<ip>]:9", redactor.redact("[2001:db8::10]:51820 from [2a00:1370:81a2::5]:9"))
        assertEquals("/<ip>%wlan0 ::ffff:<ip> <ip>", redactor.redact("/fe80::1c2:3ff:fe04:506%wlan0 ::ffff:198.51.100.7 2a00:1:2:3:4:5:6:7"))
        assertEquals("a server's address is not a pattern: <ip>", redactor.redact("a server's address is not a pattern: 203.0.113.101"))
    }

    @Test
    fun timesVersionsAndUrlsStayReadable() {
        for (text in listOf(
            "12-22 18:51:20.123 State: connected https://vpn.example.com",
            "12-22 18:51:20 State: error (network, retrying) http://203.0.113.10:8080",
            "at app.strekoza.vpn.core.VpnEngine.runTunnel(VpnEngine.kt:981)",
            "WebView 124.0.6367.219, java.net.ConnectException: ECONNREFUSED",
            "Routine: handshake worker 3 - started",
        )) assertEquals(text, redactor.redact(text))
    }

    @Test
    fun eventLogKeepsTheLatestLinesWithTheirCauses() {
        val log = EventLog(capacity = 3)
        for (i in 1..5) log.add(1_800_000_000_000L, "event $i")
        assertEquals(listOf("event 3", "event 4", "event 5"), log.lines().map { it.substringAfter(' ').substringAfter(' ') })

        log.add(1_800_000_000_000L, "Server failed: network", IOException("broken", ConnectException("ECONNREFUSED")))
        assertTrue(log.lines().last(), log.lines().last().endsWith("Server failed: network | IOException: broken | ConnectException: ECONNREFUSED"))
        log.add(0, "x".repeat(10_000))
        assertTrue(log.lines().last().length <= 400)
    }
}
