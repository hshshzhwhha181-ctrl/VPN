package app.strekoza.vpn.core

import org.amnezia.awg.crypto.Key
import org.amnezia.awg.crypto.KeyPair
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.InvalidKeyException
import java.security.SecureRandom
import java.util.Random

/**
 * This device's half of WireGuard's handshake (Noise_IKpsk2), the way the engine in the tunnel
 * speaks it: enough to ask a server whether it knows this device, and to be sure that it was the
 * server who said yes. Nothing follows from it, no session is used: the engine in the tunnel makes
 * a handshake of its own later.
 *
 * On the way there must be no difference to be seen between this and the engine (amneziawg-go,
 * send.go and noise-protocol.go). So everything is in its order and comes from random numbers where
 * it does there: the special packets, the junk, and then the first message behind its random prefix.
 *
 * To the server it is one more handshake of a device it knows, as after every restart of a tunnel.
 * A session that is up goes on until the device uses a new one, which it never does with this one.
 * But the server sends to wherever it was last spoken to from, so nobody may knock at a server
 * while a tunnel to it is in use. And it accepts the next first message only
 *  - with a later time than this one had: see [stamp];
 *  - more than 20 ms after this one: see [REST_MS].
 *
 * Not for several threads at a time. [wipe] ends its use.
 */
internal class Handshake(identity: KeyPair, enrollment: Enrollment, private val random: Random = SecureRandom()) {
    private val awg = enrollment.awg
    private val initiationType = range(awg.h1)
    private val responseType = range(awg.h2)
    private val cookieType = range(awg.h3)

    private val ownPrivate = identity.privateKey.bytes
    private val ownPublic = identity.publicKey.bytes
    private val server = Key.fromBase64(enrollment.serverPublicKey).bytes
    private val preshared = enrollment.presharedKey?.let { Key.fromBase64(it).bytes } ?: ByteArray(KEY)

    /** The same in every handshake of the two, and a third of the work. */
    private val staticShared = X25519.shared(ownPrivate, server)
    private val greeted = Blake2s.hash(GREETING, server)
    private val questions = ArrayList<Question>()

    /** One first message and what goes ahead of it: [datagrams], in the order they are to be sent. */
    class Question(val datagrams: List<ByteArray>, val index: Int, val ephemeral: ByteArray, val chain: ByteArray, val hash: ByteArray, val mac: ByteArray) {
        /** For the sender, who gets this question back with its answer. */
        var sentAt = 0L
    }

    /** A new question. The answers to the earlier ones still count. */
    fun ask(wallMs: Long): Question {
        val packets = ArrayList<ByteArray>()
        awg.special.filterNotNull().mapTo(packets) { special(it, wallMs) }
        repeat(awg.jc) { packets += bytes(awg.jmin + random.nextInt(awg.jmax - awg.jmin)) }

        val index = random.nextInt()
        val ephemeral = bytes(KEY)
        val visible = X25519.public(ephemeral)
        var hash = Blake2s.hash(greeted, visible)
        var chain = Blake2s.derive(CONSTRUCTION, visible, 1)[0]
        fun seal(secret: ByteArray, plain: ByteArray): ByteArray {
            val (next, key) = Blake2s.derive(chain, secret, 2)
            chain.fill(0)
            chain = next
            val sealed = ChaChaPoly.seal(key, NO_NONCE, plain, hash)
            key.fill(0)
            hash = Blake2s.hash(hash, sealed)
            return sealed
        }
        val secret = X25519.shared(ephemeral, server)
        val who = seal(secret, ownPublic)
        secret.fill(0)
        val whenSent = seal(staticShared, stamp(wallMs))

        val message = ByteBuffer.allocate(awg.s1 + INITIATION).order(ByteOrder.LITTLE_ENDIAN)
            .put(bytes(awg.s1)).putInt(pick(initiationType)).putInt(index).put(visible).put(who).put(whenSent)
        val mac = mac(server, message.array(), awg.s1, message.position())
        // The second one stays empty: it is for a server that has asked for it.
        packets += message.put(mac).array()
        return Question(packets, index, ephemeral, chain, hash, mac).also(questions::add)
    }

    /**
     * The question to which the first [size] bytes of [datagram] are the server's answer. That is
     * either the second message of the handshake, which nobody else can have made and which is only
     * made for a device the server knows, or what a server says that is there but very busy. Null for
     * everything else, which is ignored, as by the engine.
     */
    fun answered(datagram: ByteArray, size: Int): Question? = when {
        size == awg.s2 + RESPONSE && type(datagram, awg.s2) in responseType -> confirmed(datagram.copyOfRange(awg.s2, size))
        size == awg.s3 + COOKIE && type(datagram, awg.s3) in cookieType -> busy(datagram.copyOfRange(awg.s3, size))
        else -> null
    }

    private fun confirmed(message: ByteArray): Question? {
        val question = questions.firstOrNull { it.index == word(message, 8) } ?: return null
        if (!sameBytes(mac(ownPublic, message, 0, RESPONSE - 2 * MAC), message.copyOfRange(RESPONSE - 2 * MAC, RESPONSE - MAC))) return null
        val ephemeral = message.copyOfRange(12, 12 + KEY)
        var chain = Blake2s.derive(question.chain, ephemeral, 1)[0]
        fun mix(secret: ByteArray) {
            chain = Blake2s.derive(chain, secret, 1)[0]
            secret.fill(0)
        }
        try {
            mix(X25519.shared(question.ephemeral, ephemeral))
            mix(X25519.shared(ownPrivate, ephemeral))
        } catch (_: InvalidKeyException) {
            return null
        }
        val (_, added, key) = Blake2s.derive(chain, preshared, 3)
        val hash = Blake2s.hash(Blake2s.hash(question.hash, ephemeral), added)
        val nothing = ChaChaPoly.open(key, NO_NONCE, message.copyOfRange(12 + KEY, 12 + KEY + ChaChaPoly.TAG), hash)
        for (secret in arrayOf(chain, added, key)) secret.fill(0)
        return question.takeIf { nothing != null }
    }

    private fun busy(message: ByteArray): Question? {
        val question = questions.firstOrNull { it.index == word(message, 4) } ?: return null
        val key = Blake2s.hash(COOKIE_LABEL, server)
        return question.takeIf { ChaChaPoly.open(key, message.copyOfRange(8, 32), message.copyOfRange(32, COOKIE), it.mac) != null }
    }

    /** Overwrites the keys. Neither the arrays inside the library nor its key objects can be reached from here. */
    fun wipe() {
        for (secret in arrayOf(ownPrivate, preshared, staticShared)) secret.fill(0)
        for (question in questions) for (secret in arrayOf(question.ephemeral, question.chain)) secret.fill(0)
        questions.clear()
    }

    private fun bytes(count: Int) = ByteArray(count).also(random::nextBytes)

    /** One of the special packets I1..I5; [AwgParams] has checked that its description is well-formed. */
    private fun special(description: String, wallMs: Long): ByteArray {
        val packet = ByteArrayOutputStream()
        for (tag in TAG.findAll(description)) {
            val (kind, value) = tag.destructured
            when (kind) {
                "b" -> value.removePrefix("0x").chunked(2).forEach { packet.write(it.toInt(16)) }
                "t" -> packet.write(ByteBuffer.allocate(4).putInt((wallMs / 1_000).toInt()).array())
                "r" -> packet.write(bytes(value.toInt()))
                "rc" -> bytes(value.toInt()).forEach { packet.write(LETTERS[(it.toInt() and 0xff) % LETTERS.length].code) }
                "rd" -> bytes(value.toInt()).forEach { packet.write('0'.code + (it.toInt() and 0xff) % 10) }
            }
        }
        return packet.toByteArray()
    }

    private fun pick(range: LongRange): Int =
        (range.first + ((range.last - range.first + 1) * (random.nextInt().toLong() and 0xffffffffL) ushr 32)).toInt()

    companion object {
        /**
         * The rest a server needs after one first message until it takes the next one from the same
         * device: 20 ms (HandshakeInitationRate in the engine, INITIATIONS_PER_SECOND in the kernel
         * module, whose clock may tick only every 10 ms).
         */
        const val REST_MS = 30L

        private const val KEY = 32
        private const val MAC = 16
        private const val INITIATION = 148
        private const val RESPONSE = 92
        private const val COOKIE = 64
        private const val LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
        private val TAG = Regex("<([a-z]+)(?: ([0-9a-zA-Z]+))?>")

        private val NO_NONCE = ByteArray(12)
        private val MAC_LABEL = "mac1----".toByteArray()
        private val COOKIE_LABEL = "cookie--".toByteArray()
        private val CONSTRUCTION = Blake2s.hash("Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s".toByteArray())
        private val GREETING = Blake2s.hash(CONSTRUCTION, "WireGuard v1 zx2c4 Jason@zx2c4.com".toByteArray())

        /** The engine rounds the time down to multiples of this many nanoseconds. */
        private const val STEP_NS = 1 shl 24

        /**
         * The time in TAI64N as the engine would have written it one of its steps ago. The server
         * wants every first message to be later than the one before. The engine may send its own
         * within the same step of 17 ms, and that would be lost for the five seconds until it tries again.
         */
        internal fun stamp(wallMs: Long): ByteArray {
            val ns = wallMs * 1_000_000 - STEP_NS
            val nanos = Math.floorMod(ns, 1_000_000_000L).toInt()
            return ByteBuffer.allocate(12).putLong(0x400000000000000aL + Math.floorDiv(ns, 1_000_000_000L)).putInt(nanos - nanos % STEP_NS).array()
        }

        private fun mac(receiver: ByteArray, data: ByteArray, from: Int, to: Int): ByteArray =
            Blake2s(MAC, key = Blake2s.hash(MAC_LABEL, receiver)).update(data, from, to).digest()

        private fun word(data: ByteArray, at: Int): Int = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN).getInt(at)

        private fun type(data: ByteArray, at: Int): Long = word(data, at).toLong() and 0xffffffffL

        private fun range(text: String): LongRange = text.split('-').map(String::toLong).let { it.first()..it.last() }
    }
}
