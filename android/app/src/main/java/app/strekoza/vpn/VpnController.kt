package app.strekoza.vpn

import android.app.ActivityManager
import android.content.Context
import android.net.VpnService
import android.os.Build
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import app.strekoza.vpn.core.BakedConfig
import app.strekoza.vpn.core.ConsentRequiredException
import app.strekoza.vpn.core.EnrollClient
import app.strekoza.vpn.core.Enrollment
import app.strekoza.vpn.core.ErrorCode
import app.strekoza.vpn.core.InfoClient
import app.strekoza.vpn.core.ServerRef
import app.strekoza.vpn.core.TunnelConfig
import app.strekoza.vpn.core.TunnelStats
import app.strekoza.vpn.core.VpnEngine
import app.strekoza.vpn.core.VpnError
import app.strekoza.vpn.core.VpnFailure
import app.strekoza.vpn.core.VpnPlatform
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.amnezia.awg.backend.BackendException
import org.amnezia.awg.backend.GoBackend
import org.amnezia.awg.backend.Tunnel
import org.amnezia.awg.config.BadConfigException
import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyFormatException
import org.amnezia.awg.crypto.KeyPair

/**
 * The process-wide owner of the VPN on Android: the AmneziaWG [GoBackend], the single "strekoza"
 * tunnel, the stored settings and secrets. One instance lives for the whole process (created by
 * [StrekozaApp]).
 *
 * The decisions - when to enroll, connect, repair, give up - are made by [engine], which is
 * plain Kotlin and tested on the JVM. This class is the Android half behind [VpnPlatform]:
 * blocking work (the backend, key storage) is done here, on the IO dispatcher where it blocks.
 */
class VpnController(context: Context, baked: BakedConfig) : VpnPlatform {
    private val context = context.applicationContext
    private val prefs = Prefs(this.context)
    private val secrets = SecretStore(this.context)
    private val network = NetworkWatcher(this.context) { engine.onNetworkChanged() }
    private val backend = lazy { GoBackend(this.context) }
    private val enrollClient = EnrollClient()
    private val infoClient = InfoClient()

    private val tunnel = object : Tunnel {
        override fun getName(): String = TunnelConfig.TUNNEL_NAME

        override fun onStateChange(newState: Tunnel.State) {
            // Our own setState() calls run on the IO dispatcher. A DOWN delivered on the main
            // thread comes from VpnService.onDestroy(): the system took the VPN away (another
            // VPN app connected, or the user disconnected it in the system settings).
            if (newState == Tunnel.State.DOWN && Looper.myLooper() == Looper.getMainLooper()) {
                engine.onTunnelRevoked()
            }
        }
    }

    val engine = VpnEngine(
        // One thread at a time, as the engine requires.
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1)),
        platform = this,
        enroller = { request -> enrollClient.enroll(request) },
        prober = infoClient,
        bakedServers = baked.servers(),
        pinnedServerKeys = baked.pinnedKeys(),
    )

    init {
        network.start()
    }

    // ---- Settings and secrets ---------------------------------------------------------------

    override var autoConnect: Boolean by prefs::autoConnect
    override var userDisconnected: Boolean by prefs::userDisconnected
    override var consentPrompted: Boolean by prefs::consentPrompted
    override var customServer: ServerRef? by prefs::customServer
    override var learnedServers: List<String> by prefs::learnedServers
    override var pinnedServer: String? by prefs::pinnedServer
    override var lastServer: String? by prefs::lastServer

    override fun readSecret(name: String): String? = secrets.read(name)

    override fun writeSecret(name: String, value: String) {
        secrets.write(name, value)
    }

    override fun removeSecret(name: String) = secrets.remove(name)

    // ---- System -----------------------------------------------------------------------------

    override val online: Boolean get() = network.online

    override fun uptimeMs(): Long = SystemClock.uptimeMillis()

    override fun wallMs(): Long = System.currentTimeMillis()

    override val deviceName: String
        get() {
            val model = Build.MODEL.orEmpty().trim()
            val maker = Build.MANUFACTURER.orEmpty().trim()
            val name = if (model.startsWith(maker, ignoreCase = true)) model else "$maker $model"
            return name.filterNot { it.isISOControl() }.trim().take(64).ifEmpty { "Android" }
        }

    override fun errorText(code: ErrorCode): VpnError = ErrorText.of(context, code)

    override fun log(message: String, cause: Throwable?) {
        Log.w(TAG, message, cause)
    }

    override fun hasVpnConsent(): Boolean = try {
        VpnService.prepare(context) == null
    } catch (e: RuntimeException) {
        Log.w(TAG, "VpnService.prepare failed", e)
        false
    }

    // ---- AmneziaWG backend --------------------------------------------------------------------

    override suspend fun tunnelUp(identity: KeyPair, enrollment: Enrollment) {
        // Parameters the library refuses are reported as a final BAD_RESPONSE; the engine then
        // forgets the stored enrollment they came from.
        val config = try {
            TunnelConfig.build(identity, enrollment)
        } catch (e: BadConfigException) {
            throw VpnFailure(ErrorCode.BAD_RESPONSE, retryable = false, cause = e)
        } catch (e: KeyFormatException) {
            throw VpnFailure(ErrorCode.BAD_RESPONSE, retryable = false, cause = e)
        }
        try {
            withContext(Dispatchers.IO) { backend.value.setState(tunnel, Tunnel.State.UP, config) }
        } catch (e: BackendException) {
            throw when (e.reason) {
                BackendException.Reason.VPN_NOT_AUTHORIZED -> ConsentRequiredException()
                BackendException.Reason.DNS_RESOLUTION_FAILURE -> VpnFailure(ErrorCode.DNS, retryable = true, cause = e)
                else -> VpnFailure(ErrorCode.TUNNEL, retryable = true, cause = e)
            }
        } catch (e: IllegalStateException) {
            // Android refused to start the VPN service because the app is in the background
            // (the tunnel was down for too long). Opening the app resumes the connection.
            throw VpnFailure(ErrorCode.BACKGROUND_START, retryable = false, cause = e)
        } catch (e: SecurityException) {
            throw VpnFailure(ErrorCode.BACKGROUND_START, retryable = false, cause = e)
        } catch (e: LinkageError) {
            // The native AmneziaWG library could not be loaded on this device.
            throw VpnFailure(ErrorCode.TUNNEL, retryable = false, cause = e)
        }
    }

    /**
     * GoBackend could swap configurations in a single call, but that reuses a VpnService instance
     * Android may be tearing down at that very moment. So a restart is always "down, wait for
     * the old service to be gone, up", and the waiting is part of going down.
     */
    override suspend fun tunnelDown() {
        if (!backend.isInitialized()) return
        withContext(NonCancellable) {
            val wasUp = withContext(Dispatchers.IO) {
                try {
                    val running = backend.value.getState(tunnel) == Tunnel.State.UP
                    backend.value.setState(tunnel, Tunnel.State.DOWN, null)
                    running
                } catch (e: Exception) {
                    Log.w(TAG, "Tunnel teardown failed", e)
                    true
                }
            }
            if (wasUp) awaitVpnServiceStopped()
        }
    }

    /**
     * After a tunnel goes down, GoBackend's VpnService stops itself asynchronously. Starting the
     * tunnel again before that finished would attach it to the dying instance.
     */
    private suspend fun awaitVpnServiceStopped() {
        withTimeoutOrNull(SERVICE_STOP_TIMEOUT_MS) {
            while (isVpnServiceRunning()) delay(50)
        }
        delay(100)
        // Let a Service.onDestroy() that is already queued on the main thread run first.
        withContext(Dispatchers.Main) { }
    }

    private fun isVpnServiceRunning(): Boolean {
        val manager = context.getSystemService(ActivityManager::class.java)
        // Deprecated for inspecting other apps; it still reports the caller's own services.
        @Suppress("DEPRECATION")
        val services = manager.getRunningServices(Int.MAX_VALUE)
        return services.any { it.service.className == GoBackend.VpnService::class.java.name }
    }

    override suspend fun tunnelStats(serverKey: Key): TunnelStats? = withContext(Dispatchers.IO) {
        if (!backend.isInitialized()) return@withContext null
        backend.value.getStatistics(tunnel).peer(serverKey)?.let { peer ->
            TunnelStats(peer.rxBytes(), peer.txBytes(), peer.latestHandshakeEpochMillis().takeIf { it > 0 })
        }
    }

    private companion object {
        const val TAG = "Strekoza/Vpn"
        const val SERVICE_STOP_TIMEOUT_MS = 2_000L
    }
}
