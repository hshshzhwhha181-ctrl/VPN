package app.strekoza.vpn.core

import org.json.JSONException
import org.json.JSONObject
import java.net.InetAddress

/**
 * Which answers of a name server may lead a site past the tunnel. The names are asked for through the
 * tunnel, but a wrong answer would show the user's address to whoever is there, so not every one is
 * believed.
 *
 * @param russia all addresses registered in Russia
 * @param cdn the networks abroad that serve thousands of sites from one address
 */
class SiteTrust(private val list: DirectList, russia: () -> IpRanges, cdn: () -> IpRanges) {
    // Tens of kilobytes that nobody needs before the first answer.
    private val russia by lazy(russia)
    private val cdn by lazy(cdn)

    /** A listed service is a Russian one, and its address is its own. */
    fun forListed(address: InetAddress): Boolean = ordinary(address) && address in russia

    /** The user's own site may be anywhere, but not where it would take half of the internet along. */
    fun forOwn(address: InetAddress): Boolean = ordinary(address) && address !in cdn

    private fun ordinary(address: InetAddress) = IpBlock.of(address) !in SpecialAddresses && !list.isShared(address)
}

/**
 * What the look-ups have found: for each name its addresses and when each was last seen, in days
 * since 1970.
 *
 * @property round the day of the last round through all names
 * @param asked when the user's own domains were last looked up with success
 */
class LearnedAddresses private constructor(private val seen: Map<String, Map<String, Long>>, val round: Long?, private val asked: Map<String, Long>) {
    /** Whether the user's own [site] has been looked up, even if nothing of what was found may be used. */
    fun knows(site: String, today: Long): Boolean = asked[site]?.let { fresh(it, today) } ?: false

    /** The addresses of [hosts], the latest first. What was learned is checked again, because an update of the app may trust less. */
    fun of(hosts: List<String>, today: Long, believed: (InetAddress) -> Boolean): List<IpBlock> = hosts
        .flatMap { host -> seen[host].orEmpty().filterValues { fresh(it, today) }.entries }
        .sortedByDescending { it.value }
        .mapNotNull { (text, _) -> if (NetAddr.isIp(text)) InetAddress.getByName(text) else null }
        .filter(believed)
        .map { IpBlock.of(it) }
        .distinct()
        .take(MAX_PER_SITE)

    /**
     * This and the [answers] of today. A name without an answer keeps what it had.
     *
     * @param names everything that is worth remembering; a site that is not on the list any more is forgotten
     * @param own the user's own domains among those that have answered
     * @param round whether these are the answers of a round through all names
     */
    fun plus(answers: Map<String, List<InetAddress>>, names: Set<String>, own: Collection<String>, round: Boolean, today: Long) = LearnedAddresses(
        seen = (seen.keys + answers.keys).filter { it in names }.associateWith { host ->
            val old = seen[host].orEmpty().filterValues { fresh(it, today) }
            val new = answers[host].orEmpty().mapNotNull { it.hostAddress }.associateWith { today }
            (old + new).entries.sortedByDescending { it.value }.take(MAX_PER_HOST).associate { it.toPair() }
        }.filterValues { it.isNotEmpty() },
        round = if (round) today else this.round,
        asked = (asked + own.associateWith { today }).filterKeys { it in names },
    )

    fun serialize(): String = JSONObject()
        .put("names", JSONObject(seen.mapValues { (_, days) -> JSONObject(days) }))
        .put("asked", JSONObject(asked))
        .apply { round?.let { put("round", it) } }
        .toString()

    companion object {
        val NONE = LearnedAddresses(emptyMap(), null, emptyMap())

        /** Hosters hand addresses on to other customers, and some sites answer with a few of many. */
        private const val KEEP_DAYS = 7
        private const val MAX_PER_HOST = 8
        private const val MAX_PER_SITE = 16

        /** A date in the future comes from a clock that was wrong, then or now. */
        private fun fresh(day: Long, today: Long): Boolean = day in today - KEEP_DAYS..today

        /** [NONE] when the text is damaged: it is all found again within a day. */
        fun restore(text: String): LearnedAddresses = try {
            val root = JSONObject(text)
            val names = root.getJSONObject("names")
            LearnedAddresses(
                seen = names.keys().asSequence().associateWith { names.getJSONObject(it).days() },
                round = if (root.has("round")) root.getLong("round") else null,
                asked = root.getJSONObject("asked").days(),
            )
        } catch (_: JSONException) {
            NONE
        }

        private fun JSONObject.days(): Map<String, Long> = keys().asSequence().associateWith(::getLong)
    }
}
