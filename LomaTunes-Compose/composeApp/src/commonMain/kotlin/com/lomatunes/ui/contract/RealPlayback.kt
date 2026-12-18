/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.ui.contract

import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.domain.QueueController
import com.lomatunes.domain.RepeatMode
import com.lomatunes.models.AudioQuality
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.MediaKind
import com.lomatunes.models.SearchType
import com.lomatunes.models.StreamSource
import com.lomatunes.models.VideoQuality
import com.lomatunes.player.DefaultPlaybackController
import com.lomatunes.player.NativePlayerAdapter
import com.lomatunes.player.PlaybackEvent
import com.lomatunes.player.PlaybackPhase
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Real UI presenter: local Python extraction + the platform's single
 * native player + the shared queue. It owns the audio/video pair cache
 * and prefetch of the next three tracks; queue order itself is never
 * persisted or replaced by recommendations.
 */
class RealUiPlaybackController(
    private val backend: YtDlpBackend,
    adapter: NativePlayerAdapter,
    private val onTrackStarted: (LomaTrack) -> Unit = {},
    scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
) : UiPlaybackController {
    private val scope = scope
    private val player = DefaultPlaybackController(adapter, scope)
    private val queue = QueueController()
    private val _state = MutableStateFlow(PlayerUiState())
    override val state: StateFlow<PlayerUiState> = _state.asStateFlow()

    private var loadJob: Job? = null
    private var prefetchJob: Job? = null
    private var mediaKind = MediaKind.AUDIO
    private var likedIds = emptySet<String>()
    private val sourceCache = mutableMapOf<String, StreamSource>()
    private var failedGeneration = -1L
    private var retryCount = 0

    init {
        scope.launch {
            combine(player.state, queue.state) { playback, queueState ->
                PlayerUiState(
                    track = queueState.current ?: playback.track,
                    queue = queueState.tracks,
                    queueIndex = queueState.index,
                    isPlaying = playback.isPlaying,
                    isBuffering = playback.phase == PlaybackPhase.LOADING || playback.isBuffering,
                    positionMs = playback.positionMs,
                    durationMs = playback.durationMs.takeIf { it > 0 }
                        ?: ((queueState.current?.durationSeconds ?: 0.0) * 1000).toLong(),
                    shuffle = queueState.shuffle,
                    repeat = queueState.repeatMode,
                    liked = queueState.current?.id in likedIds,
                    mediaKind = mediaKind,
                    hasVideoVersion = true,
                    errorMessage = playback.error?.message,
                )
            }.collect { _state.value = it }
        }
        scope.launch {
            player.events.collect { event ->
                when (event) {
                    is PlaybackEvent.Ended -> advance(auto = true)
                    is PlaybackEvent.MediaButton -> when (event.button) {
                        PlaybackEvent.MediaButton.Button.NEXT -> next()
                        PlaybackEvent.MediaButton.Button.PREVIOUS -> previous()
                    }
                    is PlaybackEvent.Failed -> retryAfterFailure(event.generation)
                }
            }
        }
    }

    override fun play(track: LomaTrack, queue: List<LomaTrack>) {
        val tracks = queue.ifEmpty { listOf(track) }
        val index = tracks.indexOfFirst { it.id == track.id }.coerceAtLeast(0)
        this.queue.setQueue(tracks, index)
        mediaKind = if (track.resultType == "video" || track.videoType == "MUSIC_VIDEO_TYPE_OMV") {
            MediaKind.VIDEO
        } else MediaKind.AUDIO
        retryCount = 0
        loadCurrent(0)
    }

    override fun togglePlayPause() {
        if (_state.value.track == null) return
        if (player.state.value.phase == PlaybackPhase.ENDED) advance(auto = true)
        else player.togglePlayPause()
    }

    override fun next() = advance(auto = false)

    override fun previous() {
        if (_state.value.positionMs > 3_000) {
            seekTo(0)
            return
        }
        queue.previous()?.let { retryCount = 0; loadCurrent(0) } ?: seekTo(0)
    }

    override fun seekTo(positionMs: Long) = player.seekTo(positionMs)
    override fun setShuffle(enabled: Boolean) = queue.setShuffle(enabled)
    override fun cycleRepeat() {
        queue.setRepeatMode(
            when (queue.state.value.repeatMode) {
                RepeatMode.OFF -> RepeatMode.ALL
                RepeatMode.ALL -> RepeatMode.ONE
                RepeatMode.ONE -> RepeatMode.OFF
            },
        )
    }

    override fun toggleLike() {
        val id = _state.value.track?.id ?: return
        likedIds = if (id in likedIds) likedIds - id else likedIds + id
        _state.update { it.copy(liked = id in likedIds) }
    }

    override fun switchMediaKind(kind: MediaKind) {
        if (kind == mediaKind || _state.value.track == null) return
        mediaKind = kind
        retryCount = 0
        loadCurrent(_state.value.positionMs)
    }

    private fun advance(auto: Boolean) {
        val next = queue.next(autoAdvance = auto)
        if (next == null) {
            player.pause()
            return
        }
        retryCount = 0
        loadCurrent(0)
    }

    private fun retryAfterFailure(generation: Long) {
        if (generation == failedGeneration || retryCount >= 2) return
        failedGeneration = generation
        retryCount++
        val track = queue.state.value.current ?: return
        sourceCache.keys.removeAll { it.startsWith(track.id + ":") }
        loadCurrent(_state.value.positionMs, alternateClient = retryCount > 1)
    }

    private fun loadCurrent(positionMs: Long, alternateClient: Boolean = false) {
        val track = queue.state.value.current ?: return
        loadJob?.cancel()
        _state.update { it.copy(isBuffering = true, errorMessage = null, mediaKind = mediaKind) }
        loadJob = scope.launch {
            try {
                val source = resolveSource(track, mediaKind, alternateClient)
                if (queue.state.value.current?.id != track.id) return@launch
                player.load(track, source, autoplay = true, startPositionMs = positionMs)
                onTrackStarted(track)
                prefetchNextThree()
            } catch (error: Exception) {
                _state.update {
                    it.copy(
                        isBuffering = false,
                        errorMessage = error.message ?: "Não foi possível reproduzir esta música.",
                    )
                }
            }
        }
    }

    private suspend fun resolveSource(
        track: LomaTrack,
        kind: MediaKind,
        alternateClient: Boolean = false,
    ): StreamSource {
        val key = "${track.id}:${kind.wire}"
        if (!alternateClient) sourceCache[key]?.let { return it }
        val source = when (kind) {
            MediaKind.AUDIO -> {
                val audioTrack = if (track.resultType == "video" ||
                    track.videoType == "MUSIC_VIDEO_TYPE_OMV"
                ) {
                    backend.search(
                        "${track.artistDisplay} ${track.title}",
                        maxResults = 5,
                        type = SearchType.MUSIC,
                    ).tracks.firstOrNull() ?: track
                } else track
                backend.audioStream(
                    audioTrack.uri.ifBlank { "https://www.youtube.com/watch?v=${audioTrack.id}" },
                    AudioQuality.HIGH,
                    alternateClient,
                )
            }
            MediaKind.VIDEO -> {
                val videoTrack = if (track.resultType == "video" ||
                    track.videoType == "MUSIC_VIDEO_TYPE_OMV"
                ) track else {
                    backend.search(
                        "${track.artistDisplay} ${track.title} official music video",
                        maxResults = 8,
                        type = SearchType.VIDEO,
                    ).tracks.firstOrNull()
                        ?: throw IllegalStateException("Nenhum videoclipe foi encontrado para esta música.")
                }
                backend.videoStream(
                    videoTrack.uri.ifBlank { "https://www.youtube.com/watch?v=${videoTrack.id}" },
                    VideoQuality.P1080,
                )
            }
        }
        sourceCache[key] = source
        return source
    }

    /** Sequential prefetch: extraction never competes with playback. */
    private fun prefetchNextThree() {
        prefetchJob?.cancel()
        val queueState = queue.state.value
        val upcoming = queueState.order
            .drop(queueState.orderPosition + 1)
            .take(3)
            .mapNotNull { queueState.tracks.getOrNull(it) }
        if (upcoming.isEmpty()) return
        prefetchJob = scope.launch {
            for (track in upcoming) {
                runCatching { resolveSource(track, MediaKind.AUDIO) }
                runCatching { resolveSource(track, MediaKind.VIDEO) }
            }
        }
    }
}

class EmptyHomeRepository : HomeRepository {
    override suspend fun sections(): List<HomeSection> = emptyList()
}

class EmptyLibraryRepository : LibraryRepository {
    override val playlists = MutableStateFlow<List<LomaPlaylist>>(emptyList())
    override val favorites = MutableStateFlow<List<com.lomatunes.models.LomaTrack>>(emptyList())
    override val history = MutableStateFlow<List<com.lomatunes.models.LomaTrack>>(emptyList())
    override val downloads = MutableStateFlow<List<com.lomatunes.models.LomaTrack>>(emptyList())
    override suspend fun refresh() = Unit
}

class EmptyLyricsRepository : LyricsRepository {
    override suspend fun lyrics(track: LomaTrack): LyricsResult? = null
}

class UnavailableUiPlaybackController : UiPlaybackController {
    override val state = MutableStateFlow(
        PlayerUiState(errorMessage = "Player nativo não ligado nesta plataforma."),
    )
    override fun play(track: LomaTrack, queue: List<LomaTrack>) = Unit
    override fun togglePlayPause() = Unit
    override fun next() = Unit
    override fun previous() = Unit
    override fun seekTo(positionMs: Long) = Unit
    override fun setShuffle(enabled: Boolean) = Unit
    override fun cycleRepeat() = Unit
    override fun toggleLike() = Unit
    override fun switchMediaKind(kind: MediaKind) = Unit
}
