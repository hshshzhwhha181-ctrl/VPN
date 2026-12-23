package app.strekoza.vpn

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.database.ContentObserver
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.AtomicFile
import android.util.Log
import androidx.core.content.ContextCompat
import app.strekoza.vpn.core.DirectChoice
import app.strekoza.vpn.core.DirectGroup
import app.strekoza.vpn.core.DirectList
import app.strekoza.vpn.core.DirectPage
import app.strekoza.vpn.core.DirectPlan
import app.strekoza.vpn.core.IpRanges
import app.strekoza.vpn.core.LearnedAddresses
import app.strekoza.vpn.core.SiteNames
import app.strekoza.vpn.core.SiteTrust
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * The Android half of the white list: what this device has to say about what goes past the tunnel,
 * and the plan made of it (see [DirectPlan]). The plan is made ahead, in the background: reading the
 * list and choosing from it takes a phone a good part of the time in which a tunnel comes up.
 *
 * @param scope for work that blocks a thread
 * @param tunnelAddress the address this device has in the tunnel that is up
 * @param onChange something other than the user's choice has changed the plan; with an application
 *   if that has been removed
 */
class DirectAccess(
    context: Context,
    private val prefs: Prefs,
    private val apps: InstalledApps,
    private val scope: CoroutineScope,
    private val tunnelAddress: () -> String?,
    private val onChange: (removed: String?) -> Unit,
) : SiteNames {
    private val context = context.applicationContext
    private val connectivity = this.context.getSystemService(ConnectivityManager::class.java)
    private val file = AtomicFile(File(this.context.filesDir, "direct-sites.json"))

    private val list: DirectList by lazy {
        try {
            DirectList.parse(raw(R.raw.direct).decodeToString())
        } catch (e: JSONException) {
            Log.w(TAG, "The white list is damaged", e)
            DirectList.EMPTY
        }
    }
    private val trust by lazy { SiteTrust(list, russia = { IpRanges.parse(raw(R.raw.ru_networks)) }, cdn = { IpRanges.parse(raw(R.raw.cdn_networks)) }) }

    private val turn = Mutex()

    /** Counts what may change the plan, so that one made of old news is not taken for a new one. */
    private val changes = AtomicInteger()
    private var ready: Pair<Int, DirectPlan>? = null

    /** The same for the applications of this device alone, which take longer to ask for. */
    private val appChanges = AtomicInteger()

    @Volatile
    private var installed: Pair<Int, Set<String>>? = null

    @Volatile
    private var learned: LearnedAddresses? = null

    /** Not for the main thread. */
    fun start() {
        watchApps()
        watchLockdown()
    }

    var choice: DirectChoice
        get() = prefs.direct
        set(value) {
            prefs.direct = value.keeping(prefs.direct, present().orEmpty())
            changes.incrementAndGet()
        }

    suspend fun plan(): DirectPlan = turn.withLock {
        val version = changes.get()
        ready?.takeIf { it.first == version }?.second ?: withContext(Dispatchers.IO) {
            prefs.migrateDirect(list)
            val present = present()
            val plan = make(prefs.direct, present.orEmpty(), lockdown).prepare()
            // A list of applications that could not be read is read again for the next tunnel.
            ready = if (present != null) version to plan else null
            plan
        }
    }

    /** What the page shows; takes a second or two on a phone with many applications. */
    suspend fun page(): JSONObject = withContext(Dispatchers.IO) {
        plan()
        val choice = prefs.direct
        // The page has the switches, so it is told what each of them would do.
        val everything = make(choice.copy(enabled = true, groups = DirectGroup.ALL), present().orEmpty(), lockdown = false)
        val shown = apps.list()
        // Not every change is announced: one that was disabled and is enabled again, for example.
        if (shown.mapTo(HashSet()) { it.id }.minus(context.packageName) != present()) {
            appChanges.incrementAndGet()
            changed()
        }
        DirectPage.toJson(list, choice, everything.domains(), shown, context.packageName)
    }

    private fun make(choice: DirectChoice, present: Set<String>, lockdown: Boolean): DirectPlan =
        DirectPlan.of(choice, list, present, lockdown, Build.VERSION.SDK_INT, known(), trust, today())

    private fun changed(removed: String? = null) {
        changes.incrementAndGet()
        onChange(removed)
    }

    /** The system did not know an application of the plan. The next one is made of a new list. */
    fun forgetApps() {
        appChanges.incrementAndGet()
        changes.incrementAndGet()
    }

    // ---- Applications -----------------------------------------------------------------------

    private fun present(): Set<String>? {
        // One that is installed while the others are being listed is not in this list.
        val version = appChanges.get()
        return installed?.takeIf { it.first == version }?.second ?: try {
            apps.launchable().minus(context.packageName).also { installed = version to it }
        } catch (e: RuntimeException) {
            Log.w(TAG, "The applications could not be listed", e)
            null
        }
    }

    /** An application of the list that is installed now is to work now, not after the next restart of the tunnel. */
    private fun watchApps() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_PACKAGE_ADDED)
            addAction(Intent.ACTION_PACKAGE_REMOVED)
            addDataScheme("package")
        }
        // These come from the system, which reaches a receiver that is not exported as well.
        ContextCompat.registerReceiver(context, packages, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    private val packages = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            // An update takes an application away and puts it back, and the tunnel never notices.
            if (intent.getBooleanExtra(Intent.EXTRA_REPLACING, false)) return
            appChanges.incrementAndGet()
            changed(removed = intent.data?.schemeSpecificPart?.takeIf { intent.action == Intent.ACTION_PACKAGE_REMOVED })
        }
    }

    // ---- "Block connections without VPN" ------------------------------------------------------

    /**
     * The one setting of Always-on VPN that every app may read, on every version of Android and with
     * no tunnel up. VpnService.isLockdownEnabled() would only answer once the tunnel is up.
     */
    private val lockdown: Boolean
        get() = try {
            Settings.Secure.getInt(context.contentResolver, LOCKDOWN_SETTING, 0) == 1
        } catch (e: RuntimeException) {
            Log.w(TAG, "Lockdown state unknown", e)
            false
        }

    /** The switch may be moved while the tunnel is up, and nobody tells the VPN app about it. */
    private fun watchLockdown() {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) = changed()
        }
        try {
            context.contentResolver.registerContentObserver(Settings.Secure.getUriFor(LOCKDOWN_SETTING), false, observer)
        } catch (e: RuntimeException) {
            Log.w(TAG, "Lockdown changes go unnoticed", e)
        }
    }

    // ---- Addresses of the sites ---------------------------------------------------------------

    /**
     * The network of the tunnel, provided that it is the one of this app: another VPN app may have
     * taken over a moment ago. Asking a [Network] object keeps the questions where they belong: when
     * that network is gone, there is an error and not an answer from the network below.
     */
    override fun tunnel(): Network? {
        val own = tunnelAddress() ?: return null
        return try {
            connectivity.activeNetwork
                ?.takeIf { connectivity.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true }
                ?.takeIf { connectivity.getLinkProperties(it)?.linkAddresses.orEmpty().any { a -> a.address.hostAddress == own } }
        } catch (e: RuntimeException) {
            // Android answers this with a SecurityException at times (androidx.work catches it as well, see
            // b/163342798), and nothing about a list is worth a crash that takes the tunnel along.
            Log.w(TAG, "The network could not be described", e)
            null
        }
    }

    /** Whoever loses patience leaves the thread to its fate: the system may think about a name for half a minute. */
    override suspend fun resolve(tunnel: Any, host: String): List<InetAddress>? = scope.async {
        try {
            (tunnel as Network).getAllByName(host).asList()
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            // The network is denied to this app; see cancellable() in Http.kt.
            null
        }
    }.await()

    override suspend fun due(): List<String>? = if (known().round == today()) null else plan().ask()

    override suspend fun unknown(sites: List<String>): List<String> = sites.filter { !known().knows(it, today()) }

    override suspend fun learn(answers: Map<String, List<InetAddress>>, own: List<String>, round: Boolean) {
        val mine = prefs.direct.own
        val names = list.services.flatMapTo(HashSet()) { it.ask } + mine.flatMap(DirectPlan::namesOf)
        val now = known().plus(answers, names, own, round, today())
        learned = now
        // First, because whoever has asked may give up while the file is being written.
        changed()
        store(now)
    }

    private fun known(): LearnedAddresses = learned ?: try {
        LearnedAddresses.restore(file.readFully().decodeToString())
    } catch (_: IOException) {
        LearnedAddresses.NONE
    }.also { learned = it }

    private suspend fun store(addresses: LearnedAddresses) = withContext(Dispatchers.IO) {
        try {
            val out = file.startWrite()
            try {
                out.write(addresses.serialize().encodeToByteArray())
                file.finishWrite(out)
            } catch (e: IOException) {
                file.failWrite(out)
                throw e
            }
        } catch (e: IOException) {
            Log.w(TAG, "Could not store the addresses of the sites", e)
        }
    }

    private fun today(): Long = TimeUnit.MILLISECONDS.toDays(System.currentTimeMillis())

    private fun raw(id: Int): ByteArray = context.resources.openRawResource(id).use { it.readBytes() }

    private companion object {
        const val TAG = "Strekoza/Direct"
        const val LOCKDOWN_SETTING = "always_on_vpn_lockdown"
    }
}
