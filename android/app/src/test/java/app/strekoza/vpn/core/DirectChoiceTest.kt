package app.strekoza.vpn.core

import app.strekoza.vpn.core.DirectFixtures.OWN_PACKAGE
import app.strekoza.vpn.core.DirectFixtures.list
import app.strekoza.vpn.core.DirectFixtures.service
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectChoiceTest {
    private fun parse(json: String) = DirectChoice.parse(json, OWN_PACKAGE)
    private fun apps(json: String) = parse("""{"enabled":true,"groups":{"banks":true,"markets":true,"max":true},"apps":$json,"own":[]}""")?.apps
    private fun own(vararg text: Any?) = parse(JSONObject(mapOf("enabled" to true, "groups" to JSONObject(), "apps" to JSONObject(), "own" to JSONArray(listOf(*text)))).toString())?.own

    @Test
    fun everythingOnTheListIsOnFromTheStart() {
        val choice = DirectChoice()
        assertTrue(choice.enabled)
        assertEquals(setOf(DirectGroup.BANKS, DirectGroup.MARKETS, DirectGroup.MAX), choice.groups)
        for (app in listOf("ru.chat", "ru.shop", "ru.bank", "ru.bank.kids", "ru.white.label.of_somebody")) assertTrue(app, choice.takes(app, list))
        for (app in listOf("ru.state", "ru.taxi", "org.example.browser", "ru.bankrupt", "ru.white.labels")) assertFalse(app, choice.takes(app, list))
    }

    @Test
    fun whatTheUserHasUntickedStaysOutAndWhatALaterVersionAddsIsOn() {
        val choice = DirectChoice(apps = mapOf("ru.bank" to false, "org.example.game" to true))
        assertFalse(choice.takes("ru.bank", list))
        assertTrue("the bank's other application", choice.takes("ru.bank.kids", list))
        assertTrue(choice.takes("org.example.game", list))
        val later = DirectList(list.services + service("new") + service("games", apps = listOf("org.example.game", "org.example.other")))
        assertFalse(choice.takes("ru.bank", later))
        assertTrue(choice.takes("ru.new", later) && choice.takes("org.example.other", later))
        assertFalse("a group that is off takes nothing new along", choice.copy(groups = setOf(DirectGroup.MAX)).takes("ru.new", later))
    }

    @Test
    fun surviveStorage() {
        val choice = DirectChoice(false, setOf(DirectGroup.MARKETS), mapOf("ru.bank" to true, "ru.shop" to false), listOf("example.ru", "xn--e1afmkfd.xn--p1ai"))
        assertEquals(choice, parse(choice.toJson().toString()))
        assertEquals(DirectChoice(), parse(DirectChoice().toJson().toString()))
        assertEquals("a group that a later version has added is on", DirectGroup.ALL, parse("""{"enabled":true,"groups":{},"apps":{},"own":[]}""")?.groups)
    }

    @Test
    fun onlyAChoiceIsTakenForOne() {
        val good = """{"enabled":true,"groups":{"banks":true,"markets":false,"max":true},"apps":{},"own":[]}"""
        assertEquals(setOf(DirectGroup.BANKS, DirectGroup.MAX), parse(good)?.groups)
        for (bad in listOf(
            "", "null", "[]", "true", good.dropLast(1), "{}",
            good.replace("\"enabled\":true", "\"enabled\":\"true\""), good.replace("\"enabled\":true,", ""),
            good.replace("\"markets\":false", "\"markets\":0"), good.replace("\"markets\":false", "\"markets\":null"),
            good.replace("\"apps\":{}", "\"apps\":[]"), good.replace("\"own\":[]", "\"own\":\"example.ru\""),
        )) assertNull(bad, parse(bad))
    }

    @Test
    fun onlyPackageNamesAreTakenForApplications() {
        assertEquals(
            mapOf("ru.rostel" to true, "com.example.App_2" to false),
            apps("""{"ru.rostel":true,"com.example.App_2":false,"a.b":"true","a.c":1,"a.d":null,"":true,"nodots":true,".a.b":true,"a..b":true,"a.b.":true,"a.b c":true,"a.b\nc.d":true,"1a.b":true,"../a.b":true,"a.1b":true}"""),
        )
        assertEquals("this app measures the tunnel through the tunnel", emptyMap<String, Boolean>(), apps("""{"$OWN_PACKAGE":true}"""))
        assertFalse(DirectChoice.isPackage("a." + "b".repeat(300)))
        assertEquals(DirectChoice.MAX_APPS, apps(JSONObject((1..5_000).associate { "a.b$it" to true }).toString())?.size)
    }

    @Test
    fun onlyDomainsAreTakenForSites() {
        assertEquals(listOf("example.ru", "lk.example.ru"), own("example.ru", "EXAMPLE.ru", "www.example.ru", "lk.example.ru"))
        assertEquals("the form of the DNS", listOf("xn--e1afmkfd.xn--p1ai"), own("пример.рф", "xn--e1afmkfd.xn--p1ai"))
        assertEquals(
            emptyList<String>(),
            own("", "ru", "1.2.3.4", "1.2.3.4/8", "::1", "https://example.ru", "example.ru/path", "example.ru:443", "user@example.ru", "*.example.ru", "-a.ru", "a_b.ru", "exa mple.ru", "example..ru", ".ru", "www.ru", "a".repeat(300) + ".ru", 5, JSONObject.NULL, JSONArray()),
        )
        assertEquals(DirectChoice.MAX_OWN, own(*Array(200) { "site$it.ru" })?.size)
    }

    @Test
    fun decisionsAboutApplicationsThatAreGoneAreKept() {
        val old = DirectChoice(apps = mapOf("ru.gone" to false, "ru.bank" to false, "ru.state" to true))
        val installed = setOf("ru.bank", "ru.state", "ru.shop")
        val new = DirectChoice(apps = mapOf("ru.shop" to false)).keeping(old, installed)
        assertEquals("what the page showed is as the page says", mapOf("ru.gone" to false, "ru.shop" to false), new.apps)
        assertEquals(DirectChoice.MAX_APPS, DirectChoice().keeping(DirectChoice(apps = (1..2_000).associate { "a.b$it" to true }), emptySet()).apps.size)
    }

    @Test
    fun anUpdateKeepsWhatWasChosenAndSwitchesTheListOn() {
        val chosen = setOf("org.example.browser", "ru.state", "ru.bank", "not a package")
        val was = DirectChoice.migrated(enabled = true, chosen, list)
        assertTrue(was.enabled && was.groups == DirectGroup.ALL && was.own.isEmpty())
        for (app in chosen - "not a package") assertTrue(app, was.takes(app, list))
        assertTrue("what was not on the old list is on now", was.takes("ru.shop", list))
        assertEquals(3, was.apps.size)

        val off = DirectChoice.migrated(enabled = false, chosen, list)
        assertTrue(off.enabled)
        assertTrue(off.takes("ru.state", list) && off.takes("ru.bank", list))
        assertFalse("it went through the VPN before the update", off.takes("org.example.browser", list))
        assertEquals("nothing was chosen", DirectChoice(), DirectChoice.migrated(enabled = false, setOf(""), list))
    }
}
