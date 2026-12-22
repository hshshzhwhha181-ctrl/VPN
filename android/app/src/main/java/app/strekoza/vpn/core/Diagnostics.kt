package app.strekoza.vpn.core

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** The latest events of this process, oldest first. Safe to use from any thread. */
class EventLog(private val capacity: Int = 150) {
    private val lines = ArrayDeque<String>()

    fun add(atMs: Long, message: String, cause: Throwable? = null) {
        val line = "${format(atMs)} ${describe(message, cause)}"
        synchronized(lines) {
            lines.addLast(line.take(MAX_LINE))
            while (lines.size > capacity) lines.removeFirst()
        }
    }

    fun lines(): List<String> = synchronized(lines) { lines.toList() }

    companion object {
        private const val MAX_LINE = 400

        /** One line; the reason behind an I/O error is often one level down. */
        fun describe(message: String, cause: Throwable?): String =
            generateSequence(cause) { it.cause }.take(3).fold(message) { line, error -> "$line | ${error.javaClass.simpleName}: ${error.message}" }

        fun format(atMs: Long): String = SimpleDateFormat("MM-dd HH:mm:ss", Locale.ROOT).format(Date(atMs))
    }
}

/**
 * Removes everything from a diagnostic text that identifies the user or gives access to a server:
 * keys, the enroll key, and every IP address that is not one of the servers' own. It works on the
 * finished text, so it does not matter which component wrote what into its log.
 *
 * @param keepHosts hosts of the known servers; their addresses stay readable
 * @param secrets literal strings to remove, e.g. enroll keys
 */
class Redactor(private val keepHosts: Set<String>, secrets: Collection<String>) {
    private val secrets = secrets.filter { it.isNotEmpty() }.sortedByDescending { it.length }

    fun redact(text: String): String {
        var result = text
        for (secret in secrets) result = result.replace(secret, KEY)
        result = PEER_ID.replace(result, "peer")
        result = HEX_KEY.replace(result, KEY)
        result = BASE64_KEY.replace(result, KEY)
        result = IPV6_LIKE.replace(result) { match -> address(match.value) }
        return IPV4_LIKE.replace(result) { match -> address(match.value) }
    }

    private fun address(found: String): String {
        val candidate = found.trimEnd('.', ':').ifEmpty { found }
        // A trailing "::" belongs to the address.
        val value = if (NetAddr.isIp(found)) found else candidate
        return if (!NetAddr.isIp(value) || value in keepHosts) found else IP + found.removePrefix(value)
    }

    private companion object {
        const val KEY = "<ключ>"
        const val IP = "<ip>"

        /** How the engine names a peer in its log: the first and last characters of its public key. */
        val PEER_ID = Regex("""peer\([^)]*\)""")
        val HEX_KEY = Regex("""(?<![0-9A-Za-z])[0-9a-fA-F]{64}(?![0-9A-Za-z])""")
        val BASE64_KEY = Regex("""(?<![A-Za-z0-9+/])[A-Za-z0-9+/_-]{43}(?:=|(?![A-Za-z0-9+/_=-]))""")
        val IPV4_LIKE = Regex("""(?<![0-9.])[0-9]{1,3}(?:\.[0-9]{1,3}){3}(?![0-9])""")
        val IPV6_LIKE = Regex("""(?<![0-9A-Za-z:.])[0-9a-fA-F]{0,4}:[0-9a-fA-F.]{0,15}:[0-9a-fA-F:.]*""")
    }
}
