package app.strekoza.vpn.core

import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyFormatException
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** Validated tunnel parameters issued by a server for this device's public key. */
data class Enrollment(
    val serverUrl: String,
    val address: String,
    val address6: String?,
    val dns: List<String>,
    val mtu: Int,
    val serverPublicKey: String,
    val endpoint: String,
    val allowedIps: List<String>,
    val persistentKeepalive: Int,
    val serverName: String?,
    val serverLocation: String?,
    val presharedKey: String?,
    val awg: AwgParams,
) {
    /** The tunnel address without its prefix length, for display. */
    val assignedIp: String get() = address.substringBefore('/')

    /**
     * Where a packet that is only meant to make the server answer can go: the first DNS server
     * that is reached through the tunnel. Null when there is none.
     */
    val pokeAddress: String?
        get() = dns.firstOrNull { ip -> allowedIps.any { cidr -> NetAddr.parseCidr(cidr)?.let { NetAddr.contains(it, ip) } == true } }

    /**
     * Serialises to the shape of the enroll response (plus the issuing server), so that a stored
     * enrollment goes through exactly the same validation as a fresh one when it is loaded.
     */
    fun serialize(): String = JSONObject()
        .put("serverUrl", serverUrl)
        .put(
            "peer",
            JSONObject()
                .put("address", address)
                .put("address6", address6 ?: JSONObject.NULL)
                .put("dns", JSONArray(dns))
                .put("mtu", mtu),
        )
        .put(
            "server",
            JSONObject()
                .put("publicKey", serverPublicKey)
                .put("endpoint", endpoint)
                .put("allowedIPs", JSONArray(allowedIps))
                .put("persistentKeepalive", persistentKeepalive)
                .put("name", serverName ?: JSONObject.NULL)
                .put("location", serverLocation ?: JSONObject.NULL),
        )
        .put("presharedKey", presharedKey ?: JSONObject.NULL)
        .put("awg", awg.toJson())
        .toString()
}

class InvalidEnrollmentException(val reason: Reason, message: String) : Exception(message) {
    enum class Reason {
        /** Some field is missing or outside its grammar. */
        MALFORMED,

        /** The server's public key is not one of the pinned keys. */
        KEY_MISMATCH,

        /** The obfuscation parameters are of a generation this build does not know. */
        UPDATE_REQUIRED,
    }
}

/**
 * Parses and strictly validates the body of `POST /api/v1/enroll`.
 *
 * The response is attacker-controlled when the server is reached over plain HTTP, and it decides
 * where all of the device's traffic goes, so every field is checked against a tight grammar and
 * nothing is passed on verbatim unless it matched.
 */
object EnrollResponse {
    const val MIN_MTU = 1280
    const val MAX_MTU = 1500
    private const val MAX_DNS = 4
    private const val MAX_ALLOWED_IPS = 64
    private const val MAX_KEEPALIVE = 600
    private const val MAX_LABEL = 64

    /**
     * @param pinnedServerKeys when not empty (VPN_SERVER_PUBKEYS), a response naming a server key outside the set is refused.
     * @param ownPublicKey this device's key; a "server" claiming the same key is refused.
     */
    @Throws(InvalidEnrollmentException::class)
    fun parse(body: String, serverUrl: String, pinnedServerKeys: Set<String>, ownPublicKey: String?): Enrollment {
        val root = try {
            JSONObject(body)
        } catch (e: JSONException) {
            throw malformed("not a JSON object")
        }
        // There is no tunnel without obfuscation. A newer parameter generation is recognised
        // before anything else is looked at, so that it is reported as "update the app" even
        // if the rest of that future response no longer fits today's grammar.
        val awgJson = root.objectField("awg")
        val generation = AwgParams.generationOf(awgJson.opt("v"))
        if (generation != null && generation != AwgParams.GENERATION.toLong()) {
            throw InvalidEnrollmentException(InvalidEnrollmentException.Reason.UPDATE_REQUIRED, "unknown awg generation $generation")
        }
        val peer = root.objectField("peer")
        val server = root.objectField("server")

        val address = peer.stringField("address")
        val cidr4 = NetAddr.parseCidr(address)
        if (cidr4 == null || cidr4.isIpv6 || cidr4.prefix != 32) throw malformed("peer.address")

        val address6 = peer.optionalStringField("address6")
        if (address6 != null) {
            val cidr6 = NetAddr.parseCidr(address6)
            if (cidr6 == null || !cidr6.isIpv6 || cidr6.prefix != 128) throw malformed("peer.address6")
        }

        val dns = peer.stringArray("dns", 1..MAX_DNS)
        if (dns.any { !NetAddr.isIp(it) }) throw malformed("peer.dns")

        val mtu = peer.intField("mtu")
        if (mtu !in MIN_MTU..MAX_MTU) throw malformed("peer.mtu")

        val serverKey = key(server.stringField("publicKey"), "server.publicKey")
        if (serverKey.bytes.all { it == 0.toByte() }) throw malformed("server.publicKey")
        if (ownPublicKey != null && serverKey == key(ownPublicKey, "own key")) throw malformed("server.publicKey")
        if (pinnedServerKeys.isNotEmpty() && pinnedServerKeys.none { serverKey == key(it, "pinned key") }) {
            throw InvalidEnrollmentException(InvalidEnrollmentException.Reason.KEY_MISMATCH, "server key is not one of the pinned keys")
        }

        val endpoint = NetAddr.parseHostPort(server.stringField("endpoint")) ?: throw malformed("server.endpoint")

        val allowedIps = server.stringArray("allowedIPs", 1..MAX_ALLOWED_IPS)
        if (allowedIps.any { NetAddr.parseCidr(it) == null }) throw malformed("server.allowedIPs")

        val keepalive = server.intField("persistentKeepalive")
        if (keepalive !in 0..MAX_KEEPALIVE) throw malformed("server.persistentKeepalive")

        val psk = root.optionalStringField("presharedKey")?.let { key(it, "presharedKey").toBase64() }

        val awg = AwgParams.parse(awgJson, mtu)

        return Enrollment(
            serverUrl = serverUrl,
            address = address,
            address6 = address6,
            dns = dns,
            mtu = mtu,
            serverPublicKey = serverKey.toBase64(),
            endpoint = endpoint.toString(),
            allowedIps = allowedIps,
            persistentKeepalive = keepalive,
            serverName = server.label("name"),
            serverLocation = server.label("location"),
            presharedKey = psk,
            awg = awg,
        )
    }

    /** Loads an enrollment written by [Enrollment.serialize]; null when it is unusable for [serverUrl]. */
    fun restore(stored: String, serverUrl: String, pinnedServerKeys: Set<String>, ownPublicKey: String?): Enrollment? = try {
        if (JSONObject(stored).opt("serverUrl") != serverUrl) null
        else parse(stored, serverUrl, pinnedServerKeys, ownPublicKey)
    } catch (_: JSONException) {
        null
    } catch (_: InvalidEnrollmentException) {
        null
    }

    private fun malformed(what: String) =
        InvalidEnrollmentException(InvalidEnrollmentException.Reason.MALFORMED, "invalid $what")

    private fun key(value: String, what: String): Key = try {
        Key.fromBase64(value)
    } catch (e: KeyFormatException) {
        throw malformed(what)
    }

    private fun JSONObject.objectField(name: String): JSONObject =
        opt(name) as? JSONObject ?: throw malformed(name)

    private fun JSONObject.stringField(name: String): String =
        opt(name) as? String ?: throw malformed(name)

    private fun JSONObject.optionalStringField(name: String): String? = when (val value = opt(name)) {
        null, JSONObject.NULL -> null
        is String -> value
        else -> throw malformed(name)
    }

    /** JSON integers only: "25", 25.5 and true are all refused. */
    private fun JSONObject.intField(name: String): Int = when (val value = opt(name)) {
        is Int -> value
        is Long -> if (value in Int.MIN_VALUE..Int.MAX_VALUE) value.toInt() else throw malformed(name)
        else -> throw malformed(name)
    }

    private fun JSONObject.stringArray(name: String, size: IntRange): List<String> {
        val array = opt(name) as? JSONArray ?: throw malformed(name)
        if (array.length() !in size) throw malformed(name)
        return List(array.length()) { array.opt(it) as? String ?: throw malformed(name) }
    }

    /** Free-text label shown in the UI: optional, single line, bounded. */
    private fun JSONObject.label(name: String): String? {
        val text = optionalStringField(name) ?: return null
        val clean = text.filterNot { it.isISOControl() }.trim()
        return clean.take(MAX_LABEL).ifEmpty { null }
    }
}
