package app.strekoza.vpn.core

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class TunnelOptionsTest {
    private val own = "app.strekoza.vpn"

    @Test
    fun selectionOfThePageIsReadStrictly() {
        assertEquals(setOf("ru.rostel", "com.example.App_2"), BypassApps.parse("""["ru.rostel","com.example.App_2","ru.rostel"]""", own))
        assertEquals(emptySet<String>(), BypassApps.parse("[]", own))
        assertEquals(
            "only package names",
            setOf("ru.rostel"),
            BypassApps.parse("""["ru.rostel", 5, null, {"id":"a.b"}, "", "nodots", ".a.b", "a..b", "a.b.", "a.b c", "a.b\nc.d", "1a.b", "../a.b", "a.1b"]""", own),
        )
        assertEquals("this app measures the tunnel through the tunnel", setOf("a.b"), BypassApps.parse("""["$own","a.b"]""", own))
        for (garbage in listOf("", "null", "{}", "ru.rostel", "[\"a.b\"")) assertNull(garbage, BypassApps.parse(garbage, own))
    }

    @Test
    fun hugeSelectionsAreBounded() {
        val parsed = BypassApps.parse(JSONArray((1..5_000).map { "a.b$it" }).toString(), own)
        assertEquals(1_000, parsed?.size)
        assertFalse(BypassApps.isPackage("a." + "b".repeat(300)))
    }

    @Test
    fun listShowsTheRecommendedOnesFirstAndSortsTheRestInRussian() {
        val installed = listOf(
            LaunchableApp("org.example.yozh", "Ёжик"),
            LaunchableApp("org.example.zebra", "Зебра"),
            LaunchableApp("org.example.elka", "Ель"),
            LaunchableApp("org.example.abc", "абрикос"),
            LaunchableApp("ru.example.bank", "Банк"),
            LaunchableApp("ru.example.state", "Услуги"),
            LaunchableApp(own, "Стрекоза VPN"),
            // An application may have several launcher icons.
            LaunchableApp("ru.example.bank", "Банк 2"),
        )
        val list = AppList.toJson(installed, listOf("ru.example.state", "ru.example.missing", "ru.example.bank"), setOf("ru.example.bank", "org.example.gone"), own)
        val apps = (0 until list.length()).map(list::getJSONObject)
        assertEquals(
            listOf("ru.example.state", "ru.example.bank", "org.example.abc", "org.example.yozh", "org.example.elka", "org.example.zebra"),
            apps.map { it.getString("id") },
        )
        for (app in apps) assertEquals(setOf("id", "label", "recommended", "selected"), app.keys().asSequence().toSet())
        assertEquals(listOf(true, true, false, false, false, false), apps.map { it.getBoolean("recommended") })
        assertEquals(listOf("ru.example.bank"), apps.filter { it.getBoolean("selected") }.map { it.getString("id") })
        assertEquals("Банк", apps[1].getString("label"))
    }

    /** The resource file itself. */
    private fun recommended(): List<String> {
        val file = generateSequence(File("").absoluteFile) { it.parentFile }
            .flatMap { sequenceOf(File(it, "src/main/res/values/recommended_apps.xml"), File(it, "app/src/main/res/values/recommended_apps.xml")) }
            .first { it.isFile }
        return Regex("<item>(.*?)</item>").findAll(file.readText()).map { it.groupValues[1] }.toList()
    }

    /** A typo in it would go unnoticed, because unknown packages are simply not shown. */
    @Test
    fun recommendedListIsWellFormed() {
        val ids = recommended()
        assertTrue("${ids.size}", ids.size > 40)
        assertEquals(ids.distinct(), ids)
        for (id in ids) assertTrue(id, BypassApps.isPackage(id) && id != own)
        for (id in listOf("ru.rostel", "ru.sberbankmobile", "ru.ozon.app.android", "ru.mts.mymts")) assertTrue(id, id in ids)
    }

    /** "Выбрать все" must not send every web page past the VPN while the app says "Защищён". */
    @Test
    fun noBrowserIsRecommended() {
        val browsers = Regex(
            "com\\.yandex\\.(browser|alpha|beta)|ru\\.yandex\\.searchplugin|com\\.(android|google\\.android)\\.|org\\.(chromium|mozilla|torproject)\\.|" +
                "com\\.opera\\.|com\\.sec\\.android|com\\.microsoft\\.emmx|com\\.brave\\.|com\\.vivaldi\\.|com\\.duckduckgo\\.|" +
                "com\\.kiwibrowser|com\\.UCMobile|mark\\.via|com\\.(mi|huawei|heytap|vivo|coloros|hihonor)\\.|ru\\.mail\\.browser|com\\.ecosia\\.",
        )
        assertEquals(emptyList<String>(), recommended().filter { browsers.containsMatchIn(it) || it.endsWith(".browser") && it != "ru.pyaterochka.app.browser" })
    }
}
