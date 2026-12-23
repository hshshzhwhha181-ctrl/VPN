package app.strekoza.vpn

import android.os.Build
import android.view.HapticFeedbackConstants
import android.webkit.JavascriptInterface
import app.strekoza.vpn.core.BypassApps
import app.strekoza.vpn.core.VpnEngine

/**
 * The object the web UI sees as `window.StrekozaAndroid`.
 *
 * WebView calls these methods on its own "JavaBridge" thread. Each one only validates its
 * arguments and hands over: the engine runs commands on its own dispatcher, and anything
 * that touches the activity is posted to the main thread.
 */
class WebBridge(private val activity: MainActivity, private val vpn: VpnEngine) {

    /** @return the current State as JSON text. */
    @JavascriptInterface
    fun getState(): String = vpn.state.value.toJson(BuildConfig.VERSION_NAME).toString()

    @JavascriptInterface
    fun connect() {
        vpn.connect()
    }

    @JavascriptInterface
    fun disconnect() {
        vpn.disconnect()
    }

    @JavascriptInterface
    fun setAutoConnect(enabled: Boolean) {
        vpn.setAutoConnect(enabled)
    }

    /** @param enrollKey "" when the invite carries no key. */
    @JavascriptInterface
    fun setServer(url: String?, enrollKey: String?) {
        // Oversized input is refused by the parser; trimming here only bounds the work it does.
        vpn.setServer(url.orEmpty().take(MAX_INPUT), enrollKey.orEmpty().take(MAX_INPUT))
    }

    /** @param url one of State.servers[].url to pin that server; "" for automatic selection. */
    @JavascriptInterface
    fun selectServer(url: String?) {
        vpn.selectServer(url.orEmpty().take(MAX_INPUT))
    }

    @JavascriptInterface
    fun refreshServers() {
        vpn.refreshServers()
    }

    /** Measures every server, in any state; the results arrive with State.servers[]. */
    @JavascriptInterface
    fun testServers() {
        vpn.testServers()
    }

    @JavascriptInterface
    fun setAdblock(enabled: Boolean) {
        vpn.setAdblock(enabled)
    }

    @JavascriptInterface
    fun setHoldOnBreak(enabled: Boolean) {
        vpn.setHoldOnBreak(enabled)
    }

    /** Answered with `window.__strekozaOnApps([{ id, label, recommended, selected }])`. */
    @JavascriptInterface
    fun requestApps() {
        activity.runOnUiThread { activity.sendApps() }
    }

    /** @param packages JSON array of the ids to let past the VPN; anything else changes nothing. */
    @JavascriptInterface
    fun setBypassApps(enabled: Boolean, packages: String?) {
        val chosen = BypassApps.parse(packages.orEmpty().take(MAX_APPS_INPUT), activity.packageName) ?: return
        vpn.setBypassApps(enabled, chosen)
    }

    /** Offers the quick settings tile; only where State.features names "tile". */
    @JavascriptInterface
    fun addTile() {
        activity.runOnUiThread { activity.addTile() }
    }

    /** Switches the VPN off for so many minutes. */
    @JavascriptInterface
    fun pause(minutes: Int) {
        vpn.pause(minutes * 60_000L)
        activity.runOnUiThread { activity.askForNotifications() }
    }

    /** Puts the diagnostic report on the clipboard; see [Report]. */
    @JavascriptInterface
    fun copyReport() {
        activity.runOnUiThread { activity.copyReport() }
    }

    @JavascriptInterface
    fun openVpnSettings() {
        activity.runOnUiThread { activity.openVpnSettings() }
    }

    @JavascriptInterface
    fun openExternal(url: String?) {
        val target = url?.takeIf { it.length <= MAX_INPUT } ?: return
        activity.runOnUiThread { activity.openExternal(target) }
    }

    /** A short knock under the finger; the phone's own setting may silence it. */
    @JavascriptInterface
    fun haptic(kind: String?) {
        val effect = when {
            kind == "tap" -> HapticFeedbackConstants.VIRTUAL_KEY
            Build.VERSION.SDK_INT < Build.VERSION_CODES.R -> HapticFeedbackConstants.LONG_PRESS
            kind == "on" -> HapticFeedbackConstants.CONFIRM
            else -> HapticFeedbackConstants.REJECT
        }
        activity.runOnUiThread { activity.haptic(effect) }
    }

    companion object {
        const val NAME = "StrekozaAndroid"
        private const val MAX_INPUT = 4096
        private const val MAX_APPS_INPUT = 256 * 1024
    }
}
