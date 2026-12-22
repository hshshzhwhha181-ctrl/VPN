package app.strekoza.vpn

import android.webkit.JavascriptInterface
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

    @JavascriptInterface
    fun openExternal(url: String?) {
        val target = url?.takeIf { it.length <= MAX_INPUT } ?: return
        activity.runOnUiThread { activity.openExternal(target) }
    }

    companion object {
        const val NAME = "StrekozaAndroid"
        private const val MAX_INPUT = 4096
    }
}
