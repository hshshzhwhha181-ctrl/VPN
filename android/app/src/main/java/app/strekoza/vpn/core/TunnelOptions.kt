package app.strekoza.vpn.core

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.text.Collator
import java.util.Locale

/** What the user's settings add to the parameters a server issued. */
data class TunnelOptions(
    /** Names are resolved by [AdBlockDns] instead of the servers the enrollment names. */
    val adblock: Boolean = false,

    /** Packages whose traffic does not enter the tunnel. All of them are installed. */
    val excludedApps: Set<String> = emptySet(),
)

/** AdGuard's public "default" resolvers, which do not resolve the names of advertising hosts. */
object AdBlockDns {
    /**
     * They replace every enrolled server, IPv6 ones included: Android asks whichever answers, and
     * one unfiltered server among them would let the advertising through again. IPv6 addresses are
     * resolved over IPv4 just as well, so the tunnel needs no IPv6 for this.
     */
    val SERVERS = listOf("94.140.14.14", "94.140.15.15")
}

/** The applications the user lets past the tunnel, as stored. */
data class BypassApps(val enabled: Boolean = false, val packages: Set<String> = emptySet()) {
    companion object {
        /** More than anybody has installed. */
        private const val MAX_APPS = 1_000
        private const val MAX_ID = 255
        private val PACKAGE = Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")

        fun isPackage(id: String): Boolean = id.length <= MAX_ID && PACKAGE.matches(id)

        /**
         * Reads the selection as the page hands it over, a JSON array of package names. Entries that
         * are no package names are left out, and so is this app itself: its own traffic is what
         * measures the tunnel.
         *
         * @return null when the text is no such array
         */
        fun parse(json: String, ownPackage: String): Set<String>? {
            val array = try {
                JSONArray(json)
            } catch (_: JSONException) {
                return null
            }
            return (0 until minOf(array.length(), MAX_APPS))
                .mapNotNull { array.opt(it) as? String }
                .filterTo(LinkedHashSet()) { isPackage(it) && it != ownPackage }
        }
    }
}

/** An application the user can start from the launcher. */
data class LaunchableApp(val id: String, val label: String)

/** The list of applications as the page shows it. */
object AppList {
    /**
     * @param recommended Russian services that tend to refuse foreign addresses, in the order in which they are shown
     * @return `[{ id, label, recommended, selected }]`: the recommended ones first, the others by name
     */
    fun toJson(installed: List<LaunchableApp>, recommended: List<String>, selected: Set<String>, ownPackage: String): JSONArray {
        val rank = recommended.withIndex().associate { (index, id) -> id to index }
        val collator = Collator.getInstance(Locale.forLanguageTag("ru"))
        val apps = installed
            .filter { it.id != ownPackage }
            .distinctBy { it.id }
            .sortedWith(compareBy<LaunchableApp> { rank[it.id] ?: Int.MAX_VALUE }.then { a, b -> collator.compare(a.label, b.label) }.thenBy { it.id })
        return JSONArray(
            apps.map {
                JSONObject()
                    .put("id", it.id)
                    .put("label", it.label)
                    .put("recommended", it.id in rank)
                    .put("selected", it.id in selected)
            }
        )
    }
}
