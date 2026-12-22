package app.strekoza.vpn.core

import org.amnezia.awg.crypto.KeyPair
import org.json.JSONArray
import org.json.JSONObject

/** Builders for well-formed enroll responses that individual tests then break in one place. */
object Fixtures {
    const val SERVER_URL = "https://vpn.example.com"
    val serverKeys = KeyPair()
    val deviceKeys = KeyPair()
    val presharedKey: String = KeyPair().privateKey.toBase64()

    /** The example profile of the integration spec: generation 1, header ranges, no special packets. */
    fun awg(): JSONObject = JSONObject()
        .put("v", 1)
        .put("jc", 4).put("jmin", 24).put("jmax", 87)
        .put("s1", 123).put("s2", 22).put("s3", 40).put("s4", 12)
        .put("h1", "722277631-946167158")
        .put("h2", "1678580771-1828181429")
        .put("h3", "1459572522-1563351361")
        .put("h4", "119074661-286572083")

    fun response(
        peer: JSONObject.() -> Unit = {},
        server: JSONObject.() -> Unit = {},
        root: JSONObject.() -> Unit = {},
        awg: JSONObject.() -> Unit = {},
    ): String = JSONObject()
        .put(
            "peer",
            JSONObject()
                .put("address", "10.66.0.7/32")
                .put("address6", "fd66:6666:6666::7/128")
                .put("dns", JSONArray(listOf("1.1.1.1", "1.0.0.1")))
                .put("mtu", 1280)
                .apply(peer),
        )
        .put(
            "server",
            JSONObject()
                .put("publicKey", serverKeys.publicKey.toBase64())
                .put("endpoint", "vpn.example.com:51820")
                .put("allowedIPs", JSONArray(listOf("0.0.0.0/0", "::/0")))
                .put("persistentKeepalive", 25)
                .put("name", "Стрекоза")
                .put("location", "Амстердам")
                .apply(server),
        )
        .put("presharedKey", presharedKey)
        .put("awg", awg().apply(awg))
        .apply(root)
        .toString()

    fun enrollment(body: String = response()): Enrollment =
        EnrollResponse.parse(body, SERVER_URL, pinnedServerKeys = emptySet(), ownPublicKey = deviceKeys.publicKey.toBase64())

    /** A well-formed `GET /api/v1/info` body. */
    fun info(servers: List<String> = emptyList(), root: JSONObject.() -> Unit = {}): String = JSONObject()
        .put("name", "Стрекоза")
        .put("location", "Амстердам")
        .put("version", "1.0.0")
        .put("enrollKeyRequired", true)
        .put("endpoint", "vpn.example.com:51820")
        .put("publicKey", serverKeys.publicKey.toBase64())
        .put("protocol", "amneziawg")
        .put("awg", 1)
        .put("servers", JSONArray(servers))
        .apply(root)
        .toString()
}
