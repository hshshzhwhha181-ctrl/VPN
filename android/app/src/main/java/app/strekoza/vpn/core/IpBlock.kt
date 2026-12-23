package app.strekoza.vpn.core

import java.net.Inet6Address
import java.net.InetAddress

/** A block of IPv4 or IPv6 addresses: all that begin with the same [prefix] bits. */
class IpBlock private constructor(private val bytes: ByteArray, val prefix: Int) {
    val isIpv6: Boolean get() = bytes.size == IPV6_BYTES

    /** The first address of the block. */
    val address: InetAddress
        // The plain getByAddress() turns the IPv6 form of an IPv4 address into the latter.
        get() = if (isIpv6) Inet6Address.getByAddress(null, bytes, -1) else InetAddress.getByAddress(bytes)

    /** Whether the bit at [index] is set, counted from the front. */
    fun bit(index: Int): Boolean = bytes[index / 8].toInt() and (0x80 shr (index % 8)) != 0

    /** The lower or the upper half of the block. */
    fun half(upper: Boolean): IpBlock {
        val half = bytes.copyOf()
        if (upper) half[prefix / 8] = (half[prefix / 8].toInt() or (0x80 shr (prefix % 8))).toByte()
        return IpBlock(half, prefix + 1)
    }

    override fun equals(other: Any?): Boolean = other is IpBlock && prefix == other.prefix && bytes.contentEquals(other.bytes)

    override fun hashCode(): Int = 31 * bytes.contentHashCode() + prefix

    override fun toString(): String = "${address.hostAddress}/$prefix"

    companion object {
        private const val IPV4_BYTES = 4
        private const val IPV6_BYTES = 16

        val ALL_IPV4 = IpBlock(ByteArray(IPV4_BYTES), 0)
        val ALL_IPV6 = IpBlock(ByteArray(IPV6_BYTES), 0)

        /** The block of [prefix] bits around [address]; whatever follows them is cleared, as Android demands. */
        fun of(address: InetAddress, prefix: Int = address.address.size * 8): IpBlock {
            val bytes = address.address
            require(prefix in 0..bytes.size * 8)
            for (i in prefix until bytes.size * 8) bytes[i / 8] = (bytes[i / 8].toInt() and (0x80 shr (i % 8)).inv()).toByte()
            return IpBlock(bytes, prefix)
        }

        /** Reads "192.0.2.0/24", "2001:db8::/32" or a single address; null when it is neither. */
        fun parse(text: String): IpBlock? {
            // Literals only, so InetAddress asks no resolver.
            if (NetAddr.isIp(text)) return of(InetAddress.getByName(text))
            return NetAddr.parseCidr(text)?.let { of(InetAddress.getByName(it.address), it.prefix) }
        }
    }
}

/**
 * A set of addresses the way a routing table sees it: a tree that halves the address space until
 * every part is either in the set or not. So both the set and everything around it can be written
 * down in the fewest blocks, and how many that takes is known without writing them down.
 *
 * It never changes: [plus] and [minus] return another set, which shares most of the tree.
 */
class IpSet private constructor(private val ipv4: Node, private val ipv6: Node) {
    /** A part without halves is [NOTHING] or [EVERYTHING]. */
    private class Node(val lower: Node?, val upper: Node?, val inside: Int, val outside: Int)

    val isEmpty: Boolean get() = ipv4 === NOTHING && ipv6 === NOTHING

    /** The number of [blocks]. */
    val size: Int get() = ipv4.inside + ipv6.inside

    /** The number of blocks of one family [around] the set. */
    fun sizeAround(isIpv6: Boolean): Int = root(isIpv6).outside

    operator fun plus(block: IpBlock): IpSet = with(block, EVERYTHING)

    operator fun plus(blocks: Iterable<IpBlock>): IpSet = blocks.fold(this) { set, block -> set + block }

    operator fun minus(block: IpBlock): IpSet = with(block, NOTHING)

    /** Whether all of [block] is in the set. */
    operator fun contains(block: IpBlock): Boolean = part(block) === EVERYTHING

    /** Whether any address of [block] is in the set. */
    fun touches(block: IpBlock): Boolean = part(block).inside > 0

    /** The set in as few blocks as possible. */
    fun blocks(): List<IpBlock> = ArrayList<IpBlock>(size).also {
        collect(ipv4, IpBlock.ALL_IPV4, EVERYTHING, it)
        collect(ipv6, IpBlock.ALL_IPV6, EVERYTHING, it)
    }

    /** All addresses of one family that are not in the set, in as few blocks as possible. */
    fun around(isIpv6: Boolean): List<IpBlock> = ArrayList<IpBlock>(sizeAround(isIpv6)).also {
        collect(root(isIpv6), if (isIpv6) IpBlock.ALL_IPV6 else IpBlock.ALL_IPV4, NOTHING, it)
    }

    /**
     * The set with the gaps between neighbours filled: blocks of IPv4 that lie in the same /24 become
     * the smallest one that holds them all. A few strangers next door get in with them, and in return
     * the set takes far fewer blocks.
     */
    fun rounded(): IpSet = IpSet(filled(ipv4, 0), ipv6)

    private fun root(isIpv6: Boolean) = if (isIpv6) ipv6 else ipv4

    private fun with(block: IpBlock, value: Node): IpSet =
        if (block.isIpv6) IpSet(ipv4, put(ipv6, block, 0, value)) else IpSet(put(ipv4, block, 0, value), ipv6)

    private fun part(block: IpBlock): Node {
        var node = root(block.isIpv6)
        for (depth in 0 until block.prefix) node = (if (block.bit(depth)) node.upper else node.lower) ?: return node
        return node
    }

    companion object {
        private val NOTHING = Node(null, null, inside = 0, outside = 1)
        private val EVERYTHING = Node(null, null, inside = 1, outside = 0)

        /** The part of the network whose addresses count as neighbours; see [rounded]. */
        private const val NEIGHBOURS = 24

        val EMPTY = IpSet(NOTHING, NOTHING)

        fun of(blocks: Iterable<IpBlock>): IpSet = EMPTY + blocks

        /** [node] with everything in [block] set to [value]. */
        private fun put(node: Node, block: IpBlock, depth: Int, value: Node): Node {
            if (node === value) return node
            if (depth == block.prefix) return value
            // The halves of a part without any are like the part itself.
            val lower = node.lower ?: node
            val upper = node.upper ?: node
            return if (block.bit(depth)) join(lower, put(upper, block, depth + 1, value)) else join(put(lower, block, depth + 1, value), upper)
        }

        private fun filled(node: Node, depth: Int): Node {
            val lower = node.lower ?: return node
            val upper = node.upper ?: return node
            // One block needs nothing, and in a /24 with something in both halves the rest comes along.
            if (node.inside < 2) return node
            if (depth >= NEIGHBOURS && lower !== NOTHING && upper !== NOTHING) return EVERYTHING
            val first = filled(lower, depth + 1)
            val second = filled(upper, depth + 1)
            return if (first === lower && second === upper) node else join(first, second)
        }

        private fun join(lower: Node, upper: Node): Node =
            if (lower === upper && lower.lower == null) lower else Node(lower, upper, lower.inside + upper.inside, lower.outside + upper.outside)

        private fun collect(node: Node, block: IpBlock, wanted: Node, into: MutableList<IpBlock>) {
            if (node === wanted) into += block
            collect(node.lower ?: return, block.half(upper = false), wanted, into)
            collect(node.upper ?: return, block.half(upper = true), wanted, into)
        }
    }
}

/**
 * Many address ranges in little memory, only to be asked about single addresses. The files are
 * made by .github/scripts/direct-list.js, which describes the format.
 *
 * The arrays hold in turn the first address of a range and the first one behind it; a number stands
 * for an address of IPv4 and for a /48 of IPv6.
 */
class IpRanges private constructor(private val ipv4: LongArray, private val ipv6: LongArray) {
    operator fun contains(address: InetAddress): Boolean {
        val bytes = address.address
        val bounds = if (bytes.size == 4) ipv4 else ipv6
        val number = bytes.take(if (bytes.size == 4) 4 else 6).fold(0L) { sum, byte -> sum shl 8 or (byte.toLong() and 0xff) }
        val found = bounds.binarySearch(number)
        val passed = if (found >= 0) found + 1 else -found - 1
        return passed % 2 == 1
    }

    companion object {
        val NONE = IpRanges(LongArray(0), LongArray(0))

        @Throws(IllegalArgumentException::class)
        fun parse(bytes: ByteArray): IpRanges {
            var at = 0
            fun next(): Long {
                var number = 0L
                var shift = 0
                while (true) {
                    require(at < bytes.size && shift < Long.SIZE_BITS) { "damaged at $at" }
                    val byte = bytes[at++].toLong()
                    number = number or (byte and 0x7f shl shift)
                    if (byte >= 0) return number
                    shift += 7
                }
            }
            fun family(): LongArray {
                val count = next()
                // Every range takes two bytes at least.
                require(count in 0..bytes.size / 2) { "$count ranges" }
                var position = 0L
                return LongArray(count.toInt() * 2) { position += next(); position }
            }
            return IpRanges(family(), family()).also { require(at == bytes.size) { "more than the ranges" } }
        }
    }
}
