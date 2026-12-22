package app.strekoza.vpn.core

import com.wireguard.crypto.KeyPair
import org.json.JSONArray
import org.json.JSONObject

/** Builders for well-formed enroll responses that individual tests then break in one place. */
object Fixtures {
    const val SERVER_URL = "https://vpn.example.com"
    val serverKeys = KeyPair()
    val deviceKeys = KeyPair()
    val presharedKey: String = KeyPair().privateKey.toBase64()

    fun response(
        peer: JSONObject.() -> Unit = {},
        server: JSONObject.() -> Unit = {},
        root: JSONObject.() -> Unit = {},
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
        .apply(root)
        .toString()

    fun enrollment(body: String = response()): Enrollment =
        EnrollResponse.parse(body, SERVER_URL, pinnedServerKey = null, ownPublicKey = deviceKeys.publicKey.toBase64())
}
