package app.strekoza.vpn.core

import org.junit.Assert.assertEquals
import org.junit.Test

/** How the strings baked into BuildConfig turn into the engine's server list and pin set. */
class BakedConfigTest {
    private val key1 = "mQ8vY3J0b2tlbi1mb3ItdGVzdHMtb25seS0xMjM0NTY="
    private val key2 = "aGVsbG8td29ybGQtdGhpcy1pcy1hLXRlc3Qta2V5ISE="

    @Test
    fun developerBuildHasNoServers() {
        val baked = BakedConfig("", "", "")
        assertEquals(emptyList<ServerRef>(), baked.servers())
        assertEquals(emptySet<String>(), baked.pinnedKeys())
    }

    @Test
    fun serversKeepTheirOrderAndShareTheEnrollKey() {
        val baked = BakedConfig("https://a.example.com,https://b.example.com:8443,http://10.0.2.2:8080", "fleet-key", "")
        assertEquals(
            listOf(ServerRef("https://a.example.com", "fleet-key"), ServerRef("https://b.example.com:8443", "fleet-key"), ServerRef("http://10.0.2.2:8080", "fleet-key")),
            baked.servers(),
        )
    }

    @Test
    fun entriesAreNormalisedAndBrokenOnesSkipped() {
        val baked = BakedConfig(" https://A.example.com/ , ,https://a.example.com,not a url,https://b.example.com/path,b.example.com", "", "")
        assertEquals(listOf(ServerRef("https://a.example.com", null)), baked.servers())
    }

    @Test
    fun placesBelongToTheAddressAtTheSamePlaceOfTheList() {
        val urls = "http://192.0.2.1, https://B.example.com/,broken,https://d.example.com"
        assertEquals(
            mapOf("http://192.0.2.1" to "Stockholm", "https://d.example.com" to "Riga"),
            BakedConfig(urls, "", "", " Stockholm , ,Nowhere,Riga,Too many").locations(),
        )
        assertEquals(emptyMap<String, String>(), BakedConfig(urls, "", "").locations())
        // An address given twice does not shift the places behind it
        val twice = BakedConfig("https://a.example.com,https://a.example.com/,https://b.example.com", "", "", "Stockholm,Stockholm,Riga")
        assertEquals(mapOf("https://a.example.com" to "Stockholm", "https://b.example.com" to "Riga"), twice.locations())
    }

    @Test
    fun pinSet() {
        assertEquals(setOf(key1), BakedConfig("", "", key1).pinnedKeys())
        assertEquals(setOf(key1, key2), BakedConfig("", "", " $key1 ,$key2,,$key1").pinnedKeys())
    }
}
