package app.strekoza.vpn.core

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.InvalidKeyException
import java.util.Random
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/** The published test vectors. */
class PrimitivesTest {
    @Test
    fun `BLAKE2s, RFC 7693`() {
        assertEquals("508c5e8c327c14e2e1a72ba34eeb452f37458b209ed63a294d999b4c86675982", Blake2s.hash("abc".toByteArray()).hex())
        // Appendix E: every length of the result with inputs below, at and above the size of a block, with and without a key.
        val all = Blake2s()
        for (size in listOf(16, 20, 28, 32)) for (length in listOf(0, 3, 64, 65, 255, 1024)) {
            val input = sequence(length, length)
            all.update(Blake2s(size).update(input).digest())
            all.update(Blake2s(size, key = sequence(size, size)).update(input).digest())
        }
        assertEquals("6a411f08ce25adcdfb02aba641451cec53c598b24f4fc787fbdc88797f4c1dfe", all.digest().hex())
    }

    /** selftest_seq of RFC 7693. */
    private fun sequence(length: Int, seed: Int): ByteArray {
        var a = 0xDEAD4BAD.toInt() * seed
        var b = 1
        return ByteArray(length) {
            val t = a + b
            a = b
            b = t
            (t ushr 24).toByte()
        }
    }

    /** From the tests of the engine (kdf_test.go). */
    @Test
    fun `the key derivation of WireGuard`() {
        for ((key, input, outputs) in listOf(
            Triple(
                "746573742d6b6579", "746573742d696e707574",
                listOf(
                    "6f0e5ad38daba1bea8a0d213688736f19763239305e0f58aba697f9ffc41c633",
                    "df1194df20802a4fe594cde27e92991c8cae66c366e8106aaa937a55fa371e8a",
                    "fac6e2745a325f5dc5d11a5b165aad08b0ada28e7b4e666b7c077934a4d76c24",
                ),
            ),
            Triple(
                "776972656775617264", "776972656775617264",
                listOf(
                    "491d43bbfdaa8750aaf535e334ecbfe5129967cd64635101c566d4caefda96e8",
                    "1e71a379baefd8a79aa4662212fcafe19a23e2b609a3db7d6bcba8f560e3d25f",
                    "31e1ae48bddfbe5de38f295e5452b1909a1b4e38e183926af3780b0c1e1f0160",
                ),
            ),
            Triple(
                "", "",
                listOf(
                    "8387b46bf43eccfcf349552a095d8315c4055beb90208fb1be23b894bc2ed5d0",
                    "58a0e5f6faefccf4807bff1f05fa8a9217945762040bcec2f4b4a62bdfe0e86e",
                    "0ce6ea98ec548f8e281e93e32db65621c45eb18dc6f0a7ad94178610a2f7338e",
                ),
            ),
        )) for (count in 1..3) assertEquals(outputs.take(count), Blake2s.derive(key.bytes(), input.bytes(), count).map { it.hex() })
    }

    @Test
    fun `ChaCha20-Poly1305, RFC 8439, and with the long nonce of the XChaCha draft`() {
        val key = ByteArray(32) { (0x80 + it).toByte() }
        val extra = "50515253c0c1c2c3c4c5c6c7".bytes()
        val plain = "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.".toByteArray()
        for ((nonce, sealed) in listOf(
            "070000004041424344454647" to
                "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d63dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd" +
                "3b3692ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc3ff4def08e4b7a9de576d26586cec64b61161ae10b594f09e26a7e902ecbd0600691",
            "404142434445464748494a4b4c4d4e4f5051525354555657" to
                "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213" +
                "b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52ec0875924c1c7987947deafd8780acf49",
        )) {
            assertEquals(sealed, ChaChaPoly.seal(key, nonce.bytes(), plain, extra).hex())
            assertArrayEquals(plain, ChaChaPoly.open(key, nonce.bytes(), sealed.bytes(), extra))
            assertNull(ChaChaPoly.open(key, nonce.bytes(), sealed.bytes().also { it[7]++ }, extra))
            assertNull(ChaChaPoly.open(key, nonce.bytes(), sealed.bytes(), extra + 0))
        }
        assertNull(ChaChaPoly.open(key, ByteArray(12), ByteArray(15), extra))
    }

    @Test
    fun `ChaCha20-Poly1305 does what the one of this computer does`() {
        val random = Random(1)
        fun some(count: Int) = ByteArray(count).also(random::nextBytes)
        repeat(500) {
            val (key, nonce, plain, extra) = listOf(some(32), some(12), some(random.nextInt(300)), some(random.nextInt(80)))
            val other = Cipher.getInstance("ChaCha20-Poly1305")
            other.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "ChaCha20"), IvParameterSpec(nonce))
            other.updateAAD(extra)
            assertArrayEquals(other.doFinal(plain), ChaChaPoly.seal(key, nonce, plain, extra))
        }
    }

    /** RFC 8439, A.3, numbers 7 to 11: sums right at the edge of the prime. */
    @Test
    fun `Poly1305 at the edges`() {
        val ones = "ff".repeat(16)
        fun number(first: String) = first.padEnd(32, '0')
        for ((key, data, tag) in listOf(
            Triple(number("02") + number(""), ones, number("03")),
            Triple(number("02") + ones, number("02"), number("03")),
            Triple(number("01") + number(""), ones + "f0" + "ff".repeat(15) + number("11"), number("05")),
            Triple(number("01") + number(""), ones + "fb" + "fe".repeat(15) + "01".repeat(16), number("")),
            Triple(number("02") + number(""), "fd" + "ff".repeat(15), "fa" + "ff".repeat(15)),
        )) assertEquals(tag, ChaChaPoly.Poly1305(key.bytes()).apply { padded(data.bytes(), data.length / 2) }.finish().hex())
    }

    @Test
    fun `Curve25519, RFC 7748, by the library and by the system`() {
        for (curve in listOf(X25519::byLibrary, X25519::bySystem)) {
            for ((private, public, result) in listOf(
                Triple(
                    "a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4",
                    "e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c",
                    "c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552",
                ),
                Triple(
                    "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
                    "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f",
                    "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742",
                ),
            )) assertEquals(result, curve(private.bytes(), public.bytes())?.hex())
        }
        assertEquals(
            "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a",
            X25519.public("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a".bytes()).hex(),
        )
        assertTrue("the system's is used where it works", X25519.inSystem)
        val random = Random(1)
        repeat(100) {
            val private = ByteArray(32).also(random::nextBytes)
            // A real public key: the highest bit of one is never set, and is read differently by the two.
            val public = X25519.public(ByteArray(32).also(random::nextBytes))
            assertArrayEquals(X25519.byLibrary(private, public), X25519.bySystem(private, public))
        }
    }

    /** With such a public key anybody could answer. */
    @Test
    fun `a key that gives the same secret to everybody is refused`() {
        assertThrows(InvalidKeyException::class.java) { X25519.shared(ByteArray(32) { 1 }, ByteArray(32)) }
    }
}

internal fun ByteArray.hex(): String = joinToString("") { "%02x".format(it) }

internal fun String.bytes(): ByteArray = chunked(2).map { it.toInt(16).toByte() }.toByteArray()
