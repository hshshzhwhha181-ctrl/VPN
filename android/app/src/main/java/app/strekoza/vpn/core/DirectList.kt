package app.strekoza.vpn.core

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.net.InetAddress

/** The ready sets of the white list, each with a switch of its own. */
enum class DirectGroup(val wire: String) {
    BANKS("banks"),
    MARKETS("markets"),
    MAX("max");

    companion object {
        val ALL: Set<DirectGroup> = entries.toSet()
    }
}

/**
 * A Russian service that is reached past the tunnel, as an application and as a web site.
 *
 * @property apps its applications
 * @property prefixes beginnings of package names that only applications of this kind have
 * @property sites the domains that go past the tunnel with [blocks], as people write them
 * @property ask host names whose addresses may change, see [SiteLearner]
 * @property blocks the addresses of [sites], their log-in and their API
 */
class DirectService(
    val id: String,
    val name: String,
    val group: DirectGroup,
    val apps: List<String>,
    val prefixes: List<String>,
    val sites: List<String>,
    val ask: List<String>,
    val blocks: List<IpBlock>,
)

/**
 * The list that ships with the app. .github/scripts/direct-list.js makes it from
 * android/direct/services.json.
 *
 * @property services the most important one first: that is the order in which their sites get past the tunnel
 * @property offered applications of other services that refuse foreign addresses at times; the page shows
 *   them, and none of them leaves the tunnel before the user says so
 * @property shared addresses in Russia behind which strangers' sites have been seen
 */
class DirectList(val services: List<DirectService>, val offered: List<String> = emptyList(), private val shared: Set<IpBlock> = emptySet()) {
    private val byApp = services.flatMap { service -> service.apps.map { it to service } }.toMap()
    private val byPrefix = services.flatMap { service -> service.prefixes.map { it to service } }

    fun serviceOf(app: String): DirectService? = byApp[app] ?: byPrefix.firstOrNull { (prefix, _) -> app.startsWith(prefix) }?.second

    /** Whether [app] belongs to a Russian service that has a reason to go past the tunnel. */
    fun knows(app: String): Boolean = serviceOf(app) != null || app in offered

    fun isShared(address: InetAddress): Boolean = IpBlock.of(address) in shared

    companion object {
        val EMPTY = DirectList(emptyList())

        /** The file is our own, so anything wrong in it is a bug. */
        @Throws(JSONException::class)
        fun parse(json: String): DirectList {
            val root = JSONObject(json)
            val services = root.getJSONArray("services")
            return DirectList(
                services = List(services.length()) { index ->
                    val service = services.getJSONObject(index)
                    val group = service.getString("group")
                    DirectService(
                        id = service.getString("id"),
                        name = service.getString("name"),
                        group = DirectGroup.entries.firstOrNull { it.wire == group } ?: throw JSONException("no group: $group"),
                        apps = service.optJSONArray("apps").strings(),
                        prefixes = service.optJSONArray("prefixes").strings(),
                        sites = service.optJSONArray("sites").strings(),
                        ask = service.optJSONArray("ask").strings(),
                        blocks = service.getJSONArray("nets").blocks(),
                    )
                },
                offered = root.getJSONArray("offered").strings(),
                shared = root.getJSONArray("shared").blocks().toSet(),
            )
        }

        private fun JSONArray?.strings(): List<String> = this?.let { array -> List(array.length()) { array.getString(it) } }.orEmpty()

        private fun JSONArray.blocks(): List<IpBlock> = strings().map { IpBlock.parse(it) ?: throw JSONException("no block: $it") }
    }
}
