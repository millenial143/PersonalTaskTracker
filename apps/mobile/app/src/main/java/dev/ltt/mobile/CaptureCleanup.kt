package dev.ltt.mobile

/** Persistence failure must never retain microphone/CPU ownership or block the next session. */
internal fun finishCapture(stopAudio: () -> Unit, persist: () -> Unit, releaseCpu: () -> Unit, finishService: () -> Unit, report: (Exception) -> Unit) {
    try { stopAudio() } catch (error: Exception) { report(error) }
    try { persist() } catch (error: Exception) { report(error) }
    finally {
        try { releaseCpu() } catch (error: Exception) { report(error) }
        finally { finishService() }
    }
}
