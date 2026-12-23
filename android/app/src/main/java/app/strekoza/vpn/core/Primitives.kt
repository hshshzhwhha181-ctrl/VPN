package app.strekoza.vpn.core

import org.amnezia.awg.crypto.Curve25519
import java.security.GeneralSecurityException
import java.security.InvalidKeyException
import java.security.KeyFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.KeyAgreement

// What a WireGuard handshake is made of and the system does not have everywhere: ChaCha20-Poly1305
// came with Android 9, Curve25519 with Android 13, BLAKE2s never did. All of it is written for
// messages of a few dozen bytes, not for traffic; the test vectors of the RFCs are in PrimitivesTest.
// Working memory that has held a secret is overwritten after use.

private fun ByteArray.int(at: Int): Int =
    (this[at].toInt() and 0xff) or ((this[at + 1].toInt() and 0xff) shl 8) or
        ((this[at + 2].toInt() and 0xff) shl 16) or (this[at + 3].toInt() shl 24)

private fun ByteArray.putInt(at: Int, value: Int) {
    for (i in 0 until 4) this[at + i] = (value ushr (8 * i)).toByte()
}

/** Compares without telling by the time it takes where the difference is. */
internal fun sameBytes(a: ByteArray, b: ByteArray): Boolean {
    if (a.size != b.size) return false
    var difference = 0
    for (i in a.indices) difference = difference or (a[i].toInt() xor b[i].toInt())
    return difference == 0
}

/**
 * Curve25519 (RFC 7748). Nearly all the time of a handshake goes into this. The system does it in no
 * time where it can. The tunnel library always can, but in plain Java, which takes a slow phone
 * some milliseconds, and more while the app is new and not compiled yet.
 */
internal object X25519 {
    private const val KEY = 32
    private const val ALGORITHM = "XDH"

    // In front of the 32 bytes of a key this makes them what the system reads.
    private val PRIVATE = byteArrayOf(0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x6e, 4, 0x22, 4, 0x20)
    private val PUBLIC = byteArrayOf(0x30, 0x2a, 0x30, 5, 6, 3, 0x2b, 0x65, 0x6e, 3, 0x21, 0)
    private val BASE = ByteArray(KEY).also { it[0] = 9 }

    /** Whether the system knows it, and gets the example of the RFC right. */
    internal val inSystem: Boolean by lazy {
        val private = byteArrayOf(
            0x77, 0x07, 0x6d, 0x0a, 0x73, 0x18, -0x5b, 0x7d, 0x3c, 0x16, -0x3f, 0x72, 0x51, -0x4e, 0x66, 0x45,
            -0x21, 0x4c, 0x2f, -0x79, -0x15, -0x40, -0x67, 0x2a, -0x4f, 0x77, -0x05, -0x5b, 0x1d, -0x47, 0x2c, 0x2a,
        )
        bySystem(private, BASE)?.let { it[0] == 0x85.toByte() && it[1] == 0x20.toByte() && it[31] == 0x6a.toByte() } ?: false
    }

    fun public(private: ByteArray): ByteArray = eval(private, BASE)

    @Throws(InvalidKeyException::class)
    fun shared(private: ByteArray, public: ByteArray): ByteArray {
        val result = eval(private, public)
        if (result.all { it == 0.toByte() }) throw InvalidKeyException("no secret with this public key")
        return result
    }

    private fun eval(private: ByteArray, public: ByteArray): ByteArray =
        (if (inSystem) bySystem(private, public) else null) ?: byLibrary(private, public)

    internal fun byLibrary(private: ByteArray, public: ByteArray): ByteArray =
        ByteArray(KEY).also { Curve25519.eval(it, 0, private, public) }

    internal fun bySystem(private: ByteArray, public: ByteArray): ByteArray? {
        val encoded = PRIVATE + private
        return try {
            val keys = KeyFactory.getInstance(ALGORITHM)
            val agreement = KeyAgreement.getInstance(ALGORITHM)
            agreement.init(keys.generatePrivate(PKCS8EncodedKeySpec(encoded)))
            agreement.doPhase(keys.generatePublic(X509EncodedKeySpec(PUBLIC + public)), true)
            agreement.generateSecret().takeIf { it.size == KEY }
        } catch (_: GeneralSecurityException) {
            null
        } catch (_: RuntimeException) {
            null
        } finally {
            encoded.fill(0)
        }
    }
}

/** BLAKE2s (RFC 7693) with a result of [size] bytes, and as a MAC when it is given a [key]. */
internal class Blake2s(private val size: Int = 32, key: ByteArray = ByteArray(0)) {
    private val h = IV.copyOf()
    private val block = ByteArray(BLOCK)
    private var filled = 0
    private var counted = 0L
    private val m = IntArray(16)
    private val v = IntArray(16)

    init {
        h[0] = h[0] xor 0x01010000 xor (key.size shl 8) xor size
        if (key.isNotEmpty()) {
            key.copyInto(block)
            filled = BLOCK
        }
    }

    fun update(data: ByteArray, from: Int = 0, to: Int = data.size): Blake2s {
        var at = from
        while (at < to) {
            // The last block is treated differently, so a full one waits for more to come.
            if (filled == BLOCK) {
                compress(last = false)
                filled = 0
            }
            val take = minOf(BLOCK - filled, to - at)
            data.copyInto(block, filled, at, at + take)
            filled += take
            at += take
        }
        return this
    }

    /** The result; this object cannot be used any more. */
    fun digest(): ByteArray {
        block.fill(0, filled, BLOCK)
        compress(last = true)
        val whole = ByteArray(32)
        for (i in 0 until 8) whole.putInt(4 * i, h[i])
        val result = whole.copyOf(size)
        whole.fill(0)
        block.fill(0)
        for (words in arrayOf(h, m, v)) words.fill(0)
        return result
    }

    private fun compress(last: Boolean) {
        counted += filled
        for (i in 0 until 16) m[i] = block.int(4 * i)
        h.copyInto(v)
        IV.copyInto(v, 8)
        v[12] = v[12] xor counted.toInt()
        v[13] = v[13] xor (counted ushr 32).toInt()
        if (last) v[14] = v[14].inv()
        for (s in SIGMA) {
            mix(0, 4, 8, 12, m[s[0]], m[s[1]])
            mix(1, 5, 9, 13, m[s[2]], m[s[3]])
            mix(2, 6, 10, 14, m[s[4]], m[s[5]])
            mix(3, 7, 11, 15, m[s[6]], m[s[7]])
            mix(0, 5, 10, 15, m[s[8]], m[s[9]])
            mix(1, 6, 11, 12, m[s[10]], m[s[11]])
            mix(2, 7, 8, 13, m[s[12]], m[s[13]])
            mix(3, 4, 9, 14, m[s[14]], m[s[15]])
        }
        for (i in 0 until 8) h[i] = h[i] xor v[i] xor v[i + 8]
    }

    private fun mix(a: Int, b: Int, c: Int, d: Int, x: Int, y: Int) {
        v[a] += v[b] + x
        v[d] = (v[d] xor v[a]).rotateRight(16)
        v[c] += v[d]
        v[b] = (v[b] xor v[c]).rotateRight(12)
        v[a] += v[b] + y
        v[d] = (v[d] xor v[a]).rotateRight(8)
        v[c] += v[d]
        v[b] = (v[b] xor v[c]).rotateRight(7)
    }

    companion object {
        private const val BLOCK = 64
        private val IV = intArrayOf(
            0x6a09e667, 0xbb67ae85.toInt(), 0x3c6ef372, 0xa54ff53a.toInt(),
            0x510e527f, 0x9b05688c.toInt(), 0x1f83d9ab, 0x5be0cd19,
        )

        /** The order of the message words in every round, a = 0 to p = 15. */
        private val SIGMA = listOf(
            "abcdefghijklmnop", "okeijpngbmaclhfd", "limafcpnkodghbje", "hjdbnmlocgfkeapi", "jafhcekpoblmgidn",
            "cmgkalidenhfpobj", "mfbponekahgdjcil", "nlhombdjfapeigck", "gpojldaimcnhbekf", "kciehgbfpljodmna",
        ).map { round -> IntArray(16) { round[it] - 'a' } }

        fun hash(vararg parts: ByteArray): ByteArray = Blake2s().apply { parts.forEach(::update) }.digest()

        /** HMAC over the unkeyed hash, as the key derivation of WireGuard wants it. */
        fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray {
            require(key.size <= BLOCK)
            val pad = ByteArray(BLOCK)
            key.copyInto(pad)
            for (i in pad.indices) pad[i] = (pad[i].toInt() xor 0x36).toByte()
            val inner = Blake2s().update(pad).apply { parts.forEach(::update) }.digest()
            for (i in pad.indices) pad[i] = (pad[i].toInt() xor 0x36 xor 0x5c).toByte()
            val result = Blake2s().update(pad).update(inner).digest()
            pad.fill(0)
            inner.fill(0)
            return result
        }

        /** The first [count] outputs of HKDF. */
        fun derive(key: ByteArray, input: ByteArray, count: Int): List<ByteArray> {
            val secret = hmac(key, input)
            val outputs = ArrayList<ByteArray>(count)
            for (i in 1..count) outputs += hmac(secret, outputs.lastOrNull() ?: ByteArray(0), byteArrayOf(i.toByte()))
            secret.fill(0)
            return outputs
        }
    }
}

/** ChaCha20-Poly1305 (RFC 8439) and its variant with a long nonce, XChaCha20-Poly1305. */
internal object ChaChaPoly {
    const val TAG = 16
    private const val SHORT_NONCE = 12
    private const val LONG_NONCE = 24

    fun seal(key: ByteArray, nonce: ByteArray, plain: ByteArray, extra: ByteArray): ByteArray = nonced(key, nonce) { k, n ->
        val result = ByteArray(plain.size + TAG)
        xor(k, n, plain, plain.size, result)
        tag(k, n, result, plain.size, extra).copyInto(result, plain.size)
        result
    }

    /** @return null when [sealed] was not made with this key, nonce and [extra] */
    fun open(key: ByteArray, nonce: ByteArray, sealed: ByteArray, extra: ByteArray): ByteArray? = nonced(key, nonce) { k, n ->
        val size = sealed.size - TAG
        if (size < 0 || !sameBytes(tag(k, n, sealed, size, extra), sealed.copyOfRange(size, sealed.size))) null
        else ByteArray(size).also { xor(k, n, sealed, size, it) }
    }

    private inline fun <T> nonced(key: ByteArray, nonce: ByteArray, block: (ByteArray, ByteArray) -> T): T {
        if (nonce.size == SHORT_NONCE) return block(key, nonce)
        require(nonce.size == LONG_NONCE)
        // HChaCha20 turns the first 16 bytes into a key of its own; the other eight are the nonce for that.
        val state = state(key, nonce.int(0), nonce.int(4), nonce.int(8), nonce.int(12))
        rounds(state)
        val inner = ByteArray(32)
        for (i in 0 until 4) {
            inner.putInt(4 * i, state[i])
            inner.putInt(16 + 4 * i, state[12 + i])
        }
        state.fill(0)
        try {
            return block(inner, ByteArray(4) + nonce.copyOfRange(16, LONG_NONCE))
        } finally {
            inner.fill(0)
        }
    }

    private fun state(key: ByteArray, a: Int, b: Int, c: Int, d: Int): IntArray {
        val state = IntArray(16)
        state[0] = 0x61707865
        state[1] = 0x3320646e
        state[2] = 0x79622d32
        state[3] = 0x6b206574
        for (i in 0 until 8) state[4 + i] = key.int(4 * i)
        state[12] = a
        state[13] = b
        state[14] = c
        state[15] = d
        return state
    }

    private fun rounds(x: IntArray) {
        repeat(10) {
            quarter(x, 0, 4, 8, 12)
            quarter(x, 1, 5, 9, 13)
            quarter(x, 2, 6, 10, 14)
            quarter(x, 3, 7, 11, 15)
            quarter(x, 0, 5, 10, 15)
            quarter(x, 1, 6, 11, 12)
            quarter(x, 2, 7, 8, 13)
            quarter(x, 3, 4, 9, 14)
        }
    }

    private fun quarter(x: IntArray, a: Int, b: Int, c: Int, d: Int) {
        x[a] += x[b]
        x[d] = (x[d] xor x[a]).rotateLeft(16)
        x[c] += x[d]
        x[b] = (x[b] xor x[c]).rotateLeft(12)
        x[a] += x[b]
        x[d] = (x[d] xor x[a]).rotateLeft(8)
        x[c] += x[d]
        x[b] = (x[b] xor x[c]).rotateLeft(7)
    }

    private fun keyStream(key: ByteArray, nonce: ByteArray, counter: Int): ByteArray {
        val start = state(key, counter, nonce.int(0), nonce.int(4), nonce.int(8))
        val x = start.copyOf()
        rounds(x)
        val stream = ByteArray(64)
        for (i in 0 until 16) stream.putInt(4 * i, x[i] + start[i])
        start.fill(0)
        x.fill(0)
        return stream
    }

    private fun xor(key: ByteArray, nonce: ByteArray, input: ByteArray, size: Int, output: ByteArray) {
        for (from in 0 until size step 64) {
            val stream = keyStream(key, nonce, 1 + from / 64)
            for (i in from until minOf(from + 64, size)) output[i] = (input[i].toInt() xor stream[i - from].toInt()).toByte()
            stream.fill(0)
        }
    }

    private fun tag(key: ByteArray, nonce: ByteArray, cipher: ByteArray, size: Int, extra: ByteArray): ByteArray {
        val once = keyStream(key, nonce, 0)
        val poly = Poly1305(once)
        once.fill(0)
        poly.padded(extra, extra.size)
        poly.padded(cipher, size)
        val lengths = ByteArray(16)
        lengths.putInt(0, extra.size)
        lengths.putInt(8, size)
        poly.padded(lengths, 16)
        return poly.finish()
    }

    /** The authenticator of RFC 8439 with numbers of 26 bits, over whole blocks only, as the construction above needs it. */
    internal class Poly1305(key: ByteArray) {
        private val r = LongArray(5)
        private val h = LongArray(5)
        private val pad = LongArray(4) { key.int(16 + 4 * it).toLong() and U32 }

        init {
            val t = LongArray(4) { key.int(4 * it).toLong() and U32 }
            r[0] = t[0] and 0x3ffffff
            r[1] = ((t[0] ushr 26) or (t[1] shl 6)) and 0x3ffff03
            r[2] = ((t[1] ushr 20) or (t[2] shl 12)) and 0x3ffc0ff
            r[3] = ((t[2] ushr 14) or (t[3] shl 18)) and 0x3f03fff
            r[4] = (t[3] ushr 8) and 0x00fffff
            t.fill(0)
        }

        /** Takes the first [size] bytes of [data], filled up with zeros to a multiple of 16. */
        fun padded(data: ByteArray, size: Int) {
            val block = ByteArray(16)
            for (from in 0 until size step 16) {
                block.fill(0)
                data.copyInto(block, 0, from, minOf(from + 16, size))
                add(block)
            }
        }

        private fun add(block: ByteArray) {
            val t = LongArray(4) { block.int(4 * it).toLong() and U32 }
            h[0] += t[0] and LIMB
            h[1] += ((t[0] ushr 26) or (t[1] shl 6)) and LIMB
            h[2] += ((t[1] ushr 20) or (t[2] shl 12)) and LIMB
            h[3] += ((t[2] ushr 14) or (t[3] shl 18)) and LIMB
            h[4] += (t[3] ushr 8) or (1L shl 24)
            // Times r, modulo 2^130 - 5: what goes beyond comes back in at the bottom, five times.
            val d = LongArray(5)
            for (i in 0 until 5) for (j in 0 until 5) d[(i + j) % 5] += h[i] * r[j] * (if (i + j >= 5) 5 else 1)
            carry(d)
            d.copyInto(h)
        }

        private fun carry(d: LongArray) {
            var over = 0L
            for (i in 0 until 5) {
                d[i] += over
                over = d[i] ushr 26
                d[i] = d[i] and LIMB
            }
            d[0] += over * 5
            d[1] += d[0] ushr 26
            d[0] = d[0] and LIMB
        }

        fun finish(): ByteArray {
            carry(h)
            carry(h)
            // h or h - p, whichever is in range, without a branch that depends on it.
            val g = LongArray(5)
            var over = 5L
            for (i in 0 until 5) {
                g[i] = h[i] + over
                over = g[i] ushr 26
                g[i] = g[i] and LIMB
            }
            val useG = -over
            for (i in 0 until 5) h[i] = (h[i] and useG.inv()) or (g[i] and useG)
            val words = longArrayOf(
                (h[0] or (h[1] shl 26)) and U32,
                ((h[1] ushr 6) or (h[2] shl 20)) and U32,
                ((h[2] ushr 12) or (h[3] shl 14)) and U32,
                ((h[3] ushr 18) or (h[4] shl 8)) and U32,
            )
            val result = ByteArray(16)
            var sum = 0L
            for (i in 0 until 4) {
                sum += words[i] + pad[i]
                result.putInt(4 * i, sum.toInt())
                sum = sum ushr 32
            }
            for (numbers in arrayOf(r, h, pad, g, words)) numbers.fill(0)
            return result
        }

        private companion object {
            const val U32 = 0xffffffffL
            const val LIMB = 0x3ffffffL
        }
    }
}
