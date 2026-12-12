package dev.pts.mobile

object NativeAudio {
    init { System.loadLibrary("pts_audio") }
    external fun encodeFile(pcmPath: String, mp3Path: String): Long
}
