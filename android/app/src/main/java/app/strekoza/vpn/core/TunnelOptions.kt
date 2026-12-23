package app.strekoza.vpn.core

/** What the user's settings add to the parameters a server issued. */
data class TunnelOptions(
    /** Names are resolved by [AdBlockDns] instead of the servers the enrollment names. */
    val adblock: Boolean = false,

    /** The applications and sites that do not enter the tunnel. */
    val direct: DirectPlan = DirectPlan.NONE,
)

/** AdGuard's public "default" resolvers, which do not resolve the names of advertising hosts. */
object AdBlockDns {
    /**
     * They replace every enrolled server, IPv6 ones included: Android asks whichever answers, and
     * one unfiltered server among them would let the advertising through again. IPv6 addresses are
     * resolved over IPv4 just as well, so the tunnel needs no IPv6 for this.
     */
    val SERVERS = listOf("94.140.14.14", "94.140.15.15")
}
