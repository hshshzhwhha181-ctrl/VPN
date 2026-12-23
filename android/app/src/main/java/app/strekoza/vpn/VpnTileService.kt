package app.strekoza.vpn

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log
import app.strekoza.vpn.core.TileHint
import app.strekoza.vpn.core.TileTap
import app.strekoza.vpn.core.TileView
import app.strekoza.vpn.core.VpnEngine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * The button in the quick settings panel. While the panel is open it follows the state of the
 * engine; [TileView] decides what it shows and what a tap does.
 *
 * On a locked phone a tap may switch the VPN on, but switching it off asks for the unlock first:
 * otherwise anybody holding the phone could uncover its traffic.
 */
class VpnTileService : TileService() {
    private val vpn: VpnEngine get() = (application as StrekozaApp).vpn
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var updates: Job? = null

    override fun onStartListening() {
        updates?.cancel()
        updates = scope.launch { vpn.state.map(TileView::of).distinctUntilChanged().collect(::show) }
    }

    override fun onStopListening() {
        updates?.cancel()
        updates = null
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    override fun onClick() {
        when (TileView.of(vpn.state.value).tap) {
            TileTap.CONNECT -> connect()
            TileTap.DISCONNECT -> unlocked { vpn.disconnect() }
            TileTap.OPEN_APP -> unlocked(::openApp)
        }
    }

    private fun unlocked(action: () -> Unit) {
        if (isLocked) unlockAndRun(action) else action()
    }

    private fun connect() {
        val consent = try {
            VpnService.prepare(this) == null
        } catch (e: RuntimeException) {
            Log.w(TAG, "VpnService.prepare failed", e)
            false
        }
        vpn.connect()
        // Without the consent the engine asks for the system dialog, which only the app can show.
        if (consent) RestoreService.connecting(this) else unlocked(::openApp)
    }

    private fun show(view: TileView) {
        val tile = qsTile ?: return
        tile.state = if (view.lit) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        val hint = getString(
            when (view.hint) {
                TileHint.OFF -> R.string.tile_off
                TileHint.SETUP -> R.string.tile_setup
                TileHint.PERMISSION -> R.string.tile_permission
                TileHint.CONNECTING -> R.string.tile_connecting
                TileHint.CONNECTED -> R.string.tile_connected
                TileHint.DISCONNECTING -> R.string.tile_disconnecting
                TileHint.NO_CONNECTION -> R.string.tile_no_connection
                TileHint.OFFLINE -> R.string.tile_offline
                TileHint.WHITELIST -> R.string.tile_whitelist
                TileHint.PAUSE -> R.string.tile_pause
            }
        )
        // Before Android 10 a tile has one line of text, and it has to tell the truth as well.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) tile.subtitle = hint
        else tile.label = if (view.hint == TileHint.OFF) getString(R.string.tile_label) else hint
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) tile.stateDescription = hint
        tile.updateTile()
    }

    @SuppressLint("StartActivityAndCollapseDeprecated") // Only where the replacement does not exist.
    private fun openApp() {
        val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startActivityAndCollapse(PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE))
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }

    private companion object {
        const val TAG = "Strekoza/Tile"
    }
}
