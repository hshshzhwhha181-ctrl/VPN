package app.strekoza.vpn.core

import app.strekoza.vpn.core.DirectFixtures.block
import app.strekoza.vpn.core.DirectFixtures.blocks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import kotlin.random.Random

class IpBlockTest {
    private fun set(vararg text: String) = IpSet.of(blocks(*text))
    private fun ip(text: String) = InetAddress.getByName(text)

    @Test
    fun readsBlocksAndSingleAddresses() {
        assertEquals("192.0.2.0/24", block("192.0.2.0/24").toString())
        assertEquals("192.0.2.7/32", block("192.0.2.7").toString())
        assertEquals("the bits behind the prefix are cleared", "192.0.2.0/24", block("192.0.2.77/24").toString())
        assertEquals(128, block("2001:db8::1").prefix)
        assertEquals("an IPv4 address in IPv6 form stays one", 128, block("::ffff:1").prefix)
        listOf("", "example.com", "192.0.2.0/33", "192.0.2/24", "2001:db8::/129").forEach { assertNull(it, IpBlock.parse(it)) }
    }

    @Test
    fun neighboursDuplicatesAndNestedBlocksBecomeOne() {
        assertEquals(blocks("192.0.2.0/23"), set("192.0.2.0/24", "192.0.3.0/24", "192.0.2.9", "192.0.2.0/24").blocks())
        assertEquals("not two halves of the same block", blocks("192.0.1.0/24", "192.0.2.0/24"), set("192.0.2.0/24", "192.0.1.0/24").blocks())
        assertEquals(blocks("0.0.0.0/0"), set("0.0.0.0/1", "128.0.0.0/1").blocks())
        assertEquals(blocks("192.0.2.0/24", "2001:db8::/32"), set("2001:db8::/32", "192.0.2.0/24").blocks())
        assertTrue(IpSet.EMPTY.isEmpty && IpSet.EMPTY.blocks().isEmpty())
    }

    @Test
    fun theRestOfTheAddressSpace() {
        assertEquals(blocks("0.0.0.0/0"), IpSet.EMPTY.around(isIpv6 = false))
        assertEquals(blocks("::/0"), set("0.0.0.0/1").around(isIpv6 = true))
        assertEquals(blocks("128.0.0.0/1"), set("0.0.0.0/1").around(isIpv6 = false))
        assertEquals("one route for each bit of the prefix", 24, set("192.0.2.0/24").around(isIpv6 = false).size)
        assertEquals(32, set("2001:db8::/32").around(isIpv6 = true).size)
        assertEquals("nothing of IPv4 is left", emptyList<IpBlock>(), set("0.0.0.0/0").around(isIpv6 = false))
    }

    @Test
    fun takingSomethingOutLeavesTheRest() {
        val set = set("192.0.2.0/24") - block("192.0.2.5")
        assertEquals(8, set.size)
        assertFalse(block("192.0.2.5") in set)
        assertTrue(block("192.0.2.4") in set && block("192.0.2.6") in set)
        assertFalse("not as a whole any more", block("192.0.2.0/24") in set)
        assertTrue(set.touches(block("192.0.2.0/24")) && !set.touches(block("192.0.3.0/24")))
        assertEquals("and putting it back", blocks("192.0.2.0/24"), (set + block("192.0.2.5")).blocks())
        assertTrue((set - block("192.0.0.0/16")).isEmpty)
    }

    /** Checked against the plain definition: an address is in the set when it is in one of the blocks. */
    @Test
    fun everyAddressIsOnExactlyOneSide() {
        val random = Random(1)
        repeat(20) {
            val blocks = List(200) { IpBlock.of(InetAddress.getByAddress(random.nextBytes(4)), random.nextInt(10, 33)) }
            val out = List(20) { IpBlock.of(blocks.random(random).address, random.nextInt(24, 33)) }
            val set = out.fold(IpSet.of(blocks)) { set, block -> set - block }
            val inside = set.blocks()
            val outside = set.around(isIpv6 = false)
            assertEquals("nothing is counted twice and nothing is missing", 1L shl 32, (inside + outside).sumOf { 1L shl (32 - it.prefix) })
            assertEquals(set.size, inside.size)
            assertEquals(set.sizeAround(isIpv6 = false), outside.size)
            repeat(500) { n ->
                val address = InetAddress.getByAddress(if (n % 2 == 0) random.nextBytes(4) else blocks.random(random).address.address.also { it[3] = random.nextInt().toByte() })
                val expected = blocks.any { covers(it, address) } && out.none { covers(it, address) }
                assertEquals("$address", expected, IpBlock.of(address) in set)
                assertEquals("$address", expected, inside.any { covers(it, address) })
                assertEquals("$address", !expected, outside.any { covers(it, address) })
            }
        }
    }

    @Test
    fun neighboursAreRoundedToOneBlock() {
        fun rounded(vararg blocks: String) = IpSet.of(blocks.map(::block)).rounded().blocks()
        assertEquals(blocks("45.10.0.4/30"), rounded("45.10.0.4", "45.10.0.7"))
        assertEquals(blocks("45.10.0.0/24"), rounded("45.10.0.4", "45.10.0.5", "45.10.0.200"))
        assertEquals("only within a /24", blocks("45.10.0.255", "45.10.1.0"), rounded("45.10.0.255", "45.10.1.0"))
        assertEquals("large blocks stay as they are", blocks("45.10.0.0/23", "45.10.3.0/24"), rounded("45.10.0.0/23", "45.10.3.0/24"))
        assertEquals("and so does IPv6", blocks("2a03::1", "2a03::4"), rounded("2a03::1", "2a03::4"))
        assertTrue(IpSet.EMPTY.rounded().isEmpty)

        val random = Random(3)
        repeat(20) {
            val blocks = List(300) { IpBlock.of(InetAddress.getByAddress(byteArrayOf(45, 10, random.nextInt(60).toByte(), random.nextInt().toByte())), random.nextInt(22, 33)) }
            val set = IpSet.of(blocks)
            val round = set.rounded()
            assertTrue("nothing is lost", blocks.all { it in round })
            val out = round.blocks()
            assertEquals("one block for each /24 at most", out.size, out.map { IpBlock.of(it.address, minOf(it.prefix, 24)) }.toSet().size)
            for (block in out) assertTrue("nothing comes in that has no neighbour", IpBlock.of(block.address, minOf(block.prefix, 24)).let(set::touches))
            assertEquals(out, round.rounded().blocks())
        }
    }

    /** Without the code under test. */
    private fun covers(block: IpBlock, address: InetAddress): Boolean {
        val number = { ip: InetAddress -> ip.address.fold(0L) { sum, byte -> sum * 256 + (byte.toLong() and 0xff) } }
        return number(address) - number(block.address) in 0 until (1L shl (32 - block.prefix))
    }

    @Test
    fun rangesKnowTheirAddresses() {
        val ranges = DirectFixtures.ranges("45.10.0.0/16", "45.12.0.0/32", "2a02:6b8::/32", "2a03::/48")
        listOf("45.10.0.0", "45.10.255.255", "45.12.0.0", "2a02:6b8::1", "2a02:6b8:ffff:ffff::1", "2a03::1").forEach { assertTrue(it, ip(it) in ranges) }
        listOf("45.9.255.255", "45.11.0.0", "45.12.0.1", "0.0.0.0", "255.255.255.255", "2a02:6b9::", "2a03:0:1::", "::", "ffff::").forEach { assertFalse(it, ip(it) in ranges) }
        assertTrue(ip("0.0.0.0") in DirectFixtures.ranges("0.0.0.0/8") && ip("255.1.1.1") in DirectFixtures.ranges("255.0.0.0/8"))
        assertFalse(ip("45.10.0.1") in IpRanges.NONE)
    }

    @Test
    fun damagedRangesAreRefused() {
        for (bytes in listOf(byteArrayOf(), byteArrayOf(0), byteArrayOf(1, 5), byteArrayOf(-1, -1), byteArrayOf(0, 0, 0), byteArrayOf(100, 1, 1, 0), ByteArray(20) { -1 })) {
            assertThrows(bytes.contentToString(), IllegalArgumentException::class.java) { IpRanges.parse(bytes) }
        }
    }

    @Test
    fun specialAddressesNeverCountAsPublic() {
        listOf(
            "10.66.0.1", "192.168.1.1", "172.31.255.255", "127.0.0.1", "100.64.0.1", "169.254.1.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "192.0.2.1",
            "::1", "fe80::1", "fd00::1", "ff02::1", "2001:db8::1", "2002::1", "64:ff9b::1",
        ).forEach { assertTrue(it, block(it) in SpecialAddresses) }
        listOf("8.8.8.8", "172.32.0.1", "100.128.0.1", "223.255.255.255", "2a02:6b8::1", "2001:4860::1").forEach { assertFalse(it, block(it) in SpecialAddresses) }
        assertTrue("a block with a private part", block("172.0.0.0/8") in SpecialAddresses)
    }
}
