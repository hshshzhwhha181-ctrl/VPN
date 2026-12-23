package app.strekoza.vpn.core

import app.strekoza.vpn.core.DirectFixtures.block
import app.strekoza.vpn.core.DirectFixtures.blocks
import app.strekoza.vpn.core.DirectFixtures.ips
import app.strekoza.vpn.core.DirectFixtures.learned
import app.strekoza.vpn.core.DirectFixtures.list
import app.strekoza.vpn.core.DirectFixtures.plan
import app.strekoza.vpn.core.DirectFixtures.service
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectPlanTest {
    private val everyApp = setOf("ru.chat", "ru.shop", "ru.bank", "ru.bank.kids", "ru.white.label.x", "ru.state", "org.example.browser")

    private fun DirectPlan.leaving() = routes(ipv6 = true, never = emptyList()).leaving

    @Test
    fun theDefaultTakesTheWholeListPastTheTunnel() {
        val plan = plan(installed = everyApp)
        assertEquals(setOf("ru.chat", "ru.shop", "ru.bank", "ru.bank.kids", "ru.white.label.x"), plan.apps)
        assertEquals(IpSet.of(list.services.flatMap { it.blocks }).blocks(), plan.leaving())
        assertEquals(DirectInfo(enabled = true, apps = 5, sites = 5), plan.info(ipv6 = false))
        assertEquals(mapOf("chat" to listOf("chat.ru"), "shop" to listOf("shop.ru", "s.ru"), "bank" to listOf("bank.ru"), "small" to listOf("small.ru")), plan.domains())
        assertEquals(listOf("www.bank.ru", "api.bank.ru"), plan.ask())
    }

    @Test
    fun aGroupThatIsOffStaysInWithItsSitesAndApplications() {
        val plan = plan(DirectChoice(groups = setOf(DirectGroup.MAX), apps = mapOf("ru.bank" to true)), installed = everyApp)
        assertEquals("but for what the user has ticked himself", setOf("ru.chat", "ru.bank"), plan.apps)
        assertEquals(blocks("45.10.0.0/19"), plan.leaving())
        assertEquals(DirectInfo(enabled = true, groups = setOf(DirectGroup.MAX), apps = 2, sites = 1), plan.info(ipv6 = false))
    }

    @Test
    fun switchedOffOrUnderLockdownNothingGoesPastTheTunnel() {
        val choice = DirectChoice(apps = mapOf("ru.state" to true), own = listOf("mine.example"))
        val known = learned("mine.example" to ips("188.40.1.1"))
        assertTrue(plan(choice, everyApp, learned = known).run { "ru.state" in apps && block("188.40.1.1") in leaving() })
        val off = plan(choice.copy(enabled = false), everyApp, learned = known)
        val locked = plan(choice, everyApp, learned = known, lockdown = true)
        for (plan in listOf(off, locked)) {
            assertEquals(emptySet<String>(), plan.apps)
            assertTrue(plan.routes(ipv6 = true, never = emptyList()).isEmpty)
            assertEquals("no reason to restart a tunnel that lets nothing past", DirectPlan.NONE, plan)
            assertEquals(emptyList<String>(), plan.ask())
        }
        assertEquals(DirectInfo(enabled = false, own = choice.own), off.info(ipv6 = false))
        assertEquals("the switch is still on, only without effect", DirectInfo(enabled = true, own = choice.own, blocked = true), locked.info(ipv6 = false))
    }

    /** Whoever restarts the tunnel for less interrupts every download of the user. */
    @Test
    fun onlyWhatTheUserWouldNoticeIsWorthARestart() {
        val choice = DirectChoice(own = listOf("mine.example"))
        val plan = plan(choice, everyApp)
        assertEquals("an application that is not concerned", plan, plan(choice, everyApp + "org.example.new"))
        assertEquals("another address of a listed site", plan, plan(choice, everyApp, learned = learned("api.bank.ru" to ips("45.50.1.1"))))
        assertEquals("an own site that has not been found", plan, plan(choice.copy(own = listOf("mine.example", "other.example")), everyApp))

        assertNotEquals("a listed application", plan, plan(choice, everyApp + "ru.small"))
        assertNotEquals("one that was unticked", plan, plan(choice.copy(apps = mapOf("ru.bank" to false)), everyApp))
        assertNotEquals("a group", plan(choice, emptySet()), plan(choice.copy(groups = setOf(DirectGroup.BANKS)), emptySet()))
        val found = plan(choice, everyApp, learned = learned("mine.example" to ips("188.40.1.1")))
        assertNotEquals("an own site that has been found", plan, found)
        assertEquals("but not one that has moved", found, plan(choice, everyApp, learned = learned("www.mine.example" to ips("188.40.1.2"))))
        assertEquals(plan.hashCode(), plan(choice, everyApp + "org.example.new").hashCode())
    }

    @Test
    fun aRemovedApplicationIsForgotten() {
        val plan = plan(installed = everyApp)
        assertEquals(plan(installed = everyApp - "ru.bank"), plan.without("ru.bank"))
        assertNotEquals("so that it is noticed when it comes back", plan, plan.without("ru.bank"))
        assertEquals(plan, plan.without("org.example.browser"))
    }

    @Test
    fun ownSitesComeFirstThenThoseWhoseApplicationIsHere() {
        // On an old system hardly anything fits: these take 28 to 30 routes each, minus what they share.
        val many = List(40) { service("s$it", nets = listOf("${20 + it * 5}.${it * 6}.${it * 3}.${it + 1}/32")) }
        val long = DirectList(many)
        fun fitting(plan: DirectPlan) = plan.domains().keys
        val plain = plan(list = long, sdk = 29)
        assertTrue("s0" in fitting(plain) && "s39" !in fitting(plain))
        assertTrue("s39" in fitting(plan(list = long, sdk = 29, installed = setOf("ru.s39"))))
        assertEquals("the others keep their order", fitting(plain).first(), fitting(plan(list = long, sdk = 29, installed = setOf("ru.s39"))).elementAt(1))

        val own = List(30) { "own$it.example" }
        val addresses = own.mapIndexed { index, site -> site to ips("${200 - index * 3}.${index * 7}.${index * 5}.9") }
        val mine = plan(DirectChoice(own = own), list = long, sdk = 29, learned = learned(*addresses.toTypedArray()))
        assertTrue("nothing of the list is left", fitting(mine).size < fitting(plain).size)
        val entering = mine.routes(ipv6 = false, never = emptyList()).entering
        assertTrue("${entering.size}", entering.size <= Routes.MAX_ENTERING + 1)
        val inside = IpSet.of(entering)
        assertFalse(inside.touches(IpBlock.of(addresses[0].second[0])))
        val past = (addresses.map { IpBlock.of(it.second[0]) } + many.map { it.blocks[0] }).count { !inside.touches(it) }
        assertEquals("what does not fit is not counted", past, mine.info(ipv6 = false).sites)
        assertTrue("$past", past in 5..29)
    }

    @Test
    fun theFigureTellsWhatReallyGoesPastTheTunnel() {
        val wide = DirectList(List(Routes.MAX_LEAVING + 100) { n -> service("s$n", nets = listOf("45.${n * 23 / 256}.${n * 23 % 256}.0/24")) })
        assertEquals(Routes.MAX_LEAVING, plan(list = wide, sdk = 33).info(ipv6 = false).sites)
        val old = plan(list = wide, sdk = 28).info(ipv6 = false).sites
        assertTrue("$old", old in 20..200)
        val withIpv6 = plan(sdk = 30).let { it.info(ipv6 = false).sites to it.info(ipv6 = true).sites }
        assertEquals("a small list fits either way", 5 to 5, withIpv6)
    }

    // ---- What was learned -------------------------------------------------------------------------

    @Test
    fun onlyBelievableAddressesGetPastTheTunnel() {
        val answers = learned(
            // Russian; shared by strangers; abroad; private; the tunnel's own.
            "api.bank.ru" to ips("45.50.0.1", "45.50.0.99", "188.40.1.1", "192.168.1.1", "10.66.0.1"),
            "www.bank.ru" to ips("45.30.0.8", "2a02:6b8::5", "2606:4700::5", "::1"),
            "stranger.example" to ips("45.50.0.2"),
            "mine.example" to ips("188.40.1.2", "104.16.1.1", "45.50.0.99", "127.0.0.1", "2606:4700::6", "0.0.0.0", "224.0.0.1"),
        )
        val plan = plan(DirectChoice(own = listOf("mine.example")), learned = answers)
        val expected = list.services.flatMap { it.blocks } + blocks("45.50.0.1", "2a02:6b8::5", "188.40.1.2")
        assertEquals(IpSet.of(expected).blocks(), plan.leaving())
    }

    @Test
    fun anOwnSiteBehindACdnStaysInTheTunnel() {
        val plan = plan(DirectChoice(own = listOf("mine.example")), learned = learned("mine.example" to ips("104.16.1.1"), "www.mine.example" to ips("104.17.1.1")))
        assertEquals(plan(), plan)
        assertEquals(5, plan.info(ipv6 = false).sites)
    }

    @Test
    fun ownSitesAreAskedForUnderTheNamesPeopleUse() {
        assertEquals(listOf("mine.example", "www.mine.example", "m.mine.example", "api.mine.example", "lk.mine.example", "online.mine.example"), DirectPlan.namesOf("mine.example"))
        assertTrue("too long for another word in front", DirectPlan.namesOf("a".repeat(63) + ("." + "b".repeat(62)).repeat(3)).all(NetAddr::isHostname))
    }
}
