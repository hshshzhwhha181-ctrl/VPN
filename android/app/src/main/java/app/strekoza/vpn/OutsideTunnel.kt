package app.strekoza.vpn

import android.net.Network
import android.net.VpnService
import app.strekoza.vpn.core.Enrollment
import app.strekoza.vpn.core.Knock
import app.strekoza.vpn.core.Ping
import app.strekoza.vpn.core.TcpPing
import app.strekoza.vpn.core.UdpKnock
import org.amnezia.awg.crypto.KeyPair
import java.io.IOException
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.Socket
import java.net.URL
import java.net.URLConnection

/**
 * What goes past the tunnel, whether or not one is up: the measurement of the way to a server, the
 * knock at it, and the few requests of the [app.strekoza.vpn.core.SiteCheck].
 *
 * VpnService.protect() looks like a method of the running VPN service, but it is not. From Android
 * 7 to 16 it hands the socket to netd (NetworkUtils.protectFromVpn), which asks a single question:
 * may this app's UID protect its sockets? The UID gets that right when VpnService.prepare() makes
 * the app the owner of the VPN slot, and keeps it until another VPN app takes over (Vpn.java,
 * prepareInternal; netd, FwmarkServer and NetworkController::canProtect). So a plain VpnService
 * object that Android never started will do, and nothing here touches the running service or has
 * to wait for one. A protected socket follows the default network below the tunnel.
 *
 * protect() says whether it worked. When it did not, the socket is only good for a measurement
 * or a knock if there is no tunnel of ours it could run into.
 *
 * @param tunnelRunning whether a tunnel of this app may be up
 * @param underlying the network whose name servers are to be asked; those of the tunnel would
 *   answer as well, but not when the tunnel is dead
 */
class OutsideTunnel(private val tunnelRunning: () -> Boolean, private val underlying: () -> Network?) {
    private val service by lazy { VpnService() }

    suspend fun ping(serverUrl: String, timeoutMs: Int): Ping {
        val url = URL(serverUrl)
        val port = if (url.port > 0) url.port else url.defaultPort
        return TcpPing.measure(url.host.removeSurrounding("[", "]"), port, timeoutMs, ::resolve, ::keepOut)
    }

    suspend fun knock(identity: KeyPair, enrollment: Enrollment, timeoutMs: Long, patient: Boolean): Knock =
        UdpKnock.run(identity, enrollment, timeoutMs, patient, ::resolve, prepare = { service.protect(it) || !tunnelRunning() })

    /**
     * Whether this app may send anything past the tunnel right now, which is the same as being the
     * owner of the VPN slot (see above). Unlike VpnService.prepare() this only asks. Where not even
     * a socket can be made there is no news about the slot, and the answer is yes.
     */
    fun allowed(): Boolean = try {
        DatagramSocket().use(service::protect)
    } catch (_: IOException) {
        true
    } catch (_: SecurityException) {
        true
    }

    /**
     * A connection for one request that must not go into the tunnel: a tunnel that is being held up
     * leads nowhere. There is no socket to protect yet, so the request is tied to the network below
     * instead. While a VPN is up, netd allows that to the same app that may protect its sockets
     * (NetworkController, checkUserNetworkAccess). With no tunnel up it is done all the same: one
     * may be on its way, and be there before the request is. Without any network below, silence is
     * the right answer whichever way the request goes.
     */
    fun open(url: URL): URLConnection = underlying()?.openConnection(url) ?: url.openConnection()

    private fun resolve(host: String): List<InetAddress> {
        val network = underlying()
        if (network != null) {
            try {
                return network.getAllByName(host).asList()
            } catch (_: IOException) {
                // That network may just have gone away; the next answer is as good.
            }
        }
        return InetAddress.getAllByName(host).asList()
    }

    private fun keepOut(socket: Socket): Boolean {
        // The system creates the socket behind this object only when it is first needed.
        socket.tcpNoDelay = true
        return service.protect(socket) || !tunnelRunning()
    }
}
