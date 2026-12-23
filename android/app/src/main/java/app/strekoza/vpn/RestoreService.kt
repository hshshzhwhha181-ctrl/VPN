package app.strekoza.vpn

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import app.strekoza.vpn.core.VpnEngine
import app.strekoza.vpn.core.WaitReason
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Keeps this process able to start the VPN while no tunnel does that, and brings the tunnel back
 * when the process that carried it is gone: after a boot, an app update, or after Android (or a
 * phone maker's "battery saver") killed the process.
 *
 * After a kill: while the tunnel is up or being set up, this service stays started, doing nothing
 * (see [keep]), so that Android restarts it - with a null intent - and with it the process. GoBackend's
 * VpnService is started the same way, but Android may forget about it: when a process dies, its
 * tun interface disappears too, and if the VPN framework notices that first, it unbinds the dead
 * service in a way that also drops its restart. The VPN would then silently stay off.
 *
 * After boot, and after a tap on the quick settings tile (see [connecting]): a short-lived
 * foreground service that keeps the process eligible to start the VPN.
 *
 * While the client waits for a network that lets it through and the app is not on screen (see
 * [app.strekoza.vpn.core.VpnEngine.waiting]): a foreground service for as long as that takes. An
 * operator's white list lasts for hours, and the app promises to connect by itself when it is over.
 * There is no time limit, because giving up in silence would break that promise. The notification
 * says what is being waited for and has a button that ends it. No wake lock is held: a sleeping
 * phone goes on sleeping, and the next attempt is made when it wakes up. A pause the user has asked
 * for ([app.strekoza.vpn.core.VpnEngine.pause]) is spent in the same way.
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
 * VPN consent, which covers the restart after a kill and the waiting), and Android 15's
 * list of types that may not be started at boot does not include "systemExempted". That type is
 * the one Android 14+ reserves for, among others, VPN apps the user has authorised, which is
 * checked below before going to the foreground. WorkManager was considered and rejected: an
 * expedited job gives no guarantee that the VPN service may be started from it, and it would add
 * a dependency for a single call site.
 */
class RestoreService : Service() {
    private val vpn: VpnEngine get() = (application as StrekozaApp).vpn
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    /** How many times the tunnel is being brought back right now, and why the client has to wait, if it has to. */
    private var restoring = 0
    private var waiting: WaitReason? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        // While the client is trying, this service is running already (see [keep]): it can enter the
        // foreground by itself, at the very moment the app leaves the screen.
        scope.launch {
            vpn.waiting.collect { reason ->
                val before = waiting
                waiting = reason
                when {
                    reason != null -> enterForeground()
                    // The pause is over, but its end is not the connection yet.
                    before == WaitReason.PAUSE && vpn.state.value.tunnelWanted -> {
                        enterForeground()
                        restore(afterKill = false)
                    }
                    before != null -> leaveForeground()
                }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            vpn.disconnect()
            // With nothing to disconnect there will be no change of state to end this service.
            if (!vpn.state.value.needed) stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_CONNECT) {
            vpn.connect()
            return START_STICKY
        }
        // Android hands over a request the killed process did not get to: that one means "restore".
        val afterKill = intent == null || (intent.action == ACTION_KEEP && !keptByThisProcess)
        if (intent?.action == ACTION_KEEP && !afterKill) return START_STICKY
        if (!enterForeground()) {
            stopSelf()
            return START_NOT_STICKY
        }
        restore(afterKill)
        return START_STICKY
    }

    private fun restore(afterKill: Boolean) {
        restoring++
        scope.launch {
            vpn.restoreAfterBoot(RESTORE_TIMEOUT_MS, afterKill)
            restoring--
            leaveForeground()
        }
    }

    /** Unless there still is a reason to stay. */
    private fun leaveForeground() {
        if (restoring > 0 || waiting != null) return
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (!vpn.state.value.needed) stopSelf()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    /**
     * A service started with startForegroundService() must enter the foreground promptly, whatever
     * happens next. The VPN consent that the "systemExempted" type requires on Android 14+ has been
     * checked by then: by [BootReceiver], or by the session that is waiting. Calling this again
     * only brings the notification up to date.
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
        val (title, text) = when (waiting) {
            WaitReason.WHITELIST -> R.string.notif_whitelist_title to R.string.notif_whitelist_text
            WaitReason.OFFLINE -> R.string.notif_offline_title to R.string.notif_offline_text
            WaitReason.SERVERS -> R.string.notif_servers_title to R.string.notif_servers_text
            WaitReason.PAUSE -> R.string.notif_pause_title to R.string.notif_pause_text
            WaitReason.SEARCH, null -> R.string.app_name to R.string.notif_restore_text
        }
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_drone)
            .setContentTitle(getString(title))
            .setContentText(getString(text))
            .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
        val pausedUntil = vpn.state.value.pausedUntil
        if (waiting == WaitReason.PAUSE && pausedUntil != null) {
            builder.setWhen(pausedUntil).setShowWhen(true).setUsesChronometer(true).setChronometerCountDown(true)
            builder.addAction(0, getString(R.string.notif_connect), request(ACTION_CONNECT))
        }
        if (waiting != null) {
            val stop = getString(if (waiting == WaitReason.PAUSE) R.string.notif_stay_off else R.string.notif_stop)
            // Like the tile: switching the VPN off is not for anybody who picks up the locked phone.
            builder.addAction(NotificationCompat.Action.Builder(0, stop, request(ACTION_STOP)).setAuthenticationRequired(true).build())
        }
        return builder.build()
    }

    private fun request(action: String): PendingIntent =
        PendingIntent.getService(this, 0, Intent(this, RestoreService::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE)

    companion object {
        private const val TAG = "Strekoza/Restore"
        private const val CHANNEL_ID = "restore"
        private const val NOTIFICATION_ID = 1
        private const val RESTORE_TIMEOUT_MS = 120_000L

        /** Only be started, so that Android starts a killed process again. */
        private const val ACTION_KEEP = "app.strekoza.vpn.action.KEEP"

        /** The button of the notification: stop waiting. */
        private const val ACTION_STOP = "app.strekoza.vpn.action.STOP"

        /** The other button during a pause: end it now. */
        private const val ACTION_CONNECT = "app.strekoza.vpn.action.CONNECT"

        /**
         * The user has switched the VPN on without opening the app, so nothing but the open quick
         * settings panel keeps this process from being treated as a background one. That is over as
         * soon as the panel closes, and then the VPN service could not be started any more: the
         * connection is carried through here, exactly like the one after a boot.
         */
        fun connecting(context: Context) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, RestoreService::class.java))
            } catch (e: RuntimeException) {
                // Allowed to an app with VPN consent, but see BootReceiver. Connecting usually takes
                // less time than closing the panel, so it is worth the try without this service.
                Log.w(TAG, "Could not start the restore service", e)
            }
        }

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
