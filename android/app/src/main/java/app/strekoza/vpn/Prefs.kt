package app.strekoza.vpn

import android.content.Context
import androidx.core.content.edit
import app.strekoza.vpn.core.BypassApps
import app.strekoza.vpn.core.ServerLabel
import app.strekoza.vpn.core.ServerRef

/** Non-secret settings. Secrets (identity key, enrollments) live in [SecretStore]. */
class Prefs(context: Context) {
    private val prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    var autoConnect: Boolean
        get() = prefs.getBoolean(KEY_AUTO_CONNECT, true)
        set(value) = prefs.edit { putBoolean(KEY_AUTO_CONNECT, value) }

    /** The user pressed "disconnect"; nothing reconnects until the user connects again. */
    var userDisconnected: Boolean
        get() = prefs.getBoolean(KEY_USER_DISCONNECTED, false)
        set(value) = prefs.edit { putBoolean(KEY_USER_DISCONNECTED, value) }

    /** The OS VPN consent dialog has been shown automatically once; after that only the user opens it. */
    var consentPrompted: Boolean
        get() = prefs.getBoolean(KEY_CONSENT_PROMPTED, false)
        set(value) = prefs.edit { putBoolean(KEY_CONSENT_PROMPTED, value) }

    /** A server entered by the user or taken from an invite link; overrides the baked-in one. */
    var customServer: ServerRef?
        get() = prefs.getString(KEY_SERVER_URL, null)?.let { ServerRef(it, prefs.getString(KEY_ENROLL_KEY, null)) }
        set(value) = prefs.edit {
            putString(KEY_SERVER_URL, value?.url)
            putString(KEY_ENROLL_KEY, value?.enrollKey)
        }

    /** Servers learned from the fleet lists of known servers, one URL per line. */
    var learnedServers: List<String>
        get() = prefs.getString(KEY_LEARNED_SERVERS, null).orEmpty().lines().filter { it.isNotBlank() }
        set(value) = prefs.edit { putString(KEY_LEARNED_SERVERS, value.joinToString("\n")) }

    /** What the servers call themselves, one per line; no label contains a control character. */
    var serverLabels: Map<String, ServerLabel>
        get() = prefs.getString(KEY_SERVER_LABELS, null).orEmpty().lines().map { it.split('\t') }.filter { it.size == 3 }
            .associate { (url, name, location) -> url to ServerLabel(name.ifEmpty { null }, location.ifEmpty { null }) }
        set(value) = prefs.edit {
            putString(KEY_SERVER_LABELS, value.entries.joinToString("\n") { (url, label) -> "$url\t${label.name.orEmpty()}\t${label.location.orEmpty()}" })
        }

    var askServersAt: Long?
        get() = prefs.getLong(KEY_ASK_SERVERS_AT, 0).takeIf { it > 0 }
        set(value) = prefs.edit { if (value == null) remove(KEY_ASK_SERVERS_AT) else putLong(KEY_ASK_SERVERS_AT, value) }

    /** The server the user pinned in the server list; null means automatic selection. */
    var pinnedServer: String?
        get() = prefs.getString(KEY_PINNED_SERVER, null)
        set(value) = prefs.edit { putString(KEY_PINNED_SERVER, value) }

    /** Where the next automatic connection goes first, shown while disconnected. */
    var lastServer: String?
        get() = prefs.getString(KEY_LAST_SERVER, null)
        set(value) = prefs.edit { putString(KEY_LAST_SERVER, value) }

    /** Names are resolved by [AdBlockDns][app.strekoza.vpn.core.AdBlockDns]. */
    var adblock: Boolean
        get() = prefs.getBoolean(KEY_ADBLOCK, false)
        set(value) = prefs.edit { putBoolean(KEY_ADBLOCK, value) }

    var pausedUntil: Long?
        get() = prefs.getLong(KEY_PAUSED_UNTIL, 0).takeIf { it > 0 }
        set(value) = prefs.edit { if (value == null) remove(KEY_PAUSED_UNTIL) else putLong(KEY_PAUSED_UNTIL, value) }

    /** Off by default: most people take the VPN key of the system for a sign of a working connection. */
    var holdOnBreak: Boolean
        get() = prefs.getBoolean(KEY_HOLD, false)
        set(value) = prefs.edit { putBoolean(KEY_HOLD, value) }

    /** Off by default, but the selection is kept while it is off. */
    var bypassApps: BypassApps
        get() = BypassApps(
            enabled = prefs.getBoolean(KEY_BYPASS_ENABLED, false),
            packages = prefs.getString(KEY_BYPASS_APPS, null).orEmpty().lines().filterTo(LinkedHashSet()) { it.isNotBlank() },
        )
        set(value) = prefs.edit {
            putBoolean(KEY_BYPASS_ENABLED, value.enabled)
            putString(KEY_BYPASS_APPS, value.packages.joinToString("\n"))
        }

    companion object {
        const val FILE = "strekoza"
        private const val KEY_AUTO_CONNECT = "auto_connect"
        private const val KEY_USER_DISCONNECTED = "user_disconnected"
        private const val KEY_CONSENT_PROMPTED = "consent_prompted"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_ENROLL_KEY = "enroll_key"
        private const val KEY_LEARNED_SERVERS = "learned_servers"
        private const val KEY_SERVER_LABELS = "server_labels"
        private const val KEY_ASK_SERVERS_AT = "ask_servers_at"
        private const val KEY_PINNED_SERVER = "pinned_server"
        private const val KEY_LAST_SERVER = "last_server"
        private const val KEY_ADBLOCK = "adblock"
        private const val KEY_PAUSED_UNTIL = "paused_until"
        private const val KEY_HOLD = "hold_on_break"
        private const val KEY_BYPASS_ENABLED = "bypass_enabled"
        private const val KEY_BYPASS_APPS = "bypass_apps"
    }
}
