package app.strekoza.vpn.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NetAddrTest {
    @Test
    fun ipv4Literals() {
        for (ok in listOf("0.0.0.0", "1.1.1.1", "10.66.0.254", "255.255.255.255")) assertTrue(ok, NetAddr.isIpv4(ok))
        for (bad in listOf("", "1.1.1", "1.1.1.1.1", "256.1.1.1", "01.1.1.1", "1.1.1.1 ", " 1.1.1.1", "1.1.1.1\n", "a.b.c.d", "1..1.1", "0x7f.0.0.1", "127.1")) {
            assertFalse(bad, NetAddr.isIpv4(bad))
        }
    }

    @Test
    fun ipv6Literals() {
        for (ok in listOf("::", "::1", "fd66:6666:6666::7", "2001:db8:0:0:0:0:0:1", "2606:4700:4700::1111", "FE80::1", "1::")) {
            assertTrue(ok, NetAddr.isIpv6(ok))
        }
        for (bad in listOf("", ":", ":::", "1::2::3", "12345::1", "g::1", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7::8", "fe80::1%wlan0", "::ffff:1.2.3.4", "[::1]", "::1 ", ":1")) {
            assertFalse(bad, NetAddr.isIpv6(bad))
        }
    }

    @Test
    fun hostnames() {
        for (ok in listOf("localhost", "vpn.example.com", "a-b.example", "xn--80ak6aa92e.xn--p1ai", "1.example")) {
            assertTrue(ok, NetAddr.isHostname(ok))
        }
        for (bad in listOf("", "-a.com", "a-.com", "a..com", ".com", "a.com.", "exa mple.com", "ex_ample.com", "1.2.3.999", "999", "a/b", "a:b", "пример.рф", "a".repeat(64) + ".com")) {
            assertFalse(bad, NetAddr.isHostname(bad))
        }
    }

    @Test
    fun cidrs() {
        assertEquals(NetAddr.Cidr("10.66.0.7", 32, false), NetAddr.parseCidr("10.66.0.7/32"))
        assertEquals(NetAddr.Cidr("0.0.0.0", 0, false), NetAddr.parseCidr("0.0.0.0/0"))
        assertEquals(NetAddr.Cidr("::", 0, true), NetAddr.parseCidr("::/0"))
        assertEquals(NetAddr.Cidr("fd66::7", 128, true), NetAddr.parseCidr("fd66::7/128"))
        for (bad in listOf("10.66.0.7", "10.66.0.7/", "10.66.0.7/33", "10.66.0.7/-1", "10.66.0.7/032", "10.66.0.7/3 2", "/32", "::/129", "10.0.0.1/8/8", "10.0.0.1/8, 0.0.0.0/0", "10.0.0.1/8\nPostUp = id")) {
            assertNull(bad, NetAddr.parseCidr(bad))
        }
    }

    @Test
    fun endpoints() {
        assertEquals(NetAddr.HostPort("vpn.example.com", 51820), NetAddr.parseHostPort("vpn.example.com:51820"))
        assertEquals(NetAddr.HostPort("203.0.113.5", 443), NetAddr.parseHostPort("203.0.113.5:443"))
        assertEquals("[2001:db8::1]:51820", NetAddr.parseHostPort("[2001:db8::1]:51820").toString())
        assertEquals("vpn.example.com:1", NetAddr.parseHostPort("vpn.example.com:1").toString())
        for (bad in listOf("", "vpn.example.com", "vpn.example.com:", "vpn.example.com:0", "vpn.example.com:65536", "vpn.example.com:080", ":51820", "2001:db8::1:51820", "[2001:db8::1]51820", "[vpn.example.com]:51820", "vpn.example.com:51820/x", "user@host:51820", "host:51820\nx", "host :51820")) {
            assertNull(bad, NetAddr.parseHostPort(bad))
        }
    }

    @Test
    fun membershipInARange() {
        fun contains(cidr: String, ip: String) = NetAddr.contains(NetAddr.parseCidr(cidr)!!, ip)
        assertTrue(contains("0.0.0.0/0", "1.1.1.1"))
        assertTrue(contains("10.66.0.0/16", "10.66.255.1"))
        assertFalse(contains("10.66.0.0/16", "10.67.0.1"))
        assertTrue(contains("192.168.1.128/25", "192.168.1.200"))
        assertFalse(contains("192.168.1.128/25", "192.168.1.100"))
        assertTrue(contains("1.1.1.1/32", "1.1.1.1"))
        assertFalse(contains("1.1.1.1/32", "1.1.1.0"))
        assertTrue(contains("::/0", "2606:4700:4700::1111"))
        assertTrue(contains("fd66::/16", "fd66:1::1"))
        assertFalse(contains("fd66::/16", "fd67::1"))
        assertFalse("families do not mix", contains("::/0", "1.1.1.1"))
        assertFalse(contains("0.0.0.0/0", "::1"))
        assertFalse("never a name, which would be looked up", contains("0.0.0.0/0", "dns.example.com"))
    }
}
