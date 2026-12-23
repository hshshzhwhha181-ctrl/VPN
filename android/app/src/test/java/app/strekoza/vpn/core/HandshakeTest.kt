package app.strekoza.vpn.core

import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyPair
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Random

/**
 * The handshake against recorded answers of the real engine (amneziawg-go v3.1.20261221, running as
 * a server on the loopback). The keys were made up for this. The random numbers of the first message come
 * from a seed, so what was sent then is sent again here, byte for byte, and the old answer fits it.
 */
class HandshakeTest {
    private val device = KeyPair(Key.fromBase64("0Nm+92gI87Vy5ZABErgZJ7pbtfZ+G9ootASb8OSu100="))
    private val presharedKey = "sV178vwMNOmpneTvO8KxfIE3rWWYePnpPfH2WDZ6yig="

    private fun enrollment(psk: String?, change: org.json.JSONObject.() -> Unit = {}) = EnrollResponse.parse(
        Fixtures.response(
            server = { put("publicKey", "yWptdtfn3Tnax4GVkHW9Dd3bg7FRuRg6yV+Onw7OARc=") },
            root = { if (psk == null) remove("presharedKey") else put("presharedKey", psk) },
            awg = {
                put("jc", 2).put("jmin", 3).put("jmax", 7).put("s1", 5).put("s2", 7).put("s3", 9).put("s4", 0)
                put("h1", "100-199").put("h2", "4000000000-4294967295").put("h3", "7").put("h4", "300")
                put("i1", "<b 0xc0ff><t><rc 3>").put("i4", "<r 4><rd 2>")
                change()
            },
        ),
        Fixtures.SERVER_URL, pinnedServerKeys = emptySet(), ownPublicKey = null,
    )

    private fun handshake(psk: String?, change: org.json.JSONObject.() -> Unit = {}) = Handshake(device, enrollment(psk, change), Random(SEED))

    private fun Handshake.answered(answer: ByteArray) = answered(answer, answer.size)

    @Test
    fun `the first message goes out as it was recorded, behind the special packets and the junk`() {
        assertEquals(SENT, handshake(presharedKey).ask(WALL).datagrams.map { it.hex() })
        // The preshared key does not show in it.
        assertEquals(SENT, handshake(null).ask(WALL).datagrams.map { it.hex() })
    }

    @Test
    fun `the answer of the engine is accepted, with and without a preshared key`() {
        for ((psk, answer) in listOf(presharedKey to ANSWER, null to ANSWER_WITHOUT_PSK)) {
            val handshake = handshake(psk)
            val question = handshake.ask(WALL)
            // Later questions do not make the answer to this one worthless.
            handshake.ask(WALL + 1_000)
            assertSame(question, handshake.answered(answer.bytes()))
        }
    }

    @Test
    fun `nobody else can answer`() {
        fun refused(answer: String, handshake: Handshake) {
            handshake.ask(WALL)
            assertNull(handshake.answered(answer.bytes()))
        }
        refused(ANSWER, handshake(null))
        refused(ANSWER, handshake(Fixtures.presharedKey))
        refused(ANSWER_WITHOUT_PSK, handshake(presharedKey))
        refused(ANSWER, handshake(presharedKey) { put("h2", "4000000000-4000000001") })
        refused(ANSWER, handshake(presharedKey) { put("s2", 8) })
        refused(ANSWER, Handshake(KeyPair(), enrollment(presharedKey), Random(SEED)))
        refused(ANSWER, Handshake(device, enrollment(presharedKey), Random(SEED + 1)))
        // An answer that is asked for by nobody.
        assertNull(handshake(presharedKey).answered(ANSWER.bytes()))
    }

    @Test
    fun `damaged answers and any other packet are ignored`() {
        val handshake = handshake(presharedKey)
        val question = handshake.ask(WALL)
        val answer = ANSWER.bytes()
        for (bit in 0 until 8 * answer.size) {
            val broken = answer.copyOf().also { it[bit / 8] = (it[bit / 8].toInt() xor (1 shl bit % 8)).toByte() }
            // Nothing is in the random prefix, nor in the last field, which only counts for a busy server.
            val matters = bit / 8 in 7 until answer.size - 16
            assertEquals("bit $bit", question.takeUnless { matters }, handshake.answered(broken))
        }
        for (size in answer.indices) assertNull(handshake.answered(answer, size))
        assertNull(handshake.answered(answer + 0))
        val random = Random(2)
        for (size in 0..300) assertNull(handshake.answered(ByteArray(size).also(random::nextBytes)))
        assertSame(question, handshake.answered(answer))
    }

    @Test
    fun `a busy server is there as well`() {
        val handshake = handshake(presharedKey)
        val question = handshake.ask(WALL)
        val answer = BUSY.bytes()
        assertSame(question, handshake.answered(answer))
        // Behind the prefix and the type every byte counts.
        for (at in 13 until answer.size) assertNull("byte $at", handshake.answered(answer.copyOf().also { it[at]++ }))
        assertNull(Handshake(device, enrollment(presharedKey), Random(SEED + 1)).apply { ask(WALL) }.answered(answer))
    }

    @Test
    fun `nothing is accepted after the keys are gone`() {
        val handshake = handshake(presharedKey)
        handshake.ask(WALL)
        handshake.wipe()
        assertNull(handshake.answered(ANSWER.bytes()))
    }

    /**
     * tai64n.go: seconds, and nanoseconds in steps of 2^24. The engine in the tunnel may send its own
     * first message within the same millisecond, and the server takes it only when it is later.
     */
    @Test
    fun `the time is older than any the engine will name from now on, but not by much`() {
        fun engine(wallMs: Long) = "%016x%08x".format(0x400000000000000aL + wallMs / 1_000, (wallMs % 1_000 * 1_000_000).toInt() and 0xffffff.inv())
        for (wall in WALL until WALL + 3_000) {
            val stamp = Handshake.stamp(wall).hex()
            assertTrue(stamp < engine(wall))
            assertTrue(stamp >= engine(wall - 34))
            // The next question is at least this much later.
            assertTrue(stamp < Handshake.stamp(wall + 300).hex())
        }
    }

    @Test
    fun `sizes and types are drawn anew from the whole range`() {
        val handshake = handshake(presharedKey) { put("jc", 16).put("h1", "4294967290-4294967295").put("h2", "9") }
        val types = HashSet<Long>()
        val junk = HashSet<Int>()
        val letters = HashSet<Char>()
        repeat(200) {
            val datagrams = handshake.ask(WALL).datagrams
            assertEquals(2 + 16 + 1, datagrams.size)
            assertEquals(5 + 148, datagrams.last().size)
            types += datagrams.last().copyOfRange(5, 9).reversedArray().hex().toLong(16)
            datagrams.subList(2, 18).mapTo(junk) { it.size }
            datagrams.first().takeLast(3).mapTo(letters) { it.toInt().toChar() }
        }
        assertEquals((4294967290..4294967295).toSet(), types)
        // Jmax itself never comes, as in the engine.
        assertEquals(setOf(3, 4, 5, 6), junk)
        assertEquals((('a'..'z') + ('A'..'Z')).toSet(), letters)
    }

    private companion object {
        const val SEED = 1L
        const val WALL = 1_700_000_001_000L
        val SENT = listOf(
            "c0ff6553f1016c6641",
            "d89cb8193134",
            "fccc2c35",
            "e5f12c",
            "b15d7bf2fcc1000000dd85aba89484fdc5288ee73f6dbb1ecfe5d04bcc3883c5fd2969a95eac9304bc4a09e85d85bace558f76844bcf8f82" +
                "3911de8c9a2e6d175012f8d25d0856c5574d5a68e5dc6eb7f8fa28162456aca96fb11e62aa717fcb8617dfa6898cfbd847f19e9ce59b3c" +
                "9c36d18eb67fb9920cbcc6f9733988a8b0199a80e26837ad8eda00000000000000000000000000000000",
        )
        const val ANSWER = "6add7204e1272362cdb6f437cc4677dd85aba82a7284e174b37532a6119770543b8cf39cf2d99608cb97563388fcd2a19aa3110e" +
            "7e79a957b866326c7765190d8d65173ebebc8ed4bb1c4d3c782d287af0d36000000000000000000000000000000000"
        const val ANSWER_WITHOUT_PSK = "2f091ab492a75c4b0ec3febc40a767dd85aba8bc656c0ecda8bbfef3df3030c838960b5b728ca1f45034a9e6000e" +
            "1e7e7ef165fefadfe63ac709ae581c2e12fce3ca55c89fad3fba86b1d15b03236e27cb025e00000000000000000000000000000000"
        const val BUSY = "66e9d2523aeca08ae507000000dd85aba88b812554fb6e32a5483c2bd4f4bc7344b4ba1250ea6138eb6725f1322dcdf26aadf1e93" +
            "2d4bc7191bb75c3850a91441737dc18083ef8d0f2"
    }
}
