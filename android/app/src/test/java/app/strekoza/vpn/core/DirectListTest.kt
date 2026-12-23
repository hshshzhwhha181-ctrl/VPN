package app.strekoza.vpn.core

import app.strekoza.vpn.core.DirectFixtures.OWN_PACKAGE
import app.strekoza.vpn.core.DirectFixtures.block
import app.strekoza.vpn.core.DirectFixtures.resource
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.IDN
import java.net.InetAddress

/** The list, first in small and then as it ships. */
class DirectListTest {
    @Test
    fun aListIsReadWithEverythingItSays() {
        val text = """{"date":"2026-12-23","shared":["45.50.0.99"],"offered":["ru.state"],"services":[
            {"id":"bank","name":"Банк","group":"banks","apps":["ru.bank"],"prefixes":["ru.white.label."],"sites":["банк.рф"],"ask":["bank.ru"],"nets":["45.30.0.0/24","2a03:720::/32"]},
            {"id":"max","name":"MAX","group":"max","nets":[]}]}"""
        val list = DirectList.parse(text)
        val bank = list.services[0]
        assertEquals(listOf("bank", "Банк", DirectGroup.BANKS), listOf(bank.id, bank.name, bank.group))
        assertEquals(listOf(listOf("ru.bank"), listOf("ru.white.label."), listOf("банк.рф"), listOf("bank.ru")), listOf(bank.apps, bank.prefixes, bank.sites, bank.ask))
        assertEquals(DirectFixtures.blocks("45.30.0.0/24", "2a03:720::/32"), bank.blocks)
        assertTrue(list.services[1].run { apps.isEmpty() && prefixes.isEmpty() && sites.isEmpty() && ask.isEmpty() && blocks.isEmpty() })
        assertTrue(list.isShared(InetAddress.getByName("45.50.0.99")) && !list.isShared(InetAddress.getByName("45.50.0.98")))
        assertEquals(bank, list.serviceOf("ru.white.label.one"))
        assertTrue(list.knows("ru.state") && list.knows("ru.bank") && !list.knows("ru.white.label"))
        for ((from, to) in listOf("banks" to "shops", "45.30.0.0/24" to "45.30.0.0/33", "\"services\"" to "\"service\"")) {
            assertThrows(to, JSONException::class.java) { DirectList.parse(text.replace(from, to)) }
        }
    }

    // ---- The one that ships ---------------------------------------------------------------------------

    private val shipped by lazy { DirectList.parse(resource("direct.json").readText()) }
    private val russia by lazy { IpRanges.parse(resource("ru_networks.bin").readBytes()) }
    private val cdn by lazy { IpRanges.parse(resource("cdn_networks.bin").readBytes()) }

    /** A typo in it would go unnoticed, because unknown packages are simply not shown. */
    @Test
    fun theShippedApplicationsAreWellFormed() {
        val apps = shipped.services.flatMap { it.apps } + shipped.offered
        assertTrue("${apps.size}", apps.size > 500)
        assertEquals("one place each", apps.distinct(), apps)
        for (app in apps) assertTrue(app, DirectChoice.isPackage(app) && app != OWN_PACKAGE)
        for (prefix in shipped.services.flatMap { it.prefixes }) assertTrue(prefix, prefix.endsWith(".") && prefix.count { it == '.' } >= 3 && !OWN_PACKAGE.startsWith(prefix))
        assertEquals(shipped.services.size, shipped.services.map { it.id }.distinct().size)
        for (group in DirectGroup.entries) assertTrue(group.wire, shipped.services.any { it.group == group && it.apps.isNotEmpty() && it.sites.isNotEmpty() })
    }

    @Test
    fun theBigNamesAreOnFromTheStart() {
        val groups = mapOf(
            "ru.oneme.app" to "max", "com.wildberries.ru" to "markets", "ru.ozon.app.android" to "markets", "com.avito.android" to "markets", "ru.beru.android" to "markets",
            "ru.sportmaster.app" to "markets", "ru.foodfox.client" to "markets",
            "ru.sberbankmobile" to "banks", "com.idamob.tinkoff.android" to "banks", "ru.vtb24.mobilebanking.android" to "banks", "ru.alfabank.mobile.android" to "banks",
            "ru.gazprombank.android.mobilebank.app" to "banks", "ru.nspk.mirpay" to "banks", "ru.ozon.fintech.finance" to "banks",
        )
        for ((app, group) in groups) {
            assertEquals(app, group, shipped.serviceOf(app)?.group?.wire)
            assertTrue(app, DirectChoice().takes(app, shipped))
        }
        for (app in listOf("ru.rostel", "ru.mts.mymts", "ru.yandex.taxi", "com.vkontakte.android")) assertTrue(app, app in shipped.offered && !DirectChoice().takes(app, shipped))
    }

    /** Otherwise every web page would go past the VPN while the app says "Защищён". */
    @Test
    fun noBrowserIsOnTheList() {
        val browsers = Regex(
            "com\\.yandex\\.(browser|alpha|beta)|ru\\.yandex\\.searchplugin|com\\.(android|google\\.android)\\.|org\\.(chromium|mozilla|torproject)\\.|" +
                "com\\.opera\\.|com\\.sec\\.android|com\\.microsoft\\.emmx|com\\.brave\\.|com\\.vivaldi\\.|com\\.duckduckgo\\.|" +
                "com\\.kiwibrowser|com\\.UCMobile|mark\\.via|com\\.(mi|huawei|heytap|vivo|coloros|hihonor)\\.|ru\\.mail\\.browser|com\\.ecosia\\.",
        )
        val apps = shipped.services.flatMap { it.apps + it.prefixes } + shipped.offered
        assertEquals(emptyList<String>(), apps.filter { browsers.containsMatchIn(it) || it.endsWith(".browser") && it != "ru.pyaterochka.app.browser" })
    }

    @Test
    fun theShippedAddressesAreRussianAndNobodyElses() {
        for (service in shipped.services) {
            for (block in service.blocks) {
                val name = "${service.id} $block"
                assertFalse(name, block in SpecialAddresses)
                assertTrue("$name is too wide", block.prefix >= if (block.isIpv6) 29 else 18)
                // This shop lives in the network of its parent company, which lets the rest of it to others.
                if (service.id != "aliexpress") assertFalse("$name is a CDN", block.address in cdn)
                assertFalse("$name is shared", shipped.isShared(block.address))
                // A single address of a provider; what a service runs itself may be registered anywhere.
                if (block.prefix == 32) assertTrue("$name is abroad", block.address in russia)
            }
            assertEquals("${service.id}: sites and addresses come together", service.sites.isEmpty(), service.blocks.isEmpty())
            for (site in service.sites) assertTrue(site, NetAddr.isHostname(IDN.toASCII(site)) && '.' in site)
            for (name in service.ask) assertTrue(name, NetAddr.isHostname(name) || '_' in name)
        }
    }

    @Test
    fun theShippedRangesKnowRussiaAndTheWorld() {
        for (address in listOf("77.88.8.8", "87.250.250.242", "194.54.14.168", "2a02:6b8::feed:ff")) assertTrue(address, InetAddress.getByName(address) in russia)
        for (address in listOf("8.8.8.8", "1.1.1.1", "188.40.1.1", "94.140.14.14", "2606:4700::1111", "10.0.0.1")) assertFalse(address, InetAddress.getByName(address) in russia)
        for (address in listOf("104.21.32.39", "172.67.182.196", "151.101.1.1", "142.250.1.1", "157.240.1.1", "149.154.167.99", "2606:4700::1111", "13.107.42.14")) {
            assertTrue(address, InetAddress.getByName(address) in cdn)
        }
        for (address in listOf("188.40.1.1", "77.88.8.8", "194.54.14.168")) assertFalse(address, InetAddress.getByName(address) in cdn)
    }

    /** The figures of the budget: they change when the list does, and nobody should be surprised by that. */
    @Test
    fun theMostUsedServicesFit() {
        fun plan(sdk: Int, installed: Set<String> = emptySet()) =
            DirectPlan.of(DirectChoice(), shipped, installed, lockdown = false, sdk, LearnedAddresses.NONE, SiteTrust(shipped, { russia }, { cdn }), today = 100)

        val new = plan(sdk = 33)
        val leaving = new.routes(ipv6 = true, never = emptyList()).leaving
        assertTrue("${leaving.size}", leaving.size in 200..Routes.MAX_LEAVING)
        val order = shipped.services.filter { it.blocks.isNotEmpty() }.map { it.id }
        assertEquals("on Android 13 every service with addresses of its own fits", order.toSet(), new.domains().keys)
        for (id in listOf("max", "wildberries", "ozon", "avito", "yandex-market", "sberbank", "tbank", "vtb", "alfabank", "gazprombank")) assertTrue(id, id in new.domains())

        val old = plan(sdk = 29)
        assertTrue(old.routes(ipv6 = false, never = emptyList()).entering.size <= Routes.MAX_ENTERING + 1)
        assertTrue("${old.domains().keys}", old.domains().keys.containsAll(listOf("max", "wildberries", "ozon", "avito")))
        for (app in listOf("ru.sberbankmobile", "com.idamob.tinkoff.android", "ru.vtb24.mobilebanking.android")) {
            assertTrue("whoever has the application gets the site", shipped.serviceOf(app)!!.id in plan(sdk = 29, installed = setOf(app)).domains())
        }
    }

    @Test
    fun logInsAreCoveredWithTheSites() {
        val past = IpSet.of(shipped.services.flatMap { it.blocks })
        // From the published records of these names, December 2026.
        for (address in listOf("194.54.14.168", "178.130.128.27", "185.62.202.2", "185.73.193.68", "155.212.204.23")) assertTrue(address, block(address) in past)
    }

    // ---- What the page gets ----------------------------------------------------------------------------

    private fun JSONArray.objects() = (0 until length()).map(::getJSONObject)

    @Test
    fun thePageShowsTheListedApplicationsFirst() {
        val installed = listOf(
            LaunchableApp("org.example.yozh", "Ёжик"),
            LaunchableApp("org.example.zebra", "Зебра"),
            LaunchableApp("org.example.elka", "Ель"),
            LaunchableApp("org.example.abc", "абрикос"),
            LaunchableApp("ru.taxi", "Такси"),
            LaunchableApp("ru.state", "Услуги"),
            LaunchableApp("ru.bank", "Банк"),
            LaunchableApp("ru.white.label.one", "Банк на диване"),
            LaunchableApp("ru.chat", "Чат"),
            LaunchableApp(OWN_PACKAGE, "Стрекоза VPN"),
            // An application may have several launcher icons.
            LaunchableApp("ru.bank", "Банк 2"),
        )
        val choice = DirectChoice(apps = mapOf("ru.bank" to false, "ru.state" to true, "ru.gone" to true))
        val apps = DirectPage.toJson(DirectFixtures.list, choice, emptyMap(), installed, OWN_PACKAGE).getJSONArray("apps").objects()
        assertEquals(
            listOf("ru.chat", "ru.bank", "ru.white.label.one", "ru.state", "ru.taxi", "org.example.abc", "org.example.yozh", "org.example.elka", "org.example.zebra"),
            apps.map { it.getString("id") },
        )
        for (app in apps) assertEquals(setOf("id", "label", "group", "selected"), app.keys().asSequence().toSet())
        assertEquals(listOf("max", "banks", "banks", "services", "services", null, null, null, null), apps.map { if (it.isNull("group")) null else it.getString("group") })
        assertEquals(listOf("ru.chat", "ru.white.label.one", "ru.state"), apps.filter { it.getBoolean("selected") }.map { it.getString("id") })
        assertEquals("Банк", apps[1].getString("label"))
    }

    @Test
    fun thePageNamesOnlySitesThatGoPastTheTunnel() {
        val json = DirectPage.toJson(DirectFixtures.list, DirectChoice(), mapOf("shop" to listOf("shop.ru", "s.ru"), "chat" to listOf("chat.ru")), emptyList(), OWN_PACKAGE)
        assertEquals(setOf("groups", "apps"), json.keys().asSequence().toSet())
        val groups = json.getJSONArray("groups").objects()
        assertEquals(listOf("banks", "markets", "max"), groups.map { it.getString("id") })
        fun services(group: Int): List<Pair<String, String>> = groups[group].getJSONArray("services").objects().map { service: JSONObject ->
            assertEquals(setOf("name", "domains"), service.keys().asSequence().toSet())
            service.getString("name") to service.getJSONArray("domains").toString()
        }
        assertEquals("their applications do", listOf("Bank" to "[]", "Small" to "[]", "Many" to "[]"), services(0))
        assertEquals(listOf("Shop" to """["shop.ru","s.ru"]"""), services(1))
        assertEquals(listOf("Chat" to """["chat.ru"]"""), services(2))
        val nothing = DirectList(listOf(DirectFixtures.service("site", nets = listOf("45.0.0.1"), apps = emptyList())))
        assertEquals("[]", DirectPage.toJson(nothing, DirectChoice(), emptyMap(), emptyList(), OWN_PACKAGE).getJSONArray("groups").objects()[0].getJSONArray("services").toString())
    }
}
