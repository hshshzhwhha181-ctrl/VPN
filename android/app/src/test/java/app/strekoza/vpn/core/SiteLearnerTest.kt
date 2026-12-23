package app.strekoza.vpn.core

import app.strekoza.vpn.core.DirectFixtures.blocks
import app.strekoza.vpn.core.DirectFixtures.ips
import app.strekoza.vpn.core.DirectFixtures.learned
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress

@OptIn(ExperimentalCoroutinesApi::class)
class SiteLearnerTest {
    private class FakeNames(val hosts: List<String>) : SiteNames {
        var tunnel: Any? = "tunnel 1"
        var day = 100L
        var learnedOn: Long? = null
        val rounds = ArrayList<Map<String, List<InetAddress>>>()
        val found = ArrayList<List<String>>()
        val asked = HashSet<String>()
        var questions = 0
        var asking = 0
        var askedAtOnce = 0
        var answer: suspend (String) -> List<InetAddress>? = { delay(50); ips("192.0.2.1") }

        override fun tunnel() = tunnel
        override suspend fun resolve(tunnel: Any, host: String): List<InetAddress>? {
            questions++
            asking++
            askedAtOnce = maxOf(askedAtOnce, asking)
            try { return answer(host) } finally { asking-- }
        }

        override suspend fun due() = hosts.takeIf { learnedOn != day }
        override suspend fun unknown(sites: List<String>) = sites - asked
        override suspend fun learn(answers: Map<String, List<InetAddress>>, own: List<String>, round: Boolean) {
            asked += own
            if (round) rounds += answers else found += own
            if (round) learnedOn = day
        }
    }

    private val hosts = List(20) { "h$it.example" }
    private val up = MutableStateFlow(true)
    private val own = MutableStateFlow(emptyList<String>())

    private fun TestScope.learner(names: FakeNames) = names.also { backgroundScope.launch { SiteLearner(it).run(up, own) } }

    @Test
    fun onceADaySomeTimeAfterConnectingAFewNamesAtATime() = runTest {
        up.value = false
        val names = learner(FakeNames(hosts))
        advanceTimeBy(3_600_000)
        assertEquals("nothing is asked outside the tunnel", 0, names.questions)
        up.value = true
        advanceTimeBy(30_000)
        assertEquals(0, names.questions)
        advanceTimeBy(2_000)
        assertEquals(hosts.toSet(), names.rounds.single().keys)
        assertEquals(4, names.askedAtOnce)
        up.value = false
        runCurrent()
        up.value = true
        advanceTimeBy(20 * 3_600_000L)
        assertEquals("a new connection on the same day asks nothing", 1, names.rounds.size)
        names.day++
        advanceTimeBy(3_600_000 + 1_000)
        assertEquals("a connection that lasts for days does", 2, names.rounds.size)
    }

    @Test
    fun aSiteOfTheUserIsLookedUpAtOnce() = runTest {
        val names = learner(FakeNames(hosts))
        names.learnedOn = names.day
        advanceTimeBy(600_000)
        assertEquals(0, names.questions)
        // Most sites know only some of these names.
        names.answer = { host -> ips("192.0.2.1").takeIf { !host.startsWith("m.") && !host.startsWith("lk.") } }
        own.value = listOf("mine.example")
        advanceTimeBy(1_500)
        assertEquals(listOf(listOf("mine.example")), names.found)
        own.value = listOf("mine.example", "other.example")
        advanceTimeBy(1_500)
        assertEquals("only what is new", listOf("other.example"), names.found.last())
        val before = names.questions
        advanceTimeBy(10 * 3_600_000L)
        assertEquals(before, names.questions)
        names.day++
        advanceTimeBy(3_600_000)
        assertTrue("and like the others from then on", "www.mine.example" in names.rounds.single() && hosts[0] in names.rounds.single())
    }

    @Test
    fun aSiteThatIsNotFoundIsAskedForAgain() = runTest {
        val names = learner(FakeNames(emptyList()))
        names.learnedOn = names.day
        names.answer = { null }
        own.value = listOf("mine.example")
        advanceTimeBy(60_000)
        assertEquals("three times", 3 * DirectPlan.namesOf("mine.example").size + 6, names.questions)
        assertTrue(names.found.isEmpty())
        names.answer = { ips("192.0.2.1") }
        advanceTimeBy(3_600_000)
        assertEquals("then every hour", listOf(listOf("mine.example")), names.found)
    }

    @Test
    fun aSiteThatDoesNotExistHoldsUpNoOther() = runTest {
        val names = learner(FakeNames(hosts))
        names.learnedOn = names.day
        names.answer = { host -> ips("192.0.2.1").takeIf { host.endsWith("mine.example") } }
        own.value = listOf("typo.example", "mine.example", "gone.example")
        advanceTimeBy(1_500)
        assertEquals(listOf(listOf("mine.example")), names.found)
    }

    @Test
    fun answersCountOnlyWhenTheTunnelWasTheSameAllTheTime() = runTest {
        val names = learner(FakeNames(hosts.take(2)))
        val hold = CompletableDeferred<Unit>()
        names.answer = { hold.await(); ips("192.0.2.1") }
        advanceTimeBy(32_000)
        assertEquals(2, names.asking)
        names.tunnel = "tunnel 2"
        hold.complete(Unit)
        advanceTimeBy(10_000)
        assertTrue(names.rounds.isEmpty())
        names.tunnel = null
        advanceTimeBy(3_600_000)
        assertEquals("no tunnel, no question", 2, names.questions)
    }

    @Test
    fun aBadMomentIsNoNews() = runTest {
        val names = learner(FakeNames(hosts))
        names.answer = { host -> if (host == hosts[0]) ips("192.0.2.1") else awaitCancellation() }
        advanceTimeBy(120_000)
        assertTrue(names.rounds.isEmpty())
        names.answer = { ips("192.0.2.1") }
        advanceTimeBy(3_600_000)
        assertEquals("asked again an hour later", 1, names.rounds.size)
    }

    // ---- What becomes of the answers ----------------------------------------------------------------

    private fun LearnedAddresses.of(vararg hosts: String, today: Long = DirectFixtures.TODAY) = of(hosts.asList(), today) { true }

    private fun LearnedAddresses.and(host: String, address: String, today: Long) = plus(mapOf(host to ips(address)), setOf("a.example", "b.example"), emptySet(), round = false, today = today)

    @Test
    fun oldAddressesAreKeptForAWeek() {
        val both = LearnedAddresses.NONE.and("a.example", "45.0.0.1", today = 100).and("a.example", "45.0.0.2", today = 104)
        assertEquals("the latest first", blocks("45.0.0.2", "45.0.0.1"), both.of("a.example", today = 107))
        assertEquals(blocks("45.0.0.2"), both.of("a.example", today = 108))
        assertEquals("a clock that jumped back", emptyList<IpBlock>(), both.of("a.example", today = 90))
        assertEquals("another name was asked for", blocks("45.0.0.1"), both.and("b.example", "45.0.0.3", today = 105).of("a.example", today = 105).drop(1))
        val moved = both.plus(mapOf("b.example" to ips("45.0.0.3")), setOf("b.example"), emptySet(), round = false, today = 105)
        assertEquals("a name that is on no list any more", emptyList<IpBlock>(), moved.of("a.example", today = 105))
    }

    /** The list may be off for longer than addresses are kept, and the site has to be found again after that. */
    @Test
    fun anOwnSiteIsUnknownAgainOnceItsAddressesAreForgotten() {
        val names = setOf("mine.example")
        val found = LearnedAddresses.NONE.plus(mapOf("mine.example" to ips("188.40.1.1")), names, own = names, round = true, today = 100)
        assertTrue(found.knows("mine.example", today = 107) && found.of("mine.example", today = 107).isNotEmpty())
        assertFalse(found.knows("mine.example", today = 108) || found.of("mine.example", today = 108).isNotEmpty())
        assertFalse("a clock that jumped back", found.knows("mine.example", today = 90))
        val removed = found.plus(emptyMap(), emptySet(), own = emptySet(), round = false, today = 101)
        assertFalse("the user has removed it", removed.knows("mine.example", today = 101))
    }

    @Test
    fun aSiteWithACrowdOfAddressesTakesAFewOfThem() {
        val crowd = ips(*Array(100) { "45.0.0.$it" })
        val learned = learned("a.example" to crowd, "b.example" to ips(*Array(100) { "45.1.0.$it" }), "c.example" to ips(*Array(100) { "45.2.0.$it" }))
        assertEquals(8, learned.of("a.example").size)
        assertEquals(16, learned.of("a.example", "b.example", "c.example").size)
    }

    @Test
    fun whatWasLearnedSurvivesTheProcess() {
        val learned = LearnedAddresses.NONE.plus(mapOf("a.example" to ips("45.0.0.1", "2a02:6b8::1")), setOf("a.example", "mine.example"), setOf("mine.example"), round = true, today = 100)
        val restored = LearnedAddresses.restore(learned.serialize())
        assertEquals(blocks("45.0.0.1", "2a02:6b8::1").toSet(), restored.of("a.example").toSet())
        assertEquals(100L, restored.round)
        assertTrue(restored.knows("mine.example", today = 100) && !restored.knows("a.example", today = 100))
        assertEquals("a look-up in between is no round", 100L, restored.and("a.example", "45.0.0.2", today = 101).round)
        for (damaged in listOf("", "{damaged", "[]", "{}", """{"names":[],"asked":{}}""", """{"names":{},"asked":[]}""", """{"names":{"a":{"45.0.0.1":"x"}},"asked":{}}""")) {
            assertEquals(damaged, LearnedAddresses.NONE.serialize(), LearnedAddresses.restore(damaged).serialize())
        }
        val forged = LearnedAddresses.restore("""{"names":{"a.example":{"evil.example":100,"45.0.0.1":100}},"asked":{}}""")
        assertEquals("never a name, which would have to be looked up", blocks("45.0.0.1"), forged.of("a.example"))
    }
}
