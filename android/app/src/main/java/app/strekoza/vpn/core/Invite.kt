package app.strekoza.vpn.core

import java.net.IDN
import java.net.URLDecoder

/** A server the client can enroll with: its origin URL and the optional enroll key. */
data class ServerRef(val url: String, val enrollKey: String?) {
    /** Host (and non-default port) for display, e.g. in a confirmation dialog. */
    val displayHost: String get() = url.substringAfter("://")
}

/**
 * Turns everything a user may paste or tap into a [ServerRef]:
 *  - `https://host[:port]/#k=KEY`
 *  - `https://host[:port]` (or `http://` when typed explicitly)
 *  - `host[:port]` (https is assumed)
 *  - `strekoza://connect?server=<urlencoded url>&key=KEY`
 */
object Invite {
    const val DEEP_LINK_SCHEME = "strekoza"
    private const val MAX_INPUT = 2048
    private val ENROLL_KEY = Regex("[\\x21-\\x7E]{1,256}")

    fun parse(input: String): ServerRef? {
        val text = input.trim()
        if (text.isEmpty() || text.length > MAX_INPUT || text.any { it.isISOControl() }) return null
        return if (text.startsWith("$DEEP_LINK_SCHEME://", ignoreCase = true)) parseDeepLink(text) else parseUrl(text)
    }

    /**
     * A server address as servers advertise them to each other and as they are baked into a
     * build: `http(s)://host[:port]` and nothing else - no credentials, path, query or fragment.
     * Returns the normalised origin, or null.
     */
    fun parseOrigin(input: String): String? {
        val text = input.trim()
        val schemeEnd = text.indexOf("://")
        if (schemeEnd < 0 || text.length > MAX_INPUT || text.any { it.isISOControl() }) return null
        val afterAuthority = text.substring(schemeEnd + 3).dropWhile { it != '/' && it != '?' && it != '#' }
        if (afterAuthority != "" && afterAuthority != "/") return null
        return parseUrl(text)?.url
    }

    /** Validates an enroll key on its own; it ends up in an HTTP header, so the charset is tight. */
    fun normalizeEnrollKey(key: String?): String? = key?.trim()?.takeIf { ENROLL_KEY.matches(it) }

    private fun parseDeepLink(text: String): ServerRef? {
        val rest = text.substring(DEEP_LINK_SCHEME.length + 3)
        val action = rest.substringBefore('?').trimEnd('/')
        if (!action.equals("connect", ignoreCase = true) || !rest.contains('?')) return null
        val params = parseParams(rest.substringAfter('?').substringBefore('#')) ?: return null
        val server = params["server"] ?: return null
        if (server.startsWith("$DEEP_LINK_SCHEME:", ignoreCase = true)) return null
        val ref = parseUrl(server.trim()) ?: return null
        val key = params["key"]
        return when {
            key.isNullOrEmpty() -> ref
            else -> ref.copy(enrollKey = normalizeEnrollKey(key) ?: return null)
        }
    }

    private fun parseUrl(text: String): ServerRef? {
        var scheme = "https"
        var rest = text
        val schemeEnd = text.indexOf("://")
        if (schemeEnd >= 0) {
            scheme = text.substring(0, schemeEnd).lowercase()
            if (scheme != "https" && scheme != "http") return null
            rest = text.substring(schemeEnd + 3)
        }
        val authorityEnd = rest.indexOfFirst { it == '/' || it == '?' || it == '#' }
        val authority = if (authorityEnd < 0) rest else rest.substring(0, authorityEnd)
        val fragment = rest.substringAfter('#', "")
        val origin = parseAuthority(authority, scheme) ?: return null

        var key: String? = null
        if (fragment.isNotEmpty()) {
            val params = parseParams(fragment) ?: return null
            val raw = params["k"]
            if (!raw.isNullOrEmpty()) key = normalizeEnrollKey(raw) ?: return null
        }
        return ServerRef("$scheme://$origin", key)
    }

    /** Returns the normalised "host[:port]" or null. Credentials in the URL are refused. */
    private fun parseAuthority(authority: String, scheme: String): String? {
        if (authority.isEmpty() || authority.contains('@') || authority.any { it.isWhitespace() }) return null
        val host: String
        val portText: String?
        if (authority.startsWith("[")) {
            val close = authority.indexOf(']')
            if (close < 0) return null
            val literal = authority.substring(1, close)
            if (!NetAddr.isIpv6(literal)) return null
            host = "[${literal.lowercase()}]"
            val tail = authority.substring(close + 1)
            portText = when {
                tail.isEmpty() -> null
                tail.startsWith(":") -> tail.substring(1)
                else -> return null
            }
        } else {
            val colon = authority.lastIndexOf(':')
            if (colon != authority.indexOf(':')) return null
            val name = if (colon < 0) authority else authority.substring(0, colon)
            portText = if (colon < 0) null else authority.substring(colon + 1)
            // Cyrillic and other international domains are converted to their ASCII form.
            val ascii = try {
                IDN.toASCII(name.trimEnd('.'), IDN.USE_STD3_ASCII_RULES).lowercase()
            } catch (_: IllegalArgumentException) {
                return null
            }
            if (!NetAddr.isIpv4(ascii) && !NetAddr.isHostname(ascii)) return null
            host = ascii
        }
        if (portText == null) return host
        val port = NetAddr.parsePort(portText) ?: return null
        val isDefault = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
        return if (isDefault) host else "$host:$port"
    }

    private fun parseParams(query: String): Map<String, String>? {
        val result = HashMap<String, String>()
        for (pair in query.split('&')) {
            if (pair.isEmpty()) continue
            val name = pair.substringBefore('=')
            val value = pair.substringAfter('=', "")
            result[percentDecode(name) ?: return null] = percentDecode(value) ?: return null
        }
        return result
    }

    /** Percent-decoding that keeps a literal "+" (enroll keys are often base64). */
    private fun percentDecode(value: String): String? = try {
        URLDecoder.decode(value.replace("+", "%2B"), "UTF-8")
    } catch (_: IllegalArgumentException) {
        null
    }
}
