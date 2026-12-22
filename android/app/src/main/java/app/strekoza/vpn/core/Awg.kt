package app.strekoza.vpn.core

import org.json.JSONObject

/**
 * AmneziaWG obfuscation parameters of one server, profile generation [GENERATION] (the AWG 2.0
 * subset every current engine understands). Instances only come out of [parse], so holding one
 * means every field has passed the checks below.
 *
 * S1..S4 and H1..H4 must be identical on both ends or no handshake ever completes; Jc/Jmin/Jmax
 * and I1..I5 only shape what this device sends before a handshake.
 */
@ConsistentCopyVisibility
data class AwgParams private constructor(
    val jc: Int,
    val jmin: Int,
    val jmax: Int,
    val s1: Int,
    val s2: Int,
    val s3: Int,
    val s4: Int,
    val h1: String,
    val h2: String,
    val h3: String,
    val h4: String,
    /** I1..I5 in order; null where the server configured none. Always five entries. */
    val special: List<String?>,
) {
    /** The wire shape of the enroll response's `awg` object. */
    fun toJson(): JSONObject = JSONObject()
        .put("v", GENERATION)
        .put("jc", jc).put("jmin", jmin).put("jmax", jmax)
        .put("s1", s1).put("s2", s2).put("s3", s3).put("s4", s4)
        .put("h1", h1).put("h2", h2).put("h3", h3).put("h4", h4)
        .apply { special.forEachIndexed { index, value -> if (value != null) put("i${index + 1}", value) } }

    companion object {
        /** The only parameter generation this build understands. */
        const val GENERATION = 1
        const val PROTOCOL = "amneziawg"
        const val SPECIAL_COUNT = 5

        /** Largest tunnel MTU + S4 that still fits a 1500-byte path with IPv6 outside. */
        private const val MAX_MTU_PLUS_S4 = 1420
        private const val MAX_U32 = 4_294_967_295L
        private const val MAX_SPECIAL_CHARS = 600
        private const val MAX_SPECIAL_DATAGRAM = 1200

        private const val INIT_SIZE = 148
        private const val RESPONSE_SIZE = 92
        private const val COOKIE_SIZE = 64

        private val INTEGER_KEYS = listOf("jc", "jmin", "jmax", "s1", "s2", "s3", "s4")
        private val HEADER_KEYS = listOf("h1", "h2", "h3", "h4")
        private val SPECIAL_KEYS = List(SPECIAL_COUNT) { "i${it + 1}" }
        private val KNOWN_KEYS = (listOf("v") + INTEGER_KEYS + HEADER_KEYS + SPECIAL_KEYS).toSet()

        // The library writes H1..H4 and I1..I5 into the engine's "key=value\n" configuration text
        // exactly as given. These grammars admit digits, one '-', and the five tag forms - no line
        // break, '=', '#', space outside a tag or non-ASCII character can get through. The digit
        // class is spelled out: \d would also match non-ASCII digits on Android.
        private val HEADER = Regex("(0|[1-9][0-9]{0,9})(?:-(0|[1-9][0-9]{0,9}))?")
        private val SPECIAL_TAG = Regex("<b 0x((?:[0-9a-f]{2}){1,256})>|<t>|<(r|rc|rd) ([1-9][0-9]{0,2})>")
        private val SPECIAL = Regex("(?:${SPECIAL_TAG.pattern})+")

        /**
         * The profile generation a JSON value names, or null if it is not a JSON integer.
         * Used on its own to tell "newer than this app" apart from "malformed".
         */
        fun generationOf(value: Any?): Long? = when (value) {
            is Int -> value.toLong()
            is Long -> value
            else -> null
        }

        /**
         * Validates the `awg` object of an enroll response.
         *
         * @param mtu the tunnel MTU from the same response (S4 is added to every packet)
         * @throws InvalidEnrollmentException with [InvalidEnrollmentException.Reason.UPDATE_REQUIRED]
         *   for an unknown generation, [InvalidEnrollmentException.Reason.MALFORMED] otherwise
         */
        @Throws(InvalidEnrollmentException::class)
        fun parse(json: JSONObject, mtu: Int): AwgParams {
            val generation = generationOf(json.opt("v")) ?: throw malformed("v")
            if (generation != GENERATION.toLong()) {
                throw InvalidEnrollmentException(InvalidEnrollmentException.Reason.UPDATE_REQUIRED, "unknown awg generation $generation")
            }
            for (key in json.keys()) if (key !in KNOWN_KEYS) throw malformed("unknown key")

            val jc = json.integer("jc", 1..16)
            val jmin = json.integer("jmin", 1..1280)
            val jmax = json.integer("jmax", 1..1280)
            if (jmin >= jmax) throw malformed("jmin/jmax")
            val s1 = json.integer("s1", 0..150)
            val s2 = json.integer("s2", 0..150)
            val s3 = json.integer("s3", 0..64)
            val s4 = json.integer("s4", 0..32)
            // Handshake messages are told apart by their length; two equal lengths would make
            // one of them unrecognisable.
            if (setOf(INIT_SIZE + s1, RESPONSE_SIZE + s2, COOKIE_SIZE + s3).size != 3) throw malformed("s1/s2/s3")
            if (mtu + s4 > MAX_MTU_PLUS_S4) throw malformed("s4 with this mtu")

            val headers = HEADER_KEYS.map { key -> key to headerRange(json.opt(key) as? String ?: throw malformed(key), key) }
            for (i in headers.indices) for (j in i + 1 until headers.size) {
                val a = headers[i].second
                val b = headers[j].second
                if (a.first <= b.last && b.first <= a.last) throw malformed("${headers[i].first} overlaps ${headers[j].first}")
            }

            val special = SPECIAL_KEYS.map { key ->
                if (!json.has(key)) null
                else (json.opt(key) as? String ?: throw malformed(key)).also { checkSpecial(it, key) }
            }

            return AwgParams(
                jc, jmin, jmax, s1, s2, s3, s4,
                json.getString("h1"), json.getString("h2"), json.getString("h3"), json.getString("h4"),
                special,
            )
        }

        private fun malformed(what: String) =
            InvalidEnrollmentException(InvalidEnrollmentException.Reason.MALFORMED, "invalid awg.$what")

        /** JSON integers only: "4", 4.0, 4e0 and true are all refused. */
        private fun JSONObject.integer(name: String, range: IntRange): Int {
            val value = generationOf(opt(name)) ?: throw malformed(name)
            if (value < range.first || value > range.last) throw malformed(name)
            return value.toInt()
        }

        private fun headerRange(text: String, key: String): LongRange {
            val match = HEADER.matchEntire(text) ?: throw malformed(key)
            // At most ten digits each, so toLong() cannot overflow.
            val low = match.groupValues[1].toLong()
            val high = match.groupValues[2].ifEmpty { match.groupValues[1] }.toLong()
            if (low > MAX_U32 || high > MAX_U32 || low > high) throw malformed(key)
            return low..high
        }

        private fun checkSpecial(text: String, key: String) {
            if (text.length > MAX_SPECIAL_CHARS || !SPECIAL.matches(text)) throw malformed(key)
            // Size of the datagram the tags describe: hex bytes, 4 per timestamp, N per random run.
            val size = SPECIAL_TAG.findAll(text).sumOf { tag ->
                val (hex, _, count) = tag.destructured
                when {
                    hex.isNotEmpty() -> hex.length / 2
                    count.isNotEmpty() -> count.toInt()
                    else -> 4
                }
            }
            if (size > MAX_SPECIAL_DATAGRAM) throw malformed(key)
        }
    }
}
