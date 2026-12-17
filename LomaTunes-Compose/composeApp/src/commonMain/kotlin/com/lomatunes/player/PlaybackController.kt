package com.lomatunes.player

import com.lomatunes.models.LomaTrack
import com.lomatunes.models.MediaKind
import com.lomatunes.models.StreamSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Playback contract the UI observes. One native player per platform
 * (Media3 ExoPlayer on Android, Windows.Media.Playback.MediaPlayer on
 * Windows — no libmpv); switching audio <-> music video swaps only the
 * source of that same player at the aligned position, never the queue.
 *
 * State is a [StateFlow] so Compose can `collectAsState`. Position comes
 * only from the native player (never extrapolated in Kotlin), and every
 * load carries a monotonically increasing generation: events from a
 * superseded source are dropped instead of corrupting the new track.
 */

enum class PlaybackPhase {
    IDLE, LOADING, BUFFERING, PLAYING, PAUSED, ENDED, ERROR
}

data class PlaybackError(
    val code: String,
    val message: String,
    val httpStatus: Int? = null
)

data class PlaybackState(
    val phase: PlaybackPhase = PlaybackPhase.IDLE,
    val track: LomaTrack? = null,
    val kind: MediaKind = MediaKind.AUDIO,
    val generation: Long = 0,
    val positionMs: Long = 0,
    val durationMs: Long = 0,
    val bufferedMs: Long = 0,
    val isPlaying: Boolean = false,
    val isBuffering: Boolean = false,
    val rate: Float = 1f,
    val volume: Float = 1f,
    val isMuted: Boolean = false,
    val videoWidth: Int = 0,
    val videoHeight: Int = 0,
    val error: PlaybackError? = null
) {
    val isLoaded: Boolean
        get() = phase != PlaybackPhase.IDLE && phase != PlaybackPhase.LOADING
    val progress: Float
        get() = if (durationMs > 0) {
            (positionMs.toFloat() / durationMs).coerceIn(0f, 1f)
        } else 0f
}

/** Events the queue/domain layer reacts to (advance, retry, SMTC keys). */
sealed interface PlaybackEvent {
    val generation: Long

    data class Ended(override val generation: Long) : PlaybackEvent
    data class Failed(
        override val generation: Long,
        val error: PlaybackError
    ) : PlaybackEvent

    /** System media keys that must reach the shared queue. */
    data class MediaButton(
        override val generation: Long,
        val button: Button
    ) : PlaybackEvent {
        enum class Button { NEXT, PREVIOUS }
    }
}

interface PlaybackController {
    val state: StateFlow<PlaybackState>
    val events: SharedFlow<PlaybackEvent>

    /**
     * Load [source] for [track] into the single native player.
     * [startPositionMs] aligns audio<->video switches; the queue and the
     * current track identity are the caller's (domain) concern.
     */
    suspend fun load(
        track: LomaTrack,
        source: StreamSource,
        autoplay: Boolean = true,
        startPositionMs: Long = 0
    )

    fun play()
    fun pause()
    fun togglePlayPause()
    /** Pause and rewind to 0, keeping the source loaded. */
    fun stop()
    /** Drop the source entirely (phase back to IDLE). */
    fun unload()
    fun seekTo(positionMs: Long)
    fun setRate(rate: Float)
    fun setVolume(volume: Float)
    fun setMuted(muted: Boolean)

    /** Update system-media metadata (SMTC / media session) in place. */
    fun setMetadata(track: LomaTrack)

    fun release()
}

/**
 * Platform player boundary. Adapters translate native callbacks into
 * [NativePlayerEvent]s tagged with the generation they were loaded with;
 * [DefaultPlaybackController] owns the state machine on top.
 */
interface NativePlayerAdapter {
    val events: Flow<NativePlayerEvent>

    suspend fun load(request: NativeLoadRequest)
    fun play()
    fun pause()
    fun stop()
    fun unload()
    fun seekTo(positionMs: Long)
    fun setRate(rate: Float)
    fun setVolume(volume: Float)
    fun setMuted(muted: Boolean)
    fun setMetadata(track: LomaTrack)
    fun release()
}

data class NativeLoadRequest(
    val generation: Long,
    val track: LomaTrack,
    val source: StreamSource,
    val autoplay: Boolean,
    val startPositionMs: Long
) {
    /** Redacted via [StreamSource.toString]. */
    override fun toString(): String =
        "NativeLoadRequest(generation=$generation, trackId=${track.id}, " +
            "source=$source, autoplay=$autoplay, startPositionMs=$startPositionMs)"
}

sealed interface NativePlayerEvent {
    val generation: Long

    data class Status(
        override val generation: Long,
        val isLoaded: Boolean,
        val isPlaying: Boolean,
        val isBuffering: Boolean,
        val positionMs: Long,
        val durationMs: Long,
        val bufferedMs: Long = 0,
        val rate: Float = 1f,
        val volume: Float = 1f,
        val isMuted: Boolean = false,
        val videoWidth: Int = 0,
        val videoHeight: Int = 0,
        val didJustFinish: Boolean = false,
        val error: PlaybackError? = null
    ) : NativePlayerEvent

    data class MediaButton(
        override val generation: Long,
        val button: PlaybackEvent.MediaButton.Button
    ) : NativePlayerEvent
}

/**
 * Shared state machine over a [NativePlayerAdapter]. Keeps the exact
 * semantics proven in the RN apps: generation-checked events, position
 * only from native, an ended track is reported once (play after end
 * re-reports the finish instead of restarting from 0 — the queue layer
 * decides what plays next).
 */
class DefaultPlaybackController(
    private val adapter: NativePlayerAdapter,
    scope: CoroutineScope
) : PlaybackController {

    private val _state = MutableStateFlow(PlaybackState())
    override val state: StateFlow<PlaybackState> = _state.asStateFlow()

    private val _events = MutableSharedFlow<PlaybackEvent>(extraBufferCapacity = 16)
    override val events: SharedFlow<PlaybackEvent> = _events.asSharedFlow()

    private var nextGeneration = 0L
    private var endedGeneration = -1L

    init {
        scope.launch {
            adapter.events.collect { event ->
                when (event) {
                    is NativePlayerEvent.Status -> onStatus(event)
                    is NativePlayerEvent.MediaButton -> {
                        if (event.generation == _state.value.generation) {
                            _events.tryEmit(
                                PlaybackEvent.MediaButton(
                                    event.generation, event.button
                                )
                            )
                        }
                    }
                }
            }
        }
    }

    override suspend fun load(
        track: LomaTrack,
        source: StreamSource,
        autoplay: Boolean,
        startPositionMs: Long
    ) {
        val generation = ++nextGeneration
        endedGeneration = -1L
        _state.value = PlaybackState(
            phase = PlaybackPhase.LOADING,
            track = track,
            kind = source.kind,
            generation = generation,
            positionMs = startPositionMs.coerceAtLeast(0),
            durationMs = ((source.durationSeconds ?: 0.0) * 1000).toLong(),
            rate = _state.value.rate,
            volume = _state.value.volume,
            isMuted = _state.value.isMuted
        )
        adapter.load(
            NativeLoadRequest(generation, track, source, autoplay, startPositionMs)
        )
    }

    override fun play() {
        val current = _state.value
        if (current.phase == PlaybackPhase.ENDED ||
            endedGeneration == current.generation
        ) {
            // Never restart a finished track from 0: re-report the finish
            // so the queue advances exactly once (Windows PlayerEngine
            // has the same guard natively).
            _events.tryEmit(PlaybackEvent.Ended(current.generation))
            return
        }
        adapter.play()
    }

    override fun pause() = adapter.pause()

    override fun togglePlayPause() {
        if (_state.value.isPlaying) pause() else play()
    }

    override fun stop() {
        endedGeneration = -1L
        adapter.stop()
    }

    override fun unload() {
        val generation = ++nextGeneration
        endedGeneration = -1L
        adapter.unload()
        _state.value = PlaybackState(generation = generation)
    }

    override fun seekTo(positionMs: Long) {
        val current = _state.value
        val clamped = positionMs.coerceAtLeast(0).let {
            if (current.durationMs > 0) it.coerceAtMost(current.durationMs) else it
        }
        if (current.durationMs <= 0 || clamped < current.durationMs - 350) {
            if (endedGeneration == current.generation) endedGeneration = -1L
        }
        // Optimistic position for the seek bar; native status confirms.
        _state.update { it.copy(positionMs = clamped) }
        adapter.seekTo(clamped)
    }

    override fun setRate(rate: Float) = adapter.setRate(rate.coerceIn(0.25f, 4f))
    override fun setVolume(volume: Float) = adapter.setVolume(volume.coerceIn(0f, 1f))
    override fun setMuted(muted: Boolean) = adapter.setMuted(muted)
    override fun setMetadata(track: LomaTrack) = adapter.setMetadata(track)
    override fun release() = adapter.release()

    private fun onStatus(event: NativePlayerEvent.Status) {
        val current = _state.value
        if (event.generation != current.generation) return // superseded source
        if (event.didJustFinish) {
            if (endedGeneration == event.generation) return // report once
            endedGeneration = event.generation
            _state.value = current.copy(
                phase = PlaybackPhase.ENDED,
                isPlaying = false,
                isBuffering = false,
                positionMs = event.durationMs.takeIf { it > 0 }
                    ?: current.durationMs,
                durationMs = event.durationMs.takeIf { it > 0 }
                    ?: current.durationMs
            )
            _events.tryEmit(PlaybackEvent.Ended(event.generation))
            return
        }
        val phase = when {
            event.error != null -> PlaybackPhase.ERROR
            !event.isLoaded -> PlaybackPhase.LOADING
            event.isBuffering && !event.isPlaying -> PlaybackPhase.BUFFERING
            event.isPlaying -> PlaybackPhase.PLAYING
            else -> PlaybackPhase.PAUSED
        }
        _state.value = current.copy(
            phase = phase,
            positionMs = event.positionMs.coerceAtLeast(0),
            durationMs = event.durationMs.takeIf { it > 0 } ?: current.durationMs,
            bufferedMs = event.bufferedMs,
            isPlaying = event.isPlaying,
            isBuffering = event.isBuffering,
            rate = event.rate,
            volume = event.volume,
            isMuted = event.isMuted,
            videoWidth = event.videoWidth,
            videoHeight = event.videoHeight,
            error = event.error
        )
        if (event.error != null) {
            _events.tryEmit(PlaybackEvent.Failed(event.generation, event.error))
        }
    }
}
