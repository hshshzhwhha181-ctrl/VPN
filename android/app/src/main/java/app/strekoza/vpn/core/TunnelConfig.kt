package app.strekoza.vpn.core

import com.wireguard.config.BadConfigException
import com.wireguard.config.Config
import com.wireguard.config.Interface
import com.wireguard.config.Peer
import com.wireguard.crypto.Key
import com.wireguard.crypto.KeyFormatException
import com.wireguard.crypto.KeyPair

/** Builds the WireGuard configuration for the single "strekoza" tunnel. */
object TunnelConfig {
    const val TUNNEL_NAME = "strekoza"

    /**
     * All of the device's traffic follows the server's allowedIPs; no application is excluded.
     * The enrollment has already been validated, so a failure here means a bug or tampering.
     */
    @Throws(BadConfigException::class, KeyFormatException::class)
    fun build(identity: KeyPair, enrollment: Enrollment): Config {
        val iface = Interface.Builder()
            .setKeyPair(identity)
            .parseAddresses(listOfNotNull(enrollment.address, enrollment.address6).joinToString(", "))
            .parseDnsServers(enrollment.dns.joinToString(", "))
            .setMtu(enrollment.mtu)
            .build()
        val peer = Peer.Builder()
            .setPublicKey(Key.fromBase64(enrollment.serverPublicKey))
            .parseEndpoint(enrollment.endpoint)
            .parseAllowedIPs(enrollment.allowedIps.joinToString(", "))
            .setPersistentKeepalive(enrollment.persistentKeepalive)
            .apply { enrollment.presharedKey?.let { setPreSharedKey(Key.fromBase64(it)) } }
            .build()
        return Config.Builder().setInterface(iface).addPeer(peer).build()
    }
}
