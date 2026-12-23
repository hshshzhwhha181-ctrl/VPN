package app.strekoza.vpn.core

import org.junit.Assert.assertEquals
import org.junit.Test

class NetworksTest {
    private fun best(vararg networks: UnderlyingNetwork) = networks.minWithOrNull(UnderlyingNetwork.PREFERENCE)

    @Test
    fun theNetworkInUseIsPickedAsAndroidDoes() {
        val wifi = UnderlyingNetwork(NetworkType.WIFI, validated = true)
        val mobile = UnderlyingNetwork(NetworkType.CELLULAR, validated = true)
        val cable = UnderlyingNetwork(NetworkType.OTHER, validated = true)
        assertEquals(wifi, best(mobile, wifi))
        assertEquals(cable, best(mobile, wifi, cable))
        assertEquals("a Wi-Fi without internet is not used", mobile, best(wifi.copy(validated = false), mobile))
        // Behind a white list the mobile network does not lead to the internet either; it is still the one there is.
        val limited = mobile.copy(validated = false)
        assertEquals(limited, best(limited))
        assertEquals(limited, best(UnderlyingNetwork(), limited))
        assertEquals(null, best())
    }
}
