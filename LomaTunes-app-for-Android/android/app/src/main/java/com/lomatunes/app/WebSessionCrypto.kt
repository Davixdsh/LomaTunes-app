package com.lomatunes.app

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * At-rest protection for YouTube account sessions on Android.
 *
 * AES-GCM with a non-exportable AndroidKeyStore key per local
 * profile and purpose. Python stores only IV+ciphertext; the key
 * never leaves the Keystore and does not transfer in backup, so a
 * restored device must log in again. Called from Python (Chaquopy)
 * with byte arrays; values are never logged.
 */
object WebSessionCrypto {
    private const val KEYSTORE = "AndroidKeyStore"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128

    private fun alias(profileId: String, purpose: String): String {
        val safeProfile = profileId.replace(Regex("[^A-Za-z0-9_-]"), "_")
        val safePurpose = purpose.replace(Regex("[^A-Za-z0-9_-]"), "_")
        return "lomatunes_${safePurpose}_$safeProfile"
    }

    private fun key(profileId: String, purpose: String, create: Boolean): SecretKey? {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        val name = alias(profileId, purpose)
        (store.getEntry(name, null) as? KeyStore.SecretKeyEntry)?.let {
            return it.secretKey
        }
        if (!create) return null
        val generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES, KEYSTORE
        )
        generator.init(
            KeyGenParameterSpec.Builder(
                name,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }

    @JvmStatic
    fun encrypt(profileId: String, purpose: String, data: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key(profileId, purpose, true))
        val iv = cipher.iv
        require(iv.size == IV_BYTES) { "Unexpected GCM IV size" }
        return iv + cipher.doFinal(data)
    }

    @JvmStatic
    fun decrypt(profileId: String, purpose: String, data: ByteArray): ByteArray {
        require(data.size > IV_BYTES) { "Ciphertext too short" }
        val secret = key(profileId, purpose, false)
            ?: throw IllegalStateException("Session key unavailable")
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(
            Cipher.DECRYPT_MODE, secret,
            GCMParameterSpec(TAG_BITS, data.copyOfRange(0, IV_BYTES))
        )
        return cipher.doFinal(data.copyOfRange(IV_BYTES, data.size))
    }

    @JvmStatic
    fun deleteKey(profileId: String, purpose: String) {
        try {
            val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
            store.deleteEntry(alias(profileId, purpose))
        } catch (_: Exception) {
            // Already gone; disconnect stays idempotent.
        }
    }
}
