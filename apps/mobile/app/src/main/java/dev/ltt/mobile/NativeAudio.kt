package dev.ltt.mobile

object NativeAudio {
    init { System.loadLibrary("ltt_audio") }
    external fun encodeFile(pcmPath: String, mp3Path: String): Long
}
