package app.strekoza.vpn.core

import org.amnezia.awg.config.BadConfigException
import org.amnezia.awg.config.Config
import org.amnezia.awg.config.Interface
import org.amnezia.awg.config.Peer
import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyFormatException
import org.amnezia.awg.crypto.KeyPair
import java.net.URL

/** Builds the AmneziaWG configuration for the single "strekoza" tunnel. */
object TunnelConfig {
    const val TUNNEL_NAME = "strekoza"

    /**
     * The device's traffic follows the server's allowedIPs, except for the applications that [options]
     * lets past the tunnel: those behave as if there were no VPN. The library has no word for the
     * addresses that go past it; TunnelService adds them. The enrollment has already been validated,
     * so a failure here means a bug or tampering.
     *
     * The obfuscation parameters come from [AwgParams], which only exists in validated form:
     * the library copies the header and special-packet strings verbatim into the engine's
     * line-based configuration, so nothing unchecked may ever be handed to these setters.
     */
    @Throws(BadConfigException::class, KeyFormatException::class)
    fun build(identity: KeyPair, enrollment: Enrollment, options: TunnelOptions = TunnelOptions()): Config {
        val iface = Interface.Builder()
            .setKeyPair(identity)
            .parseAddresses(listOfNotNull(enrollment.address, enrollment.address6).joinToString(", "))
            .parseDnsServers(nameServers(enrollment, options).joinToString(", "))
            .excludeApplications(options.direct.apps)
            .setMtu(enrollment.mtu)
            .applyAwg(enrollment.awg)
            .build()
        val peer = Peer.Builder()
            .setPublicKey(Key.fromBase64(enrollment.serverPublicKey))
            .parseEndpoint(enrollment.endpoint)
            .parseAllowedIPs(enrollment.allowedIps.joinToString(", "))
            // The library stores the interval as text and would write "0" out; off is simply absent.
            .apply { if (enrollment.persistentKeepalive > 0) setPersistentKeepalive(enrollment.persistentKeepalive) }
            .apply { enrollment.presharedKey?.let { setPreSharedKey(Key.fromBase64(it)) } }
            .build()
        return Config.Builder().setInterface(iface).addPeer(peer).build()
    }

    /** The name servers of the tunnel. */
    fun nameServers(enrollment: Enrollment, options: TunnelOptions): List<String> = if (options.adblock) AdBlockDns.SERVERS else enrollment.dns

    /**
     * What stays behind the tunnel, whoever its neighbours are: the name servers, the VPN servers with
     * these [serverUrls], and the address whose answers tell that the tunnel works. Past the tunnel they
     * would say so of a dead one.
     */
    fun alwaysInside(enrollment: Enrollment, options: TunnelOptions, serverUrls: List<String>): List<IpBlock> {
        val servers = (serverUrls + enrollment.serverUrl).map { URL(it).host.removeSurrounding("[", "]") }
        val others = nameServers(enrollment, options) + listOfNotNull(NetAddr.parseHostPort(enrollment.endpoint)?.host, enrollment.pokeAddress)
        // Names are not looked up for this.
        return (servers + others).filter(NetAddr::isIp).mapNotNull(IpBlock::parse)
    }

    @Throws(BadConfigException::class)
    private fun Interface.Builder.applyAwg(awg: AwgParams): Interface.Builder {
        // A zero means "not set" to the builder, which then leaves the line out - exactly what
        // the engines expect (S3/S4 may legitimately be 0; Jc/Jmin/Jmax never are).
        setJunkPacketCount(awg.jc)
        setJunkPacketMinSize(awg.jmin)
        setJunkPacketMaxSize(awg.jmax)
        setInitPacketJunkSize(awg.s1)
        setResponsePacketJunkSize(awg.s2)
        setCookieReplyPacketJunkSize(awg.s3)
        setTransportPacketJunkSize(awg.s4)
        setInitPacketMagicHeader(awg.h1)
        setResponsePacketMagicHeader(awg.h2)
        setUnderloadPacketMagicHeader(awg.h3)
        setTransportPacketMagicHeader(awg.h4)
        awg.special.getOrNull(0)?.let(::setSpecialJunkI1)
        awg.special.getOrNull(1)?.let(::setSpecialJunkI2)
        awg.special.getOrNull(2)?.let(::setSpecialJunkI3)
        awg.special.getOrNull(3)?.let(::setSpecialJunkI4)
        awg.special.getOrNull(4)?.let(::setSpecialJunkI5)
        return this
    }
}
