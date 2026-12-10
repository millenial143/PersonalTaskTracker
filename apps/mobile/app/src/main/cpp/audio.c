#include <jni.h>
#include <lame.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

JNIEXPORT jlong JNICALL Java_dev_pts_mobile_NativeAudio_encodeFile(JNIEnv *env, jobject instance, jstring input_path, jstring output_path) {
    (void)instance;
    const char *input_name = (*env)->GetStringUTFChars(env, input_path, NULL);
    if (!input_name) return -1;
    const char *output_name = (*env)->GetStringUTFChars(env, output_path, NULL);
    if (!output_name) { (*env)->ReleaseStringUTFChars(env, input_path, input_name); return -1; }
    FILE *input = fopen(input_name, "rb");
    FILE *output = input ? fopen(output_name, "wb") : NULL;
    lame_t encoder = lame_init();
    short samples[8192];
    unsigned char encoded[8192 * 5 / 4 + 7200];
    long long total_samples = 0;
    long long total_bytes = 0;
    int ok = input && output && encoder;
    if (ok) {
        lame_set_num_channels(encoder, 1);
        lame_set_in_samplerate(encoder, 16000);
        lame_set_out_samplerate(encoder, 16000);
        lame_set_mode(encoder, MONO);
        lame_set_brate(encoder, 64);
        lame_set_quality(encoder, 5);
        lame_set_bWriteVbrTag(encoder, 0);
        ok = lame_init_params(encoder) == 0;
    }
    while (ok) {
        size_t count = fread(samples, sizeof(short), 8192, input);
        if (count == 0) { ok = !ferror(input); break; }
        total_samples += count;
        if (total_samples > 16000LL * 7199) { ok = 0; break; }
        int bytes = lame_encode_buffer(encoder, samples, samples, (int)count, encoded, sizeof(encoded));
        if (bytes < 0 || fwrite(encoded, 1, (size_t)bytes, output) != (size_t)bytes) { ok = 0; break; }
        total_bytes += bytes;
    }
    if (ok && total_samples > 0) {
        int bytes = lame_encode_flush(encoder, encoded, sizeof(encoded));
        ok = bytes >= 0 && fwrite(encoded, 1, (size_t)bytes, output) == (size_t)bytes;
        total_bytes += bytes > 0 ? bytes : 0;
        if (ok) ok = fflush(output) == 0 && fsync(fileno(output)) == 0;
    } else ok = 0;
    if (input) fclose(input);
    if (output && fclose(output) != 0) ok = 0;
    if (encoder) lame_close(encoder);
    (*env)->ReleaseStringUTFChars(env, input_path, input_name);
    (*env)->ReleaseStringUTFChars(env, output_path, output_name);
    if (!ok) {
        (*env)->ThrowNew(env, (*env)->FindClass(env, "java/io/IOException"), "Не удалось подготовить MP3. Черновик сохранён.");
        return -1;
    }
    return (jlong)total_bytes;
}
