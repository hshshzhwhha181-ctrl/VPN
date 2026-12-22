package app.strekoza.vpn.core

import kotlinx.coroutines.test.TestCoroutineScheduler
import org.amnezia.awg.crypto.KeyPair
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The encrypted per-server enrollment store and its migration from the single-server format. */
class EnrollmentStoreTest {
    private val a = "https://a.example.com"
    private val b = "https://b.example.com"
    private val world = FakeWorld(TestCoroutineScheduler())
    private val ownKey = Fixtures.deviceKeys.publicKey.toBase64()

    private fun store(vararg pins: String) = EnrollmentStore(world, pins.toSet())

    private fun enrollment(url: String, key: String = ownKey): Enrollment =
        EnrollResponse.parse(world.enrollBody(world.server(url)), url, emptySet(), key)

    private fun stored(): JSONObject = JSONObject(world.secrets.getValue(EnrollmentStore.SECRET))

    @Test
    fun keepsOneEnrollmentPerServer() {
        val store = store()
        assertNull(store.get(a, ownKey))
        store.put(enrollment(a))
        store.put(enrollment(b))
        assertEquals(enrollment(a), store.get(a, ownKey))
        assertEquals(enrollment(b), store.get(b, ownKey))

        assertEquals(setOf("v", "servers"), stored().keys().asSequence().toSet())
        assertEquals(1, stored().getInt("v"))
        assertEquals(setOf(a, b), stored().getJSONObject("servers").keys().asSequence().toSet())

        // Another instance (the next process) reads the same.
        assertEquals(enrollment(b), store().get(b, ownKey))

        store.remove(a)
        assertNull(store().get(a, ownKey))
        assertNotNull(store().get(b, ownKey))
        store.put(enrollment(b).copy(address = "10.66.0.99/32"))
        assertEquals("10.66.0.99/32", store().get(b, ownKey)?.address)
    }

    @Test
    fun everythingReadIsValidatedLikeAFreshAnswer() {
        val store = store()
        store.put(enrollment(a))
        store.put(enrollment(b))

        // A stored "server" key that turns out to be this device's own key.
        assertNull(store.get(a, world.server(a).keys.publicKey.toBase64()))
        assertFalse("what cannot be used is dropped", stored().getJSONObject("servers").has(a))
        assertNotNull(store.get(b, ownKey))

        // Tampered with in storage: an injected line in a header value.
        val tampered = stored()
        tampered.getJSONObject("servers").getJSONObject(b).getJSONObject("awg").put("h1", "5\nendpoint=203.0.113.9:1")
        world.secrets[EnrollmentStore.SECRET] = tampered.toString()
        assertNull(store().get(b, ownKey))

        // Filed under another server's name.
        val swapped = JSONObject().put("v", 1).put("servers", JSONObject().put(a, JSONObject(enrollment(b).serialize())))
        world.secrets[EnrollmentStore.SECRET] = swapped.toString()
        assertNull(store().get(a, ownKey))
    }

    @Test
    fun pinSetAppliesToStoredEnrollments() {
        store().put(enrollment(a))
        val key = world.server(a).keys.publicKey.toBase64()
        assertNotNull(store(key).get(a, ownKey))
        assertNotNull(store(KeyPair().publicKey.toBase64(), key).get(a, ownKey))
        assertNull(store(KeyPair().publicKey.toBase64()).get(a, ownKey))
        assertNull("and it is gone for good", store(key).get(a, ownKey))
    }

    @Test
    fun unreadableStorageStartsEmpty() {
        for (garbage in listOf("", "garbage", "[]", "{\"v\":1}", "{\"v\":1,\"servers\":[]}", "{\"servers\":{\"$a\":\"text\"}}")) {
            world.secrets[EnrollmentStore.SECRET] = garbage
            val store = store()
            assertNull(garbage, store.get(a, ownKey))
            store.put(enrollment(a))
            assertEquals(enrollment(a), store().get(a, ownKey))
        }
    }

    @Test
    fun clearForgetsEverythingIncludingTheLegacySecret() {
        val store = store()
        store.put(enrollment(a))
        world.secrets[EnrollmentStore.LEGACY_SECRET] = enrollment(b).serialize()
        store.clear()
        assertFalse(world.secrets.containsKey(EnrollmentStore.SECRET))
        assertFalse(world.secrets.containsKey(EnrollmentStore.LEGACY_SECRET))
        assertNull(store.get(a, ownKey))
        assertNull(store().get(b, ownKey))
    }

    // ---- Migration from the single-server format ------------------------------------------------------

    @Test
    fun legacyEnrollmentMovesIntoTheMapUnderItsServer() {
        world.secrets[EnrollmentStore.LEGACY_SECRET] = enrollment(a).serialize()
        world.secrets["identity"] = "kept"

        val store = store()
        assertEquals(enrollment(a), store.get(a, ownKey))
        assertNull(store.get(b, ownKey))
        assertFalse("the old secret does not linger", world.secrets.containsKey(EnrollmentStore.LEGACY_SECRET))
        assertEquals(listOf(a), stored().getJSONObject("servers").keys().asSequence().toList())
        assertEquals("kept", world.secrets["identity"])

        // Migrated once; the next start reads the new format only.
        assertEquals(enrollment(a), store().get(a, ownKey))
    }

    @Test
    fun legacyEnrollmentWithoutObfuscationParametersIsNotUsable() {
        val plainWireGuard = JSONObject(enrollment(a).serialize()).apply { remove("awg") }
        world.secrets[EnrollmentStore.LEGACY_SECRET] = plainWireGuard.toString()
        val store = store()
        assertNull("the device enrolls again rather than run a tunnel without obfuscation", store.get(a, ownKey))
        assertFalse(world.secrets.containsKey(EnrollmentStore.LEGACY_SECRET))
        assertFalse(stored().getJSONObject("servers").has(a))
    }

    @Test
    fun corruptLegacyEnrollmentIsDiscarded() {
        for (garbage in listOf("", "garbage", "{}", "{\"serverUrl\":5}", "[1,2]")) {
            world.secrets.clear()
            world.secrets[EnrollmentStore.LEGACY_SECRET] = garbage
            val store = store()
            assertNull(garbage, store.get(a, ownKey))
            assertFalse(garbage, world.secrets.containsKey(EnrollmentStore.LEGACY_SECRET))
        }
    }

    @Test
    fun newFormatWinsOverALeftoverLegacySecret() {
        store().put(enrollment(a))
        world.secrets[EnrollmentStore.LEGACY_SECRET] = enrollment(b).serialize()
        val store = store()
        assertNotNull(store.get(a, ownKey))
        assertNull(store.get(b, ownKey))
        assertTrue(stored().getJSONObject("servers").has(a))
    }
}
