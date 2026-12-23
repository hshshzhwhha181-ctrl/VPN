package app.strekoza.vpn.core

import org.amnezia.awg.backend.Tunnel
import org.amnezia.awg.config.Config
import org.amnezia.awg.config.InetNetwork
import org.amnezia.awg.crypto.KeyPair
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TunnelConfigTest {
    private val identity = KeyPair()

    @Test
    fun buildsFullTunnelConfig() {
        val config = TunnelConfig.build(identity, Fixtures.enrollment())

        val iface = config.`interface`
        assertEquals(identity.publicKey, iface.keyPair.publicKey)
        assertEquals(setOf(network("10.66.0.7/32"), network("fd66:6666:6666::7/128")), iface.addresses)
        assertEquals(listOf("1.1.1.1", "1.0.0.1"), iface.dnsServers.map { it.hostAddress })
        assertEquals(1280, iface.mtu.get())
        assertTrue(iface.excludedApplications.isEmpty())
        assertTrue(iface.includedApplications.isEmpty())

        assertEquals(1, config.peers.size)
        val peer = config.peers.single()
        assertEquals(Fixtures.serverKeys.publicKey, peer.publicKey)
        assertEquals("vpn.example.com", peer.endpoint.get().host)
        assertEquals(51820, peer.endpoint.get().port)
        assertEquals(setOf(network("0.0.0.0/0"), network("::/0")), peer.allowedIps)
        assertEquals("25", peer.persistentKeepalive.get())
        assertEquals(Fixtures.presharedKey, peer.preSharedKey.get().toBase64())
    }

    @Test
    fun optionalPartsAreOmitted() {
        val body = Fixtures.response(
            peer = { put("address6", JSONObject.NULL) },
            server = { put("persistentKeepalive", 0); put("endpoint", "[2001:db8::1]:51820") },
            root = { put("presharedKey", JSONObject.NULL) },
        )
        val config = TunnelConfig.build(identity, Fixtures.enrollment(body))
        assertEquals(setOf(network("10.66.0.7/32")), config.`interface`.addresses)
        val peer = config.peers.single()
        assertFalse(peer.persistentKeepalive.isPresent)
        assertFalse(peer.preSharedKey.isPresent)
        assertEquals(51820, peer.endpoint.get().port)
    }

    @Test
    fun adBlockingReplacesEveryNameServer() {
        val body = Fixtures.response(peer = { put("dns", JSONArray(listOf("10.66.0.1", "2606:4700:4700::1111"))) })
        val plain = TunnelConfig.build(identity, Fixtures.enrollment(body))
        assertEquals(2, plain.`interface`.dnsServers.size)

        val filtered = TunnelConfig.build(identity, Fixtures.enrollment(body), TunnelOptions(adblock = true))
        // An IPv6 name server left in place would resolve what the filter refuses.
        assertEquals(listOf("94.140.14.14", "94.140.15.15"), filtered.`interface`.dnsServers.map { it.hostAddress })
        assertTrue(filtered.`interface`.dnsSearchDomains.isEmpty())
        // Nothing else changes, least of all what the engine is configured with.
        assertEquals(plain.`interface`.toAwgUserspaceString(), filtered.`interface`.toAwgUserspaceString())
        assertEquals(plain.`interface`.addresses, filtered.`interface`.addresses)
        assertEquals(plain.peers, filtered.peers)
    }

    /** The answer to the poke is what tells a dead tunnel from a working one, whichever name servers are in use. */
    @Test
    fun whatTheTunnelLivesByStaysInside() {
        val enrollment = Fixtures.enrollment(Fixtures.response(server = { put("endpoint", "[2001:db8::1]:51820") }))
        val servers = listOf("https://203.0.113.5:8443", "http://[2001:db8::2]", "https://name.example.com")
        val filter = AdBlockDns.SERVERS.toTypedArray()
        val always = DirectFixtures.blocks("203.0.113.5", "2001:db8::1", "2001:db8::2")
        assertEquals((always + DirectFixtures.blocks("1.1.1.1", "1.0.0.1")).toSet(), TunnelConfig.alwaysInside(enrollment, TunnelOptions(), servers).toSet())
        val poked = DirectFixtures.blocks(enrollment.pokeAddress!!, *filter)
        assertEquals((always + poked).toSet(), TunnelConfig.alwaysInside(enrollment, TunnelOptions(adblock = true), servers).toSet())
    }

    @Test
    fun excludedApplicationsStayOutsideAndNothingElseDoes() {
        val apps = setOf("ru.example.bank", "ru.example.shop")
        val config = TunnelConfig.build(identity, Fixtures.enrollment(), TunnelOptions(direct = DirectFixtures.plan(DirectChoice(apps = apps.associateWith { true }), installed = apps)))
        assertEquals(apps, config.`interface`.excludedApplications)
        // Both lists at once would make the system refuse the tunnel.
        assertTrue(config.`interface`.includedApplications.isEmpty())
        assertEquals(listOf("1.1.1.1", "1.0.0.1"), config.`interface`.dnsServers.map { it.hostAddress })
    }

    @Test
    fun obfuscationParametersReachTheBuilder() {
        val iface = TunnelConfig.build(identity, Fixtures.enrollment()).`interface`
        assertEquals(4, iface.junkPacketCount.get())
        assertEquals(24, iface.junkPacketMinSize.get())
        assertEquals(87, iface.junkPacketMaxSize.get())
        assertEquals(123, iface.initPacketJunkSize.get())
        assertEquals(22, iface.responsePacketJunkSize.get())
        assertEquals(40, iface.cookieReplyPacketJunkSize.get())
        assertEquals(12, iface.transportPacketJunkSize.get())
        assertEquals("722277631-946167158", iface.initPacketMagicHeader.get())
        assertEquals("1678580771-1828181429", iface.responsePacketMagicHeader.get())
        assertEquals("1459572522-1563351361", iface.underloadPacketMagicHeader.get())
        assertEquals("119074661-286572083", iface.transportPacketMagicHeader.get())
        for (special in listOf(iface.specialJunkI1, iface.specialJunkI2, iface.specialJunkI3, iface.specialJunkI4, iface.specialJunkI5)) {
            assertFalse(special.isPresent)
        }
        // Nothing of the 2.0 extras this profile does not use.
        assertFalse(iface.headerProtectionKey.isPresent)
        assertFalse(iface.randomTrailers.isPresent)
        assertFalse(iface.disableCookies.isPresent)
    }

    /** What the native engine is actually configured with: the exact interface section, line by line. */
    @Test
    fun userspaceConfigurationCarriesExactlyTheValidatedParameters() {
        val config = TunnelConfig.build(identity, Fixtures.enrollment())
        assertEquals(
            listOf(
                "private_key=${identity.privateKey.toHex()}",
                "jc=4",
                "jmin=24",
                "jmax=87",
                "s1=123",
                "s2=22",
                "s3=40",
                "s4=12",
                "h1=722277631-946167158",
                "h2=1678580771-1828181429",
                "h3=1459572522-1563351361",
                "h4=119074661-286572083",
            ),
            config.`interface`.toAwgUserspaceString().trimEnd('\n').split('\n'),
        )
        // A literal address, so that serialising the peer needs no DNS.
        val numeric = Fixtures.enrollment(Fixtures.response(server = { put("endpoint", "203.0.113.10:51820") }))
        val all = TunnelConfig.build(identity, numeric).toAwgUserspaceString()
        assertTrue(all.startsWith(config.`interface`.toAwgUserspaceString() + "replace_peers=true\n"))
        assertTrue(all.contains("endpoint=203.0.113.10:51820\n"))
        assertTrue(all.contains("public_key=${Fixtures.serverKeys.publicKey.toHex()}\n"))
        assertTrue(all.contains("allowed_ip=0.0.0.0/0\n"))
        assertTrue(all.contains("persistent_keepalive_interval=25\n"))
    }

    @Test
    fun specialPacketsAndZeroPaddingsAreSerialisedAsTheEngineExpects() {
        val body = Fixtures.response(awg = {
            put("s1", 0); put("s3", 0); put("s4", 0)
            put("h1", "5"); put("h2", "6"); put("h3", "7"); put("h4", "8")
            put("i1", "<b 0xc0ffee><t><r 16>")
            put("i5", "<rc 8><rd 4>")
        })
        val lines = TunnelConfig.build(identity, Fixtures.enrollment(body)).`interface`.toAwgUserspaceString().trimEnd('\n').split('\n')
        // A padding of zero is the engine's default and is simply left out.
        assertEquals(
            listOf("jc=4", "jmin=24", "jmax=87", "s2=22", "h1=5", "h2=6", "h3=7", "h4=8", "i1=<b 0xc0ffee><t><r 16>", "i5=<rc 8><rd 4>"),
            lines.drop(1),
        )
    }

    @Test
    fun everyLineOfTheEngineConfigurationIsAccountedFor() {
        // One "key=value" per line, every key known: a value with a line break in it would show
        // up here as a line of its own.
        val known = setOf(
            "private_key", "jc", "jmin", "jmax", "s1", "s2", "s3", "s4", "h1", "h2", "h3", "h4", "i1", "i2", "i3", "i4", "i5",
            "replace_peers", "public_key", "allowed_ip", "endpoint", "persistent_keepalive_interval", "preshared_key",
        )
        val body = Fixtures.response(awg = { for (i in 1..5) put("i$i", "<b 0x0$i><t>") }, server = { put("endpoint", "203.0.113.10:51820") })
        val text = TunnelConfig.build(identity, Fixtures.enrollment(body)).toAwgUserspaceString()
        for (line in text.trimEnd('\n').split('\n')) {
            val key = line.substringBefore('=')
            assertTrue("unexpected line: $line", key in known && line.contains('='))
            if (key.matches(Regex("[hi][1-5]"))) assertEquals(line, 1, line.count { it == '=' })
        }
        assertEquals(1, Regex("(?m)^private_key=").findAll(text).count())
        assertEquals(1, Regex("(?m)^public_key=").findAll(text).count())
        assertEquals(1, Regex("(?m)^endpoint=").findAll(text).count())
    }

    @Test
    fun awgQuickTextRoundTrips() {
        val config = TunnelConfig.build(identity, Fixtures.enrollment())
        val text = config.toAwgQuickString()
        assertTrue(text.contains("PrivateKey = ${identity.privateKey.toBase64()}"))
        assertTrue(text.contains("PublicKey = ${Fixtures.serverKeys.publicKey.toBase64()}"))
        assertTrue(text.contains("PreSharedKey = ${Fixtures.presharedKey}"))
        assertTrue(text.contains("Endpoint = vpn.example.com:51820"))
        for (line in listOf("Jc = 4", "Jmin = 24", "Jmax = 87", "S1 = 123", "S2 = 22", "S3 = 40", "S4 = 12", "H1 = 722277631-946167158", "H4 = 119074661-286572083")) {
            assertTrue(line, text.lines().contains(line))
        }
        val parsed = Config.parse(text.byteInputStream())
        assertEquals(config.peers, parsed.peers)
        assertEquals(config.`interface`.addresses, parsed.`interface`.addresses)
        assertEquals(config.`interface`.dnsServers, parsed.`interface`.dnsServers)
        assertEquals(config.`interface`.mtu, parsed.`interface`.mtu)
        assertEquals(identity.privateKey, parsed.`interface`.keyPair.privateKey)
        assertEquals(config.`interface`.toAwgUserspaceString(), parsed.`interface`.toAwgUserspaceString())
    }

    @Test
    fun tunnelNameIsAValidInterfaceName() {
        assertEquals("strekoza", TunnelConfig.TUNNEL_NAME)
        assertFalse(Tunnel.isNameInvalid(TunnelConfig.TUNNEL_NAME))
    }

    private fun network(cidr: String): InetNetwork = InetNetwork.parse(cidr)
}
