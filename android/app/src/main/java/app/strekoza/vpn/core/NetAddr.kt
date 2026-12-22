package app.strekoza.vpn.core

import java.net.InetAddress

/**
 * Strict, allocation-light validators for the network literals that arrive from the server or
 * from user input. Nothing here ever touches a resolver.
 */
object NetAddr {
    private const val OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)"
    private val IPV4 = Regex("$OCTET(\\.$OCTET){3}")
    private val HEX_GROUP = Regex("[0-9A-Fa-f]{1,4}")
    private const val LABEL = "[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    private val HOSTNAME = Regex("(?=.{1,253}$)$LABEL(\\.$LABEL)*")
    private val PREFIX = Regex("0|[1-9]\\d{0,2}")
    private val PORT = Regex("[1-9]\\d{0,4}")

    data class Cidr(val address: String, val prefix: Int, val isIpv6: Boolean)

    data class HostPort(val host: String, val port: Int) {
        /** Canonical "host:port" form; IPv6 literals are bracketed. */
        override fun toString(): String = if (host.contains(':')) "[$host]:$port" else "$host:$port"
    }

    fun isIpv4(value: String): Boolean = IPV4.matches(value)

    /** Plain IPv6 literal: no zone id, no embedded dotted quad. */
    fun isIpv6(value: String): Boolean {
        if (value.length > 39) return false
        val halves = value.split("::")
        if (halves.size > 2) return false
        val groups = halves.flatMap { if (it.isEmpty()) emptyList() else it.split(':') }
        if (groups.any { !HEX_GROUP.matches(it) }) return false
        return if (halves.size == 1) groups.size == 8 else groups.size <= 7
    }

    fun isIp(value: String): Boolean = isIpv4(value) || isIpv6(value)

    /** DNS name whose last label is not purely numeric (so "1.2.3.999" is not a hostname). */
    fun isHostname(value: String): Boolean =
        HOSTNAME.matches(value) && value.substringAfterLast('.').any { !it.isDigit() }

    fun parseCidr(value: String): Cidr? {
        val slash = value.indexOf('/')
        if (slash <= 0) return null
        val address = value.substring(0, slash)
        val prefixText = value.substring(slash + 1)
        if (!PREFIX.matches(prefixText)) return null
        val prefix = prefixText.toInt()
        return when {
            isIpv4(address) && prefix <= 32 -> Cidr(address, prefix, isIpv6 = false)
            isIpv6(address) && prefix <= 128 -> Cidr(address, prefix, isIpv6 = true)
            else -> null
        }
    }

    /** Whether the IP literal [address] lies inside [cidr]. */
    fun contains(cidr: Cidr, address: String): Boolean {
        if (!isIp(address) || isIpv4(address) == cidr.isIpv6) return false
        // Both are literals, which InetAddress parses without asking a resolver.
        val network = InetAddress.getByName(cidr.address).address
        val host = InetAddress.getByName(address).address
        if (network.size != host.size) return false
        return (0 until cidr.prefix).all { bit ->
            val mask = 0x80 shr (bit % 8)
            (network[bit / 8].toInt() and mask) == (host[bit / 8].toInt() and mask)
        }
    }

    fun parsePort(value: String): Int? =
        if (PORT.matches(value)) value.toInt().takeIf { it in 1..65535 } else null

    /** Parses "host:port", "1.2.3.4:port" or "[v6]:port". */
    fun parseHostPort(value: String): HostPort? {
        val host: String
        val portText: String
        if (value.startsWith("[")) {
            val close = value.indexOf("]:")
            if (close < 0) return null
            host = value.substring(1, close)
            portText = value.substring(close + 2)
            if (!isIpv6(host)) return null
        } else {
            val colon = value.lastIndexOf(':')
            if (colon <= 0) return null
            host = value.substring(0, colon)
            portText = value.substring(colon + 1)
            if (!isIpv4(host) && !isHostname(host)) return null
        }
        val port = parsePort(portText) ?: return null
        return HostPort(host, port)
    }
}
