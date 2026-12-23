package app.strekoza.vpn

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.util.Log
import app.strekoza.vpn.core.NetworkType
import app.strekoza.vpn.core.UnderlyingNetwork
import java.util.concurrent.ConcurrentHashMap

/**
 * Tracks the real (non-VPN) networks that offer internet access and reports every change.
 * A default [NetworkRequest] already carries NOT_VPN, so the tunnel itself is never counted.
 *
 * @param onChange a network came or went
 * @param onDescribed what the system says about the network in use has changed
 */
class NetworkWatcher(context: Context, private val onChange: () -> Unit, private val onDescribed: () -> Unit) {
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private val networks = ConcurrentHashMap<Network, UnderlyingNetwork>()

    @Volatile
    private var registered = false

    /** True when some underlying network is up. Assumed true if the system refused the callback. */
    val online: Boolean get() = !registered || networks.isNotEmpty()

    /** The network below the tunnel, as far as it can be told; see [UnderlyingNetwork.PREFERENCE]. */
    val current: Network? get() = networks.entries.minWithOrNull(compareBy(UnderlyingNetwork.PREFERENCE) { it.value })?.key

    val type: NetworkType? get() = networks.values.minWithOrNull(UnderlyingNetwork.PREFERENCE)?.type

    fun start() {
        val request = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build()
        try {
            connectivity.registerNetworkCallback(request, callback)
            registered = true
        } catch (e: RuntimeException) {
            Log.w(TAG, "Network callback unavailable", e)
        }
    }

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            networks.putIfAbsent(network, UnderlyingNetwork())
            onChange()
        }

        /** Follows [onAvailable] at once and is then called for every change, down to the signal strength. */
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val before = type
            networks.replace(network, describe(capabilities))
            if (type != before) onDescribed()
        }

        override fun onLost(network: Network) {
            networks.remove(network)
            onChange()
        }
    }

    private fun describe(capabilities: NetworkCapabilities) = UnderlyingNetwork(
        type = when {
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> NetworkType.WIFI
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> NetworkType.CELLULAR
            else -> NetworkType.OTHER
        },
        validated = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
    )

    private companion object {
        const val TAG = "Strekoza/Network"
    }
}
