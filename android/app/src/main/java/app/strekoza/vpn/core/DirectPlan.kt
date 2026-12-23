package app.strekoza.vpn.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * The white list as the settings show it.
 *
 * @property apps the number of installed applications that go past the tunnel
 * @property sites the number of domains that do
 * @property blocked the system lets nothing past the VPN, so nothing goes there
 */
data class DirectInfo(
    val enabled: Boolean,
    val groups: Set<DirectGroup> = DirectGroup.ALL,
    val apps: Int = 0,
    val sites: Int = 0,
    val own: List<String> = emptyList(),
    val blocked: Boolean = false,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("enabled", enabled)
        .put("groups", groups.toJson())
        .put("apps", apps)
        .put("sites", sites)
        .put("own", JSONArray(own))
        .put("blocked", blocked)
}

/**
 * What goes past the tunnel on this device now: the user's choice, applied to the applications that
 * are installed and to the addresses that are known.
 *
 * Two plans are equal when changing one for the other is not worth an interruption of the
 * connection. New addresses of the same sites are not: the next tunnel gets them.
 *
 * @property apps installed packages whose traffic does not enter the tunnel
 */
class DirectPlan private constructor(
    private val choice: DirectChoice,
    private val blocked: Boolean,
    private val sdk: Int,
    val apps: Set<String>,
    private val sites: List<Site>,
) {
    /** @property service null for a site of the user's own */
    private class Site(val service: DirectService?, val domains: List<String>, val blocks: List<IpBlock>)

    private val withoutIpv6 by lazy { Routes.choose(sites.map { it.blocks }, sdk, ipv6 = false) }
    private val withIpv6 by lazy { Routes.choose(sites.map { it.blocks }, sdk, ipv6 = true) }

    /** What makes a difference to a tunnel that is up. */
    private val essence = Triple(apps, sites.mapNotNull { it.service?.group }.toSet(), sites.filter { it.service == null }.flatMap { it.domains }.toSet())

    /** The sites that get past the tunnel; for [ipv6] see [Routes.choose]. */
    private fun passing(ipv6: Boolean): List<Site> = chosen(ipv6).sites.map { sites[it] }

    private fun chosen(ipv6: Boolean) = if (ipv6) withIpv6 else withoutIpv6

    /** @param never addresses that stay in the tunnel in any case, such as those of the name servers in use */
    fun routes(ipv6: Boolean, never: Iterable<IpBlock>): Routes = chosen(ipv6).routes(never)

    fun info(ipv6: Boolean): DirectInfo =
        DirectInfo(choice.enabled, choice.groups, apps.size, passing(ipv6).sumOf { it.domains.size }, choice.own, blocked)

    /** The names behind the sites that get past the tunnel and whose addresses may change. */
    fun ask(): List<String> = passing(ipv6 = false).flatMap { it.service?.ask.orEmpty() }.distinct()

    /** The domains of every listed service that get past the tunnel, by its id. */
    fun domains(): Map<String, List<String>> = passing(ipv6 = false).mapNotNull { site -> site.service?.let { it.id to site.domains } }.toMap()

    /** This plan after [app] has been removed from the device. */
    fun without(app: String): DirectPlan = if (app in apps) DirectPlan(choice, blocked, sdk, apps - app, sites) else this

    /** Works out now what the tunnel would otherwise have to wait for. */
    fun prepare(): DirectPlan = apply {
        withoutIpv6
        // Everybody else takes IPv6 along or cannot use it at all.
        if (sdk in 28..32) withIpv6
    }

    override fun equals(other: Any?): Boolean = other is DirectPlan && essence == other.essence

    override fun hashCode(): Int = essence.hashCode()

    override fun toString(): String = "${apps.size} apps, ${sites.size} sites"

    companion object {
        /** Everything goes through the tunnel. */
        val NONE = DirectPlan(DirectChoice(enabled = false), blocked = false, sdk = 0, apps = emptySet(), sites = emptyList())

        /** The names under which people reach a site: its log-in and its application often have one of their own. */
        fun namesOf(own: String): List<String> = listOf("", "www.", "m.", "api.", "lk.", "online.").map { it + own }.filter(NetAddr::isHostname)

        /**
         * @param installed the applications the user can start on this device
         * @param lockdown the system cuts off whatever goes past the VPN, see [VpnPlatform.directPlan]
         * @param sdk the version of Android, which decides how many sites fit
         */
        fun of(
            choice: DirectChoice,
            list: DirectList,
            installed: Set<String>,
            lockdown: Boolean,
            sdk: Int,
            learned: LearnedAddresses,
            trust: SiteTrust,
            today: Long,
        ): DirectPlan {
            if (!choice.enabled || lockdown) return DirectPlan(choice, blocked = lockdown, sdk, emptySet(), emptyList())
            val own = choice.own
                .map { domain -> Site(null, listOf(domain), learned.of(namesOf(domain), today, trust::forOwn)) }
                // Whoever has not been looked up yet goes through the tunnel until then.
                .filter { it.blocks.isNotEmpty() }
            val present = installed.mapNotNullTo(HashSet()) { list.serviceOf(it) }
            val listed = list.services
                .filter { it.group in choice.groups && it.blocks.isNotEmpty() }
                // The bank whose application is on this phone is the one that matters most here.
                .sortedByDescending { it in present }
                .map { Site(it, it.sites, it.blocks + learned.of(it.ask, today, trust::forListed)) }
            val apps = installed.filterTo(LinkedHashSet()) { choice.takes(it, list) }
            return DirectPlan(choice, blocked = false, sdk, apps, own + listed)
        }
    }
}
