package app.strekoza.vpn.core

import org.json.JSONException
import org.json.JSONObject

/**
 * The enrollments this device holds, one per server, kept in a single encrypted secret:
 *
 *     { "v": 1, "servers": { "https://a.example": { ...enroll response shape... }, ... } }
 *
 * Entries are stored in the shape of the enroll response and go through the full validation
 * of [EnrollResponse] every time they are read, exactly like a fresh answer from the server.
 *
 * Earlier versions kept one enrollment under [LEGACY_SECRET]. It is moved into the map on first
 * use. An enrollment issued before the switch to AmneziaWG has no obfuscation parameters and
 * therefore fails validation when read: the device then simply enrolls again with the key pair
 * it already has (the server answers with the same address for the same key).
 */
internal class EnrollmentStore(private val platform: VpnPlatform, private val pinnedServerKeys: Set<String>) {
    private var entries: MutableMap<String, JSONObject>? = null

    /** The valid enrollment for [serverUrl] issued to [ownPublicKey], or null. Unusable entries are dropped. */
    fun get(serverUrl: String, ownPublicKey: String): Enrollment? {
        val stored = load()[serverUrl] ?: return null
        val enrollment = EnrollResponse.restore(stored.toString(), serverUrl, pinnedServerKeys, ownPublicKey)
        if (enrollment == null) remove(serverUrl)
        return enrollment
    }

    fun put(enrollment: Enrollment) {
        load()[enrollment.serverUrl] = JSONObject(enrollment.serialize())
        save()
    }

    fun remove(serverUrl: String) {
        if (load().remove(serverUrl) != null) save()
    }

    /** Forgets every enrollment, e.g. when the device identity they were issued to is gone. */
    fun clear() {
        entries = HashMap()
        platform.removeSecret(SECRET)
        platform.removeSecret(LEGACY_SECRET)
    }

    private fun load(): MutableMap<String, JSONObject> {
        entries?.let { return it }
        val loaded = HashMap<String, JSONObject>()
        val stored = platform.readSecret(SECRET)
        if (stored != null) {
            try {
                val servers = JSONObject(stored).optJSONObject("servers")
                if (servers != null) {
                    for (url in servers.keys()) servers.optJSONObject(url)?.let { loaded[url] = it }
                }
            } catch (_: JSONException) {
                // Unreadable: start empty, the device enrolls again.
            }
        }
        entries = loaded
        if (stored == null) migrateLegacy(loaded)
        return loaded
    }

    private fun migrateLegacy(into: MutableMap<String, JSONObject>) {
        val legacy = platform.readSecret(LEGACY_SECRET) ?: return
        try {
            val enrollment = JSONObject(legacy)
            (enrollment.opt("serverUrl") as? String)?.let { url -> into[url] = enrollment }
        } catch (_: JSONException) {
            // Nothing worth keeping.
        }
        save()
        platform.removeSecret(LEGACY_SECRET)
    }

    private fun save() {
        val servers = JSONObject()
        entries.orEmpty().forEach { (url, enrollment) -> servers.put(url, enrollment) }
        platform.writeSecret(SECRET, JSONObject().put("v", FORMAT).put("servers", servers).toString())
    }

    companion object {
        const val SECRET = "enrollments"

        /** The single-server secret of versions before multi-server support. */
        const val LEGACY_SECRET = "enrollment"
        private const val FORMAT = 1
    }
}
