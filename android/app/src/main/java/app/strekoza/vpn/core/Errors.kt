package app.strekoza.vpn.core

/**
 * Every failure the client can report. [code] is the stable identifier exposed to the UI in
 * `State.error.code`; the Russian text for each code lives in the Android string resources.
 */
enum class ErrorCode(val code: String) {
    NETWORK("network"),
    TLS("tls"),
    ENROLL_KEY_REQUIRED("enroll_key_required"),
    ENROLL_KEY_INVALID("enroll_key_invalid"),
    RATE_LIMITED("rate_limited"),
    POOL_EXHAUSTED("pool_exhausted"),
    SERVER_ERROR("server_error"),
    REJECTED("rejected"),
    BAD_RESPONSE("bad_response"),
    SERVER_KEY_MISMATCH("server_key_mismatch"),
    NO_HANDSHAKE("no_handshake"),
    DNS("dns"),
    TUNNEL("tunnel"),
    BACKGROUND_START("background_start"),
    INVALID_SERVER("invalid_server"),
    VPN_UNAVAILABLE("vpn_unavailable"),
}

/**
 * A connection attempt failed. [retryable] failures are retried automatically with backoff;
 * the others need the user (a new invite, an app update) and stop the session.
 */
class VpnFailure(
    val code: ErrorCode,
    val retryable: Boolean,
    val retryAfterMs: Long = 0,
    cause: Throwable? = null,
) : Exception(code.code, cause)
