package com.lomatunes.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.util.Log
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * LomaAudioEngineModule - Android bridge for the shared native
 * audio engine (Testing opt-in only).
 *
 * In Testing builds this is the ONLY audio mechanism: expo-av /
 * ExoPlayer audio is disabled and inaccessible, there is no
 * fallback, and failures surface with structured diagnostics.
 * The FFmpeg payload (nativeLibraryDir/libffmpeg.so launcher +
 * libffmpegreal.so, staged per ABI under src/testing/jniLibs)
 * must be present or loads surface AUDIO_ENGINE_UNAVAILABLE
 * stage=payload.
 *
 * Audio focus: requested on play (music content), loss pauses,
 * transient loss pauses and resumes on gain, duck lowers volume.
 * A mediaPlayback foreground service keeps playback alive in the
 * background while the engine is active.
 */
class LomaAudioEngineModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val MODULE_NAME = "LomaAudioEngine"
        const val EVENT_STATUS = "lomaAudioEngineStatus"
        const val EVENT_TRANSITION = "lomaAudioEngineTransition"
        const val EVENT_MEDIA_ACTION = "lomaMediaAction"
        const val TAG = "LomaAudioEngine"
    }

    private val audioManager =
        reactContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var focusRequest: AudioFocusRequest? = null
    private var resumeOnFocusGain = false
    private var ducked = false
    private var userVolume = 1.0
    private var endedReported = false
    @Volatile private var intendedPlaying = false
    private var lastErrorKey = ""
    private var ticker: ScheduledExecutorService? = null
    @Volatile private var active = false
    // Last transition eventSeq emitted to JS; native seq is
    // monotonic for the process, so dedupe survives loads.
    @Volatile private var lastTransitionSeq = 0L
    // Foreground-service metadata for the prepared next track,
    // applied when a transition completes.
    @Volatile private var nextTitle = ""
    @Volatile private var nextArtist = ""
    private val mediaActionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val action = intent?.getStringExtra(
                LomaAudioEngineService.EXTRA_ACTION) ?: return
            try {
                reactApplicationContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(EVENT_MEDIA_ACTION, action)
            } catch (_: Exception) {}
        }
    }
    @Volatile private var receiverRegistered = false
    @Volatile private var currentTitle = "LomaTunes"
    @Volatile private var currentArtist = ""
    private fun ensureReceiver() {
        if (receiverRegistered) return
        val filter = IntentFilter(LomaAudioEngineService.ACTION_MEDIA)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            reactApplicationContext.registerReceiver(mediaActionReceiver, filter,
                Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            reactApplicationContext.registerReceiver(mediaActionReceiver, filter)
        }
        receiverRegistered = true
    }
    init { ensureReceiver() }

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                resumeOnFocusGain = false
                if (active) nativePause()
                emitStatus(false)
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                val status = if (active) {
                    try { JSONObject(nativeStatusJson(false)) } catch (_: Exception) { null }
                } else null
                resumeOnFocusGain = active && intendedPlaying &&
                    (status?.optBoolean("isPlaying") == true ||
                        status?.optBoolean("isBuffering") == true)
                if (active) nativePause()
                emitStatus(false)
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                ducked = true
                if (active) nativeSetVolume(userVolume * 0.2)
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                if (ducked) {
                    ducked = false
                    if (active) nativeSetVolume(userVolume)
                }
                if (resumeOnFocusGain && active && intendedPlaying) {
                    resumeOnFocusGain = false
                    nativePlay()
                    emitStatus(false)
                }
            }
        }
    }

    override fun getName(): String = MODULE_NAME

    private fun ffmpegPath(): String =
        File(reactApplicationContext.applicationInfo.nativeLibraryDir, "libffmpeg.so").absolutePath

    private fun ffmpegRealPath(): String =
        File(reactApplicationContext.applicationInfo.nativeLibraryDir, "libffmpegreal.so").absolutePath

    /**
     * FFmpeg's mbedTLS backend has no default trust store on
     * Android, so https decoding needs -ca_file. Concatenate the
     * device's own CA certificates into one PEM bundle in
     * filesDir; the libffmpeg.so launcher inserts it. Returns ""
     * when the system store cannot be read (decode then fails
     * with a structured error instead of silently skipping
     * verification).
     */
    private fun caBundlePath(): String {
        val bundle = File(reactApplicationContext.filesDir, "loma-cacerts.pem")
        val sidecar = File(reactApplicationContext.filesDir, "loma-cacerts.sha256")
        return try {
            val certs = File("/system/etc/security/cacerts")
                .listFiles { file -> file.name.matches(Regex(".*\\.\\d+")) }
                ?.sortedBy { it.name }
                .orEmpty()
            if (certs.isEmpty()) return ""
            val digest = java.security.MessageDigest.getInstance("SHA-256")
            certs.forEach { cert ->
                digest.update(cert.name.toByteArray())
                digest.update(cert.readBytes())
            }
            val fingerprint = digest.digest().joinToString("") { "%02x".format(it) }
            val current = if (sidecar.exists()) sidecar.readText().trim() else ""
            if (!bundle.exists() || bundle.length() == 0L || current != fingerprint) {
                val tmp = File(reactApplicationContext.filesDir, "loma-cacerts.pem.tmp")
                tmp.outputStream().use { out ->
                    certs.forEach { cert -> cert.inputStream().use { it.copyTo(out) } }
                }
                if (tmp.length() == 0L || !tmp.readText().contains("BEGIN CERTIFICATE")) {
                    tmp.delete()
                    return ""
                }
                if (!tmp.renameTo(bundle)) {
                    tmp.copyTo(bundle, overwrite = true)
                    tmp.delete()
                }
                sidecar.writeText(fingerprint)
            }
            bundle.absolutePath
        } catch (_: Exception) {
            ""
        }
    }

    private fun nativeLibPresent(): Boolean = try {
        System.loadLibrary("loma_audio_engine_jni")
        true
    } catch (_: UnsatisfiedLinkError) {
        false
    }

    private fun unavailableJson(stage: String = "payload", generation: Long = 0): String =
        """{"isLoaded":false,"isPlaying":false,"mediaType":"audio","audioEngine":true,"transition":{"mode":"off","coreMode":"off","crossfadeMs":0,"state":"idle","event":"","eventSeq":0,"result":"unavailable","stage":"$stage","message":"","currentTrackId":"","nextTrackId":"","fromTrackId":"","toTrackId":"","generation":$generation,"nextGeneration":0},"error":"Motor de audio indisponivel neste build.","errorCode":"AUDIO_ENGINE_UNAVAILABLE","diagnostic":{"engine":"loma-audio-engine","stage":"$stage","code":"AUDIO_ENGINE_UNAVAILABLE","nativeCode":0,"generation":$generation}}"""

    private fun isAvailable(): Boolean =
        BuildConfig.LOMA_AUDIO_ENGINE_TESTING &&
            File(ffmpegPath()).exists() &&
            File(ffmpegRealPath()).exists() &&
            nativeLibPresent()

    override fun getConstants(): MutableMap<String, Any> = mutableMapOf(
        "testingBuild" to BuildConfig.LOMA_AUDIO_ENGINE_TESTING,
        "available" to isAvailable(),
    )

    private fun requestFocus(): Boolean {
        val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val request = focusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build(),
                )
                .setAcceptsDelayedFocusGain(true)
                .setOnAudioFocusChangeListener(focusListener)
                .build()
                .also { focusRequest = it }
            audioManager.requestAudioFocus(request)
        } else {
            @Suppress("DEPRECATION")
            audioManager.requestAudioFocus(
                focusListener,
                AudioManager.STREAM_MUSIC,
                AudioManager.AUDIOFOCUS_GAIN,
            )
        }
        return result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    }

    private fun abandonFocus() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
            focusRequest = null
        } else {
            @Suppress("DEPRECATION")
            audioManager.abandonAudioFocus(focusListener)
        }
    }

    private fun startService(title: String, artist: String) {
        // A foreground-service refusal must never kill the load,
        // the status ticker or a pause: playback and status are
        // the product, the notification is not (TiVo 2027-01-01:
        // progress frozen, pause dead while audio played).
        try {
            startServiceUnsafe(title, artist)
        } catch (_: Throwable) {
        }
    }

    private fun startServiceUnsafe(title: String, artist: String) {
        ensureReceiver()
        currentTitle = title; currentArtist = artist
        val intent = Intent(reactApplicationContext, LomaAudioEngineService::class.java)
            .putExtra(LomaAudioEngineService.EXTRA_TITLE, title)
            .putExtra(LomaAudioEngineService.EXTRA_ARTIST, artist)
            .putExtra(LomaAudioEngineService.EXTRA_PLAYING, intendedPlaying)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            reactApplicationContext.startForegroundService(intent)
        } else {
            reactApplicationContext.startService(intent)
        }
    }

    private fun stopService() {
        reactApplicationContext.stopService(
            Intent(reactApplicationContext, LomaAudioEngineService::class.java),
        )
    }

    private fun emitStatus(didJustFinish: Boolean) {
        if (!active && !didJustFinish) return
        try {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(EVENT_STATUS, nativeStatusJson(didJustFinish))
        } catch (_: Exception) {
            // JS context gone; playback state stays native-side.
        }
    }

    /**
     * Emit the dedicated transition event when the status
     * carries a new eventSeq. Returns true when one fired.
     * Focus is untouched: a transition never changes who owns
     * audio focus, and completion only refreshes the service
     * metadata to the track now playing.
     */
    private fun maybeEmitTransition(status: JSONObject): Boolean {
        val transition = status.optJSONObject("transition") ?: return false
        val seq = transition.optLong("eventSeq", 0)
        if (seq <= lastTransitionSeq) return false
        lastTransitionSeq = seq
        val event = transition.optString("event")
        Log.i(
            TAG,
            "audio_engine event=transition transitionEvent=$event " +
                "state=${transition.optString("state")} " +
                "mode=${transition.optString("mode")} " +
                "stage=${transition.optString("stage")} eventSeq=$seq",
        )
        if (event == "transitionCompleted") {
            endedReported = false
            intendedPlaying = true
            if (nextTitle.isNotEmpty()) startService(nextTitle, nextArtist)
            nextTitle = ""
            nextArtist = ""
        }
        try {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(EVENT_TRANSITION, transition.toString())
        } catch (_: Exception) {
            // JS context gone; state stays in the status JSON.
        }
        return true
    }

    private fun maybeEmitTransition(statusJson: String): Boolean {
        val emitted = try {
            maybeEmitTransition(JSONObject(statusJson))
        } catch (_: Exception) {
            false
        }
        drainAudit()
        return emitted
    }

    /**
     * Crossfade audit forwarding: native core
     * TransitionDiagnostic lines queue in JNI (bounded,
     * diagnostic only, never eventSeq/state). Drain them to
     * logcat and to JS as audit-only transition events, the
     * same payload shape the Windows facade emits.
     */
    private fun drainAudit() {
        val lines = try {
            JSONArray(nativeDrainAuditLines())
        } catch (_: Throwable) {
            return
        }
        for (i in 0 until lines.length()) {
            val line = lines.optString(i)
            if (line.isEmpty()) continue
            Log.i(TAG, "crossfade_audit $line")
            try {
                reactApplicationContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(
                        EVENT_TRANSITION,
                        JSONObject()
                            .put("event", "transitionDiagnostic")
                            .put("audit", line)
                            .toString(),
                    )
            } catch (_: Exception) {
                // JS context gone; logcat copy already landed.
            }
        }
    }

    private fun startTicker() {
        if (ticker != null) return
        ticker = Executors.newSingleThreadScheduledExecutor().also { exec ->
            exec.scheduleWithFixedDelay({
              try {
                drainAudit()
                if (!active) return@scheduleWithFixedDelay
                val status = try {
                    JSONObject(nativeStatusJson(false))
                } catch (_: Exception) {
                    return@scheduleWithFixedDelay
                }
                val diag = status.optJSONObject("diagnostic")
                val errorKey = if (status.optString("error").isNotEmpty()) {
                    "${diag?.optLong("generation")}:${status.optString("errorCode")}:" +
                        "${diag?.optString("stage")}:${diag?.optLong("nativeCode")}"
                } else ""
                val transitionChanged = maybeEmitTransition(status)
                when {
                    errorKey.isNotEmpty() && errorKey != lastErrorKey -> {
                        // Async failure after start: isPlaying is
                        // already false, so emission must not depend
                        // on it. Once per distinct error.
                        lastErrorKey = errorKey
                        intendedPlaying = false
                        Log.e(TAG, "audio_engine event=async_error stage=${diag?.optString("stage")} code=${status.optString("errorCode")} nativeCode=${diag?.optLong("nativeCode")} generation=${diag?.optLong("generation")}")
                        emitStatus(false)
                    }
                    status.optBoolean("ended") && !endedReported -> {
                        endedReported = true
                        intendedPlaying = false
                        emitStatus(true)
                    }
                    // Transition events surface even while paused
                    // (planned/fallback/cancelled), not only via
                    // the playing ticker below.
                    transitionChanged -> emitStatus(false)
                    status.optBoolean("isPlaying") ||
                        status.optBoolean("isBuffering") -> emitStatus(false)
                }
              } catch (_: Throwable) {
                // One bad tick must not cancel every future sample.
              }
            }, 250, 250, TimeUnit.MILLISECONDS)
        }
    }

    private fun stopTicker() {
        ticker?.shutdownNow()
        ticker = null
    }

    @ReactMethod
    fun load(requestJson: String, promise: Promise) {
        val generation = try {
            JSONObject(requestJson).optLong("generation", 0)
        } catch (_: Exception) { 0L }
        if (!BuildConfig.LOMA_AUDIO_ENGINE_TESTING) {
            promise.resolve(unavailableJson("identity", generation))
            return
        }
        if (!isAvailable()) {
            // Only audio mechanism in Testing: surface, never fall back.
            Log.e(TAG, "audio_engine event=error stage=payload code=AUDIO_ENGINE_UNAVAILABLE nativeCode=0 generation=$generation")
            promise.resolve(unavailableJson("payload", generation))
            return
        }
        Thread {
            try {
                val request = JSONObject(requestJson)
                val uri = request.optString("uri")
                val caPath = caBundlePath()
                if (uri.startsWith("https://", ignoreCase = true) && caPath.isEmpty()) {
                    Log.e(TAG, "audio_engine event=error stage=ca-bundle code=AUDIO_ENGINE_CA_BUNDLE_UNAVAILABLE nativeCode=0 generation=$generation")
                    promise.resolve(
                        """{"isLoaded":false,"isPlaying":false,"mediaType":"audio","audioEngine":true,"error":"Certificados HTTPS indisponiveis.","errorCode":"AUDIO_ENGINE_CA_BUNDLE_UNAVAILABLE","diagnostic":{"engine":"loma-audio-engine","stage":"ca-bundle","code":"AUDIO_ENGINE_CA_BUNDLE_UNAVAILABLE","nativeCode":0,"generation":$generation}}""",
                    )
                    return@Thread
                }
                if (!nativeCreate(ffmpegPath(), caPath)) {
                    Log.e(TAG, "audio_engine event=error stage=create code=AUDIO_ENGINE_UNAVAILABLE nativeCode=0 generation=$generation")
                    promise.resolve(unavailableJson("create", generation))
                    return@Thread
                }
                userVolume = request.optDouble("volume", 1.0)
                endedReported = false
                lastErrorKey = ""
                resumeOnFocusGain = false
                ducked = false
                active = true
                val wantPlay = request.optBoolean("shouldPlay", true)
                intendedPlaying = wantPlay
                // Focus BEFORE the engine can make sound; denied or
                // delayed focus loads paused and resumes on gain.
                val focusGranted = if (wantPlay) requestFocus() else false
                if (wantPlay && !focusGranted) resumeOnFocusGain = true
                nextTitle = ""
                nextArtist = ""
                val status = nativeLoad(
                    request.optString("trackId").ifEmpty {
                        request.optString("id")
                    },
                    uri,
                    request.optJSONObject("headers")?.toString() ?: "{}",
                    request.optDouble("positionMs", 0.0),
                    request.optDouble("durationMs", 0.0),
                    userVolume,
                    request.optBoolean("muted", false),
                    wantPlay && focusGranted,
                    generation,
                )
                drainAudit()
                val parsed = JSONObject(status)
                if (parsed.optString("error").isNotEmpty()) {
                    active = false
                    intendedPlaying = false
                    val diag = parsed.optJSONObject("diagnostic")
                    Log.e(TAG, "audio_engine event=load_failed stage=${diag?.optString("stage")} code=${parsed.optString("errorCode")} nativeCode=${diag?.optLong("nativeCode")} generation=$generation")
                } else {
                    startTicker()
                    startService(
                        request.optString("title", "LomaTunes"),
                        request.optString("artist", ""),
                    )
                }
                promise.resolve(status)
            } catch (e: Exception) {
                active = false
                Log.e(TAG, "audio_engine event=error stage=bridge code=AUDIO_ENGINE_LOAD_FAILED nativeCode=0 generation=$generation")
                promise.resolve(
                    """{"isLoaded":false,"isPlaying":false,"mediaType":"audio","audioEngine":true,"error":"Falha no motor de audio.","errorCode":"AUDIO_ENGINE_LOAD_FAILED","diagnostic":{"engine":"loma-audio-engine","stage":"bridge","code":"AUDIO_ENGINE_LOAD_FAILED","nativeCode":0,"generation":$generation}}""",
                )
            }
        }.start()
    }

    @ReactMethod
    fun play(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        intendedPlaying = true
        endedReported = false
        lastErrorKey = ""
        if (!requestFocus()) {
            resumeOnFocusGain = true
            promise.resolve(nativeStatusJson(false))
            return
        }
        val playStatus = if (active) nativePlay() else nativeStatusJson(false)
        if (active) startService(currentTitle, currentArtist)
        promise.resolve(playStatus)
    }

    @ReactMethod
    fun pause(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        intendedPlaying = false
        resumeOnFocusGain = false
        val pauseStatus = if (active) nativePause() else nativeStatusJson(false)
        if (active) startService(currentTitle, currentArtist)
        promise.resolve(pauseStatus)
    }

    @ReactMethod
    fun stop(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        endedReported = false
        intendedPlaying = false
        resumeOnFocusGain = false
        ducked = false
        val status = if (active) nativeStop() else nativeStatusJson(false)
        drainAudit()
        promise.resolve(status)
    }

    @ReactMethod
    fun unload(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        val status = if (active) nativeUnload() else nativeStatusJson(false)
        drainAudit()
        nextTitle = ""
        nextArtist = ""
        active = false
        intendedPlaying = false
        resumeOnFocusGain = false
        ducked = false
        stopTicker()
        stopService()
        abandonFocus()
        promise.resolve(status)
    }

    @ReactMethod
    fun seekTo(positionMs: Double, promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        endedReported = false
        val status = if (active) nativeSeekTo(positionMs) else nativeStatusJson(false)
        drainAudit()
        promise.resolve(status)
    }

    @ReactMethod
    fun setVolume(volume: Double, promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        userVolume = volume
        promise.resolve(if (active) nativeSetVolume(volume) else nativeStatusJson(false))
    }

    @ReactMethod
    fun setMuted(muted: Boolean, promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        promise.resolve(if (active) nativeSetMuted(muted) else nativeStatusJson(false))
    }

    @ReactMethod
    fun getStatus(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        promise.resolve(nativeStatusJson(false))
    }

    /**
     * Transition bridge (same contract as Windows):
     * setTransitionMode(mode, crossfadeMs, transitionId), mode off|crossfade.
     * prepareNext(trackJson), cancelPrepareNext(). All resolve
     * with status JSON carrying the "transition" object;
     * events also stream via lomaAudioEngineTransition.
     * Neither requests/abandons audio focus nor touches the
     * foreground service except metadata on completion.
     */
    @ReactMethod
    fun setTransitionMode(
        mode: String,
        crossfadeMs: Double,
        transitionId: String,
        promise: Promise,
    ) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        // Stored even before the first load/engine creation.
        // transitionId is audit correlation only.
        val status = nativeSetTransitionMode(mode, crossfadeMs, transitionId)
        maybeEmitTransition(status)
        promise.resolve(status)
    }

    @ReactMethod
    fun prepareNext(trackJson: String, promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        val track = try {
            JSONObject(trackJson)
        } catch (_: Exception) {
            JSONObject()
        }
        nextTitle = track.optString("title")
        nextArtist = track.optString("artist")
        val status = nativePrepareNext(
            track.optString("trackId").ifEmpty { track.optString("id") },
            track.optString("uri"),
            track.optJSONObject("headers")?.toString() ?: "{}",
            track.optDouble(
                "durationMs",
                track.optDouble("durationMillis", 0.0),
            ),
            track.optLong("generation", 0),
            track.optString("transitionId"),
            track.optString("auditReason"),
        )
        maybeEmitTransition(status)
        promise.resolve(status)
    }

    @ReactMethod
    fun skipToNext(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        val status = nativeSkipToNext()
        maybeEmitTransition(status)
        promise.resolve(status)
    }

    @ReactMethod
    fun cancelPrepareNext(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        nextTitle = ""
        nextArtist = ""
        val status = nativeCancelPrepareNext()
        maybeEmitTransition(status)
        promise.resolve(status)
    }

    @ReactMethod
    fun addListener(eventName: String) { /* RN event contract */ }

    @ReactMethod
    fun removeListeners(count: Int) { /* RN event contract */ }

    override fun onCatalystInstanceDestroy() {
        if (active) {
            try { nativeUnload() } catch (_: Exception) {}
        }
        active = false
        stopTicker()
        stopService()
        try { reactApplicationContext.unregisterReceiver(mediaActionReceiver) } catch (_: Exception) {}
        abandonFocus()
        super.onCatalystInstanceDestroy()
    }

    private external fun nativeCreate(ffmpegPath: String, caFilePath: String): Boolean
    private external fun nativeLoad(
        trackId: String,
        uri: String,
        headersJson: String,
        positionMs: Double,
        durationMs: Double,
        volume: Double,
        muted: Boolean,
        shouldPlay: Boolean,
        generation: Long,
    ): String
    private external fun nativePlay(): String
    private external fun nativePause(): String
    private external fun nativeStop(): String
    private external fun nativeUnload(): String
    private external fun nativeSeekTo(positionMs: Double): String
    private external fun nativeSetVolume(volume: Double): String
    private external fun nativeSetMuted(muted: Boolean): String
    private external fun nativeSetTransitionMode(
        mode: String,
        crossfadeMs: Double,
        transitionId: String,
    ): String
    private external fun nativePrepareNext(
        trackId: String,
        uri: String,
        headersJson: String,
        durationMs: Double,
        generation: Long,
        transitionId: String,
        auditReason: String,
    ): String
    private external fun nativeDrainAuditLines(): String
    private external fun nativeSkipToNext(): String
    private external fun nativeCancelPrepareNext(): String
    private external fun nativeStatusJson(didJustFinish: Boolean): String
}
