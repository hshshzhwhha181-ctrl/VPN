package app.strekoza.vpn.core

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import javax.net.ssl.SSLException

/** What `GET /api/v1/info` says about a server, reduced to what the client uses. */
data class ServerDescription(
    val name: String?,
    val location: String?,
    /** Normalised origins of the fleet as this server advertises it; may include the server itself. */
    val servers: List<String>,
)

/** The words a server is shown by, as it last chose them itself. */
data class ServerLabel(val name: String?, val location: String?)

/** Asks a server to describe itself; in production this is [InfoClient.probe]. */
fun interface ServerProber {
    /** @throws VpnFailure when the server does not answer or cannot be used by this build */
    @Throws(VpnFailure::class)
    suspend fun probe(serverUrl: String): ServerDescription
}

/** Parses and validates the body of `GET /api/v1/info`. */
object InfoResponse {
    private const val MAX_LABEL = 64

    /** More entries than any client keeps are not even looked at. */
    private const val MAX_ADVERTISED = 16

    /**
     * @throws VpnFailure [ErrorCode.UPDATE_REQUIRED] when the server uses a newer parameter
     *   generation, [ErrorCode.BAD_RESPONSE] when this is not an AmneziaWG Strekoza server at all
     *   (an old server, a captive portal, a proxy error page)
     */
    @Throws(VpnFailure::class)
    fun parse(body: String): ServerDescription {
        val root = try {
            JSONObject(body)
        } catch (e: JSONException) {
            throw VpnFailure(ErrorCode.BAD_RESPONSE, retryable = true, cause = e)
        }
        if (root.opt("protocol") != AwgParams.PROTOCOL) throw VpnFailure(ErrorCode.BAD_RESPONSE, retryable = true)
        val generation = AwgParams.generationOf(root.opt("awg")) ?: throw VpnFailure(ErrorCode.BAD_RESPONSE, retryable = true)
        if (generation != AwgParams.GENERATION.toLong()) throw VpnFailure(ErrorCode.UPDATE_REQUIRED, retryable = false)

        // The list only widens the choice of servers; a malformed entry is skipped rather than
        // allowed to make an otherwise healthy server unusable.
        val advertised = root.opt("servers") as? JSONArray
        val servers = ArrayList<String>()
        if (advertised != null) {
            for (index in 0 until minOf(advertised.length(), MAX_ADVERTISED)) {
                val origin = (advertised.opt(index) as? String)?.let(Invite::parseOrigin) ?: continue
                if (origin !in servers) servers += origin
            }
        }
        return ServerDescription(root.label("name"), root.label("location"), servers)
    }

    private fun JSONObject.label(name: String): String? {
        val text = opt(name) as? String ?: return null
        return text.filterNot { it.isISOControl() }.trim().take(MAX_LABEL).ifEmpty { null }
    }
}

/**
 * Talks to `GET /api/v1/info`: one attempt, no redirects, bounded response. The caller measures how
 * long the answer took and uses that to rank servers.
 *
 * @param timeoutMs the longest any caller waits for one step of the exchange. Most wait for less
 *   and give up on the whole of it by themselves, which closes the connection.
 */
class InfoClient(private val timeoutMs: Int = 10_000) : ServerProber {

    override suspend fun probe(serverUrl: String): ServerDescription {
        val connection = try {
            URL(serverUrl + INFO_PATH).openConnection() as HttpURLConnection
        } catch (e: IOException) {
            throw VpnFailure(ErrorCode.NETWORK, retryable = true, cause = e)
        }
        val (status, text) = try {
            connection.cancellable {
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                instanceFollowRedirects = false
                useCaches = false
                requestMethod = "GET"
                setRequestProperty("Accept", "application/json")
                val code = responseCode
                val stream = if (code in 200..299) inputStream else errorStream
                code to stream?.use { it.readBounded(MAX_RESPONSE_BYTES) }.orEmpty()
            }
        } catch (e: SSLException) {
            throw VpnFailure(ErrorCode.TLS, retryable = true, cause = e)
        } catch (e: IOException) {
            throw VpnFailure(ErrorCode.NETWORK, retryable = true, cause = e)
        }
        if (status != HttpURLConnection.HTTP_OK) {
            throw VpnFailure(if (status >= 500) ErrorCode.SERVER_ERROR else ErrorCode.BAD_RESPONSE, retryable = true)
        }
        return InfoResponse.parse(text)
    }

    private companion object {
        const val INFO_PATH = "/api/v1/info"
        const val MAX_RESPONSE_BYTES = 64 * 1024
    }
}
