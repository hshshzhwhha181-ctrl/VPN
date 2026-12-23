package app.strekoza.vpn

import android.app.Application
import app.strekoza.vpn.core.BakedConfig
import app.strekoza.vpn.core.VpnEngine
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch
import org.amnezia.awg.backend.GoBackend

class StrekozaApp : Application() {
    /** The process-wide VPN state machine, backed by [VpnController]. */
    val vpn: VpnEngine get() = controller.engine

    lateinit var controller: VpnController
        private set

    override fun onCreate() {
        super.onCreate()
        CrashNote.install(this)
        val baked = BakedConfig(BuildConfig.VPN_SERVER_URLS, BuildConfig.VPN_ENROLL_KEY, BuildConfig.VPN_SERVER_PUBKEYS, BuildConfig.VPN_SERVER_LOCATIONS)
        controller = VpnController(this, baked)
        // Invoked when Android itself starts the VPN service ("Always-on VPN" in system settings).
        GoBackend.setAlwaysOnCallback { vpn.onAlwaysOnTriggered() }
        // The screen comes first on the main thread, so the connection may be under way before this runs.
        MainScope().launch {
            vpn.wanted.collect { RestoreService.keep(this@StrekozaApp, it) }
        }
    }
}
