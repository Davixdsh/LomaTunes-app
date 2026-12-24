package com.lomatunes.app

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * LomaAudioEngineModule - Android bridge for the shared native
 * audio engine (Testing opt-in only).
 *
 * Availability is honest and layered: the Testing build flag
 * (BuildConfig.LOMA_AUDIO_ENGINE_TESTING, off by default), the JNI
 * library, and a bundled FFmpeg payload at
 * nativeLibraryDir/libffmpeg.so must ALL be present. No FFmpeg
 * payload ships yet, so available=false and JS keeps ExoPlayer.
 * Any load failure returns AUDIO_ENGINE_* and JS falls back.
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
    }

    private val audioManager =
        reactContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var focusRequest: AudioFocusRequest? = null
    private var resumeOnFocusGain = false
    private var ducked = false
    private var userVolume = 1.0
    private var endedReported = false
    private var ticker: ScheduledExecutorService? = null
    @Volatile private var active = false

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                resumeOnFocusGain = false
                if (active) nativePause()
                emitStatus(false)
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                resumeOnFocusGain = active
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
                if (resumeOnFocusGain && active) {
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

    private fun nativeLibPresent(): Boolean = try {
        System.loadLibrary("loma_audio_engine_jni")
        true
    } catch (_: UnsatisfiedLinkError) {
        false
    }

    private fun unavailableJson(): String =
        """{"isLoaded":false,"isPlaying":false,"mediaType":"audio","audioEngine":true,"error":"Motor de audio indisponivel neste build.","errorCode":"AUDIO_ENGINE_UNAVAILABLE"}"""

    private fun isAvailable(): Boolean =
        BuildConfig.LOMA_AUDIO_ENGINE_TESTING &&
            File(ffmpegPath()).exists() &&
            nativeLibPresent()

    override fun getConstants(): MutableMap<String, Any> = mutableMapOf(
        "testingBuild" to BuildConfig.LOMA_AUDIO_ENGINE_TESTING,
        "available" to isAvailable(),
    )

    private fun requestFocus(): Boolean {
        val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build(),
                )
                .setOnAudioFocusChangeListener(focusListener)
                .build()
            focusRequest = request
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
        val intent = Intent(reactApplicationContext, LomaAudioEngineService::class.java)
            .putExtra(LomaAudioEngineService.EXTRA_TITLE, title)
            .putExtra(LomaAudioEngineService.EXTRA_ARTIST, artist)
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

    private fun startTicker() {
        if (ticker != null) return
        ticker = Executors.newSingleThreadScheduledExecutor().also { exec ->
            exec.scheduleWithFixedDelay({
                if (!active) return@scheduleWithFixedDelay
                val status = try {
                    JSONObject(nativeStatusJson(false))
                } catch (_: Exception) {
                    return@scheduleWithFixedDelay
                }
                if (status.optBoolean("ended") && !endedReported) {
                    endedReported = true
                    emitStatus(true)
                } else if (status.optBoolean("isPlaying")) {
                    emitStatus(false)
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
        if (!isAvailable()) {
            promise.resolve(
                """{"isLoaded":false,"isPlaying":false,"mediaType":"audio","audioEngine":true,"error":"Motor de audio indisponivel neste build.","errorCode":"AUDIO_ENGINE_UNAVAILABLE"}""",
            )
            return
        }
        Thread {
            try {
                val request = JSONObject(requestJson)
                if (!nativeCreate(ffmpegPath())) {
                    promise.resolve(
                        """{"isLoaded":false,"isPlaying":false,"mediaType":"audio","audioEngine":true,"error":"Motor de audio indisponivel neste build.","errorCode":"AUDIO_ENGINE_UNAVAILABLE"}""",
                    )
                    return@Thread
                }
                userVolume = request.optDouble("volume", 1.0)
                endedReported = false
                active = true
                val status = nativeLoad(
                    request.optString("uri"),
                    request.optJSONObject("headers")?.toString() ?: "{}",
                    request.optDouble("positionMs", 0.0),
                    request.optDouble("durationMs", 0.0),
                    userVolume,
                    request.optBoolean("muted", false),
                    request.optBoolean("shouldPlay", true),
                )
                val parsed = JSONObject(status)
                if (parsed.optString("error").isNotEmpty()) {
                    active = false
                } else {
                    requestFocus()
                    startService(
                        request.optString("title", "LomaTunes"),
                        request.optString("artist", ""),
                    )
                    startTicker()
                }
                promise.resolve(status)
            } catch (e: Exception) {
                active = false
                promise.resolve(
                    """{"isLoaded":false,"isPlaying":false,"mediaType":"audio","audioEngine":true,"error":"Falha no motor de audio.","errorCode":"AUDIO_ENGINE_LOAD_FAILED"}""",
                )
            }
        }.start()
    }

    @ReactMethod
    fun play(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        requestFocus()
        promise.resolve(if (active) nativePlay() else nativeStatusJson(false))
    }

    @ReactMethod
    fun pause(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        promise.resolve(if (active) nativePause() else nativeStatusJson(false))
    }

    @ReactMethod
    fun stop(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        endedReported = false
        promise.resolve(if (active) nativeStop() else nativeStatusJson(false))
    }

    @ReactMethod
    fun unload(promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        val status = if (active) nativeUnload() else nativeStatusJson(false)
        active = false
        stopTicker()
        stopService()
        abandonFocus()
        promise.resolve(status)
    }

    @ReactMethod
    fun seekTo(positionMs: Double, promise: Promise) {
        if (!isAvailable()) { promise.resolve(unavailableJson()); return }
        endedReported = false
        promise.resolve(if (active) nativeSeekTo(positionMs) else nativeStatusJson(false))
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
        abandonFocus()
        super.onCatalystInstanceDestroy()
    }

    private external fun nativeCreate(ffmpegPath: String): Boolean
    private external fun nativeLoad(
        uri: String,
        headersJson: String,
        positionMs: Double,
        durationMs: Double,
        volume: Double,
        muted: Boolean,
        shouldPlay: Boolean,
    ): String
    private external fun nativePlay(): String
    private external fun nativePause(): String
    private external fun nativeStop(): String
    private external fun nativeUnload(): String
    private external fun nativeSeekTo(positionMs: Double): String
    private external fun nativeSetVolume(volume: Double): String
    private external fun nativeSetMuted(muted: Boolean): String
    private external fun nativeStatusJson(didJustFinish: Boolean): String
}
