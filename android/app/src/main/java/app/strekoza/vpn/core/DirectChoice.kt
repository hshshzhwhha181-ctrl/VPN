package app.strekoza.vpn.core

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.net.IDN

/**
 * What the user wants to go past the tunnel. The default is what a new installation starts with, and
 * an update from a version without the list, too.
 *
 * @property apps only the applications about which the user has decided otherwise than their group
 *   says, so whatever a later version adds to a group is past the tunnel by itself, and whatever the
 *   user has unticked stays in it
 * @property own domains the user has added, in the form of the DNS
 */
data class DirectChoice(
    val enabled: Boolean = true,
    val groups: Set<DirectGroup> = DirectGroup.ALL,
    val apps: Map<String, Boolean> = emptyMap(),
    val own: List<String> = emptyList(),
) {
    fun takes(app: String, list: DirectList): Boolean = apps[app] ?: (list.serviceOf(app)?.group in groups)

    /**
     * This choice, made on a page that showed the [installed] applications only. What the user has
     * decided about others before still holds when they come back.
     */
    fun keeping(old: DirectChoice, installed: Set<String>): DirectChoice =
        copy(apps = (old.apps.filterKeys { it !in installed } + apps).entries.take(MAX_APPS).associate { it.toPair() })

    fun toJson(): JSONObject = JSONObject()
        .put("enabled", enabled)
        .put("groups", groups.toJson())
        .put("apps", JSONObject(apps))
        .put("own", JSONArray(own))

    companion object {
        /** More than anybody has installed. */
        const val MAX_APPS = 1_000
        const val MAX_OWN = 50
        private const val MAX_ID = 255
        private const val MAX_DOMAIN = 253
        private val PACKAGE = Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")

        fun isPackage(id: String): Boolean = id.length <= MAX_ID && PACKAGE.matches(id)

        /** The domain in the form of the DNS, without "www."; null when [text] is none. */
        fun domain(text: String): String? {
            if (text.length > MAX_DOMAIN) return null
            val ascii = try {
                IDN.toASCII(text.lowercase(), IDN.USE_STD3_ASCII_RULES)
            } catch (_: IllegalArgumentException) {
                return null
            }
            return ascii.removePrefix("www.").takeIf { '.' in it && NetAddr.isHostname(it) }
        }

        /**
         * Reads a choice as the page hands it over and as it is stored. Entries that are no package
         * names or domains are left out, and so is this app itself: its own traffic is what measures
         * the tunnel. A group that is not mentioned is one that a later version has added.
         *
         * @return null when the text is no such choice at all
         */
        fun parse(json: String, ownPackage: String): DirectChoice? = try {
            val root = JSONObject(json)
            val groups = root.getJSONObject("groups")
            val apps = root.getJSONObject("apps")
            val own = root.getJSONArray("own")
            DirectChoice(
                enabled = root.get("enabled") as Boolean,
                groups = DirectGroup.entries.filterTo(LinkedHashSet()) { !groups.has(it.wire) || groups.get(it.wire) as Boolean },
                apps = apps.keys().asSequence()
                    .filter { isPackage(it) && it != ownPackage && apps.get(it) is Boolean }
                    .take(MAX_APPS)
                    .associateWith { apps.getBoolean(it) },
                own = (0 until own.length()).asSequence().mapNotNull { (own.get(it) as? String)?.let(::domain) }.distinct().take(MAX_OWN).toList(),
            )
        } catch (_: JSONException) {
            null
        } catch (_: ClassCastException) {
            null
        }

        /**
         * The default together with the applications that were chosen in version 1.4 or before, where the
         * list was off at first.
         *
         * @param enabled whether it was on. If not, none of them went past the tunnel. The ones of Russian
         *   services now do, that is what the list is for; but a browser that somebody tried it with long
         *   ago must not leave the tunnel through an update.
         */
        fun migrated(enabled: Boolean, packages: Set<String>, list: DirectList): DirectChoice =
            DirectChoice(apps = packages.filter { isPackage(it) && (enabled || list.knows(it)) }.associateWith { true })
    }
}

internal fun Set<DirectGroup>.toJson(): JSONObject = JSONObject().also { json -> DirectGroup.entries.forEach { json.put(it.wire, it in this) } }
