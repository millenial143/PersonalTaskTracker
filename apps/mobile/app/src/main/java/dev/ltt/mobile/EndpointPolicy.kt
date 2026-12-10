package dev.ltt.mobile

import java.net.URI

object EndpointPolicy {
    private val loopback = setOf("localhost", "127.0.0.1", "::1", "[::1]", "10.0.2.2")
    fun normalize(address: String, portText: String = "", debug: Boolean = false): String {
        val source = address.trim().let { if ("://" in it) it else "https://$it" }
        val uri = try { URI(source) } catch (_: Exception) { throw IllegalArgumentException("Некорректный адрес сервера") }
        val host = uri.host ?: throw IllegalArgumentException("Укажите имя или IP сервера")
        require(uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null && uri.path.orEmpty() in setOf("", "/")) { "Адрес должен содержать только протокол, сервер и порт" }
        require(uri.scheme == "https" || (debug && uri.scheme == "http" && host.lowercase() in loopback)) { "Требуется HTTPS. HTTP доступен только для локального тестирования debug-сборки" }
        val port = if (portText.isBlank()) uri.port else portText.toIntOrNull() ?: throw IllegalArgumentException("Некорректный порт")
        require(port == -1 || port in 1..65535) { "Порт должен быть от 1 до 65535" }
        return URI(uri.scheme, null, host.lowercase(), port, null, null, null).toASCIIString().removeSuffix("/")
    }
}

object RecordingPolicy {
    const val SAMPLE_RATE = 16000
    const val BYTES_PER_SECOND = 32000L
    // Reserve one second for MP3 encoder padding under the server's 7200-second decoded limit.
    const val MAX_PCM_BYTES = BYTES_PER_SECOND * (2 * 60 * 60 - 1)
    const val MAX_UPLOAD_BYTES = 128L * 1024 * 1024
    fun alignedBytes(bytes: Long): Long = bytes.coerceAtLeast(0) / 2 * 2
    fun mayClear(serverAck: Boolean, hash: String?, bytes: Long): Boolean = serverAck && hash?.matches(Regex("[0-9a-f]{64}")) == true && bytes > 0
}
