package app.strekoza.vpn

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.util.Log
import java.util.concurrent.ConcurrentHashMap

/**
 * Tracks the real (non-VPN) networks that offer internet access and reports every change.
 * A default [NetworkRequest] already carries NOT_VPN, so the tunnel itself is never counted.
 */
class NetworkWatcher(context: Context, private val onChange: () -> Unit) {
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private val networks = ConcurrentHashMap.newKeySet<Network>()

    @Volatile
    private var registered = false

    /** True when some underlying network is up. Assumed true if the system refused the callback. */
    val online: Boolean get() = !registered || networks.isNotEmpty()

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
            networks.add(network)
            onChange()
        }

        override fun onLost(network: Network) {
            networks.remove(network)
            onChange()
        }
    }

    private companion object {
        const val TAG = "Strekoza/Network"
    }
}
