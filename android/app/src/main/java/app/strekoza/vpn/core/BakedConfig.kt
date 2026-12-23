package app.strekoza.vpn.core

/**
 * Client configuration baked in at build time (see app/build.gradle.kts); blank means "not set".
 *
 * @param serverUrls comma-separated base URLs of the fleet (VPN_SERVER_URLS)
 * @param enrollKey the enroll key all of them share (VPN_ENROLL_KEY)
 * @param serverPublicKeys comma-separated server public keys the client accepts (VPN_SERVER_PUBKEYS)
 * @param serverLocations comma-separated places of the servers, in the order of [serverUrls] (VPN_SERVER_LOCATIONS)
 */
data class BakedConfig(val serverUrls: String, val enrollKey: String, val serverPublicKeys: String, val serverLocations: String = "") {
    /** The baked-in servers in the order given, each with the fleet's enroll key. */
    fun servers(): List<ServerRef> {
        val key = Invite.normalizeEnrollKey(enrollKey)
        return serverUrls.split(',').mapNotNull { Invite.parseOrigin(it) }.distinct().map { ServerRef(it, key) }
    }

    /** URL to place, for the servers whose place is known; what a server says about itself counts more. */
    fun locations(): Map<String, String> =
        serverUrls.split(',').zip(serverLocations.split(',')).mapNotNull { (url, place) ->
            val origin = Invite.parseOrigin(url)
            if (origin == null || place.isBlank()) null else origin to place.trim()
        }.toMap()

    /** The pin set; empty when the build pins nothing. */
    fun pinnedKeys(): Set<String> = serverPublicKeys.split(',').map { it.trim() }.filter { it.isNotEmpty() }.toSet()
}
