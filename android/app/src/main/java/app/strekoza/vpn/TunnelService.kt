package app.strekoza.vpn

import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.net.IpPrefix
import android.os.Build
import app.strekoza.vpn.core.IpBlock
import app.strekoza.vpn.core.Routes
import org.amnezia.awg.backend.GoBackend
import java.net.Inet6Address
import java.net.InetAddress

/**
 * GoBackend's VPN service, which also knows routes past the tunnel. The library gives its caller no
 * way to name them, but it asks its service for the builder of the interface, and here that builder
 * adds them.
 *
 * It has to be a service of its own in the manifest, in place of the library's: Android takes the
 * class name of the service from the builder and refuses one that is not declared (Vpn.establish).
 */
class TunnelService : GoBackend.VpnService() {
    override fun getBuilder(): Builder = DirectBuilder(routes)

    /**
     * Without an intent it is Android that starts the service again, because the process was killed.
     * The library would take that for "Always-on VPN", which comes with an intent of its own.
     */
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) (application as StrekozaApp).vpn.onServiceRestarted()
        return super.onStartCommand(intent ?: Intent(this, javaClass), flags, startId)
    }

    private inner class DirectBuilder(private val routes: Routes) : Builder() {
        /**
         * The routes past the tunnel come with the route that sends everything into it. The library
         * must go on believing that there is one: without it, it would allow both families of
         * addresses, and one that the server does not carry would then go past the tunnel.
         */
        override fun addRoute(address: InetAddress, prefixLength: Int): Builder {
            if (prefixLength != 0 || routes.isEmpty) return super.addRoute(address, prefixLength)
            val sameFamily = { block: IpBlock -> block.isIpv6 == address is Inet6Address }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                super.addRoute(address, prefixLength)
                routes.leaving.filter(sameFamily).forEach { excludeRoute(IpPrefix(it.address, it.prefix)) }
            } else {
                routes.entering.filter(sameFamily).forEach { super.addRoute(it.address, it.prefix) }
            }
            return this
        }
    }

    /** Makes GoBackend, which starts its service by class, start this one instead. */
    private class Redirect(base: Context) : ContextWrapper(base) {
        override fun startService(service: Intent): ComponentName? =
            super.startService(Intent(service).setClass(baseContext, TunnelService::class.java))
    }

    companion object {
        /** For the next tunnel. The one that is up keeps the routes it came up with. */
        @Volatile
        var routes: Routes = Routes.NONE

        fun backend(context: Context): GoBackend = GoBackend(Redirect(context))
    }
}
