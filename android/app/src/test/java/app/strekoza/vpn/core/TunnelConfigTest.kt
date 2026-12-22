package app.strekoza.vpn.core

import com.wireguard.android.backend.Tunnel
import com.wireguard.config.Config
import com.wireguard.config.InetNetwork
import com.wireguard.crypto.KeyPair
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
        assertEquals(25, peer.persistentKeepalive.get())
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
    fun wgQuickTextRoundTrips() {
        val config = TunnelConfig.build(identity, Fixtures.enrollment())
        val text = config.toWgQuickString()
        assertTrue(text.contains("PrivateKey = ${identity.privateKey.toBase64()}"))
        assertTrue(text.contains("PublicKey = ${Fixtures.serverKeys.publicKey.toBase64()}"))
        assertTrue(text.contains("PreSharedKey = ${Fixtures.presharedKey}"))
        assertTrue(text.contains("Endpoint = vpn.example.com:51820"))
        val parsed = Config.parse(text.byteInputStream())
        assertEquals(config.peers, parsed.peers)
        assertEquals(config.`interface`.addresses, parsed.`interface`.addresses)
        assertEquals(config.`interface`.dnsServers, parsed.`interface`.dnsServers)
        assertEquals(config.`interface`.mtu, parsed.`interface`.mtu)
        assertEquals(identity.privateKey, parsed.`interface`.keyPair.privateKey)
    }

    @Test
    fun tunnelNameIsAValidInterfaceName() {
        assertEquals("strekoza", TunnelConfig.TUNNEL_NAME)
        assertFalse(Tunnel.isNameInvalid(TunnelConfig.TUNNEL_NAME))
    }

    private fun network(cidr: String): InetNetwork = InetNetwork.parse(cidr)
}
