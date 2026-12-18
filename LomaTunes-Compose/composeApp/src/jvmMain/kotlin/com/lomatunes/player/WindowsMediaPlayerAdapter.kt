package com.lomatunes.player

import com.lomatunes.backend.bool
import com.lomatunes.backend.double
import com.lomatunes.backend.long
import com.lomatunes.backend.str
import com.lomatunes.models.LomaTrack
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * Windows adapter over the existing native `PlayerEngine`
 * (single `Windows.Media.Playback.MediaPlayer`, SMTC, HTTP range
 * streaming, adaptive HLS) through JNI — no libmpv, no second player.
 *
 * The load request and status JSON are the exact shapes PlayerEngine
 * already speaks:
 * request {uri, headers{}, mediaType, mimeType, protocol, ext,
 *          shouldPlay, positionMs, volume, rate, muted, generation,
 *          title, artist, album, artworkUrl}
 * status  {isLoaded, isPlaying, isLoading, generation, isBuffering,
 *          positionMillis, durationMillis, playableDurationMillis, rate,
 *          volume, isMuted, didJustFinish, mediaType, videoWidth,
 *          videoHeight, httpStatus, error, errorCode}
 *
 * Video rendering stays native: [LomaVideoSurface] hosts a child HWND
 * with a Windows.UI.Composition DesktopWindowTarget bound to this same
 * MediaPlayer via GetSurface (backend/native-windows/src/video_surface.cpp;
 * no Windows App SDK / XamlIsland in this unpackaged JVM process). This
 * adapter re-binds that surface after each load/MediaOpened.
 * Headers/URL travel inside the request JSON and are never logged
 * (native side logs header names only).
 */
class WindowsMediaPlayerAdapter private constructor() : NativePlayerAdapter {

    private val _events = MutableSharedFlow<NativePlayerEvent>(extraBufferCapacity = 64)
    override val events: Flow<NativePlayerEvent> = _events.asSharedFlow()

    @Volatile private var generation: Long = 0
    @Volatile private var volume: Float = 1f
    @Volatile private var rate: Float = 1f
    @Volatile private var muted: Boolean = false
    @Volatile private var isPlayingNow: Boolean = false
    @Volatile private var surfaceRefreshedGeneration: Long = -1

    init {
        PlayerEngineJni.callback = object : PlayerEngineJni.Callback {
            override fun onStatusJson(statusJson: String) = emitStatus(statusJson)
            override fun onMediaButtonJson(buttonJson: String) {
                val button = try {
                    Json.parseToJsonElement(buttonJson).jsonObject.str("button")
                } catch (_: Exception) {
                    null
                }
                val mapped = when (button) {
                    "next" -> PlaybackEvent.MediaButton.Button.NEXT
                    "previous" -> PlaybackEvent.MediaButton.Button.PREVIOUS
                    else -> null
                } ?: return
                _events.tryEmit(NativePlayerEvent.MediaButton(generation, mapped))
            }
        }
        PlayerEngineJni.nativeRegisterCallbacks()
        // Native callbacks cover state changes (throttled to 250 ms
        // natively); position needs a poll so the progress bar and the
        // karaoke clock keep moving. 50 ms while playing keeps the
        // fractional karaoke fill honest; idle/paused polls stay light.
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            while (isActive) {
                delay(if (isPlayingNow) 50 else 250)
                if (generation > 0) emitStatus(PlayerEngineJni.nativeStatus().utf8())
            }
        }
    }

    override suspend fun load(request: NativeLoadRequest) {
        generation = request.generation
        val source = request.source
        val uri = when {
            source.isLocalFile -> File(source.filePath!!).toURI().toString()
            source.isRemote -> source.url!!
            else -> {
                _events.tryEmit(
                    NativePlayerEvent.Status(
                        generation = request.generation,
                        isLoaded = false,
                        isPlaying = false,
                        isBuffering = false,
                        positionMs = 0,
                        durationMs = 0,
                        error = PlaybackError(
                            "PLAYER_INVALID_REQUEST",
                            "Fonte de mídia sem URL nem arquivo local."
                        )
                    )
                )
                return
            }
        }
        val payload = buildJsonObject {
            put("uri", uri)
            putJsonObject("headers") {
                source.httpHeaders.forEach { (name, value) -> put(name, value) }
            }
            put("mediaType", source.kind.wire)
            source.mimeType?.let { put("mimeType", it) }
            source.protocol?.let { put("protocol", it) }
            (source.playbackExt ?: source.ext)?.let { put("ext", it) }
            put("shouldPlay", request.autoplay)
            put("positionMs", request.startPositionMs)
            // Carry volume/rate/mute across the source swap: an
            // audio<->video flip must not reset them (native defaults
            // rate to 1 when the field is absent).
            put("volume", volume.toDouble())
            put("rate", rate.toDouble())
            put("muted", muted)
            put("generation", request.generation)
            put("title", request.track.title)
            put("artist", smtcArtist(request.track))
            put("album", request.track.album?.name ?: "LomaTunes")
            request.track.artworkUrl?.let { put("artworkUrl", it) }
        }.toString()
        // LoadAsync resolves after MediaOpened/MediaFailed (native guard
        // 15-30 s); keep it off the UI thread.
        val status = withContext(Dispatchers.IO) {
            PlayerEngineJni.nativeLoad(payload.toByteArray(Charsets.UTF_8))
                .toString(Charsets.UTF_8)
        }
        emitStatus(status)
        // The composition brush may still reference the previous
        // source's surface; re-bind it to the freshly opened one.
        PlayerEngineJni.nativeRefreshVideoSurface()
    }

    override fun play() = emitStatus(PlayerEngineJni.nativePlay().utf8())
    override fun pause() = emitStatus(PlayerEngineJni.nativePause().utf8())
    override fun stop() = emitStatus(PlayerEngineJni.nativeStop().utf8())

    override fun unload() {
        generation = -generation - 1
        PlayerEngineJni.nativeUnload()
    }

    override fun seekTo(positionMs: Long) =
        emitStatus(PlayerEngineJni.nativeSeekTo(positionMs.toDouble()).utf8())

    override fun setRate(rate: Float) {
        this.rate = rate.coerceIn(0.25f, 4f)
        emitStatus(PlayerEngineJni.nativeSetRate(this.rate.toDouble()).utf8())
    }

    override fun setVolume(volume: Float) {
        this.volume = volume.coerceIn(0f, 1f)
        emitStatus(PlayerEngineJni.nativeSetVolume(this.volume.toDouble()).utf8())
    }

    override fun setMuted(muted: Boolean) {
        this.muted = muted
        emitStatus(PlayerEngineJni.nativeSetMuted(muted).utf8())
    }

    override fun setMetadata(track: LomaTrack) {
        val payload = buildJsonObject {
            put("title", track.title)
            put("artist", smtcArtist(track))
            put("album", track.album?.name ?: "LomaTunes")
            track.artworkUrl?.let { put("artworkUrl", it) }
        }.toString()
        PlayerEngineJni.nativeSetMetadata(payload.toByteArray(Charsets.UTF_8))
    }

    override fun release() {
        PlayerEngineJni.callback = null
        PlayerEngineJni.nativeDetachVideoSurface()
        PlayerEngineJni.nativeUnload()
    }

    /**
     * SMTC/volume-flyout identity, same as the RN Windows app:
     * title, "<artist> • On LomaTunes", album (or "LomaTunes"),
     * cover thumbnail. The native side maps these onto
     * SystemMediaTransportControls DisplayUpdater music properties.
     */
    private fun smtcArtist(track: LomaTrack): String {
        val artist = track.artistDisplay.trim()
        return if (artist.isEmpty()) "On LomaTunes" else "$artist • On LomaTunes"
    }

    private fun emitStatus(statusJson: String) {
        val root: JsonObject = try {
            Json.parseToJsonElement(statusJson).jsonObject
        } catch (_: Exception) {
            return
        }
        val errorCode = root.str("errorCode")
        val errorMessage = root.str("error")
        isPlayingNow = root.bool("isPlaying") ?: false
        root.double("volume")?.toFloat()?.let { volume = it }
        root.double("rate")?.toFloat()?.let { rate = it }
        root.bool("isMuted")?.let { muted = it }
        // First status that proves a video frame size for this
        // generation: make sure the composition surface is bound to it
        // even if the surface attached before MediaOpened.
        val statusGeneration = root.long("generation") ?: generation
        if ((root.bool("isLoaded") ?: false) &&
            (root.long("videoWidth") ?: 0) > 0 &&
            surfaceRefreshedGeneration != statusGeneration
        ) {
            surfaceRefreshedGeneration = statusGeneration
            PlayerEngineJni.nativeRefreshVideoSurface()
        }
        _events.tryEmit(
            NativePlayerEvent.Status(
                // PlayerEngine echoes the client generation we sent.
                generation = root.long("generation") ?: generation,
                isLoaded = root.bool("isLoaded") ?: false,
                isPlaying = root.bool("isPlaying") ?: false,
                isBuffering = (root.bool("isBuffering") ?: false) ||
                    (root.bool("isLoading") ?: false),
                positionMs = root.long("positionMillis") ?: 0,
                durationMs = root.long("durationMillis") ?: 0,
                bufferedMs = root.long("playableDurationMillis") ?: 0,
                rate = root.double("rate")?.toFloat() ?: 1f,
                volume = root.double("volume")?.toFloat() ?: 1f,
                isMuted = root.bool("isMuted") ?: false,
                videoWidth = root.long("videoWidth")?.toInt() ?: 0,
                videoHeight = root.long("videoHeight")?.toInt() ?: 0,
                didJustFinish = root.bool("didJustFinish") ?: false,
                error = if (errorCode != null || errorMessage != null) {
                    PlaybackError(
                        code = errorCode ?: "PLAYER_LOAD_ERROR",
                        message = errorMessage
                            ?: "O player nativo não conseguiu reproduzir a fonte.",
                        httpStatus = root.long("httpStatus")
                            ?.toInt()?.takeIf { it > 0 }
                    )
                } else null
            )
        )
    }

    private fun ByteArray.utf8(): String = toString(Charsets.UTF_8)

    companion object {
        /**
         * [nativeLibrary] is the same `lomatunes_backend.dll` the backend
         * loads; loading twice is a no-op in the JVM.
         */
        fun create(nativeLibrary: File): WindowsMediaPlayerAdapter {
            System.load(nativeLibrary.absolutePath)
            return WindowsMediaPlayerAdapter()
        }
    }
}

/**
 * JNI surface implemented in backend/native-windows/src/jni_bridge.cpp
 * over `PlayerEngine::Instance()`. Status/button callbacks arrive on
 * MediaPlayer threads; the bridge attaches them to the JVM.
 */
internal object PlayerEngineJni {
    interface Callback {
        fun onStatusJson(statusJson: String)
        fun onMediaButtonJson(buttonJson: String)
    }

    @Volatile var callback: Callback? = null

    // Called from native code (any thread). Keep names/signatures stable:
    // jni_bridge.cpp looks them up by name.
    @JvmStatic
    fun dispatchStatus(statusJson: String) {
        callback?.onStatusJson(statusJson)
    }

    @JvmStatic
    fun dispatchMediaButton(buttonJson: String) {
        callback?.onMediaButtonJson(buttonJson)
    }

    external fun nativeRegisterCallbacks()
    external fun nativeLoad(requestJsonUtf8: ByteArray): ByteArray
    external fun nativePlay(): ByteArray
    external fun nativePause(): ByteArray
    external fun nativeStop(): ByteArray
    external fun nativeUnload(): ByteArray
    external fun nativeSeekTo(positionMs: Double): ByteArray
    external fun nativeSetRate(rate: Double): ByteArray
    external fun nativeSetVolume(volume: Double): ByteArray
    external fun nativeSetMuted(muted: Boolean): ByteArray
    external fun nativeSetMetadata(metadataJsonUtf8: ByteArray): ByteArray
    external fun nativeStatus(): ByteArray

    // Video surface (video_surface.cpp via JAWT HWND of [component],
    // an AWT Canvas hosted by SwingPanel). Attach returns false when
    // the component has no peer yet or composition init failed; audio
    // keeps playing and the UI paints its fallback.
    external fun nativeAttachVideoSurface(
        component: java.awt.Component,
        width: Int,
        height: Int,
    ): Boolean
    external fun nativeResizeVideoSurface(width: Int, height: Int)
    external fun nativeSetVideoSurfaceVisible(visible: Boolean)
    external fun nativeRefreshVideoSurface()
    external fun nativeDetachVideoSurface()
    external fun nativeVideoSurfaceStatus(): ByteArray
}
