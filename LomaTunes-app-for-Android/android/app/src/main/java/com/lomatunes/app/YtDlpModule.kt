package com.lomatunes.app

import android.content.Intent
import android.util.Log
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Single native boundary for local yt-dlp operations.
 * Python calls always run on a dedicated worker so extraction never blocks JS/UI.
 */
class YtDlpModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    private data class RequestState(val promise: Promise, val completed: AtomicBoolean = AtomicBoolean(false))

    private val executor: ExecutorService = Executors.newSingleThreadExecutor()
    private val catalogExecutor: ExecutorService = Executors.newFixedThreadPool(2)
    private val lyricsExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    // The user's offline download never queues behind catalog work
    // (search/home/radio could occupy both catalog threads and the
    // download simply never started, while lyrics saved fine).
    private val offlineExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val requestLock = Any()
    @Volatile private var currentRequest: Future<*>? = null
    @Volatile private var currentState: RequestState? = null

    override fun getName(): String = "YtDlpModule"

    override fun invalidate() {
        synchronized(requestLock) { cancelCurrentRequestInternal("Módulo nativo encerrado.") }
        executor.shutdownNow()
        catalogExecutor.shutdownNow()
        lyricsExecutor.shutdownNow()
        offlineExecutor.shutdownNow()
        super.invalidate()
    }

    @ReactMethod
    fun isInitialized(promise: Promise) {
        // "status" also returns version, python_version and dependencies
        // (yt_dlp installed/version) with 100% diagnostics-safe data.
        request("status", emptyMap(), promise)
    }

    @ReactMethod
    fun search(query: String, maxResults: Int, promise: Promise) {
        searchTyped(query, maxResults, "music", promise)
    }

    /**
     * Search with the media TYPE: "music" (YouTube Music, audio default) or
     * "video" (regular YouTube). Kept separate from `search` to stay
     * compatible with old JS bundles.
     */
    @ReactMethod
    fun searchTyped(query: String, maxResults: Int, type: String, promise: Promise) {
        searchScoped(query, maxResults, type, false, promise)
    }

    /**
     * Search with type + personalized scope. personalized is only
     * the user-facing Músicas search: Python may authenticate that
     * YouTube Music request with the active profile's web session.
     * Clips/internal searches pass false and stay as before. Kept
     * separate from `searchTyped` for old JS bundles.
     */
    @ReactMethod
    fun searchScoped(query: String, maxResults: Int, type: String, personalized: Boolean, promise: Promise) {
        request(
            "search",
            mapOf(
                "query" to query, "maxResults" to maxResults, "type" to type,
                "personalized" to (personalized && type != "video")
            ),
            promise
        )
    }

    @ReactMethod
    fun youtubeAuthSetProfile(profileId: String, promise: Promise) =
        request("youtube_auth_set_profile", mapOf("profileId" to profileId), promise)

    @ReactMethod
    fun youtubeAuthStatus(promise: Promise) = request("youtube_auth_status", emptyMap(), promise)

    // Clip route per profile (Davi 2026-12-29): logged in -> the
    // person's own account, never an anonymous token; logged out ->
    // its own isolated anonymous token. The token value crosses
    // only into Python storage and is never logged here.
    @ReactMethod
    fun clipRouteStatus(promise: Promise) = request("clip_route_status", emptyMap(), promise)

    @ReactMethod
    fun poTokenMintAllowed(promise: Promise) = request("po_token_mint_allowed", emptyMap(), promise)

    @ReactMethod
    fun poTokenStore(profileId: String, videoId: String, token: String, visitor: String, promise: Promise) =
        request(
            "po_token_store",
            mapOf(
                "profileId" to profileId, "videoId" to videoId,
                "token" to token, "visitor" to visitor
            ),
            promise
        )

    @ReactMethod
    fun poTokenForgetProfile(profileId: String, promise: Promise) =
        request("po_token_forget_profile", mapOf("profileId" to profileId), promise)

    @ReactMethod
    fun youtubeAuthStart(promise: Promise) = request("youtube_auth_start", emptyMap(), promise)

    @ReactMethod
    fun youtubeAuthPoll(promise: Promise) = request("youtube_auth_poll", emptyMap(), promise)

    @ReactMethod
    fun youtubeAuthLogout(promise: Promise) = request("youtube_auth_logout", emptyMap(), promise)

    @ReactMethod
    fun youtubeOAuthLogout(promise: Promise) =
        request("youtube_oauth_logout", emptyMap(), promise)

    @ReactMethod
    fun youtubeAuthClearAll(promise: Promise) =
        request("youtube_auth_clear_all", emptyMap(), promise)

    @ReactMethod
    fun youtubeWebSessionStatus(validate: Boolean, promise: Promise) =
        request("youtube_web_session_status", mapOf("validate" to validate), promise)

    @ReactMethod
    fun youtubeWebSessionDisconnect(promise: Promise) =
        request("youtube_web_session_disconnect", emptyMap(), promise)

    @ReactMethod
    fun youtubeRadio(
        videoId: String, limit: Int, reset: Boolean,
        queueContextJson: String, promise: Promise
    ) = request(
        "youtube_radio",
        mapOf(
            "videoId" to videoId, "limit" to limit, "reset" to reset,
            "queueContext" to try { JSONObject(queueContextJson) } catch (_: Exception) { JSONObject() }
        ),
        promise
    )

    /**
     * Opens the dedicated WebView login screen. JS receives only
     * sanitized status/identity/error; cookie values stay native.
     */
    @ReactMethod
    fun youtubeWebSessionConnect(profileId: String, consentVersion: Int, promise: Promise) {
        // Any recorded consent version opens; JS owns the current
        // notice version (v2 added music search). Reject only none.
        if (consentVersion < 1) {
            promise.resolve(errorMap(
                "WEB_SESSION_CONSENT_REQUIRED",
                "Confirme a transparência antes de abrir o login."
            ))
            return
        }
        if (WebSessionActivity.pendingPromise != null) {
            promise.resolve(errorMap(
                "WEB_SESSION_BUSY",
                "Já existe uma tela de login web aberta."
            ))
            return
        }
        val activity = context.currentActivity
        if (activity == null) {
            promise.resolve(errorMap(
                "WEB_SESSION_UNAVAILABLE",
                "Não foi possível abrir o login web agora."
            ))
            return
        }
        WebSessionActivity.pendingPromise = promise
        val intent = Intent(activity, WebSessionActivity::class.java)
            .putExtra(WebSessionActivity.EXTRA_PROFILE_ID, profileId)
        activity.startActivity(intent)
    }

    @ReactMethod
    fun youtubeHistoryProgress(payloadJson: String, promise: Promise) {
        val json = try { JSONObject(payloadJson) } catch (_: Exception) { JSONObject() }
        request("youtube_history_progress", mapOf(
            "enabled" to json.optBoolean("enabled", false),
            "videoId" to json.optString("videoId"),
            "position" to json.optDouble("position", 0.0),
            "duration" to json.optDouble("duration", 0.0),
            "state" to json.optString("state", "playing")
        ), promise)
    }

    @ReactMethod
    fun youtubeHome(limit: Int, promise: Promise) =
        request("youtube_home", mapOf("limit" to limit), promise)

    @ReactMethod
    fun youtubeHistory(limit: Int, promise: Promise) =
        request("youtube_history", mapOf("limit" to limit), promise)

    @ReactMethod
    fun youtubePlaylists(limit: Int, promise: Promise) =
        request("youtube_playlists", mapOf("limit" to limit), promise)

    @ReactMethod
    fun youtubeArtist(name: String, browseId: String, promise: Promise) =
        request("youtube_artist", mapOf("name" to name, "browseId" to browseId), promise)

    @ReactMethod
    fun youtubeArtistSubscribe(browseId: String, subscribe: Boolean, promise: Promise) =
        request("youtube_artist_subscribe", mapOf("browseId" to browseId, "subscribe" to subscribe), promise)

    @ReactMethod
    fun youtubePlaylist(id: String, promise: Promise) =
        request("youtube_playlist", mapOf("id" to id), promise)

    @ReactMethod
    fun importPlaylist(provider: String, id: String, promise: Promise) =
        request("import_playlist", mapOf("provider" to provider, "id" to id), promise)

    @ReactMethod
    fun extractInfo(url: String, promise: Promise) = request("info", mapOf("url" to url), promise)

    @ReactMethod
    fun getAudioFormats(url: String, promise: Promise) = request("audio_formats", mapOf("url" to url), promise)

    @ReactMethod
    fun getVideoFormats(url: String, promise: Promise) = request("video_formats", mapOf("url" to url), promise)

    @ReactMethod
    fun getStreamUrl(url: String, formatId: String, type: String, promise: Promise) = request(
        "stream_url", mapOf("url" to url, "formatId" to formatId, "type" to type), promise
    )

    @ReactMethod
    fun getAudioStream(url: String, quality: String, promise: Promise) = request(
        "audio_stream", mapOf("url" to url, "quality" to quality), promise
    )

    @ReactMethod
    fun getAudioStreamWithOptions(url: String, quality: String, alternateClient: Boolean, promise: Promise) = request(
        "audio_stream",
        mapOf("url" to url, "quality" to quality, "alternateClient" to alternateClient),
        promise
    )

    @ReactMethod
    fun getVideoStream(url: String, quality: String, promise: Promise) = request(
        "video_stream", mapOf("url" to url, "quality" to quality), promise
    )

    // purpose="prefetch" is anonymous-only in Python (no account
    // reserve, no second anonymous pass); anything else is playback.
    @ReactMethod
    fun getAudioStreamWithPurpose(
        url: String, quality: String, alternateClient: Boolean,
        purpose: String, promise: Promise
    ) = request(
        "audio_stream",
        mapOf(
            "url" to url, "quality" to quality,
            "alternateClient" to alternateClient,
            "purpose" to if (purpose == "prefetch") "prefetch" else "playback"
        ),
        promise
    )

    @ReactMethod
    fun getVideoStreamWithPurpose(
        url: String, quality: String, alternateClient: Boolean,
        purpose: String, promise: Promise
    ) = request(
        "video_stream",
        mapOf(
            "url" to url, "quality" to quality,
            "alternateClient" to alternateClient,
            "purpose" to if (purpose == "prefetch") "prefetch" else "playback"
        ),
        promise
    )

    // Text work never cancels or occupies the yt-dlp extraction queue.
    @ReactMethod
    fun romanizeLyrics(payloadJson: String, promise: Promise) {
        lyricsExecutor.submit {
            try {
                synchronized(Python::class.java) {
                    if (!Python.isStarted()) Python.start(AndroidPlatform(context))
                }
                val result = Python.getInstance().getModule("ytdlp.main")
                    .callAttr("romanize_json", payloadJson).toString()
                promise.resolve(jsonToWritable(JSONTokener(result).nextValue()))
            } catch (error: Exception) {
                promise.resolve(errorMap("ROMANIZATION_ERROR", error.javaClass.simpleName))
            }
        }
    }

    @ReactMethod
    fun getAudioFile(url: String, quality: String, promise: Promise) {
        val downloadDir = File(context.filesDir, "audio_cache")
        if (!downloadDir.exists()) downloadDir.mkdirs()
        request(
            "audio_file",
            mapOf(
                "url" to url,
                "quality" to quality,
                "downloadDir" to downloadDir.absolutePath
            ),
            promise
        )
    }

    // Offline library download: audio file + cover into filesDir/offline
    // (user data, not cache: cache maintenance and update cache-clear
    // must never delete it). Runs on its dedicated executor so a long
    // download never blocks playback extraction or catalog work.
    @ReactMethod
    fun downloadOffline(url: String, artworkUrl: String, downloadId: String, promise: Promise) {
        val downloadDir = File(context.filesDir, "offline")
        if (!downloadDir.exists()) downloadDir.mkdirs()
        request(
            "offline_download",
            mapOf(
                "url" to url,
                "artworkUrl" to artworkUrl,
                "downloadId" to downloadId,
                "downloadDir" to downloadDir.absolutePath
            ),
            promise
        )
    }

    // Progress/cancel of the running offline download run on the
    // catalog pool beside the dedicated download thread and only
    // touch the Python job registry.
    @ReactMethod
    fun offlineDownloadStatus(downloadId: String, promise: Promise) {
        request("offline_download_status", mapOf("downloadId" to downloadId), promise)
    }

    @ReactMethod
    fun cancelOfflineDownload(downloadId: String, promise: Promise) {
        request("offline_download_cancel", mapOf("downloadId" to downloadId), promise)
    }

    @ReactMethod
    fun downloadOfflineArtwork(filePath: String, artworkUrl: String, promise: Promise) {
        request(
            "offline_artwork",
            mapOf("filePath" to filePath, "artworkUrl" to artworkUrl),
            promise
        )
    }

    @ReactMethod
    fun listOfflineFiles(promise: Promise) {
        val downloadDir = File(context.filesDir, "offline")
        request(
            "offline_list_files",
            mapOf("downloadDir" to downloadDir.absolutePath),
            promise
        )
    }

    @ReactMethod
    fun getVideoFile(url: String, quality: String, promise: Promise) {
        // Muxed InnerTube source downloads directly; no merge step.
        val downloadDir = File(context.filesDir, "video_cache")
        if (!downloadDir.exists()) downloadDir.mkdirs()
        request(
            "video_file",
            mapOf(
                "url" to url,
                "quality" to quality,
                "downloadDir" to downloadDir.absolutePath
            ),
            promise
        )
    }

    @ReactMethod
    fun getStreamInfo(url: String, promise: Promise) = request("stream_info", mapOf("url" to url), promise)

    @ReactMethod
    fun logStreamEvent(
        stage: String,
        status: Int,
        domain: String,
        format: String,
        protocol: String,
        fromCache: Boolean,
        retryAttempt: Int,
        range: String
    ) {
        val safeDomain = domain.replace(Regex("[^A-Za-z0-9._:-]"), "")
        val safeFormat = format.replace(Regex("[^A-Za-z0-9._-]"), "")
        val safeProtocol = protocol.replace(Regex("[^A-Za-z0-9._-]"), "")
        val safeRange = range.replace(Regex("[^A-Za-z0-9_-]"), "")
        Log.i(
            "LomaTunesStream",
            "stage=$stage status=$status domain=$safeDomain format=$safeFormat protocol=$safeProtocol fromCache=$fromCache retry=$retryAttempt range=$safeRange"
        )
    }

    @ReactMethod
    fun cancelCurrentRequest(promise: Promise) {
        val cancelled = synchronized(requestLock) {
            cancelCurrentRequestInternal("Operação cancelada.")
        }
        promise.resolve(Arguments.createMap().apply { putBoolean("cancelled", cancelled) })
    }

    /**
     * Remove media cache files (audio_cache/video_cache) without cancelling
     * the in-progress download/preparation. The task enters the SAME queue of the
     * single executor, so it runs AFTER the current operation — it never interrupts it.
     * payloadJson: { "files": ["/data/.../files/audio_cache/<id>.m4a", ...] }
     */
    @ReactMethod
    fun cleanupCache(payloadJson: String, promise: Promise) {
        runQueuedPython(promise) { py ->
            val result = py.getModule("ytdlp.main")
                .callAttr("request_json", "cache_cleanup", payloadJson).toString()
            jsonToWritable(JSONTokener(result).nextValue())
        }
    }

    /**
     * Delete offline-library files of a removed local profile.
     * payloadJson: { "files": ["/data/.../files/offline/<id>.m4a", ...] }
     * The Python side only accepts files inside the offline directory.
     */
    @ReactMethod
    fun deleteOfflineFiles(payloadJson: String, promise: Promise) {
        runQueuedPython(promise, catalogExecutor) { py ->
            val result = py.getModule("ytdlp.main")
                .callAttr("request_json", "offline_delete_files", payloadJson).toString()
            jsonToWritable(JSONTokener(result).nextValue())
        }
    }

    @ReactMethod
    fun addListener(eventName: String) = Unit

    @ReactMethod
    fun removeListeners(count: Int) = Unit

    private fun request(action: String, values: Map<String, Any?>, promise: Promise) {
        val payload = JSONObject()
        values.forEach { (key, value) -> payload.put(key, value ?: JSONObject.NULL) }
        val work: (Python) -> Any? = { py ->
            val result = py.getModule("ytdlp.main")
                .callAttr("request_json", action, payload.toString()).toString()
            logPythonResult(action, result)
            jsonToWritable(JSONTokener(result).nextValue())
        }
        when {
            action == "offline_download" -> runQueuedPython(promise, offlineExecutor, work)
            action.startsWith("offline_") || action == "import_playlist" || (action == "search" && values["type"] == "music") ||
                action.startsWith("youtube_") -> runQueuedPython(promise, catalogExecutor, work)
            action == "status" -> runQueuedPython(promise, work = work)
            else -> runPython(promise, work)
        }
    }

    /**
     * Run a Python operation on the SINGLE executor queue, without cancelling the
     * in-progress request. Used by maintenance tasks (cache
     * cleanup) that must never interrupt an active download/extraction.
     */
    private fun runQueuedPython(promise: Promise, worker: ExecutorService = executor, work: (Python) -> Any?) {
        val state = RequestState(promise)
        worker.submit {
            try {
                synchronized(Python::class.java) {
                    if (!Python.isStarted()) Python.start(AndroidPlatform(context))
                }
                complete(state, work(Python.getInstance()))
            } catch (error: InterruptedException) {
                Thread.currentThread().interrupt()
                complete(state, errorMap("CANCELLED", "Operação cancelada.", "NATIVE_MODULE", error::class.java.simpleName))
            } catch (error: Exception) {
                val message = safeErrorMessage(error.message ?: "Erro ao executar Python.")
                Log.e("LomaTunesStream", "stage=CHAQUOPY success=false code=PYTHON_ERROR exception=${error::class.java.simpleName}")
                complete(state, errorMap("PYTHON_ERROR", message, "CHAQUOPY", error::class.java.simpleName))
            }
        }
    }

    private fun runPython(promise: Promise, work: (Python) -> Any?) {
        synchronized(requestLock) {
            cancelCurrentRequestInternal("Operação substituída por uma nova requisição.")
            val state = RequestState(promise)
            currentState = state
            currentRequest = executor.submit {
                try {
                    synchronized(Python::class.java) {
                        if (!Python.isStarted()) Python.start(AndroidPlatform(context))
                    }
                    complete(state, work(Python.getInstance()))
                } catch (error: InterruptedException) {
                    Thread.currentThread().interrupt()
                    complete(state, errorMap("CANCELLED", "Operação cancelada.", "NATIVE_MODULE", error::class.java.simpleName))
                } catch (error: Exception) {
                    val message = safeErrorMessage(error.message ?: "Erro ao executar Python.")
                    Log.e("LomaTunesStream", "stage=CHAQUOPY success=false code=PYTHON_ERROR exception=${error::class.java.simpleName}")
                    complete(state, errorMap("PYTHON_ERROR", message, "CHAQUOPY", error::class.java.simpleName))
                } finally {
                    synchronized(requestLock) {
                        if (currentState === state) {
                            currentState = null
                            currentRequest = null
                        }
                    }
                }
            }
        }
    }

    private fun logPythonResult(action: String, raw: String) {
        try {
            val result = JSONObject(raw)
            val stage = result.optString("stage", if (action == "search") "SEARCH" else "INNERTUBE_EXTRACTION")
            val success = result.optBoolean("success", false)
            val code = result.optString("code", "")
            val format = result.optString("ext", result.optString("format", ""))
            val protocol = result.optString("protocol", "")
            val url = result.optString("url", "")
            val domain = Regex("^https?://([^/?#]+)", RegexOption.IGNORE_CASE)
                .find(url)?.groupValues?.getOrNull(1).orEmpty()
            Log.i(
                "LomaTunesStream",
                "stage=$stage success=$success code=$code format=$format protocol=$protocol domain=$domain"
            )
        } catch (_: Exception) {
            Log.w("LomaTunesStream", "stage=CHAQUOPY success=false code=PYTHON_ERROR result=UNPARSEABLE")
        }
    }

    private fun safeErrorMessage(message: String): String {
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

    private fun complete(state: RequestState, result: Any?) {
        if (state.completed.compareAndSet(false, true)) state.promise.resolve(result)
    }

    private fun cancelCurrentRequestInternal(message: String): Boolean {
        val state = currentState ?: return false
        val future = currentRequest
        val cancelled = future?.cancel(true) == true || !state.completed.get()
        complete(state, errorMap("CANCELLED", message))
        currentState = null
        currentRequest = null
        return cancelled
    }

    private fun errorMap(
        code: String,
        message: String,
        stage: String = "NATIVE_MODULE",
        exceptionClass: String = "NativeModuleError"
    ): WritableMap = Arguments.createMap().apply {
        val safeMessage = safeErrorMessage(message)
        putBoolean("success", false)
        putString("code", code)
        putString("stage", stage)
        putString("source", if (stage == "CHAQUOPY" || stage == "PYTHON") "CHAQUOPY" else "NATIVE_MODULE")
        putString("exceptionClass", exceptionClass)
        putString("exceptionMessage", safeMessage)
        putString("originalError", safeMessage)
        putString("error", safeMessage)
        putString("message", safeMessage)
    }

    private fun jsonToWritable(value: Any?): Any? = when (value) {
        is JSONObject -> jsonObjectToWritable(value)
        is JSONArray -> jsonArrayToWritable(value)
        JSONObject.NULL -> null
        else -> value
    }

    private fun jsonObjectToWritable(value: JSONObject): WritableMap = Arguments.createMap().apply {
        val keys = value.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            putValue(key, jsonToWritable(value.opt(key)))
        }
    }

    private fun jsonArrayToWritable(value: JSONArray): WritableArray = Arguments.createArray().apply {
        for (index in 0 until value.length()) pushValue(jsonToWritable(value.opt(index)))
    }

    private fun WritableMap.putValue(key: String, value: Any?) {
        when (value) {
            null -> putNull(key)
            is Boolean -> putBoolean(key, value)
            is Int -> putInt(key, value)
            is Long -> putDouble(key, value.toDouble())
            is Double -> putDouble(key, value)
            is Float -> putDouble(key, value.toDouble())
            is WritableMap -> putMap(key, value)
            is WritableArray -> putArray(key, value)
            else -> putString(key, value.toString())
        }
    }

    private fun WritableArray.pushValue(value: Any?) {
        when (value) {
            null -> pushNull()
            is Boolean -> pushBoolean(value)
            is Int -> pushInt(value)
            is Long -> pushDouble(value.toDouble())
            is Double -> pushDouble(value)
            is Float -> pushDouble(value.toDouble())
            is WritableMap -> pushMap(value)
            is WritableArray -> pushArray(value)
            else -> pushString(value.toString())
        }
    }
}
