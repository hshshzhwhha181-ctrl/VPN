package app.strekoza.vpn.core

/** What the quick settings tile says below its name. */
enum class TileHint { OFF, SETUP, PERMISSION, CONNECTING, CONNECTED, DISCONNECTING, NO_CONNECTION, OFFLINE, WHITELIST, PAUSE }

/** What a tap on the tile does. */
enum class TileTap {
    CONNECT,
    DISCONNECT,

    /** Only the app itself can go on from here: it needs a server, or has to explain something. */
    OPEN_APP,
}

/**
 * The quick settings tile. It is lit while the VPN is switched on, which includes the time in which
 * the client is still trying: a tunnel may be held up then, and nothing gets past it (see
 * [VpnEngine]), so the tap has to be the one that ends this. Whether the VPN works is what
 * [hint] says; the tile never claims a connection there is not.
 */
data class TileView(val lit: Boolean, val hint: TileHint, val tap: TileTap) {
    companion object {
        private val RETRY_BY_HAND = setOf(ErrorCode.TUNNEL.code, ErrorCode.BACKGROUND_START.code)

        fun of(state: VpnState): TileView = when (state.status) {
            Status.SETUP -> TileView(lit = false, TileHint.SETUP, TileTap.OPEN_APP)
            Status.PERMISSION -> TileView(lit = false, TileHint.PERMISSION, TileTap.CONNECT)
            Status.DISCONNECTED -> TileView(lit = false, if (state.pausedUntil != null) TileHint.PAUSE else TileHint.OFF, TileTap.CONNECT)
            Status.CONNECTING -> TileView(lit = true, TileHint.CONNECTING, TileTap.DISCONNECT)
            Status.CONNECTED -> TileView(lit = true, TileHint.CONNECTED, TileTap.DISCONNECT)
            Status.DISCONNECTING -> TileView(lit = false, TileHint.DISCONNECTING, TileTap.CONNECT)
            Status.ERROR -> {
                val hint = when (state.error?.code) {
                    ErrorCode.OFFLINE.code -> TileHint.OFFLINE
                    ErrorCode.WHITELIST.code -> TileHint.WHITELIST
                    else -> TileHint.NO_CONNECTION
                }
                when {
                    state.tunnelWanted -> TileView(lit = true, hint, TileTap.DISCONNECT)
                    // The system got in the way: worth another try from right here.
                    state.error?.code in RETRY_BY_HAND -> TileView(lit = false, hint, TileTap.CONNECT)
                    // The client has given up, for a reason that takes more room than a tile has.
                    else -> TileView(lit = false, hint, TileTap.OPEN_APP)
                }
            }
        }
    }
}
