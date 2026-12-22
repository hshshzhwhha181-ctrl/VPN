package app.strekoza.vpn

import android.app.Application
import app.strekoza.vpn.core.BakedConfig
import app.strekoza.vpn.core.VpnEngine
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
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
        val baked = BakedConfig(BuildConfig.VPN_SERVER_URLS, BuildConfig.VPN_ENROLL_KEY, BuildConfig.VPN_SERVER_PUBKEYS)
        controller = VpnController(this, baked)
        // Invoked when Android itself starts the VPN service ("Always-on VPN" in system settings).
        GoBackend.setAlwaysOnCallback { vpn.onAlwaysOnTriggered() }
        MainScope().launch {
            // The first value is only the state before anything happened in this process.
            vpn.state.map { it.tunnelWanted }.distinctUntilChanged().drop(1).collect { RestoreService.keep(this@StrekozaApp, it) }
        }
    }
}
