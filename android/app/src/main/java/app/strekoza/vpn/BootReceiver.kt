package app.strekoza.vpn

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.VpnService
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Brings the tunnel back after a reboot or an app update.
 *
 * The official WireGuard app simply re-applies its tunnel state when the process starts, and for
 * the userspace backend relies on the system's "Always-on VPN" to start it at boot. A consumer
 * app cannot ask everybody to find that setting, so this receiver does the equivalent by itself.
 * It applies the same rule as an app launch (auto-connect on, not disconnected by the user, VPN
 * consent still granted) and then hands over to [RestoreService].
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        if (!(context.applicationContext as StrekozaApp).vpn.wantsAutoConnect()) return
        try {
            // Consent is checked here, before any service is started: without it there is nothing
            // to restore, and on Android 14+ the service's foreground type depends on it. For an
            // app that has consent, prepare() also claims the VPN slot - which is the point.
            if (VpnService.prepare(context) != null) return
            ContextCompat.startForegroundService(context, Intent(context, RestoreService::class.java))
        } catch (e: RuntimeException) {
            // Android 12+ throws ForegroundServiceStartNotAllowedException outside its exemptions.
            // BOOT_COMPLETED and MY_PACKAGE_REPLACED are exempt, but a vendor build may disagree;
            // the tunnel then comes back the next time the app is opened.
            Log.w(TAG, "Could not start the restore service", e)
        }
    }

    private companion object {
        const val TAG = "Strekoza/Boot"
    }
}
