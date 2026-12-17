package com.lomatunes.backend

import android.content.Context
import android.os.Build
import android.util.Log
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import com.lomatunes.models.SearchType
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/**
 * Android backend: Chaquopy embedded Python, no React Native.
 *
 * Lane layout mirrors the proven RN `YtDlpModule`:
 * - playback: 1 worker; a new playback request supersedes (cancels) the
 *   previous one, exactly like the old single-executor behaviour;
 * - catalog: 2 workers, queued, never cancelled by playback;
 * - lyrics: 1 worker for romanization.
 * `status` and `cache_cleanup` queue on the playback lane without
 * cancelling in-flight work.
 *
 * Platform directories/ffmpeg are injected here so the shared contract
 * stays path-free: audio_cache, video_cache, offline under filesDir,
 * ffmpeg extracted from assets per ABI (same layout as the RN app).
 * Logs carry action/code/ext/protocol only — never URL, headers, query.
 */
class ChaquopyYtDlpBackend(
    context: Context
) : JsonYtDlpBackend(ChaquopyTransport(context.applicationContext)) {

    private class ChaquopyTransport(
        private val context: Context
    ) : PythonTransport {

        private val playbackExecutor: ExecutorService =
            Executors.newSingleThreadExecutor { runnable ->
                Thread(runnable, "loma-python-playback")
            }
        private val catalogExecutor: ExecutorService =
            Executors.newFixedThreadPool(2) { runnable ->
                Thread(runnable, "loma-python-catalog")
            }
        private val lyricsExecutor: ExecutorService =
            Executors.newSingleThreadExecutor { runnable ->
                Thread(runnable, "loma-python-lyrics")
            }

        private val requestLock = Any()
        @Volatile private var currentPlayback: Future<*>? = null
        /** Completes the superseded caller with CANCELLED (old RN promise
         *  resolved the same way instead of hanging). */
        @Volatile private var currentPlaybackComplete: ((String) -> Unit)? = null

        override suspend fun requestJson(action: String, payloadJson: String): String {
            val payload = enrichPayload(action, payloadJson)
                ?: return errorJson(
                    "FFMPEG_UNAVAILABLE",
                    "Binário ffmpeg não encontrado no APK.",
                    stage = "NATIVE_MODULE",
                    exceptionClass = "FfmpegMissingError"
                )
            val searchType = if (action == "search") {
                if (payload.contains("\"type\":\"video\"") ||
                    payload.contains("\"type\": \"video\"")
                ) SearchType.VIDEO else SearchType.MUSIC
            } else null
            val lane = laneForAction(action, searchType)
            // Playback actions supersede; status/cache_cleanup only queue.
            val supersede = lane == BackendLane.PLAYBACK &&
                action != "status" && action != "cache_cleanup"
            return runOnLane(lane, supersede) {
                callPython("request_json", action, payload)
            }
        }

        override suspend fun romanizeJson(payloadJson: String): String =
            runOnLane(BackendLane.LYRICS, supersede = false) {
                callPython("romanize_json", null, payloadJson)
            }

        override suspend fun cancelCurrent() {
            synchronized(requestLock) { cancelPlaybackLocked() }
        }

        override fun close() {
            synchronized(requestLock) { cancelPlaybackLocked() }
            playbackExecutor.shutdownNow()
            catalogExecutor.shutdownNow()
            lyricsExecutor.shutdownNow()
        }

        /**
         * Inject platform paths the shared contract leaves null.
         * Returns null only when video_file needs ffmpeg and it is absent.
         */
        private fun enrichPayload(action: String, payloadJson: String): String? {
            val needsDir = action in setOf("audio_file", "video_file", "offline_download")
            if (!needsDir) return payloadJson
            val root = try {
                Json.parseToJsonElement(payloadJson).jsonObject
            } catch (_: Exception) {
                JsonObject(emptyMap())
            }
            val mutable = root.toMutableMap()
            if (mutable["downloadDir"] == null) {
                val dirName = when (action) {
                    "audio_file" -> "audio_cache"
                    "video_file" -> "video_cache"
                    else -> "offline" // user data, never cache-cleaned
                }
                val dir = File(context.filesDir, dirName).apply { mkdirs() }
                mutable["downloadDir"] = JsonPrimitive(dir.absolutePath)
            }
            if (action == "video_file" && mutable["ffmpegDir"] == null) {
                val ffmpegDir = ensureFfmpegBinary() ?: return null
                mutable["ffmpegDir"] = JsonPrimitive(ffmpegDir)
            }
            return JsonObject(mutable).toString()
        }

        /** Extract the per-ABI ffmpeg asset once, like the RN module. */
        private fun ensureFfmpegBinary(): String? {
            val abi = Build.SUPPORTED_ABIS.firstOrNull() ?: return null
            if (abi !in setOf("arm64-v8a", "armeabi-v7a")) return null
            val target = File(context.filesDir, "ffmpeg/ffmpeg")
            return try {
                if (!target.exists()) {
                    target.parentFile?.mkdirs()
                    context.assets.open("ffmpeg/$abi/ffmpeg").use { input ->
                        target.outputStream().use { output -> input.copyTo(output) }
                    }
                    Log.i(TAG, "stage=FFMPEG abi=$abi copied=true")
                }
                target.setExecutable(true, true)
                if (target.exists() && target.canExecute()) {
                    target.parentFile?.absolutePath
                } else null
            } catch (error: Exception) {
                Log.e(
                    TAG,
                    "stage=FFMPEG abi=$abi copied=false " +
                        "error=${error::class.java.simpleName}"
                )
                null
            }
        }

        private fun callPython(
            function: String,
            action: String?,
            payloadJson: String
        ): String {
            ensurePythonStarted()
            val module = Python.getInstance().getModule("ytdlp.main")
            val result = if (action == null) {
                module.callAttr(function, payloadJson).toString()
            } else {
                module.callAttr(function, action, payloadJson).toString()
            }
            logResult(action ?: function, result)
            return result
        }

        private fun ensurePythonStarted() {
            synchronized(Python::class.java) {
                if (!Python.isStarted()) Python.start(AndroidPlatform(context))
            }
        }

        private suspend fun runOnLane(
            lane: BackendLane,
            supersede: Boolean,
            work: () -> String
        ): String = suspendCancellableCoroutine { continuation ->
            val done = AtomicBoolean(false)
            fun complete(result: String) {
                if (done.compareAndSet(false, true) && continuation.isActive) {
                    continuation.resume(result)
                }
            }
            val executor = when (lane) {
                BackendLane.PLAYBACK -> playbackExecutor
                BackendLane.CATALOG -> catalogExecutor
                BackendLane.LYRICS -> lyricsExecutor
            }
            val task = Runnable {
                try {
                    complete(work())
                } catch (error: InterruptedException) {
                    Thread.currentThread().interrupt()
                    complete(errorJson("CANCELLED", "Operação cancelada."))
                } catch (error: Exception) {
                    Log.e(
                        TAG,
                        "stage=CHAQUOPY success=false code=PYTHON_ERROR " +
                            "exception=${error::class.java.simpleName}"
                    )
                    complete(
                        errorJson(
                            "PYTHON_ERROR",
                            safeMessage(error.message ?: "Erro ao executar Python."),
                            stage = "CHAQUOPY",
                            exceptionClass = error::class.java.simpleName
                        )
                    )
                }
            }
            val future: Future<*> = if (supersede) {
                synchronized(requestLock) {
                    cancelPlaybackLocked()
                    val submitted = executor.submit(task)
                    currentPlayback = submitted
                    currentPlaybackComplete = ::complete
                    submitted
                }
            } else {
                executor.submit(task)
            }
            continuation.invokeOnCancellation {
                // Best effort: interrupt may not stop a yt-dlp network call;
                // the result is discarded via `done`/generation checks.
                future.cancel(true)
                done.set(true)
            }
        }

        /** Caller must hold [requestLock]. Catalog/lyrics untouched. */
        private fun cancelPlaybackLocked() {
            currentPlayback?.cancel(true)
            currentPlayback = null
            val complete = currentPlaybackComplete
            currentPlaybackComplete = null
            complete?.invoke(errorJson("CANCELLED", "Operação cancelada."))
        }

        /** action/success/code/ext/protocol only — never URL or headers. */
        private fun logResult(action: String, raw: String) {
            try {
                val root = Json.parseToJsonElement(raw).jsonObject
                fun field(key: String) =
                    (root[key] as? JsonPrimitive)?.content ?: ""
                Log.i(
                    TAG,
                    "action=$action success=${field("success")} " +
                        "code=${field("code")} ext=${field("ext")} " +
                        "protocol=${field("protocol")}"
                )
            } catch (_: Exception) {
                Log.w(TAG, "action=$action success=false code=PYTHON_ERROR result=UNPARSEABLE")
            }
        }

        private fun safeMessage(message: String): String {
            val urlRegex = Regex("""https?://[^\s"'<>]+""", RegexOption.IGNORE_CASE)
            return urlRegex.replace(message) { match ->
                try {
                    val uri = java.net.URI(match.value)
                    "${uri.scheme}://${uri.host}${uri.rawPath ?: "/"}"
                } catch (_: Exception) {
                    "URL_REDACTED"
                }
            }.take(4000)
        }

        private fun errorJson(
            code: String,
            message: String,
            stage: String = "NATIVE_MODULE",
            exceptionClass: String = "NativeModuleError"
        ): String = buildJsonObject {
            val safe = safeMessage(message)
            put("success", false)
            put("code", code)
            put("stage", stage)
            put("source", if (stage == "CHAQUOPY") "CHAQUOPY" else "NATIVE_MODULE")
            put("exceptionClass", exceptionClass)
            put("exceptionMessage", safe)
            put("originalError", safe)
            put("error", safe)
            put("message", safe)
        }.toString()

        private companion object {
            const val TAG = "LomaTunesStream"
        }
    }
}
