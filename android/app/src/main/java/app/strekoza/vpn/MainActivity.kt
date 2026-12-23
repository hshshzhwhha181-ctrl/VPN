package app.strekoza.vpn

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.StatusBarManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.Icon
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.withResumed
import androidx.webkit.WebViewAssetLoader
import app.strekoza.vpn.core.Invite
import app.strekoza.vpn.core.ServerRef
import app.strekoza.vpn.core.VpnEngine
import app.strekoza.vpn.core.VpnState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayInputStream

/**
 * The only screen: a WebView showing the shared app UI that is packaged in the APK's assets.
 * All VPN logic lives in [VpnEngine]; this class renders its state and forwards user intent.
 */
class MainActivity : ComponentActivity() {
    private val vpn: VpnEngine get() = (application as StrekozaApp).vpn

    private var webView: WebView? = null
    private var pageReady = false
    private var pageReadyAt = 0L

    private val consentLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            vpn.onConsentResult(result.resultCode == RESULT_OK)
        }

    // Whatever the answer is, the VPN works the same.
    private val notificationsLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        super.onCreate(savedInstanceState)

        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        setContentView(root)
        // The window is edge-to-edge and black; the page itself is kept clear of the system
        // bars, display cutouts and the keyboard, whatever the WebView version supports.
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            )
            view.updatePadding(left = bars.left, top = bars.top, right = bars.right, bottom = bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        val web = createWebView()
        if (web == null) {
            showWebViewMissing(root)
            return
        }
        webView = web
        root.addView(web, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        web.loadUrl(APP_URL)

        onBackPressedDispatcher.addCallback(this, backCallback)

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch {
                    vpn.state.collect(::pushState)
                }
                launch {
                    vpn.consentRequested.collect { requested -> if (requested) maybeAskForConsent() }
                }
                // The contract asks for a fresh state at least every 2 s while the tunnel is
                // active, even when nothing changed.
                launch {
                    while (true) {
                        delay(STATE_PUSH_INTERVAL_MS)
                        vpn.state.value.takeIf { it.tunnelActive }?.let(::pushState)
                    }
                }
            }
        }

        if (savedInstanceState == null) handleInvite(intent)
    }

    // ---- Back ---------------------------------------------------------------------------------

    private val backCallback = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() = onBack()
    }

    /**
     * Hardware / gesture "back". The page gets the first word: when it has something of its own
     * to close (a sheet, a sub-screen) its window.__strekozaOnBack() returns true and nothing
     * else happens. Otherwise - or when the page does not answer - the app leaves the screen.
     */
    private fun onBack() {
        val web = webView
        if (web == null || !pageReady) {
            leaveScreen()
            return
        }
        var answered = false
        val fallback = Runnable {
            if (!answered) {
                answered = true
                leaveScreen()
            }
        }
        // A page that is busy or broken must not be able to swallow "back" for good.
        web.postDelayed(fallback, BACK_ANSWER_TIMEOUT_MS)
        web.evaluateJavascript(BACK_SCRIPT) { result ->
            if (!answered) {
                answered = true
                web.removeCallbacks(fallback)
                if (result != "true") leaveScreen()
            }
        }
    }

    /**
     * "Back" on the main screen puts the app in the background instead of finishing it: with a
     * tunnel up it must not look like quitting the VPN, and without one the page keeps its state
     * for the next visit.
     */
    private fun leaveScreen() {
        if (isFinishing || isDestroyed) return
        moveTaskToBack(true)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleInvite(intent)
    }

    override fun onStart() {
        super.onStart()
        vpn.setUiVisible(true)
    }

    override fun onStop() {
        vpn.setUiVisible(false)
        super.onStop()
    }

    override fun onDestroy() {
        webView?.let {
            (it.parent as? FrameLayout)?.removeView(it)
            it.removeJavascriptInterface(WebBridge.NAME)
            it.destroy()
        }
        webView = null
        super.onDestroy()
    }

    // ---- WebView --------------------------------------------------------------------------------

    /** Null when the device has no usable WebView implementation (disabled or being updated). */
    @SuppressLint(
        "SetJavaScriptEnabled", // Only the app's own bundled pages are ever loaded.
        "ClickableViewAccessibility", // The listener only looks; the launcher shortcut does the same.
    )
    private fun createWebView(): WebView? {
        val web = try {
            WebView(this)
        } catch (e: RuntimeException) {
            Log.e(TAG, "WebView is unavailable", e)
            return null
        }
        web.setBackgroundColor(Color.BLACK)
        web.overScrollMode = WebView.OVER_SCROLL_NEVER
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            setGeolocationEnabled(false)
            // The page plays one muted loop behind its content, and nothing else.
            mediaPlaybackRequiresUserGesture = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) safeBrowsingEnabled = false
        }
        web.setOnTouchListener { view, event ->
            if (event.actionMasked == MotionEvent.ACTION_DOWN) reportPress = event.y < REPORT_AREA_DP * view.resources.displayMetrics.density
            false
        }
        web.setOnLongClickListener { reportPress.also { if (it) offerReport() } }
        web.webViewClient = AppWebViewClient()
        web.addJavascriptInterface(WebBridge(this, vpn), WebBridge.NAME)
        return web
    }

    private inner class AppWebViewClient : WebViewClient() {
        private val assets = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this@MainActivity))
            .addPathHandler("/appicon/", (application as StrekozaApp).controller.apps.iconHandler)
            .build()

        /**
         * The bundled UI is served from the APK under a fixed https origin. Every other http(s)
         * request is answered with an empty 403, so the page can never pull in remote content.
         */
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            if (isAppUrl(url)) return assets.shouldInterceptRequest(url) ?: blocked()
            return if (url.scheme == "data" || url.scheme == "blob" || url.scheme == "about") null else blocked()
        }

        /** Links leave the app: anything that is not the bundled UI opens in the system browser. */
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (isAppUrl(request.url)) return false
            if (request.isForMainFrame) openExternal(request.url.toString())
            return true
        }

        override fun onPageFinished(view: WebView, url: String) {
            pageReady = true
            pageReadyAt = SystemClock.uptimeMillis()
            pushState(vpn.state.value)
            maybeAskForConsent()
        }

        /** The renderer was killed (low memory) or crashed: rebuild the screen instead of dying. */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(TAG, "WebView renderer is gone, recreating the screen")
            recreate()
            return true
        }

        private fun isAppUrl(url: Uri): Boolean =
            url.scheme == "https" && url.host == WebViewAssetLoader.DEFAULT_DOMAIN

        private fun blocked() =
            WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))
    }

    /** Pushes the state to the page as the contract prescribes. */
    private fun pushState(state: VpnState) {
        if (!pageReady) return
        val json = literal(state.toJson(BuildConfig.VERSION_NAME).toString())
        webView?.evaluateJavascript("window.__strekozaOnState && window.__strekozaOnState($json)", null)
    }

    /**
     * JSON as it can be put into a script. org.json escapes all text; U+2028/2029 are the only
     * characters valid in JSON strings that older JavaScript engines reject inside a literal.
     */
    private fun literal(json: String): String = json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")

    // ---- Applications past the VPN, quick settings tile -----------------------------------------

    /** Hands the page the list of applications it asked for; see [WebBridge.requestApps]. */
    fun sendApps() {
        val controller = (application as StrekozaApp).controller
        lifecycleScope.launch {
            val json = try {
                withContext(Dispatchers.IO) { controller.apps.list(controller.bypassApps.packages).toString() }
            } catch (e: RuntimeException) {
                // The system service is in trouble. An empty list would be a lie, and saving it would
                // wipe the selection: the page says by itself that no answer has come.
                if (e is CancellationException) throw e
                Log.w(TAG, "The applications could not be listed", e)
                return@launch
            }
            webView?.evaluateJavascript("window.__strekozaOnApps && window.__strekozaOnApps(${literal(json)})", null)
        }
    }

    fun haptic(effect: Int) {
        webView?.performHapticFeedback(effect)
    }

    /**
     * The notification counts the minutes of a pause and can end it. Asked for with the first pause
     * and not before, when it is plain what for; after two refusals the system asks no more.
     */
    fun askForNotifications() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        try {
            notificationsLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } catch (e: RuntimeException) {
            Log.w(TAG, "The system does not ask for notifications", e)
        }
    }

    fun copyReport() {
        lifecycleScope.launch { Report.copy(this@MainActivity) }
    }

    /** The system's list of VPN apps, where "Always-on VPN" is switched on. */
    fun openVpnSettings() {
        try {
            startActivity(Intent(Settings.ACTION_VPN_SETTINGS))
        } catch (e: RuntimeException) {
            Log.w(TAG, "No VPN settings on this device", e)
            toast(R.string.vpn_settings_missing)
        }
    }

    /** Opens the system's own question whether to add the tile to the quick settings panel. */
    fun addTile() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val tile = ComponentName(this, VpnTileService::class.java)
        val icon = Icon.createWithResource(this, R.drawable.ic_stat_drone)
        try {
            getSystemService(StatusBarManager::class.java).requestAddTileService(tile, getString(R.string.tile_label), icon, mainExecutor) { result ->
                when (result) {
                    StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_NOT_ADDED -> Unit // The user said no.
                    StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ADDED -> toast(R.string.tile_added)
                    StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ALREADY_ADDED -> toast(R.string.tile_already_added)
                    else -> toast(R.string.tile_add_failed)
                }
            }
        } catch (e: RuntimeException) {
            Log.w(TAG, "The system does not take the tile", e)
            toast(R.string.tile_add_failed)
        }
    }

    private fun toast(message: Int) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()

    private fun showWebViewMissing(root: FrameLayout) {
        val padding = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, 32f, resources.displayMetrics).toInt()
        root.addView(
            TextView(this).apply {
                setText(R.string.webview_missing)
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                gravity = Gravity.CENTER
                setPadding(padding, padding, padding, padding)
            },
            FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT),
        )
    }

    // ---- Diagnostic report ------------------------------------------------------------------------

    /** The finger that is down now went down on the title at the top of the page. */
    private var reportPress = false

    /** A long press on the app's title; the launcher shortcut does the same (see [ReportActivity]). */
    private fun offerReport() {
        AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(R.string.report_title)
            .setMessage(R.string.report_message)
            .setPositiveButton(R.string.report_action) { _, _ -> lifecycleScope.launch { Report.copy(this@MainActivity) } }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    // ---- VPN consent ----------------------------------------------------------------------------

    /**
     * Opens the system "connection request" dialog when the engine asked for it: on the very
     * first launch (automatic connection) or after the user pressed connect. It waits until the
     * page is on screen so the user sees which app is asking and why.
     */
    private fun maybeAskForConsent() {
        if (!pageReady || !vpn.takeConsentRequest()) return
        lifecycleScope.launch {
            // Whoever has pressed the button on a page that has long been there is not kept waiting.
            delay(CONSENT_DELAY_MS - (SystemClock.uptimeMillis() - pageReadyAt))
            withResumed { launchConsentDialog() }
        }
    }

    private fun launchConsentDialog() {
        val intent = try {
            VpnService.prepare(this)
        } catch (e: RuntimeException) {
            Log.w(TAG, "VpnService.prepare failed", e)
            vpn.onConsentUnavailable()
            return
        }
        if (intent == null) {
            vpn.onConsentResult(granted = true)
            return
        }
        try {
            consentLauncher.launch(intent)
            vpn.onConsentDialogShown()
        } catch (e: ActivityNotFoundException) {
            vpn.onConsentUnavailable()
        }
    }

    // ---- Links ------------------------------------------------------------------------------------

    /** Opens a link outside the app. Only web and mail links are accepted. */
    fun openExternal(url: String) {
        val uri = url.toUri()
        if (uri.scheme?.lowercase() !in EXTERNAL_SCHEMES) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * Handles strekoza://connect?server=...&key=... links. Any web page can fire such a link, and
     * the server it names would carry all of the device's traffic, so nothing changes until the
     * user has confirmed the exact host.
     */
    private fun handleInvite(intent: Intent?) {
        val data = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.data ?: return
        if (!data.scheme.equals(Invite.DEEP_LINK_SCHEME, ignoreCase = true)) return
        val server = Invite.parse(data.toString())
        if (server == null) {
            Toast.makeText(this, R.string.invite_invalid, Toast.LENGTH_LONG).show()
            return
        }
        confirmInvite(server)
    }

    private fun confirmInvite(server: ServerRef) {
        val message = buildString {
            append(getString(R.string.invite_message, server.displayHost))
            if (server.url.startsWith("http://")) append("\n\n").append(getString(R.string.invite_insecure))
        }
        AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(R.string.invite_title)
            .setMessage(message)
            .setPositiveButton(R.string.invite_confirm) { _, _ -> vpn.useServer(server) }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private companion object {
        const val TAG = "Strekoza/Main"
        const val APP_URL = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}/assets/app/index.html"
        const val STATE_PUSH_INTERVAL_MS = 2_000L
        const val CONSENT_DELAY_MS = 900L

        /** Height of the page's title bar. Below it are buttons, where a slow press must stay a press. */
        const val REPORT_AREA_DP = 56f
        const val BACK_ANSWER_TIMEOUT_MS = 400L

        /** The contract's expression; WebView hands back its value as JSON text, "true" when the page handled "back". */
        const val BACK_SCRIPT = "(window.__strekozaOnBack ? window.__strekozaOnBack() : false)"
        val EXTERNAL_SCHEMES = setOf("https", "http", "mailto")
    }
}
