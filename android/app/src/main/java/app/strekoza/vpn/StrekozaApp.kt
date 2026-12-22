package app.strekoza.vpn

import android.app.Application
import app.strekoza.vpn.core.VpnEngine
import com.wireguard.android.backend.GoBackend

class StrekozaApp : Application() {
    /** The process-wide VPN state machine, backed by [VpnController]. */
    lateinit var vpn: VpnEngine
        private set

    override fun onCreate() {
        super.onCreate()
        val baked = BakedConfig(BuildConfig.VPN_SERVER_URL, BuildConfig.VPN_ENROLL_KEY, BuildConfig.VPN_SERVER_PUBKEY)
        vpn = VpnController(this, baked).engine
        // Invoked when Android itself starts the VPN service ("Always-on VPN" in system settings).
        GoBackend.setAlwaysOnCallback { vpn.onAlwaysOnTriggered() }
    }
}
