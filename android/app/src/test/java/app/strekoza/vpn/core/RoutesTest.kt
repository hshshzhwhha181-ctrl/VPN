package app.strekoza.vpn.core

import app.strekoza.vpn.core.DirectFixtures.block
import app.strekoza.vpn.core.DirectFixtures.blocks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import kotlin.random.Random

class RoutesTest {
    private fun routes(sites: List<List<IpBlock>>, sdk: Int, ipv6: Boolean, never: List<IpBlock> = emptyList()) = Routes.choose(sites, sdk, ipv6).routes(never)

    private operator fun List<IpBlock>.contains(address: InetAddress) = IpBlock.of(address) in IpSet.of(this)

    /** Where a packet goes, worked out from the routes alone: the tunnel has a default route unless it says what it wants. */
    private fun Routes.pastTheTunnel(address: InetAddress) = if (entering.isEmpty()) address in leaving else address !in entering

    /** Random sites of random blocks: whatever was chosen goes past the tunnel with what lies between neighbours, and nothing else does, on every version of Android. */
    @Test
    fun exactlyTheChosenSitesGoPastTheTunnel() {
        val random = Random(7)
        for (sdk in listOf(24, 28, 29, 31, 33, 36)) repeat(6) {
            val sites = List(40) { List(random.nextInt(1, 6)) { IpBlock.of(InetAddress.getByAddress(random.nextBytes(4)), random.nextInt(16, 33)) } }
            val never = List(5) { IpBlock.of(sites.random(random).random(random).address) }
            val choice = Routes.choose(sites, sdk, ipv6 = random.nextBoolean())
            val routes = choice.routes(never)
            assertTrue("something fits", choice.sites.isNotEmpty())
            val chosen = IpSet.of(sites.filterIndexed { index, _ -> index in choice.sites }.flatten()).rounded().blocks()
            repeat(400) { n ->
                val address = if (n % 3 == 0) InetAddress.getByAddress(random.nextBytes(4)) else sites.random(random).random(random).address
                val single = IpBlock.of(address)
                val expected = chosen.any { it.prefix <= 32 && IpBlock.of(address, it.prefix) == it } && single !in never
                assertEquals("$address on Android API $sdk", expected, routes.pastTheTunnel(address))
            }
        }
    }

    @Test
    fun sitesAreTakenWholeAndInOrderUntilTheLimit() {
        val sites = List(Routes.MAX_LEAVING + 100) { n -> listOf(block("45.${n * 23 / 256}.${n * 23 % 256}.0/24")) }
        val new = Routes.choose(sites, sdk = 33, ipv6 = true)
        assertEquals("the first ones", (0 until Routes.MAX_LEAVING).toSet(), new.sites)
        assertEquals(Routes.MAX_LEAVING, new.routes(emptyList()).leaving.size)
        assertTrue(new.routes(emptyList()).entering.isEmpty())
        val old = Routes.choose(sites, sdk = 29, ipv6 = true)
        val entering = old.routes(emptyList()).entering
        assertTrue(old.routes(emptyList()).leaving.isEmpty())
        assertTrue("${entering.size}", entering.size in Routes.MAX_ENTERING - 30..Routes.MAX_ENTERING + 1)
        assertTrue(0 in old.sites && sites.lastIndex !in old.sites && old.sites.size < new.sites.size)

        val large = sites.flatten()
        assertTrue("a site that does not fit stays in the tunnel", Routes.choose(listOf(large), sdk = 33, ipv6 = true).routes(emptyList()).isEmpty)
        for (sdk in listOf(29, 33)) assertEquals("and makes room for the next one", setOf(1), Routes.choose(listOf(large, sites[7]), sdk, ipv6 = true).sites)
        assertTrue(Routes.choose(emptyList(), sdk = 33, ipv6 = true).routes(emptyList()).isEmpty)
    }

    @Test
    fun theLargestRoutesAreWrittenFirst() {
        val entering = routes(listOf(blocks("45.10.0.0/19", "2a03:720::/32", "45.20.0.9")), sdk = 30, ipv6 = true).entering
        for (family in entering.groupBy { it.isIpv6 }.values) assertEquals(family.sortedBy { it.prefix }, family)
    }

    @Test
    fun theOlderSystemsSpendNoRoutesOnIpv6ThatLeadsNowhere() {
        val sites = listOf(blocks("45.10.0.0/24", "2a03:720::/32"))
        assertEquals("two for IPv6", 24 + 2, routes(sites, sdk = 29, ipv6 = false).entering.size)
        assertEquals(24 + 32, routes(sites, sdk = 29, ipv6 = true).entering.size)
        assertEquals(sites[0], routes(sites, sdk = 33, ipv6 = false).leaving)
        assertTrue("a site of IPv6 alone cannot be let past", Routes.choose(listOf(blocks("2a03:720::/32")), sdk = 29, ipv6 = false).sites.isEmpty())
    }

    /** See the comments in Routes: each version of Android has an opinion of its own about default routes. */
    @Test
    fun defaultRoutesAreThereOnlyWhereTheSystemNeedsThem() {
        val sites = listOf(blocks("45.10.0.0/24", "2a03:720::/32"))
        for (sdk in listOf(24, 27)) {
            val entering = routes(sites, sdk, ipv6 = true).entering
            assertTrue("Android 7 and 8 keep the one for IPv6", IpBlock.ALL_IPV6 in entering)
            assertEquals(24 + 1, entering.size)
        }
        for (sdk in 29..32) for (ipv6 in listOf(false, true)) assertTrue(routes(sites, sdk, ipv6).entering.none { it.prefix == 0 })
    }

    /** VpnService.Builder.addRoute throws on such an address, and then there is no tunnel at all. */
    @Test
    fun noRouteBeginsWithALoopbackAddress() {
        for (sdk in 24..32) {
            val routes = routes(listOf(blocks("126.10.0.7")), sdk, ipv6 = true)
            assertEquals(emptyList<IpBlock>(), routes.entering.filter { it.address.isLoopbackAddress })
            assertTrue(routes.pastTheTunnel(InetAddress.getByName("126.10.0.7")))
            for (neighbour in listOf("126.10.0.6", "126.255.255.255", "128.0.0.1")) assertFalse(neighbour, routes.pastTheTunnel(InetAddress.getByName(neighbour)))
        }
    }

    @Test
    fun nameServersAndVpnServersStayInside() {
        val sites = listOf(blocks("45.10.0.0/24"), blocks("45.20.0.7"))
        val never = blocks("45.10.0.53", "45.20.0.7", "9.9.9.9")
        for (sdk in listOf(29, 33)) {
            val routes = routes(sites, sdk, ipv6 = false, never)
            for (address in never) assertFalse("$address", routes.pastTheTunnel(address.address))
            assertTrue(routes.pastTheTunnel(InetAddress.getByName("45.10.0.54")))
        }
        assertTrue("nothing is left", routes(sites.drop(1), sdk = 29, ipv6 = false, never).isEmpty)
    }
}
