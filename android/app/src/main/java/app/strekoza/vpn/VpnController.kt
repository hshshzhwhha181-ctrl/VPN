package app.strekoza.vpn

import android.app.ActivityManager
import android.content.Context
import android.content.pm.PackageManager
import android.net.VpnService
import android.os.Build
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import app.strekoza.vpn.core.BakedConfig
import app.strekoza.vpn.core.ConsentRequiredException
import app.strekoza.vpn.core.DirectChoice
import app.strekoza.vpn.core.DirectPlan
import app.strekoza.vpn.core.EnrollClient
import app.strekoza.vpn.core.Enrollment
import app.strekoza.vpn.core.ErrorCode
import app.strekoza.vpn.core.EventLog
import app.strekoza.vpn.core.InfoClient
import app.strekoza.vpn.core.Knock
import app.strekoza.vpn.core.NetworkType
import app.strekoza.vpn.core.Ping
import app.strekoza.vpn.core.ServerLabel
import app.strekoza.vpn.core.ServerRef
import app.strekoza.vpn.core.SiteClient
import app.strekoza.vpn.core.SiteLearner
import app.strekoza.vpn.core.Status
import app.strekoza.vpn.core.TcpPing
import app.strekoza.vpn.core.TunnelConfig
import app.strekoza.vpn.core.TunnelOptions
import app.strekoza.vpn.core.TunnelStats
import app.strekoza.vpn.core.VpnEngine
import app.strekoza.vpn.core.VpnError
import app.strekoza.vpn.core.VpnFailure
import app.strekoza.vpn.core.VpnPlatform
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.amnezia.awg.backend.BackendException
import org.amnezia.awg.backend.GoBackend
import org.amnezia.awg.backend.Tunnel
import org.amnezia.awg.config.BadConfigException
import org.amnezia.awg.config.Config
import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyFormatException
import org.amnezia.awg.crypto.KeyPair
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.TimeoutException
import kotlin.random.Random

/**
 * The process-wide owner of the VPN on Android: the AmneziaWG [GoBackend], the single "strekoza"
 * tunnel, the stored settings and secrets. One instance lives for the whole process (created by
 * [StrekozaApp]).
 *
 * The decisions - when to enroll, connect, repair, give up - are made by [engine], which is
 * plain Kotlin and tested on the JVM. This class is the Android half behind [VpnPlatform]:
 * blocking work (the backend, key storage) is done here, on the IO dispatcher where it blocks.
 */
class VpnController(context: Context, private val baked: BakedConfig) : VpnPlatform {
    private val context = context.applicationContext
    private val prefs = Prefs(this.context)
    private val secrets = SecretStore(this.context)
    private val network = NetworkWatcher(this.context, onChange = { engine.onNetworkChanged() }, onDescribed = { engine.onNetworkDescribed() })
    private val backend = lazy { TunnelService.backend(this.context) }

    /** From before a tunnel comes up until after it is gone. */
    @Volatile
    private var tunnelRunning = false
    private val outside: OutsideTunnel = OutsideTunnel(::tunnelRunning, network::current)

    /** The address of this device in the tunnel that is up. */
    @Volatile
    private var tunnelAddress: String? = null

    /** The applications of this device, for the settings. */
    val apps = InstalledApps(this.context)
    private val background = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** What goes past the tunnel. */
    val directAccess = DirectAccess(this.context, prefs, apps, background, { tunnelAddress }, onChange = { engine.onDirectChanged(it) })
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
        sites = SiteClient(open = outside::open),
        bakedLocations = baked.locations(),
    )

    init {
        network.start()
        background.launch {
            directAccess.start()
            // The first tunnel may be on its way already; whoever comes first makes the plan.
            directAccess.plan()
            SiteLearner(directAccess).run(
                connected = engine.state.map { it.status == Status.CONNECTED },
                own = engine.state.map { state -> state.direct?.takeIf { it.enabled && !it.blocked }?.own.orEmpty() },
            )
        }
    }

    // ---- Settings and secrets ---------------------------------------------------------------

    override var autoConnect: Boolean by prefs::autoConnect
    override var userDisconnected: Boolean by prefs::userDisconnected
    override var consentPrompted: Boolean by prefs::consentPrompted
    override var customServer: ServerRef? by prefs::customServer
    override var learnedServers: List<String> by prefs::learnedServers
    override var serverLabels: Map<String, ServerLabel> by prefs::serverLabels
    override var askServersAt: Long? by prefs::askServersAt
    override var pinnedServer: String? by prefs::pinnedServer
    override var lastServer: String? by prefs::lastServer
    override var adblock: Boolean by prefs::adblock
    override var pausedUntil: Long? by prefs::pausedUntil
    override var direct: DirectChoice by directAccess::choice
    override var holdOnBreak: Boolean by prefs::holdOnBreak
    override var knockTrust: Int by prefs::knockTrust

    override val features: List<String>
        // Before Android 13 an app cannot offer its tile; the user finds it in the panel's own editor.
        get() = listOfNotNull("adblock", "direct", "hold", "tile".takeIf { Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU }, "alwaysOn", "report", "pause")

    override suspend fun directPlan(): DirectPlan = directAccess.plan()

    override fun readSecret(name: String): String? = secrets.read(name)

    override fun writeSecret(name: String, value: String) {
        secrets.write(name, value)
    }

    override fun removeSecret(name: String) = secrets.remove(name)

    // ---- System -----------------------------------------------------------------------------

    override val online: Boolean get() = network.online

    override val networkType: NetworkType? get() = network.type

    override fun uptimeMs(): Long = SystemClock.uptimeMillis()

    override fun wallMs(): Long = System.currentTimeMillis()

    override val deviceName: String
        get() {
            val model = Build.MODEL.orEmpty().trim()
            val maker = Build.MANUFACTURER.orEmpty().trim()
            val name = if (model.startsWith(maker, ignoreCase = true)) model else "$maker $model"
            return name.filterNot { it.isISOControl() }.trim().take(64).ifEmpty { "Android" }
        }

    override fun errorText(code: ErrorCode): VpnError = ErrorText.of(context, code, network.type)

    /** What happened lately, for the diagnostic report. */
    val events = EventLog()

    override fun log(message: String, cause: Throwable?) {
        events.add(wallMs(), message, cause)
        // Network errors are everyday life; their stack traces would drown the rest of the log.
        if (cause == null || cause is IOException) Log.w(TAG, EventLog.describe(message, cause)) else Log.w(TAG, message, cause)
    }

    /** What must never appear in a report even if it found its way into a log line. */
    fun reportSecrets(): List<String> = baked.servers().mapNotNull { it.enrollKey } + listOfNotNull(customServer?.enrollKey)

    override fun hasVpnConsent(): Boolean = try {
        VpnService.prepare(context) == null
    } catch (e: RuntimeException) {
        Log.w(TAG, "VpnService.prepare failed", e)
        false
    }

    override fun ownsVpnSlot(): Boolean = outside.allowed()

    /**
     * VpnService.isAlwaysOn() is, like protect(), a question to the system that needs no running
     * service (see [OutsideTunnel]). VpnManagerService answers it only to the owner of a VPN that is
     * up. Before Android 10 the setting itself is readable; it is not for apps that target 12+ on 12+.
     */
    override val alwaysOn: Boolean
        get() = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) VpnService().isAlwaysOn
            else Settings.Secure.getString(context.contentResolver, "always_on_vpn_app") == context.packageName
        } catch (e: RuntimeException) {
            Log.w(TAG, "Always-on state unknown", e)
            false
        }

    // ---- AmneziaWG backend --------------------------------------------------------------------

    /** The tunnel library takes a moment to load. While a server is asked whether it is needed there is time for that. */
    override suspend fun knock(identity: KeyPair, enrollment: Enrollment, timeoutMs: Long, patient: Boolean): Knock {
        if (!backend.isInitialized()) {
            background.launch {
                try {
                    backend.value
                } catch (e: LinkageError) {
                    // tunnelUp() will find the same, and report it.
                    Log.w(TAG, "The tunnel library cannot be loaded", e)
                }
            }
        }
        return outside.knock(identity, enrollment, timeoutMs, patient)
    }

    override suspend fun tunnelUp(identity: KeyPair, enrollment: Enrollment, options: TunnelOptions) {
        // Parameters the library refuses are reported as a final BAD_RESPONSE; the engine then
        // forgets the stored enrollment they came from.
        val config = try {
            TunnelConfig.build(identity, enrollment, options)
        } catch (e: BadConfigException) {
            throw VpnFailure(ErrorCode.BAD_RESPONSE, retryable = false, cause = e)
        } catch (e: KeyFormatException) {
            throw VpnFailure(ErrorCode.BAD_RESPONSE, retryable = false, cause = e)
        }
        tunnelRunning = true
        tunnelAddress = enrollment.assignedIp
        try {
            withContext(Dispatchers.IO) {
                val servers = baked.servers().map { it.url } + learnedServers + listOfNotNull(customServer?.url)
                TunnelService.routes = options.direct.routes(enrollment.address6 != null, never = TunnelConfig.alwaysInside(enrollment, options, servers))
                startTunnel(config)
            }
        } catch (e: BackendException) {
            log("AmneziaWG: ${e.reason}", e.cause)
            throw when (e.reason) {
                BackendException.Reason.VPN_NOT_AUTHORIZED -> ConsentRequiredException()
                BackendException.Reason.DNS_RESOLUTION_FAILURE -> VpnFailure(ErrorCode.DNS, retryable = true, cause = e)
                else -> VpnFailure(ErrorCode.TUNNEL, retryable = true, cause = e)
            }
        } catch (e: CancellationException) {
            throw e // it is an IllegalStateException, too
        } catch (e: IllegalStateException) {
            // Android refused to start the VPN service because the app is in the background
            // (the tunnel was down for too long). Opening the app resumes the connection.
            throw VpnFailure(ErrorCode.BACKGROUND_START, retryable = false, cause = e)
        } catch (e: SecurityException) {
            throw VpnFailure(ErrorCode.BACKGROUND_START, retryable = false, cause = e)
        } catch (e: PackageManager.NameNotFoundException) {
            // An excluded application was removed this very moment. The engine tries again without it.
            directAccess.forgetApps()
            throw VpnFailure(ErrorCode.TUNNEL, retryable = true, cause = e)
        } catch (e: LinkageError) {
            // The native AmneziaWG library could not be loaded on this device.
            throw VpnFailure(ErrorCode.TUNNEL, retryable = false, cause = e)
        }
    }

    /**
     * GoBackend gives its service two seconds to start. The service starts on the main thread,
     * which may be busy for longer when the app itself has just been started; it is on its way
     * all the same, so waiting on is better than reporting that the VPN does not work.
     */
    private fun CoroutineScope.startTunnel(config: Config) {
        var attempt = 1
        while (true) {
            try {
                backend.value.setState(tunnel, Tunnel.State.UP, config)
                return
            } catch (e: BackendException) {
                if (e.cause !is TimeoutException || attempt++ >= SERVICE_START_ATTEMPTS) throw e
                Log.i(TAG, "The VPN service takes its time to start")
                ensureActive()
            }
        }
    }

    /**
     * GoBackend could swap configurations in a single call, but that reuses a VpnService instance
     * Android may be tearing down at that very moment. So a restart is always "down, wait for
     * the old service to be gone, up", and the waiting is part of going down.
     */
    override suspend fun tunnelDown() {
        if (!backend.isInitialized()) {
            tunnelRunning = false
            return
        }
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
            tunnelRunning = false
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
        return services.any { it.service.className == TunnelService::class.java.name }
    }

    override suspend fun tunnelStats(serverKey: Key): TunnelStats? = withContext(Dispatchers.IO) {
        if (!backend.isInitialized()) return@withContext null
        backend.value.getStatistics(tunnel).peer(serverKey)?.let { peer ->
            TunnelStats(peer.rxBytes(), peer.txBytes(), peer.latestHandshakeEpochMillis().takeIf { it > 0 })
        }
    }

    /**
     * A DNS question about the root zone, the smallest packet a name server answers. The socket is
     * deliberately not protected: like any other app's it goes into the tunnel. It stays open for
     * a moment, because an answer that hits a closed port makes the kernel send an ICMP error, and
     * that would look like new traffic waiting for an answer.
     */
    override fun poke(address: String) {
        background.launch {
            try {
                DatagramSocket().use { socket ->
                    val id = Random.nextBytes(2)
                    val question = id + byteArrayOf(1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1)
                    socket.send(DatagramPacket(question, question.size, InetAddress.getByName(address), DNS_PORT))
                    socket.soTimeout = POKE_LINGER_MS
                    socket.receive(DatagramPacket(ByteArray(512), 512))
                }
            } catch (_: IOException) {
                // No answer, or nowhere to send to. The engine reads the byte counters instead.
            } catch (_: SecurityException) {
                // The network is denied to this app; see cancellable() in Http.kt.
            }
        }
    }

    override suspend fun pingServer(url: String, timeoutMs: Int): Ping = outside.ping(url, timeoutMs)

    /** The socket is not protected: like any other app's it goes into the tunnel, as in [poke]. */
    override suspend fun pingThroughTunnel(address: String, timeoutMs: Int): Ping =
        TcpPing.measure(InetSocketAddress(address, DNS_PORT), timeoutMs)

    private companion object {
        const val DNS_PORT = 53
        const val POKE_LINGER_MS = 5_000
        const val TAG = "Strekoza/Vpn"
        const val SERVICE_STOP_TIMEOUT_MS = 2_000L
        const val SERVICE_START_ATTEMPTS = 4
    }
}
