package app.strekoza.vpn.core

/**
 * The addresses the tunnel leaves alone, in the form in which this version of Android takes them.
 *
 * Android 13 introduced routes that lead out of a VPN: one for each block. Before that a VPN can only
 * say what it wants, so the tunnel asks for everything except the blocks, and that takes many more
 * routes: up to thirty for a single address.
 *
 * @property leaving routes out of the tunnel, beside the usual ones into it (Android 13+)
 * @property entering routes into the tunnel, in place of the usual ones (up to Android 12)
 */
class Routes private constructor(val leaving: List<IpBlock>, val entering: List<IpBlock>) {
    val isEmpty: Boolean get() = leaving.isEmpty() && entering.isEmpty()

    /**
     * Which of many sites get past the tunnel. Each route costs time while the tunnel comes up, and
     * each application that listens for network changes is sent the whole list. So there is a limit,
     * and what does not fit stays in the tunnel, where it works as it always did.
     *
     * @property sites the places of those that fit in the list that was asked for
     */
    class Choice internal constructor(val sites: Set<Int>, private val set: IpSet, private val sdk: Int) {
        /** @param never addresses that stay in the tunnel although a site may be next to them */
        fun routes(never: Iterable<IpBlock>): Routes {
            val past = never.fold(set) { rest, block -> rest - block }
            if (past.isEmpty) return NONE
            if (sdk >= SDK_LEAVING) return Routes(past.blocks(), emptyList())
            // Android writes them one after the other, and what has no route yet goes past the tunnel:
            // the first dozen are to cover nearly everything.
            return Routes(emptyList(), listOf(false, true).flatMap { ipv6 -> past.around(ipv6).flatMap(::written).sortedBy { it.prefix } })
        }

        /**
         * Android 10 takes a VPN with a default route, be it for IPv6 alone, for one that carries
         * everything, and drops what its apps receive from anywhere else: the answers of the sites past
         * the tunnel (ConnectivityService.requiresVpnIsolation). Two halves are no default route.
         *
         * The builder throws on a route that begins with a loopback address (VpnService.check). There is
         * one as soon as something in 126.0.0.0/8 goes past the tunnel, and it leads nowhere anyway.
         */
        private fun written(block: IpBlock): List<IpBlock> = when {
            block.address.isLoopbackAddress -> emptyList()
            block.prefix == 0 && sdk >= SDK_ISOLATION -> listOf(block.half(upper = false), block.half(upper = true))
            else -> listOf(block)
        }
    }

    companion object {
        /**
         * What a tunnel can carry without coming up noticeably later. Android switches to the name servers
         * of the tunnel only after the last route is written, and until then every name is asked for
         * outside, so this is also about privacy. The shipped list needs about 520, the rest is for the
         * user's own sites and for addresses that are learned later.
         */
        const val MAX_LEAVING = 600

        /** The same for the older systems, which are slower and usually run on slower phones. */
        const val MAX_ENTERING = 400

        val NONE = Routes(emptyList(), emptyList())

        /**
         * Neighbours are let out together with what lies between them; see [IpSet.rounded].
         *
         * @param sites the blocks of each site, the most important site first. A site is let past the
         *   tunnel with all its blocks or not at all: a visitor who comes from two addresses at once
         *   looks suspicious. One that does not fit makes room for those after it.
         * @param ipv6 whether the server carries IPv6. If not, nobody gets anywhere with it and browsers
         *   fall back to IPv4, so the older systems need not spend their routes on it.
         */
        fun choose(sites: List<List<IpBlock>>, sdk: Int, ipv6: Boolean): Choice {
            // Android 7 and 8 believe in the internet behind a VPN only if it has a default route. The
            // one for IPv4 is gone, so the one for IPv6 has to stay (Vpn.agentConnect).
            val both = sdk >= SDK_LEAVING || (ipv6 && sdk >= SDK_NO_DEFAULT_NEEDED)
            val taken = LinkedHashSet<Int>()
            var set = IpSet.EMPTY
            sites.forEachIndexed { index, blocks ->
                val useful = if (both) blocks else blocks.filter { !it.isIpv6 }
                val more = (set + useful).rounded()
                val fits = if (sdk >= SDK_LEAVING) more.size <= MAX_LEAVING else more.sizeAround(isIpv6 = false) + more.sizeAround(isIpv6 = true) <= MAX_ENTERING
                if (useful.isNotEmpty() && fits) {
                    set = more
                    taken += index
                }
            }
            return Choice(taken, set, sdk)
        }

        private const val SDK_NO_DEFAULT_NEEDED = 28
        private const val SDK_ISOLATION = 29

        /** VpnService.Builder.excludeRoute. */
        private const val SDK_LEAVING = 33
    }
}

/** Addresses that never lead past the tunnel, whatever a list or a name server says about them. */
object SpecialAddresses {
    // RFC 6890 and its additions: this network, private and shared ones, documentation, multicast.
    private val IPV4 = listOf(
        "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
        "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
    )

    // Of IPv6 only an eighth is in use at all. In it: Teredo, documentation, 6to4.
    private val IPV6_IN_USE = "2000::/3"
    private val IPV6 = listOf("2001::/32", "2001:db8::/32", "2002::/16", "3fff::/20")

    private val all: IpSet by lazy {
        val used = IpSet.of(listOf(IpBlock.parse(IPV6_IN_USE)!!))
        IpSet.of(used.around(isIpv6 = true)) + (IPV4 + IPV6).map { IpBlock.parse(it)!! }
    }

    operator fun contains(block: IpBlock): Boolean = all.touches(block)
}
