package app.strekoza.vpn.core

/** What carries the device's traffic below the tunnel, as far as the user can tell. */
enum class NetworkType(val wire: String) {
    WIFI("wifi"),
    CELLULAR("cellular"),
    OTHER("other"),
}

/** One real (non-VPN) network. [type] is null until the system has described it. */
data class UnderlyingNetwork(val type: NetworkType? = null, val validated: Boolean = false) {
    companion object {
        /**
         * The network the system most likely uses when several are up, in the order of Android's own
         * preference: one that leads to the internet before one that does not, then cable, Wi-Fi,
         * mobile. While a VPN is up the system names only the VPN as the default network.
         */
        val PREFERENCE: Comparator<UnderlyingNetwork> = compareBy({ if (it.validated) 0 else 1 }, { rank(it.type) })

        private fun rank(type: NetworkType?): Int = when (type) {
            NetworkType.OTHER -> 0
            NetworkType.WIFI -> 1
            NetworkType.CELLULAR -> 2
            null -> 3
        }
    }
}
