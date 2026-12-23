package app.strekoza.vpn

import android.content.Context
import app.strekoza.vpn.core.ErrorCode
import app.strekoza.vpn.core.NetworkType
import app.strekoza.vpn.core.VpnError

/** Maps error codes to the Russian messages shown by the UI. */
object ErrorText {
    /** @param network what the device is connected through: not every network has an operator */
    fun of(context: Context, code: ErrorCode, network: NetworkType?): VpnError = VpnError(code.code, context.getString(resource(code, network)))

    private fun resource(code: ErrorCode, network: NetworkType?): Int = when (code) {
        ErrorCode.NETWORK -> R.string.err_network
        ErrorCode.TLS -> R.string.err_tls
        ErrorCode.ENROLL_KEY_REQUIRED -> R.string.err_enroll_key_required
        ErrorCode.ENROLL_KEY_INVALID -> R.string.err_enroll_key_invalid
        ErrorCode.RATE_LIMITED -> R.string.err_rate_limited
        ErrorCode.POOL_EXHAUSTED -> R.string.err_pool_exhausted
        ErrorCode.SERVER_ERROR -> R.string.err_server_error
        ErrorCode.REJECTED -> R.string.err_rejected
        ErrorCode.BAD_RESPONSE -> R.string.err_bad_response
        ErrorCode.SERVER_KEY_MISMATCH -> R.string.err_server_key_mismatch
        ErrorCode.NO_HANDSHAKE -> R.string.err_no_handshake
        ErrorCode.DNS -> R.string.err_dns
        ErrorCode.TUNNEL -> R.string.err_tunnel
        ErrorCode.BACKGROUND_START -> R.string.err_background_start
        ErrorCode.INVALID_SERVER -> R.string.err_invalid_server
        ErrorCode.VPN_UNAVAILABLE -> R.string.err_vpn_unavailable
        ErrorCode.UPDATE_REQUIRED -> R.string.err_update_required
        ErrorCode.ALL_SERVERS_DOWN -> R.string.err_all_servers_down
        ErrorCode.WHITELIST -> if (network == NetworkType.CELLULAR) R.string.err_whitelist_cellular else R.string.err_whitelist
        ErrorCode.OFFLINE -> R.string.err_offline
    }
}
