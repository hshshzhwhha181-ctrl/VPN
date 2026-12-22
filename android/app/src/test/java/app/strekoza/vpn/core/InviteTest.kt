package app.strekoza.vpn.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.net.URLEncoder

class InviteTest {
    @Test
    fun httpsLinkWithKey() {
        assertEquals(ServerRef("https://vpn.example.com", "s3cr3t"), Invite.parse("https://vpn.example.com/#k=s3cr3t"))
        assertEquals(ServerRef("https://vpn.example.com:8443", "abc"), Invite.parse("https://vpn.example.com:8443/#k=abc"))
        assertEquals(ServerRef("https://vpn.example.com", "abc"), Invite.parse("https://vpn.example.com#k=abc"))
    }

    @Test
    fun plainUrlAndBareHost() {
        assertEquals(ServerRef("https://vpn.example.com", null), Invite.parse("https://vpn.example.com"))
        assertEquals(ServerRef("https://vpn.example.com", null), Invite.parse("  https://VPN.Example.com/  "))
        assertEquals(ServerRef("https://vpn.example.com", null), Invite.parse("vpn.example.com"))
        assertEquals(ServerRef("https://vpn.example.com:8443", null), Invite.parse("vpn.example.com:8443"))
        assertEquals(ServerRef("https://203.0.113.5:8443", null), Invite.parse("203.0.113.5:8443"))
    }

    @Test
    fun httpOnlyWhenExplicit() {
        assertEquals(ServerRef("http://203.0.113.5:8080", null), Invite.parse("http://203.0.113.5:8080"))
        assertEquals(ServerRef("https://203.0.113.5", null), Invite.parse("203.0.113.5"))
    }

    @Test
    fun defaultPortsAreDropped() {
        assertEquals(ServerRef("https://vpn.example.com", null), Invite.parse("https://vpn.example.com:443/"))
        assertEquals(ServerRef("http://vpn.example.com", null), Invite.parse("http://vpn.example.com:80"))
        assertEquals(ServerRef("https://vpn.example.com:80", null), Invite.parse("https://vpn.example.com:80"))
    }

    @Test
    fun pathAndQueryAreIgnored() {
        assertEquals(ServerRef("https://vpn.example.com", "abc"), Invite.parse("https://vpn.example.com/app/?x=1#k=abc"))
    }

    @Test
    fun ipv6Hosts() {
        assertEquals(ServerRef("https://[2001:db8::1]:8443", null), Invite.parse("https://[2001:DB8::1]:8443/"))
        assertEquals(ServerRef("https://[2001:db8::1]", "k1"), Invite.parse("[2001:db8::1]/#k=k1"))
        assertNull(Invite.parse("https://[2001:db8::1"))
        assertNull(Invite.parse("https://[nope]:443"))
    }

    @Test
    fun cyrillicDomainsBecomePunycode() {
        assertEquals(ServerRef("https://xn--e1afmkfd.xn--p1ai", null), Invite.parse("https://пример.рф"))
        assertEquals(ServerRef("https://xn--e1afmkfd.xn--p1ai:8443", "abc"), Invite.parse("Пример.РФ:8443/#k=abc"))
    }

    @Test
    fun deepLink() {
        val server = URLEncoder.encode("https://vpn.example.com:8443", "UTF-8")
        assertEquals(
            ServerRef("https://vpn.example.com:8443", "abc"),
            Invite.parse("strekoza://connect?server=$server&key=abc"),
        )
        assertEquals(ServerRef("https://vpn.example.com:8443", null), Invite.parse("strekoza://connect?server=$server"))
        assertEquals(ServerRef("https://vpn.example.com:8443", null), Invite.parse("strekoza://connect?server=$server&key="))
        assertEquals(ServerRef("https://vpn.example.com", "abc"), Invite.parse("STREKOZA://connect/?key=abc&server=vpn.example.com"))
        assertEquals(ServerRef("http://10.0.0.1:8080", "abc"), Invite.parse("strekoza://connect?server=http%3A%2F%2F10.0.0.1%3A8080&key=abc"))
    }

    @Test
    fun deepLinkKeyOverridesNothingElse() {
        // A key inside the embedded URL's fragment is kept when no explicit key parameter is given.
        val server = URLEncoder.encode("https://vpn.example.com/#k=inner", "UTF-8")
        assertEquals(ServerRef("https://vpn.example.com", "inner"), Invite.parse("strekoza://connect?server=$server"))
        assertEquals(ServerRef("https://vpn.example.com", "outer"), Invite.parse("strekoza://connect?server=$server&key=outer"))
    }

    @Test
    fun keysKeepPlusAndDecodePercent() {
        assertEquals("a+b/c=", Invite.parse("https://vpn.example.com/#k=a+b/c=")?.enrollKey)
        assertEquals("a+b/c=", Invite.parse("https://vpn.example.com/#k=a%2Bb%2Fc%3D")?.enrollKey)
        assertEquals("a+b", Invite.parse("strekoza://connect?server=vpn.example.com&key=a+b")?.enrollKey)
    }

    @Test
    fun rejectsMalformedAndHostileInput() {
        val bad = listOf(
            "",
            "   ",
            "ftp://vpn.example.com",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://",
            "https:///path",
            "https://user:pass@vpn.example.com",
            "https://vpn.example.com@evil.example",
            "https://vpn.example.com:0",
            "https://vpn.example.com:99999",
            "https://vpn.example.com:abc",
            "https://vpn exam.com",
            "https://vpn.example.com\nX-Injected: 1",
            "https://vpn_example.com",
            "https://-bad.example.com",
            "https://1.2.3.999",
            "https://vpn.example.com/#k=has space",
            "https://vpn.example.com/#k=bad%0D%0AHeader",
            "https://vpn.example.com/#k=%zz",
            "https://vpn.example.com/#k=" + "x".repeat(257),
            "strekoza://connect",
            "strekoza://connect?key=abc",
            "strekoza://other?server=vpn.example.com",
            "strekoza://connect?server=ftp%3A%2F%2Fvpn.example.com",
            "strekoza://connect?server=strekoza%3A%2F%2Fconnect%3Fserver%3Dvpn.example.com",
            "strekoza://connect?server=vpn.example.com&key=bad%0Akey",
            "https://" + "a".repeat(3000) + ".com",
        )
        for (input in bad) assertNull(input, Invite.parse(input))
    }

    @Test
    fun enrollKeyNormalisation() {
        assertEquals("abc", Invite.normalizeEnrollKey(" abc "))
        assertNull(Invite.normalizeEnrollKey(""))
        assertNull(Invite.normalizeEnrollKey(null))
        assertNull(Invite.normalizeEnrollKey("a b"))
        assertNull(Invite.normalizeEnrollKey("ключ"))
        assertNull(Invite.normalizeEnrollKey("a\r\nb"))
    }

    @Test
    fun displayHost() {
        assertEquals("vpn.example.com:8443", ServerRef("https://vpn.example.com:8443", null).displayHost)
    }

    @Test
    fun originsAsServersAdvertiseThem() {
        assertEquals("https://vpn.example.com", Invite.parseOrigin("https://vpn.example.com"))
        assertEquals("https://vpn.example.com", Invite.parseOrigin("  https://VPN.Example.com/  "))
        assertEquals("https://vpn.example.com:8443", Invite.parseOrigin("https://vpn.example.com:8443"))
        assertEquals("http://203.0.113.5:8080", Invite.parseOrigin("http://203.0.113.5:8080/"))
        assertEquals("https://[2001:db8::1]:8443", Invite.parseOrigin("https://[2001:db8::1]:8443"))
    }

    @Test
    fun originsAreNothingButSchemeHostAndPort() {
        val bad = listOf(
            "", " ", "vpn.example.com", "vpn.example.com:8443", "//vpn.example.com", "ftp://vpn.example.com", "strekoza://connect?server=https://vpn.example.com",
            "https://vpn.example.com/path", "https://vpn.example.com//", "https://vpn.example.com/?a=1", "https://vpn.example.com?a=1",
            "https://vpn.example.com/#k=key", "https://vpn.example.com#k=key", "https://user@vpn.example.com", "https://user:pw@vpn.example.com",
            "https://vpn.example.com\nhttps://evil.example.com", "https://vpn.example.com\u0000", "https://", "https:///", "https://vpn example.com",
            "https://vpn.example.com:0", "https://vpn.example.com:99999", "https://" + "a".repeat(5_000) + ".example.com",
        )
        for (input in bad) assertNull(input, Invite.parseOrigin(input))
        // What it returns is stable: parsing the result gives the result.
        for (input in listOf("https://VPN.example.com/", "http://10.0.2.2:8080")) {
            val origin = Invite.parseOrigin(input)!!
            assertEquals(origin, Invite.parseOrigin(origin))
        }
    }
}
