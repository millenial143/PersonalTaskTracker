package dev.pts.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

data class ConnectionSettings(val endpoint: String, val token: String, val caPem: String = "", val serverId: String = "", val databaseId: String = "")

class SecureSettings(context: Context, private val namespace: String = "connection") {
    private val primaryPrefs = context.getSharedPreferences("pts.$namespace", Context.MODE_PRIVATE)
    private val legacyPrefs = context.getSharedPreferences("ltt.$namespace", Context.MODE_PRIVATE)
    // Existing encrypted settings must keep the original Keystore key identity.
    private val usesLegacy = !primaryPrefs.contains("encrypted") && legacyPrefs.contains("encrypted")
    private val prefs = if (usesLegacy) legacyPrefs else primaryPrefs
    private val alias = if (usesLegacy) "dev.ltt.mobile.$namespace" else "dev.pts.mobile.$namespace"
    private fun key(): SecretKey = synchronized(KEY_LOCK) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return@synchronized it }
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        }.generateKey()
    }
    @Synchronized fun load(): ConnectionSettings? {
        val raw = prefs.getString("encrypted", null) ?: return null
        try {
            val envelope = JSONObject(raw)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(envelope.getString("iv"), Base64.NO_WRAP)))
            val json = JSONObject(String(cipher.doFinal(Base64.decode(envelope.getString("value"), Base64.NO_WRAP)), Charsets.UTF_8))
            return ConnectionSettings(json.getString("endpoint"), json.getString("token"), json.optString("ca"), json.optString("server"), json.optString("database"))
        } catch (_: Exception) { throw IllegalStateException("Не удалось прочитать защищённые настройки. Введите ключ устройства заново.") }
    }
    @Synchronized fun save(settings: ConnectionSettings) {
        val json = JSONObject().put("endpoint", settings.endpoint).put("token", settings.token).put("ca", settings.caPem).put("server", settings.serverId).put("database", settings.databaseId)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val envelope = JSONObject().put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP)).put("value", Base64.encodeToString(cipher.doFinal(json.toString().toByteArray()), Base64.NO_WRAP))
        check(prefs.edit().putString("encrypted", envelope.toString()).commit()) { "Не удалось сохранить настройки" }
    }
    companion object { private val KEY_LOCK = Any() }
}
