package com.lomatunes.backend

import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

/**
 * Windows backend: JVM (Compose Desktop) -> JNI -> C ABI ->
 * `EmbeddedPython` (official CPython embedded in-process, no
 * python.exe/subprocess/server) -> `ytdlp.main.request_json`.
 *
 * The native side owns the lanes (playback 1 / catalog 2 / lyrics 1,
 * priority + dedupe inside `EmbeddedPython`), so each call here simply
 * blocks a [Dispatchers.IO] thread on the native future. Coroutine
 * cancellation cannot interrupt that wait; use [cancelCurrent], which
 * drops queued playback/lyrics jobs and async-interrupts running ones
 * while leaving catalog searches alone.
 *
 * Strings cross JNI as UTF-8 byte arrays (JNI's modified UTF-8 would
 * mangle supplementary characters in titles/queries/lyrics).
 * Nothing logs URLs, header values, tokens or queries.
 */
class WindowsYtDlpBackend private constructor(
    transport: WindowsPythonTransport
) : JsonYtDlpBackend(transport) {

    companion object {
        /**
         * @param nativeLibrary `lomatunes_backend.dll` (JNI + C ABI bridge,
         *   see backend/native-windows). Must sit next to python312.dll.
         * @param pythonHome bundled CPython tree (contains python312.zip,
         *   Lib/site-packages with yt-dlp/ytmusicapi/...).
         * @param moduleSearchPaths extra sys.path entries; the first must
         *   contain the shared `ytdlp` package (backend/python).
         * @param dataDir app data dir (`%LOCALAPPDATA%\LomaTunes`); cache
         *   and offline dirs are created under it when the caller does
         *   not pass explicit download dirs.
         */
        fun create(
            nativeLibrary: File,
            pythonHome: File,
            moduleSearchPaths: List<File>,
            dataDir: File
        ): WindowsYtDlpBackend {
            EmbeddedPythonJni.load(nativeLibrary)
            val error = EmbeddedPythonJni.nativeInit(
                pythonHome.absolutePath.toByteArray(Charsets.UTF_8),
                moduleSearchPaths.joinToString("\n") { it.absolutePath }
                    .toByteArray(Charsets.UTF_8)
            ).toString(Charsets.UTF_8)
            check(error.isEmpty()) { "Embedded CPython init failed: $error" }
            return WindowsYtDlpBackend(WindowsPythonTransport(dataDir))
        }
    }

    private class WindowsPythonTransport(
        private val dataDir: File
    ) : PythonTransport {

        override suspend fun requestJson(action: String, payloadJson: String): String {
            val payload = enrichPayload(action, payloadJson)
            return withContext(Dispatchers.IO) {
                EmbeddedPythonJni.nativeRequest(
                    action.toByteArray(Charsets.UTF_8),
                    payload.toByteArray(Charsets.UTF_8)
                ).toString(Charsets.UTF_8)
            }
        }

        override suspend fun romanizeJson(payloadJson: String): String =
            withContext(Dispatchers.IO) {
                EmbeddedPythonJni.nativeRomanize(
                    payloadJson.toByteArray(Charsets.UTF_8)
                ).toString(Charsets.UTF_8)
            }

        override suspend fun cancelCurrent() {
            EmbeddedPythonJni.nativeCancelCurrent()
        }

        override fun close() {
            // Process-exit only on the native side: CPython is initialized
            // once per process and never finalized on UI reload.
            EmbeddedPythonJni.nativeShutdown()
        }

        /** Same platform-dir injection as Android, under the data dir. */
        private fun enrichPayload(action: String, payloadJson: String): String {
            val dirName = when (action) {
                "audio_file" -> "audio_cache"
                "video_file" -> "video_cache"
                "offline_download" -> "offline"
                else -> return payloadJson
            }
            val root = try {
                Json.parseToJsonElement(payloadJson).jsonObject
            } catch (_: Exception) {
                JsonObject(emptyMap())
            }
            if (root["downloadDir"] != null) return payloadJson
            val dir = File(dataDir, dirName).apply { mkdirs() }
            val mutable = root.toMutableMap()
            mutable["downloadDir"] = JsonPrimitive(dir.absolutePath)
            return JsonObject(mutable).toString()
        }
    }
}

/**
 * JNI surface implemented in backend/native-windows/src/jni_bridge.cpp.
 * All payloads are UTF-8 JSON bytes; results are the exact
 * `request_json` / `romanize_json` output (plus native `_timing`).
 */
internal object EmbeddedPythonJni {
    @Volatile private var loaded = false

    fun load(library: File) {
        synchronized(this) {
            if (!loaded) {
                System.load(library.absolutePath)
                loaded = true
            }
        }
    }

    /** Returns "" on success, otherwise "stage: message" (no secrets). */
    external fun nativeInit(pythonHomeUtf8: ByteArray, modulePathsUtf8: ByteArray): ByteArray
    external fun nativeRequest(actionUtf8: ByteArray, payloadUtf8: ByteArray): ByteArray
    external fun nativeRomanize(payloadUtf8: ByteArray): ByteArray
    external fun nativeCancelCurrent()
    external fun nativeShutdown()
}
