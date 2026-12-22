package app.strekoza.vpn

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Brings the tunnel back when the process that carried it is gone: after a boot, an app update,
 * or after Android (or a phone maker's "battery saver") killed the process.
 *
 * After a kill: while the tunnel is up or being set up, this service stays started, doing nothing
 * (see [keep]), so that Android restarts it - with a null intent - and with it the process. GoBackend's
 * VpnService is started the same way, but Android may forget about it: when a process dies, its
 * tun interface disappears too, and if the VPN framework notices that first, it unbinds the dead
 * service in a way that also drops its restart. The VPN would then silently stay off.
 *
 * After boot: a short-lived foreground service that keeps the process eligible to start the VPN.
 *
 * Why a foreground service: since Android 8 a process started by a broadcast may not start
 * ordinary services, and GoBackend starts its VpnService with a plain startService(). Right after
 * boot the network is often not up yet, so the connection can take a while (DNS for the endpoint,
 * enrollment); the short grace Android 12+ gives BOOT_COMPLETED receivers does not cover that.
 * While this service is in the foreground the app counts as active, the tunnel can be started
 * whenever the network arrives, and once the tunnel is up the system's own binding to the VPN
 * service keeps the process alive - so this service leaves the foreground again.
 *
 * Why this is allowed: starting a foreground service from BOOT_COMPLETED / MY_PACKAGE_REPLACED
 * is an explicit exemption from the Android 12+ background-start restriction (so is the user's
 * VPN consent, which covers the restart after a kill), and Android 15's
 * list of types that may not be started at boot does not include "systemExempted". That type is
 * the one Android 14+ reserves for, among others, VPN apps the user has authorised, which is
 * checked below before going to the foreground. WorkManager was considered and rejected: an
 * expedited job gives no guarantee that the VPN service may be started from it, and it would add
 * a dependency for a single call site.
 */
class RestoreService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var restoring = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Android hands over a request the killed process did not get to: that one means "restore".
        val afterKill = intent == null || (intent.action == ACTION_KEEP && !keptByThisProcess)
        if (intent?.action == ACTION_KEEP && !afterKill) return START_STICKY
        if (!enterForeground()) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (!restoring) {
            restoring = true
            val vpn = (application as StrekozaApp).vpn
            scope.launch {
                vpn.restoreAfterBoot(RESTORE_TIMEOUT_MS, afterKill)
                ServiceCompat.stopForeground(this@RestoreService, ServiceCompat.STOP_FOREGROUND_REMOVE)
                restoring = false
                if (!vpn.state.value.tunnelWanted) stopSelf()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    /**
     * A service started with startForegroundService() must enter the foreground promptly, whatever
     * happens next. [BootReceiver] has already checked the VPN consent that the "systemExempted"
     * type requires on Android 14+.
     */
    private fun enterForeground(): Boolean = try {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SYSTEM_EXEMPTED
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type)
        true
    } catch (e: RuntimeException) {
        Log.w(TAG, "Foreground start refused", e)
        false
    }

    private fun buildNotification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, getString(R.string.notif_channel_restore), NotificationManager.IMPORTANCE_LOW)
            )
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_drone)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.notif_restore_text))
            .setOngoing(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    companion object {
        private const val TAG = "Strekoza/Restore"
        private const val CHANNEL_ID = "restore"
        private const val NOTIFICATION_ID = 1
        private const val RESTORE_TIMEOUT_MS = 120_000L

        /** Only be started, so that Android starts a killed process again. */
        private const val ACTION_KEEP = "app.strekoza.vpn.action.KEEP"

        /** Main thread only, like everything here. */
        private var keptByThisProcess = false

        /** @param wanted whether the tunnel should come back if the process is killed now */
        fun keep(context: Context, wanted: Boolean) {
            val intent = Intent(context, RestoreService::class.java)
            keptByThisProcess = true
            try {
                if (wanted) context.startService(intent.setAction(ACTION_KEEP)) else context.stopService(intent)
            } catch (e: IllegalStateException) {
                // Not allowed from the background. The tunnel works, it is just less resilient.
                Log.w(TAG, "Could not keep the restore service", e)
            }
        }
    }
}
