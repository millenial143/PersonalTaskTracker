package dev.pts.mobile

import android.Manifest
import android.app.*
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class RecordingService : Service() {
    private val executor = Executors.newSingleThreadExecutor()
    private val capturing = AtomicBoolean(false)
    @Volatile private var recorder: AudioRecord? = null
    private val repo get() = applicationContext.repository()

    override fun onBind(intent: Intent?): IBinder? = null
    override fun onCreate() {
        super.onCreate()
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(CHANNEL, "Запись голоса", NotificationManager.IMPORTANCE_LOW))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == PAUSE) { capturing.set(false); return START_NOT_STICKY }
        val id = intent?.getStringExtra("id") ?: run { stopSelf(); return START_NOT_STICKY }
        if (activeId != null) return START_NOT_STICKY
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) { stopSelf(); return START_NOT_STICKY }
        activeId = id
        capturing.set(true)
        try {
            val notification = Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_record).setContentTitle("Идёт запись голоса")
                .setContentText("Нажмите «Пауза», чтобы продолжить позже").setOngoing(true)
                .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
                .addAction(Notification.Action.Builder(null, "Пауза", PendingIntent.getService(this, 1, Intent(this, RecordingService::class.java).setAction(PAUSE), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)).build()).build()
            if (Build.VERSION.SDK_INT >= 30) startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE) else startForeground(1, notification)
            executor.execute { capture(id) }
        } catch (error: Exception) {
            activeId = null; capturing.set(false)
            executor.execute { repo.dao.recording(id)?.let { repo.dao.update(it.copy(status = "paused", error = Repository.safeMessage(error))) } }
            stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun capture(id: String) {
        var problem: String? = null
        var bytes = 0L
        var wakeLock: PowerManager.WakeLock? = null
        try {
            wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "pts:voice-recording").apply { acquire(2 * 60 * 60 * 1000L + 60000) }
            val row = repo.dao.recording(id) ?: throw IllegalStateException("Черновик не найден")
            require(row.status == "paused") { "Черновик уже завершён" }
            val file = repo.pcm(id)
            RandomAccessFile(file, "rw").use { it.setLength(RecordingPolicy.alignedBytes(it.length())); it.fd.sync() }
            bytes = file.length()
            require(bytes < RecordingPolicy.MAX_PCM_BYTES) { "Достигнут предел записи — 2 часа. Завершите черновик." }
            repo.checkSpace(16L * 1024 * 1024)
            repo.dao.update(row.copy(status = "recording", pcmBytes = bytes, error = null, errorCode = null))
            val size = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT).coerceAtLeast(8192)
            val device = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build())
                .setBufferSizeInBytes(size).build()
            recorder = device
            check(device.state == AudioRecord.STATE_INITIALIZED) { "Микрофон недоступен. Черновик сохранён." }
            device.startRecording()
            check(device.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "Не удалось начать запись" }
            FileOutputStream(file, true).use { output ->
                val buffer = ByteArray(4096)
                var synced = bytes
                while (capturing.get()) {
                    val count = device.read(buffer, 0, buffer.size, AudioRecord.READ_BLOCKING)
                    check(count >= 0) { "Микрофон прервал запись. Черновик сохранён." }
                    if (count == 0) continue
                    val remaining = RecordingPolicy.MAX_PCM_BYTES - bytes
                    val written = minOf(count.toLong(), remaining).toInt() / 2 * 2
                    output.write(buffer, 0, written); bytes += written
                    if (bytes - synced >= RecordingPolicy.BYTES_PER_SECOND) {
                        output.fd.sync(); synced = bytes
                        repo.dao.recording(id)?.let { repo.dao.update(it.copy(pcmBytes = bytes)) }
                        repo.checkSpace(16L * 1024 * 1024)
                    }
                    if (bytes >= RecordingPolicy.MAX_PCM_BYTES) { problem = "Достигнут предел записи — 2 часа. Завершите черновик."; break }
                }
                output.fd.sync()
            }
        } catch (error: Exception) { problem = Repository.safeMessage(error) }
        finally {
            finishCapture(stopAudio = {
                val device = recorder; recorder = null
                try { device?.stop() } finally { device?.release() }
            }, persist = {
                repo.dao.recording(id)?.let { repo.dao.update(it.copy(status = "paused", pcmBytes = repo.pcm(id).length(), error = problem)) }
            }, releaseCpu = { if (wakeLock?.isHeld == true) wakeLock?.release() }, finishService = {
                capturing.set(false); activeId = null
                try { stopForeground(STOP_FOREGROUND_REMOVE) } finally { stopSelf() }
            }, report = { repo.message.value = "Запись остановлена. Черновик сохранён; состояние будет восстановлено при следующем запуске." })
        }
    }

    override fun onDestroy() { capturing.set(false); executor.shutdown(); super.onDestroy() }
    companion object {
        const val START = "dev.pts.mobile.START"
        const val PAUSE = "dev.pts.mobile.PAUSE"
        private const val CHANNEL = "voice-recording"
        @Volatile var activeId: String? = null
            private set
    }
}
