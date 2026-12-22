package app.strekoza.vpn.core

import kotlinx.coroutines.delay
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import javax.net.ssl.SSLException

/**
 * Talks to `POST /api/v1/enroll`. Plain [HttpURLConnection]: no dependencies, explicit timeouts,
 * no redirects (the enroll key must never follow a redirect to another host), bounded response.
 */
class EnrollClient(
    private val connectTimeoutMs: Int = 8_000,
    private val readTimeoutMs: Int = 8_000,
    private val attempts: Int = 3,
    private val retryBackoff: Backoff = Backoff(baseMs = 700, maxMs = 5_000),
) {
    data class Request(
        val server: ServerRef,
        val publicKey: String,
        val deviceName: String,
        /** Empty when the build pins no server keys. */
        val pinnedServerKeys: Set<String>,
    )

    /**
     * Enrolls [Request.publicKey] and returns the validated tunnel parameters.
     * Transient failures are retried a few times here; whatever is left surfaces as a [VpnFailure].
     */
    @Throws(VpnFailure::class)
    suspend fun enroll(request: Request): Enrollment {
        var failure: VpnFailure? = null
        repeat(attempts) { attempt ->
            if (attempt > 0) delay(retryBackoff.delayMs(attempt - 1))
            try {
                return enrollOnce(request)
            } catch (e: VpnFailure) {
                // A rate limit must be honoured by the caller's slower backoff, not hammered here.
                if (!e.retryable || e.retryAfterMs > 0) throw e
                failure = e
            }
        }
        throw checkNotNull(failure)
    }

    private suspend fun enrollOnce(request: Request): Enrollment {
        val body = JSONObject()
            .put("publicKey", request.publicKey)
            .put("deviceName", request.deviceName.take(MAX_DEVICE_NAME))
            .put("platform", "android")
            .toString()
            .toByteArray(Charsets.UTF_8)

        val connection = try {
            URL(request.server.url + ENROLL_PATH).openConnection() as HttpURLConnection
        } catch (e: IOException) {
            throw VpnFailure(ErrorCode.NETWORK, retryable = true, cause = e)
        }
        val (status, text, retryAfter) = try {
            connection.cancellable {
                connectTimeout = connectTimeoutMs
                readTimeout = readTimeoutMs
                instanceFollowRedirects = false
                useCaches = false
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("Accept", "application/json")
                request.server.enrollKey?.let { setRequestProperty("X-Enroll-Key", it) }
                outputStream.use { it.write(body) }
                val code = responseCode
                val stream = if (code in 200..299) inputStream else errorStream
                Triple(code, stream?.use { it.readBounded(MAX_RESPONSE_BYTES) }.orEmpty(), getHeaderField("Retry-After"))
            }
        } catch (e: SSLException) {
            throw VpnFailure(ErrorCode.TLS, retryable = true, cause = e)
        } catch (e: IOException) {
            throw VpnFailure(ErrorCode.NETWORK, retryable = true, cause = e)
        }

        if (status == HttpURLConnection.HTTP_OK) {
            try {
                return EnrollResponse.parse(text, request.server.url, request.pinnedServerKeys, request.publicKey)
            } catch (e: InvalidEnrollmentException) {
                throw when (e.reason) {
                    // A wrong server key is a security event and is never retried.
                    InvalidEnrollmentException.Reason.KEY_MISMATCH ->
                        VpnFailure(ErrorCode.SERVER_KEY_MISMATCH, retryable = false, cause = e)
                    // Only a newer app can talk to this server; connecting without the
                    // obfuscation it expects is not an option.
                    InvalidEnrollmentException.Reason.UPDATE_REQUIRED ->
                        VpnFailure(ErrorCode.UPDATE_REQUIRED, retryable = false, cause = e)
                    // Anything else may be a captive portal answering in the server's place,
                    // which goes away.
                    InvalidEnrollmentException.Reason.MALFORMED ->
                        VpnFailure(ErrorCode.BAD_RESPONSE, retryable = true, cause = e)
                }
            }
        }
        throw failureFor(status, errorCode(text), retryAfter)
    }

    private fun failureFor(status: Int, apiCode: String?, retryAfter: String?): VpnFailure = when {
        apiCode == "enroll_key_required" -> VpnFailure(ErrorCode.ENROLL_KEY_REQUIRED, retryable = false)
        apiCode == "enroll_key_invalid" -> VpnFailure(ErrorCode.ENROLL_KEY_INVALID, retryable = false)
        status == 429 -> VpnFailure(ErrorCode.RATE_LIMITED, retryable = true, retryAfterMs = retryAfterMs(retryAfter))
        apiCode == "pool_exhausted" ->
            VpnFailure(ErrorCode.POOL_EXHAUSTED, retryable = true, retryAfterMs = DEFAULT_RETRY_AFTER_MS)
        status == 400 -> VpnFailure(ErrorCode.REJECTED, retryable = false)
        status == 401 || status == 403 -> VpnFailure(ErrorCode.ENROLL_KEY_INVALID, retryable = false)
        status >= 500 -> VpnFailure(ErrorCode.SERVER_ERROR, retryable = true)
        // Redirects and other unexpected answers usually come from a captive portal or a proxy.
        else -> VpnFailure(ErrorCode.BAD_RESPONSE, retryable = true)
    }

    private fun errorCode(body: String): String? = try {
        (JSONObject(body).opt("error") as? JSONObject)?.opt("code") as? String
    } catch (_: JSONException) {
        null
    }

    private fun retryAfterMs(header: String?): Long {
        val seconds = header?.trim()?.toLongOrNull() ?: return DEFAULT_RETRY_AFTER_MS
        return (seconds * 1000).coerceIn(1_000, MAX_RETRY_AFTER_MS)
    }

    private companion object {
        const val ENROLL_PATH = "/api/v1/enroll"
        const val MAX_DEVICE_NAME = 64
        const val MAX_RESPONSE_BYTES = 64 * 1024
        const val DEFAULT_RETRY_AFTER_MS = 30_000L
        const val MAX_RETRY_AFTER_MS = 10 * 60_000L
    }
}
