package app.strekoza.vpn

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import androidx.core.content.edit
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Small values encrypted with an AES-256-GCM key that never leaves the Android Keystore.
 *
 * Reads never throw: a value that cannot be decrypted (keystore wiped, key invalidated, data
 * restored onto another device) is reported as absent, and the caller recovers by generating a
 * new identity and enrolling again. If the keystore cannot encrypt at all, nothing is written:
 * the secret then lives only in memory for this process, never on disk in plain text.
 */
class SecretStore(context: Context) {
    private val prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun read(name: String): String? {
        val stored = prefs.getString(name, null) ?: return null
        return try {
            val blob = Base64.decode(stored, Base64.NO_WRAP)
            val key = existingKey() ?: return null
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, blob, 0, IV_BYTES))
            cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(blob, IV_BYTES, blob.size - IV_BYTES), Charsets.UTF_8)
        } catch (e: GeneralSecurityException) {
            Log.w(TAG, "Stored secret '$name' is unreadable", e)
            null
        } catch (e: RuntimeException) {
            // Keystore daemons fail in creative ways (and the blob itself may be corrupt).
            Log.w(TAG, "Stored secret '$name' is unreadable", e)
            null
        }
    }

    /** @return false when the keystore refused and the value was not persisted. */
    fun write(name: String, value: String): Boolean = try {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, existingKey() ?: createKey())
        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
        val blob = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        prefs.edit { putString(name, Base64.encodeToString(blob, Base64.NO_WRAP)) }
        true
    } catch (e: GeneralSecurityException) {
        Log.e(TAG, "Keystore could not encrypt '$name'", e)
        false
    } catch (e: RuntimeException) {
        Log.e(TAG, "Keystore could not encrypt '$name'", e)
        false
    }

    fun remove(name: String) {
        prefs.edit { remove(name) }
    }

    private fun existingKey(): SecretKey? =
        KeyStore.getInstance(KEYSTORE).apply { load(null) }.getKey(KEY_ALIAS, null) as? SecretKey

    private fun createKey(): SecretKey {
        val spec = KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).apply { init(spec) }.generateKey()
    }

    private companion object {
        const val TAG = "Strekoza/Secrets"
        const val FILE = "strekoza_secrets"
        const val KEYSTORE = "AndroidKeyStore"
        const val KEY_ALIAS = "strekoza_secrets_v1"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}
