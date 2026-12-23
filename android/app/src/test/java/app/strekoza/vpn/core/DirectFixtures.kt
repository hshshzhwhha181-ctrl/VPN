package app.strekoza.vpn.core

import java.io.ByteArrayOutputStream
import java.io.File
import java.math.BigInteger
import java.net.InetAddress

/** A white list in small, plans made of it, and the files of the real one. */
internal object DirectFixtures {
    const val OWN_PACKAGE = "app.strekoza.vpn"
    const val TODAY = 100L

    fun blocks(vararg text: String): List<IpBlock> = text.map { requireNotNull(IpBlock.parse(it)) { it } }
    fun block(text: String): IpBlock = blocks(text).single()
    fun ips(vararg text: String): List<InetAddress> = text.map { InetAddress.getByName(it) }

    fun service(
        id: String,
        group: DirectGroup = DirectGroup.BANKS,
        nets: List<String> = emptyList(),
        ask: List<String> = emptyList(),
        prefixes: List<String> = emptyList(),
        sites: List<String> = if (nets.isEmpty()) emptyList() else listOf("$id.ru"),
        apps: List<String> = listOf("ru.$id"),
    ) = DirectService(id, id.replaceFirstChar(Char::uppercase), group, apps, prefixes, sites, ask, nets.map(::block))

    val list = DirectList(
        services = listOf(
            service("chat", DirectGroup.MAX, nets = listOf("45.10.0.0/19")),
            service("shop", DirectGroup.MARKETS, nets = listOf("45.20.0.0/22", "2a03:720::/32"), sites = listOf("shop.ru", "s.ru")),
            service("bank", nets = listOf("45.30.0.0/24"), ask = listOf("www.bank.ru", "api.bank.ru"), apps = listOf("ru.bank", "ru.bank.kids")),
            service("small", nets = listOf("45.40.0.7/32")),
            service("many", prefixes = listOf("ru.white.label."), apps = emptyList()),
        ),
        offered = listOf("ru.state", "ru.taxi"),
        shared = setOf(block("45.50.0.99")),
    )

    /** Everything around 45.0.0.0 is Russian here, and 104.16.0.0/13 serves half of the internet. */
    val russia = ranges("45.0.0.0/8", "2a02:6b8::/32")
    val cdn = ranges("104.16.0.0/13", "2606:4700::/32")

    fun trust(list: DirectList = this.list) = SiteTrust(list, { russia }, { cdn })

    fun plan(
        choice: DirectChoice = DirectChoice(),
        installed: Set<String> = emptySet(),
        list: DirectList = this.list,
        lockdown: Boolean = false,
        sdk: Int = 33,
        learned: LearnedAddresses = LearnedAddresses.NONE,
        today: Long = TODAY,
    ) = DirectPlan.of(choice, list, installed, lockdown, sdk, learned, trust(list), today)

    /** What the look-ups of [TODAY] have found. */
    fun learned(vararg answers: Pair<String, List<InetAddress>>): LearnedAddresses =
        LearnedAddresses.NONE.plus(mapOf(*answers), answers.map { it.first }.toSet(), emptySet(), round = false, today = TODAY)

    /** The format that direct-list.js describes, written once more from that description. */
    fun ranges(vararg text: String): IpRanges {
        val out = ByteArrayOutputStream()
        fun put(number: BigInteger) {
            var rest = number
            while (rest >= BigInteger.valueOf(128)) {
                out.write(rest.toInt() and 127 or 128)
                rest = rest shr 7
            }
            out.write(rest.toInt())
        }
        for (ipv6 in listOf(false, true)) {
            val bits = if (ipv6) 48 else 32
            val parsed = blocks(*text).filter { it.isIpv6 == ipv6 }.map { BigInteger(1, it.address.address) shr (if (ipv6) 80 else 0) to it.prefix }.sortedBy { it.first }
            put(BigInteger.valueOf(parsed.size.toLong()))
            var position = BigInteger.ZERO
            for ((first, prefix) in parsed) {
                val size = BigInteger.ONE shl (bits - prefix)
                put(first - position)
                put(size)
                position = first + size
            }
        }
        return IpRanges.parse(out.toByteArray())
    }

    /** A file of the app as it ships. */
    fun resource(name: String): File = generateSequence(File("").absoluteFile) { it.parentFile }
        .flatMap { sequenceOf(File(it, "src/main/res/raw/$name"), File(it, "app/src/main/res/raw/$name")) }
        .first { it.isFile }
}
