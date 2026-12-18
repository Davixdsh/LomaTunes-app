/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.ui.contract

import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.domain.QueueController
import com.lomatunes.domain.QueueOrigin
import com.lomatunes.domain.RepeatMode
import com.lomatunes.domain.isPlaylistQueueTrack
import com.lomatunes.domain.withoutQueueOriginMarker
import com.lomatunes.models.AudioQuality
import com.lomatunes.models.LomaBackendException
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.MediaKind
import com.lomatunes.models.SearchType
import com.lomatunes.models.StreamSource
import com.lomatunes.models.VideoQuality
import com.lomatunes.player.DefaultPlaybackController
import com.lomatunes.player.NativePlayerAdapter
import com.lomatunes.player.PlaybackEvent
import com.lomatunes.player.PlaybackPhase
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.time.Duration.Companion.minutes
import kotlin.time.TimeMark
import kotlin.time.TimeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Volume seam for Now Playing / mini player. Kept beside
 * [RealUiPlaybackController] because [PlayerUiState]/[UiPlaybackController]
 * carry no volume fields; the UI casts to this interface.
 */
interface PlayerVolumeControl {
    val volume: StateFlow<Float>
    val muted: StateFlow<Boolean>
    fun setVolume(volume: Float)
    fun toggleMute()
}

/**
 * Real UI presenter: local Python extraction + the platform's single
 * native player + the shared queue.
 *
 * Parity rules from the RN Windows/Android player:
 *  - Audio<->videoclip flips swap only the source of the one native
 *    player, at the position reported when the new source is ready,
 *    with queue, track identity, pause state and volume intact.
 *  - The counterpart is *matched*, never first-result: backend search
 *    candidates are scored (publisher evidence, title similarity,
 *    duration, variant blocking) like the old
 *    `audioSourceService.evaluateClipDetailed`, accepted only above
 *    threshold. No cover/live/remix as studio version unless requested.
 *  - Only audio/video pairs are cached (matched identity; extracted
 *    source for 20 minutes, the old prefetch URL TTL). Queue, order
 *    and positions are never persisted here.
 *  - Prefetch: current opposite version first, then next three queue
 *    tracks' audio *and* video, sequentially; cancelled by any
 *    foreground load.
 *  - Recovery ladder, 3 attempts: 1) as extracted/cached, 2) fresh
 *    re-extraction, caches invalidated (video: refused clip excluded
 *    and re-matched), 3) alternate extraction client (audio) / lower
 *    video quality. Permanent errors are not retried. Exhausted video
 *    falls back to audio at the same position; desired kind stays
 *    video so the next queue track still tries its clip.
 */
class RealUiPlaybackController(
    private val backend: YtDlpBackend,
    adapter: NativePlayerAdapter,
    private val onTrackStarted: (LomaTrack) -> Unit = {},
    /**
     * Recommendation queue builder (seed, already-queued) wired by the
     * platform host to the local profile service. Null falls back to
     * catalog search by the seed artist. Playlist queues never use it.
     */
    private val recommendationQueue:
        (suspend (seed: LomaTrack, existing: List<LomaTrack>) -> List<LomaTrack>)? = null,
    scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
) : UiPlaybackController, PlayerVolumeControl {
    private val scope = scope
    private val player = DefaultPlaybackController(adapter, scope)
    private val queue = QueueController()
    private val _state = MutableStateFlow(PlayerUiState())
    override val state: StateFlow<PlayerUiState> = _state.asStateFlow()

    private val _volume = MutableStateFlow(1f)
    override val volume: StateFlow<Float> = _volume.asStateFlow()
    private val _muted = MutableStateFlow(false)
    override val muted: StateFlow<Boolean> = _muted.asStateFlow()
    private var volumeBeforeMute = 1f

    /** Kind the user asked for; survives a one-track fallback. */
    private val desiredKind = MutableStateFlow(MediaKind.AUDIO)

    /** Kind actually loaded/loading; what the UI shows. */
    private val effectiveKind = MutableStateFlow(MediaKind.AUDIO)
    private val transientError = MutableStateFlow<String?>(null)
    private val likedIds = MutableStateFlow<Set<String>>(emptySet())

    private var loadJob: Job? = null
    private var prefetchJob: Job? = null
    private var queueBuildJob: Job? = null
    private var queueGeneration = 0L
    private var queueExtendAttemptedAt = -1
    private var loadCounter = 0L
    private var lastLoadAttempt = 1
    private var lastAutoplay = true
    private var failedGeneration = -1L

    private data class CachedSource(val source: StreamSource, val at: TimeMark)

    private val sourceCache = mutableMapOf<String, CachedSource>()
    private val matchedCache = mutableMapOf<String, LomaTrack>()
    private val excludedCandidates = mutableMapOf<String, MutableSet<String>>()

    init {
        scope.launch {
            combine(
                player.state,
                queue.state,
                effectiveKind,
                transientError,
                likedIds,
            ) { playback, queueState, kind, error, liked ->
                // The spinning cover and every "playing" affordance
                // follow the real PLAYING phase only: paused, loading
                // or buffering never spin it.
                val playing = playback.isPlaying &&
                    playback.phase == PlaybackPhase.PLAYING
                PlayerUiState(
                    track = queueState.current ?: playback.track,
                    queue = queueState.tracks,
                    queueIndex = queueState.index,
                    isPlaying = playing,
                    isBuffering = playback.phase == PlaybackPhase.LOADING ||
                        playback.isBuffering,
                    positionMs = playback.positionMs,
                    durationMs = playback.durationMs.takeIf { it > 0 }
                        ?: ((queueState.current?.durationSeconds ?: 0.0) * 1000).toLong(),
                    shuffle = queueState.shuffle,
                    repeat = queueState.repeatMode,
                    liked = queueState.current?.id in liked,
                    mediaKind = kind,
                    hasVideoVersion = true,
                    // No false error on top while music is playing (or
                    // the next source is loading/buffering after a
                    // recovery): a stale failure must not sit over a
                    // track that is audibly fine.
                    errorMessage = if (
                        playing ||
                        playback.phase == PlaybackPhase.LOADING ||
                        playback.phase == PlaybackPhase.BUFFERING
                    ) {
                        null
                    } else {
                        error ?: playback.error?.message
                    },
                )
            }.collect { _state.value = it }
        }
        scope.launch {
            player.state.collect { playback ->
                if (playback.isPlaying &&
                    playback.phase == PlaybackPhase.PLAYING &&
                    transientError.value != null
                ) {
                    transientError.value = null
                }
                // Native player is the volume truth (OS/SMTC changes too).
                if (playback.volume != _volume.value) _volume.value = playback.volume
                if (playback.isMuted != _muted.value) _muted.value = playback.isMuted
                if (playback.volume > 0f) volumeBeforeMute = playback.volume
            }
        }
        scope.launch {
            player.events.collect { event ->
                when (event) {
                    is PlaybackEvent.Ended -> advance(auto = true)
                    is PlaybackEvent.MediaButton -> when (event.button) {
                        PlaybackEvent.MediaButton.Button.NEXT -> next()
                        PlaybackEvent.MediaButton.Button.PREVIOUS -> previous()
                    }
                    is PlaybackEvent.Failed -> recoverAfterFailure(event)
                }
            }
        }
    }

    override fun play(track: LomaTrack, queue: List<LomaTrack>) {
        val playlistQueue = track.isPlaylistQueueTrack
        val seed = track.withoutQueueOriginMarker()
        queueGeneration++
        queueBuildJob?.cancel()
        queueExtendAttemptedAt = -1
        if (playlistQueue) {
            // Closed queue: the playlist, in its order, nothing else.
            val tracks = queue.ifEmpty { listOf(track) }
                .map { it.withoutQueueOriginMarker() }
            val index = tracks.indexOfFirst { it.id == seed.id }
                .coerceAtLeast(0)
            this.queue.setQueue(tracks, index, QueueOrigin.PLAYLIST)
        } else {
            // Search/home/library start: only the chosen track is
            // queued now (playback never waits for recommendations);
            // the recommendation queue is built behind it and
            // appended. The passed list is deliberately not the queue.
            this.queue.setQueue(
                listOf(seed), 0, QueueOrigin.RECOMMENDATION,
            )
            buildRecommendationQueue(seed, queueGeneration)
        }
        val kind = if (seed.isVideoTrack) MediaKind.VIDEO else MediaKind.AUDIO
        desiredKind.value = kind
        effectiveKind.value = kind
        excludedCandidates.remove(seed.id)
        transientError.value = null
        loadCurrent(positionMs = 0, autoplay = true, notifyStarted = true)
    }

    /**
     * Build/extend the recommendation queue behind the current track.
     * Generation-guarded: a build for a superseded seed is discarded,
     * never appended to the new queue. Failures are silent; extension
     * near the end retries.
     */
    private fun buildRecommendationQueue(seed: LomaTrack, generation: Long) {
        queueBuildJob?.cancel()
        queueBuildJob = scope.launch {
            val added = fetchRecommendations(seed, generation)
            if (added > 0 && generation == queueGeneration) prefetch()
        }
    }

    private suspend fun fetchRecommendations(
        seed: LomaTrack,
        generation: Long,
    ): Int = try {
        val existing = queue.state.value.tracks
        val candidates = recommendationQueue?.invoke(seed, existing)
            ?: defaultRecommendations(seed, existing)
        if (generation != queueGeneration ||
            queue.state.value.origin != QueueOrigin.RECOMMENDATION
        ) {
            0
        } else {
            queue.appendUnique(candidates)
        }
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        0
    }

    /** Catalog fallback when no profile service is wired. */
    private suspend fun defaultRecommendations(
        seed: LomaTrack,
        existing: List<LomaTrack>,
    ): List<LomaTrack> {
        val query = resolveQuery(seed)
        val artist = query.artist.ifBlank { return emptyList() }
        val existingIds = existing.map { it.id }.toSet()
        return backend.search(artist, maxResults = 20, type = SearchType.MUSIC)
            .tracks
            .filter { it.id !in existingIds && sameArtist(it.artistDisplay, artist) }
            .take(10)
    }

    /**
     * Near the end of a recommendation queue, fetch the next page
     * (seeded by the current track). Playlist queues are closed and
     * never extended. Returns tracks added.
     */
    private suspend fun extendRecommendationQueue(force: Boolean): Int {
        val state = queue.state.value
        if (state.origin != QueueOrigin.RECOMMENDATION ||
            state.tracks.isEmpty()
        ) {
            return 0
        }
        val remaining = state.order.size - state.orderPosition
        if (!force && remaining > QUEUE_EXTEND_REMAINING) return 0
        if (!force && queueExtendAttemptedAt >= state.index) return 0
        if (queueBuildJob?.isActive == true) {
            if (!force) return 0
            queueBuildJob?.join()
            if (queue.state.value.order.size - state.orderPosition >
                QUEUE_EXTEND_REMAINING
            ) {
                return 1
            }
        }
        queueExtendAttemptedAt = state.index
        val seed = state.current ?: return 0
        val generation = queueGeneration
        val added = fetchRecommendations(seed, generation)
        if (added > 0 && generation == queueGeneration) prefetch()
        return added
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
        queue.previous()?.let {
            transientError.value = null
            loadCurrent(positionMs = 0, autoplay = true, notifyStarted = true)
        } ?: seekTo(0)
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
        likedIds.update { if (id in it) it - id else it + id }
    }

    override fun switchMediaKind(kind: MediaKind) {
        val track = _state.value.track ?: return
        if (kind == effectiveKind.value && kind == desiredKind.value) return
        desiredKind.value = kind
        effectiveKind.value = kind
        if (kind == MediaKind.VIDEO) excludedCandidates.remove(track.id)
        transientError.value = null
        // Same queue/track; position aligned when the new source is
        // ready (extraction does not rewind); paused stays paused.
        loadCurrent(
            positionMs = _state.value.positionMs,
            autoplay = _state.value.isPlaying,
            alignToCurrentPosition = true,
        )
    }

    override fun setVolume(volume: Float) {
        val clamped = volume.coerceIn(0f, 1f)
        if (clamped > 0f) {
            volumeBeforeMute = clamped
            if (_muted.value) {
                _muted.value = false
                player.setMuted(false)
            }
        }
        _volume.value = clamped
        player.setVolume(clamped)
    }

    override fun toggleMute() {
        if (_muted.value) {
            _muted.value = false
            player.setMuted(false)
            setVolume(volumeBeforeMute.takeIf { it > 0f } ?: 1f)
        } else {
            if (_volume.value > 0f) volumeBeforeMute = _volume.value
            _muted.value = true
            player.setMuted(true)
        }
    }

    private fun advance(auto: Boolean) {
        val next = queue.next(autoAdvance = auto)
        if (next == null) {
            // Recommendation queue ran out: one forced extension
            // before giving up (playlists stay closed and just end).
            val state = queue.state.value
            if (state.origin == QueueOrigin.RECOMMENDATION &&
                state.repeatMode != RepeatMode.ONE &&
                state.tracks.isNotEmpty()
            ) {
                val generation = queueGeneration
                val endedId = state.current?.id
                scope.launch {
                    val added = extendRecommendationQueue(force = true)
                    if (generation != queueGeneration) return@launch
                    if (added > 0 &&
                        queue.state.value.current?.id == endedId
                    ) {
                        advance(auto)
                    } else if (queue.state.value.current?.id == endedId) {
                        player.pause()
                    }
                }
                return
            }
            player.pause()
            return
        }
        // The flip follows the queue: try the desired kind next even
        // if the previous track fell back to audio.
        effectiveKind.value = desiredKind.value
        transientError.value = null
        loadCurrent(positionMs = 0, autoplay = true, notifyStarted = true)
        scope.launch { extendRecommendationQueue(force = false) }
    }

    private fun loadCurrent(
        positionMs: Long,
        autoplay: Boolean,
        attempt: Int = 1,
        alignToCurrentPosition: Boolean = false,
        notifyStarted: Boolean = false,
        allowKindFallback: Boolean = true,
    ) {
        val track = queue.state.value.current ?: return
        val kind = effectiveKind.value
        prefetchJob?.cancel()
        loadJob?.cancel()
        val loadId = ++loadCounter
        lastAutoplay = autoplay
        _state.update { it.copy(isBuffering = true, mediaKind = kind) }
        loadJob = scope.launch {
            var currentAttempt = attempt
            while (true) {
                lastLoadAttempt = currentAttempt
                try {
                    val source = resolveSource(
                        track = track,
                        kind = kind,
                        attempt = currentAttempt,
                        forceFresh = currentAttempt > 1,
                    )
                    if (loadId != loadCounter ||
                        queue.state.value.current?.id != track.id
                    ) return@launch
                    val alignedPosition = if (alignToCurrentPosition &&
                        player.state.value.track?.id == track.id
                    ) {
                        player.state.value.positionMs
                    } else {
                        positionMs
                    }
                    player.load(
                        track = track,
                        source = source,
                        autoplay = autoplay,
                        startPositionMs = alignedPosition.coerceAtLeast(0),
                    )
                    if (player.state.value.error != null) {
                        // Failed event owns recovery; no prefetch/started.
                        return@launch
                    }
                    transientError.value = null
                    if (notifyStarted) onTrackStarted(track)
                    prefetch()
                    return@launch
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    if (loadId != loadCounter) return@launch
                    val retryable = (error as? LomaBackendException)
                        ?.isRetryableExtraction == true
                    if (retryable && currentAttempt < MAX_LOAD_ATTEMPTS) {
                        invalidateSource(track, kind)
                        delay(350L * currentAttempt)
                        if (loadId != loadCounter) return@launch
                        currentAttempt++
                        continue
                    }
                    onLoadExhausted(
                        track = track,
                        kind = kind,
                        positionMs = positionMs,
                        autoplay = autoplay,
                        message = error.message
                            ?: "Não foi possível reproduzir esta música.",
                        allowKindFallback = allowKindFallback,
                    )
                    return@launch
                }
            }
        }
    }

    /** Player refused the extracted source: ladder steps 2 and 3. */
    private fun recoverAfterFailure(event: PlaybackEvent.Failed) {
        if (event.generation == failedGeneration) return
        failedGeneration = event.generation
        val track = queue.state.value.current ?: return
        val kind = effectiveKind.value
        val error = event.error
        val retryable = error.code in RETRYABLE_PLAYER_CODES ||
            error.httpStatus in setOf(401, 403, 410)
        val position = player.state.value.positionMs
        if (!retryable || lastLoadAttempt >= MAX_LOAD_ATTEMPTS) {
            onLoadExhausted(
                track = track,
                kind = kind,
                positionMs = position,
                autoplay = lastAutoplay,
                message = error.message,
                allowKindFallback = true,
                sourceAlreadyLoaded = true,
            )
            return
        }
        val nextAttempt = lastLoadAttempt + 1
        invalidateSource(track, kind)
        if (kind == MediaKind.VIDEO) {
            matchedCache["${track.id}:${kind.wire}"]?.id?.let { refusedId ->
                excludedCandidates.getOrPut(track.id) { mutableSetOf() } += refusedId
            }
            matchedCache.remove("${track.id}:${kind.wire}")
        }
        scope.launch {
            delay(350L * lastLoadAttempt)
            if (queue.state.value.current?.id != track.id) return@launch
            loadCurrent(
                positionMs = position,
                autoplay = lastAutoplay,
                attempt = nextAttempt,
            )
        }
    }

    private fun onLoadExhausted(
        track: LomaTrack,
        kind: MediaKind,
        positionMs: Long,
        autoplay: Boolean,
        message: String,
        allowKindFallback: Boolean,
        sourceAlreadyLoaded: Boolean = false,
    ) {
        // Flip failed before the new source loaded: the previous
        // version is still playing; just revert the presentation.
        val playing = player.state.value
        if (!sourceAlreadyLoaded &&
            playing.track?.id == track.id &&
            playing.kind != kind &&
            playing.phase != PlaybackPhase.ERROR &&
            playing.phase != PlaybackPhase.IDLE
        ) {
            effectiveKind.value = playing.kind
            // The previous version is still playing: no error banner
            // over audible music for a flip that simply did not happen.
            transientError.value = null
            _state.update { it.copy(isBuffering = false) }
            prefetch()
            return
        }
        if (kind == MediaKind.VIDEO && allowKindFallback) {
            effectiveKind.value = MediaKind.AUDIO
            // Audio fallback is loading; only report if that fails too.
            transientError.value = null
            loadCurrent(
                positionMs = positionMs,
                autoplay = autoplay,
                allowKindFallback = false,
            )
            return
        }
        transientError.value = message
        _state.update { it.copy(isBuffering = false) }
    }

    private fun invalidateSource(track: LomaTrack, kind: MediaKind) {
        sourceCache.remove("${track.id}:${kind.wire}")
    }

    private suspend fun resolveSource(
        track: LomaTrack,
        kind: MediaKind,
        attempt: Int = 1,
        forceFresh: Boolean = false,
    ): StreamSource {
        val key = "${track.id}:${kind.wire}"
        if (!forceFresh) {
            sourceCache[key]?.let { cached ->
                if (cached.at.elapsedNow() < SOURCE_TTL) return cached.source
                sourceCache.remove(key)
            }
        }
        val counterpart = resolveCounterpart(track, kind)
        val source = when (kind) {
            MediaKind.AUDIO -> backend.audioStream(
                url = (counterpart ?: track).watchUrl,
                quality = AudioQuality.HIGH,
                alternateClient = attempt >= MAX_LOAD_ATTEMPTS,
            )
            MediaKind.VIDEO -> {
                val clip = counterpart ?: throw LomaBackendException(
                    code = "STREAM_VIDEO_NOT_FOUND",
                    message = "Nenhum videoclipe oficial foi encontrado para esta música.",
                )
                backend.videoStream(
                    url = clip.watchUrl,
                    quality = if (attempt >= MAX_LOAD_ATTEMPTS) {
                        VideoQuality.P720
                    } else {
                        VideoQuality.P1080
                    },
                )
            }
        }
        sourceCache[key] = CachedSource(source, TimeSource.Monotonic.markNow())
        if (sourceCache.size > MAX_CACHED_SOURCES) {
            sourceCache.entries
                .sortedByDescending { it.value.at.elapsedNow() }
                .take(sourceCache.size - MAX_CACHED_SOURCES)
                .forEach { sourceCache.remove(it.key) }
        }
        return source
    }

    /**
     * Matched counterpart identity, or null when no candidate passes
     * scoring (video). Cached per track+kind: the pair, not the queue.
     */
    private suspend fun resolveCounterpart(
        track: LomaTrack,
        kind: MediaKind,
    ): LomaTrack? {
        if (kind == MediaKind.VIDEO && track.isVideoTrack) return track
        if (kind == MediaKind.AUDIO && !track.isVideoTrack) return track

        val key = "${track.id}:${kind.wire}"
        val excluded = excludedCandidates[track.id].orEmpty()
        matchedCache[key]?.takeIf { it.id !in excluded }?.let { return it }

        val query = resolveQuery(track)
        val artist = query.artist
        val title = query.title
        if (artist.isBlank() || title.isBlank()) return null

        // The track already is the official clip (e.g. picked from
        // Clipes search): reuse it instead of searching and then
        // excluding its own id. A "- Topic" static video never passes
        // evaluateClip, so catalog audio cannot sneak in here.
        if (kind == MediaKind.VIDEO && track.id !in excluded &&
            evaluateClip(track, track, excluded, allowSelf = true) != null
        ) {
            matchedCache[key] = track
            return track
        }

        val best = when (kind) {
            MediaKind.VIDEO -> {
                var winner: ScoredCandidate? = null
                // RN phrasings, in order: one phrasing missing the
                // clip must not end the search (STREAM_VIDEO_NOT_FOUND).
                for (suffix in listOf("official music video", "M/V", "")) {
                    val results = backend.search(
                        query = "$artist $title $suffix",
                        maxResults = 15,
                        type = SearchType.VIDEO,
                    ).tracks
                    for (candidate in results) {
                        val scored = evaluateClip(candidate, track, excluded)
                            ?: continue
                        if (winner == null || scored.score > winner.score) {
                            winner = scored
                        }
                    }
                    if ((winner?.similarity ?: 0.0) >= 0.95) break
                }
                winner
            }
            MediaKind.AUDIO -> backend.search(
                query = "$artist $title",
                maxResults = 15,
                type = SearchType.MUSIC,
            ).tracks
                .mapNotNull { evaluateAudio(it, track, excluded) }
                .maxByOrNull { it.score }
        }
        val matched = best?.track ?: return null
        matchedCache[key] = matched
        return matched
    }

    /**
     * Sequential prefetch: current opposite version, then audio+video
     * for the next three queue tracks (shuffle order, repeat-all wrap).
     * Failures silent/uncached; foreground load cancels the window.
     */
    private fun prefetch() {
        prefetchJob?.cancel()
        val queueState = queue.state.value
        val current = queueState.current ?: return
        val upcoming = mutableListOf<LomaTrack>()
        val seenIds = mutableSetOf(current.id)
        var position = queueState.orderPosition
        while (upcoming.size < 3 && queueState.order.isNotEmpty()) {
            position++
            if (position > queueState.order.lastIndex) {
                if (queueState.repeatMode != RepeatMode.ALL) break
                position = 0
            }
            val candidate = queueState.tracks
                .getOrNull(queueState.order[position]) ?: break
            if (seenIds.add(candidate.id)) upcoming += candidate
            if (position == queueState.orderPosition) break
        }
        val opposite = if (effectiveKind.value == MediaKind.AUDIO) {
            MediaKind.VIDEO
        } else {
            MediaKind.AUDIO
        }
        val tasks = buildList {
            add(current to opposite)
            for (track in upcoming) {
                add(track to MediaKind.AUDIO)
                add(track to MediaKind.VIDEO)
            }
        }
        prefetchJob = scope.launch {
            for ((track, kind) in tasks) {
                if (!isActive) return@launch
                runCatching { resolveSource(track, kind) }
            }
        }
    }

    private companion object {
        const val MAX_LOAD_ATTEMPTS = 3
        const val MAX_CACHED_SOURCES = 24
        const val QUEUE_EXTEND_REMAINING = 3
        val SOURCE_TTL = 20.minutes
        val RETRYABLE_PLAYER_CODES = setOf(
            "STREAM_URL_EXPIRED",
            "PLAYER_LOAD_ERROR",
            "PLAYER_LOAD_TIMEOUT",
            "YTDLP_AUTH_REQUIRED",
            "YTDLP_PROVIDER_BLOCKED",
        )
    }
}

// ------------------------------------------------------------ matching
// Port of the RN scoring (audioSourceService.evaluateClipDetailed +
// sourceIdentity.publisherEvidence + artistService.normalizeName /
// cleanTitleText). Thresholds: similarity >= 0.8, known publisher,
// duration within 90 s (clip) / 45 s (audio), variants blocked.

private data class ScoredCandidate(
    val track: LomaTrack,
    val score: Int,
    val similarity: Double,
)

private val LomaTrack.isVideoTrack: Boolean
    get() = resultType == "video" || videoType == "MUSIC_VIDEO_TYPE_OMV"

private val LomaTrack.watchUrl: String
    get() = uri.ifBlank { "https://www.youtube.com/watch?v=$id" }

private val LomaTrack.durationSec: Double
    get() = durationSeconds?.takeIf { it > 0 } ?: parseDurationText(durationText)

private fun parseDurationText(text: String?): Double {
    val parts = text?.trim()?.split(":")?.map { it.toDoubleOrNull() ?: return 0.0 }
        ?: return 0.0
    return when (parts.size) {
        2 -> parts[0] * 60 + parts[1]
        3 -> parts[0] * 3600 + parts[1] * 60 + parts[2]
        else -> parts.firstOrNull() ?: 0.0
    }
}

private val CLIP_TITLE = Regex(
    """\b(official\s*(music\s*)?(video|clip)|official\s*m/?v|vídeo\s*oficial|""" +
        """clipe\s*oficial|clip\s*oficial|videoclipe|music\s*(video|clip)|m/?v)\b""",
    RegexOption.IGNORE_CASE,
)
private val AUDIO_ONLY_TITLE = Regex(
    """\b(official\s*audio|áudio\s*oficial|lyrics?|letra|visuali[sz]er|""" +
        """art\s*track|audio\s*only)\b""",
    RegexOption.IGNORE_CASE,
)
private val VARIANT_PATTERNS = listOf(
    Regex("""\b(live|ao\s*vivo|aovivo|in\s*concert|concert|fancam|performance|perfomance)\b""", RegexOption.IGNORE_CASE),
    Regex("""\b(cover|covered\s*by|tribute|paródia)\b""", RegexOption.IGNORE_CASE),
    Regex("""\b(remix|rmx|bootleg|mashup|medley|flip)\b""", RegexOption.IGNORE_CASE),
    Regex("""\b(sped\s*up|speed\s*up|nightcore|daycore|chipmunk)\b""", RegexOption.IGNORE_CASE),
    Regex("""\b(slowed(\s*\+\s*reverb)?|reverb|8d(\s*audio)?)\b""", RegexOption.IGNORE_CASE),
    Regex("""\b(instrumental|karaoke|backing\s*track|playback)\b""", RegexOption.IGNORE_CASE),
    Regex("""\b(acoustic|unplugged|piano\s*version)\b""", RegexOption.IGNORE_CASE),
    Regex("""\b(dance\s*practice|behind\s*the\s*scenes|making\s*of|reaction|tutorial|lesson)\b""", RegexOption.IGNORE_CASE),
)
private val KNOWN_LABELS = setOf(
    "hybelabels", "smtown", "jypentertainment", "ygentertainment", "1thek",
    "1thekoriginals", "sonymusic", "sonymusicbrasil", "warnermusic",
    "warnermusicbrasil", "universalmusic", "universalmusicbrasil",
    "gr6explode", "kqentertainment", "starship", "stoneentertainment",
    "ponycanyon", "avex", "avextrax",
)
private val LABEL_HINT = Regex(
    """\b(labels?|records?|entertainment|music\s*group|studios?|company|tv|network|media|distribui\w*)\b""",
    RegexOption.IGNORE_CASE,
)
private val TOPIC_CHANNEL = Regex(
    """^(.*?)\s*(?:[-–—−]\s*|\s+)topic(?:\s*\(\d+\))?\s*$""",
    RegexOption.IGNORE_CASE,
)
private val ORGANIZATION_HINT = Regex(
    """\b(labels?|records?|entertainment|music\s*group|studios?|company|vevo|official|topic)\b""",
    RegexOption.IGNORE_CASE,
)

/** Accent/case/punctuation-insensitive name; other scripts kept. */
private fun normalizeName(raw: String?): String {
    val accents = mapOf(
        'à' to 'a', 'á' to 'a', 'â' to 'a', 'ã' to 'a', 'ä' to 'a', 'å' to 'a',
        'è' to 'e', 'é' to 'e', 'ê' to 'e', 'ë' to 'e',
        'ì' to 'i', 'í' to 'i', 'î' to 'i', 'ï' to 'i',
        'ò' to 'o', 'ó' to 'o', 'ô' to 'o', 'õ' to 'o', 'ö' to 'o',
        'ù' to 'u', 'ú' to 'u', 'û' to 'u', 'ü' to 'u',
        'ç' to 'c', 'ñ' to 'n', 'ý' to 'y', 'ÿ' to 'y',
    )
    return (raw ?: "").lowercase()
        .map { accents[it] ?: it }
        .joinToString("") { if (it.isLetterOrDigit()) it.toString() else " " }
        .split(' ')
        .filter { it.isNotBlank() }
        .joinToString(" ")
}

private fun cleanTitle(raw: String): String {
    var text = raw.trim()
    val artifacts = listOf(
        "videoclipe oficial", "clipe oficial", "vídeo oficial",
        "video oficial", "áudio oficial", "audio oficial",
        "official music video", "official mv", "music video",
        "official video", "official audio", "lyric video",
        "official lyric video", "audio only", "official 4k", "4k", "hd",
    )
    for (artifact in artifacts) {
        text = text.replace(artifact, " ", ignoreCase = true)
    }
    return text
        .replace(Regex("""\bm/?v\b""", RegexOption.IGNORE_CASE), " ")
        .replace(Regex("""[()\[\]]"""), " ")
        .replace(Regex("""\s+"""), " ")
        .trim(' ', '-', '–', '—', '|', ':', '·', '•')
}

private fun sameArtist(a: String?, b: String?): Boolean {
    // RN artistNames: the raw name, the name without parentheses and
    // each parenthetical alias ("ILLIT (아일릿)" matches either form).
    fun names(raw: String?): Set<String> {
        val value = raw ?: ""
        val forms = listOf(
            value,
            value.replace(Regex("""\([^)]*\)"""), " "),
        ) + Regex("""\(([^)]+)\)""").findAll(value).map { it.groupValues[1] }
        return forms.flatMap {
            it.split(Regex("""\s+(feat\.?|ft\.?|featuring|&)\s+""", RegexOption.IGNORE_CASE))
        }.map { normalizeName(it).removePrefix("the ").replace(" ", "") }
            .filter { it.isNotBlank() }
            .toSet()
    }
    val left = names(a)
    return left.isNotEmpty() && names(b).any { it in left }
}

private data class TrackQuery(val artist: String, val title: String)

/** Parse "ARTIST - SONG" / "ARTIST 'SONG' Official MV" video titles. */
private fun parseArtistTitle(rawTitle: String): TrackQuery? {
    val title = rawTitle
        .replace(
            Regex(
                """^\s*\[(mv|m/v|official\s*(video|mv)|clipe\s*oficial)\]\s*""",
                RegexOption.IGNORE_CASE,
            ),
            "",
        )
        .trim()
    fun build(artistSegment: String, titleSegment: String): TrackQuery? {
        val artist = artistSegment
            .split(Regex("""\s+(feat\.?|ft\.?|featuring)\s+""", RegexOption.IGNORE_CASE))
            .firstOrNull()?.replace(Regex("""\s*\([^)]*\)\s*"""), " ")?.trim()
            .orEmpty()
        val song = cleanTitle(titleSegment)
        return if (artist.isBlank() || song.isBlank()) null
        else TrackQuery(artist, song)
    }
    val quoted = Regex("""^\s*(.+?)\s*["“]([^"”]+)["”]""").find(title)
        ?: Regex("""^\s*(.+?)\s*[「『]([^」』]+)[」』]""").find(title)
        ?: Regex("""^\s*(.+?)\s+'([^']+)'""").find(title)
    if (quoted != null) {
        val candidate = build(quoted.groupValues[1], quoted.groupValues[2])
        // The artist cannot be just the label channel
        // ("HYBE LABELS 'Magnetic'").
        if (candidate != null &&
            !ORGANIZATION_HINT.containsMatchIn(candidate.artist)
        ) {
            return candidate
        }
    }
    val separator = Regex("""^\s*(.+?)\s*(?:-\s|–\s|—\s|_\s|\|\s?)\s*(.+?)\s*$""")
        .find(title) ?: return null
    val left = separator.groupValues[1].trim()
    val right = separator.groupValues[2].trim()
    if (!ORGANIZATION_HINT.containsMatchIn(left)) {
        build(left, right)?.let { return it }
    }
    // Inverted "SONG - ARTIST" when the left side is an organization.
    return build(right, left) ?: build(left, right)
}

/**
 * Identification query for a track, RN resolveQuery: catalog songs
 * already carry artist/title; video results carry the channel as
 * "artist" and "Artist - Song (Official Video)" as title, which must
 * be parsed before searching for the counterpart.
 */
private fun resolveQuery(track: LomaTrack): TrackQuery {
    if (track.resultType == "song" &&
        track.artistDisplay.isNotBlank() && track.title.isNotBlank()
    ) {
        return TrackQuery(track.artistDisplay.trim(), cleanTitle(track.title))
    }
    val parsed = parseArtistTitle(track.title)
    val channel = track.channel?.takeIf { it.isNotBlank() }
        ?: track.uploader?.takeIf { it.isNotBlank() } ?: ""
    var artist = parsed?.artist
        ?: track.artistDisplay.trim().takeIf {
            it.isNotBlank() && !it.equals("Desconhecido", ignoreCase = true)
        } ?: ""
    TOPIC_CHANNEL.find(artist)?.let { artist = it.groupValues[1].trim() }
    if (artist.isBlank() && channel.isNotBlank() &&
        !ORGANIZATION_HINT.containsMatchIn(channel)
    ) {
        artist = TOPIC_CHANNEL.find(channel)?.groupValues?.get(1)?.trim()
            ?: channel.trim()
    }
    val title = parsed?.title ?: cleanTitle(track.title)
    return TrackQuery(artist.trim(), title.trim())
}

private fun textSimilarity(aRaw: String, bRaw: String): Double {
    val a = normalizeName(aRaw)
    val b = normalizeName(bRaw)
    if (a.isBlank() || b.isBlank()) return 0.0
    if (a == b) return 1.0
    val tokensA = a.split(' ').toSet()
    val tokensB = b.split(' ').toSet()
    val intersection = tokensA.count { it in tokensB }
    return 2.0 * intersection / (tokensA.size + tokensB.size)
}

private fun hasBlockedVariant(candidateTitle: String, queryTitle: String): Boolean =
    VARIANT_PATTERNS.any { pattern ->
        pattern.containsMatchIn(candidateTitle) &&
            !pattern.containsMatchIn(queryTitle)
    }

private data class PublisherEvidence(
    val score: Int?,
    val artistMatches: Boolean,
)

/**
 * Publisher evidence, RN sourceIdentity.publisherEvidence:
 * VEVO 34, official 32, artist 30, label 26, else unknown. A
 * "- Topic" channel is the static catalog-audio video, never a clip.
 */
private fun publisherEvidence(
    candidate: LomaTrack,
    artist: String,
): PublisherEvidence {
    val channel = candidate.channel?.takeIf { it.isNotBlank() }
        ?: candidate.uploader?.takeIf { it.isNotBlank() }
        ?: candidate.artistDisplay
    if (TOPIC_CHANNEL.containsMatchIn(channel.trim())) {
        return PublisherEvidence(null, false)
    }
    val normalized = normalizeName(channel)
    if (normalized.isBlank()) return PublisherEvidence(null, false)
    val stripped = normalized
        .replace(
            Regex("""\s*(vevo|official(\s*(channel|artist|music))?|oficial|music|records?|entertainment|label)$"""),
            "",
        )
        .trim()
    if (artist.isNotBlank() &&
        sameArtist(stripped.ifBlank { normalized }, artist)
    ) {
        val score = when {
            normalized.endsWith("vevo") -> 34
            "official" in normalized || "oficial" in normalized -> 32
            else -> 30
        }
        return PublisherEvidence(score, true)
    }
    val label = normalized.replace(" ", "") in KNOWN_LABELS ||
        LABEL_HINT.containsMatchIn(normalized)
    return PublisherEvidence(if (label) 26 else null, false)
}

/** RN titleAlternatives: clean, without parentheses, each parenthetical. */
private fun titleAlternatives(raw: String): List<String> {
    val clean = cleanTitle(raw)
    return (listOf(
        clean,
        clean.replace(Regex("""\([^)]*\)"""), " ").trim(),
    ) + Regex("""\(([^)]+)\)""").findAll(clean).map { it.groupValues[1] })
        .filter { it.isNotBlank() }
}

private fun titleSimilarity(candidate: LomaTrack, track: LomaTrack): Double {
    val query = resolveQuery(track)
    val parsed = parseArtistTitle(candidate.title)
    val candidateTitle = if (parsed != null &&
        sameArtist(parsed.artist, query.artist)
    ) {
        parsed.title
    } else {
        candidate.title
    }
    val prefix = normalizeName(query.artist) + " "
    val names = titleAlternatives(candidateTitle).map { name ->
        val normalized = normalizeName(name)
        if (normalized.startsWith(prefix)) {
            normalized.removePrefix(prefix)
        } else {
            name
        }
    }
    val expected = titleAlternatives(query.title)
    if (names.isEmpty() || expected.isEmpty()) return 0.0
    return names.maxOf { name ->
        expected.maxOf { textSimilarity(name, it) }
    }
}

private fun evaluateClip(
    candidate: LomaTrack,
    track: LomaTrack,
    excluded: Set<String>,
    allowSelf: Boolean = false,
): ScoredCandidate? {
    if (!Regex("""[A-Za-z0-9_-]{11}""").matches(candidate.id)) return null
    if (candidate.id in excluded) return null
    if (candidate.id == track.id && !allowSelf) return null
    if (candidate.isLive) return null
    if (candidate.videoType == "MUSIC_VIDEO_TYPE_ATV" ||
        candidate.resultType == "song" ||
        AUDIO_ONLY_TITLE.containsMatchIn(candidate.title)
    ) return null
    if (candidate.videoType != "MUSIC_VIDEO_TYPE_OMV" &&
        !CLIP_TITLE.containsMatchIn(candidate.title)
    ) return null
    val query = resolveQuery(track)
    if (hasBlockedVariant(candidate.title, query.title)) return null
    val publisher = publisherEvidence(candidate, query.artist)
    var publisherScore = publisher.score
    // A verified channel whose name is not the artist in Latin script
    // (label imprint, localized artist name) is still official
    // evidence when the title declares a clip; the artist-in-title
    // check below still has to pass.
    if (publisherScore == null && candidate.channelIsVerified &&
        (candidate.videoType == "MUSIC_VIDEO_TYPE_OMV" ||
            CLIP_TITLE.containsMatchIn(candidate.title))
    ) {
        publisherScore = 28
    }
    if (publisherScore == null) return null
    val parsed = parseArtistTitle(candidate.title)
    val artistMatches = publisher.artistMatches ||
        (parsed != null && sameArtist(parsed.artist, query.artist)) ||
        sameArtist(candidate.artistDisplay, query.artist) ||
        normalizeName(candidate.title)
            .startsWith(normalizeName(query.artist) + " ")
    if (!artistMatches) return null
    val similarity = titleSimilarity(candidate, track)
    if (similarity < 0.8) return null
    val difference = if (candidate.durationSec > 0 && track.durationSec > 0) {
        abs(candidate.durationSec - track.durationSec)
    } else {
        0.0
    }
    // Clips with a long intro/outro run well past the song; an exact
    // title from a strong publisher is not a different song for that.
    val durationLimit = if (similarity >= 0.95 && publisherScore >= 30) {
        180.0
    } else {
        90.0
    }
    if (difference > durationLimit) return null
    val score = (similarity * 50 + publisherScore + 10 -
        minOf(difference / 4, 20.0)).roundToInt()
    return ScoredCandidate(candidate, score, similarity)
}

private fun evaluateAudio(
    candidate: LomaTrack,
    track: LomaTrack,
    excluded: Set<String>,
): ScoredCandidate? {
    if (!Regex("""[A-Za-z0-9_-]{11}""").matches(candidate.id)) return null
    if (candidate.id in excluded || candidate.isLive) return null
    val query = resolveQuery(track)
    if (hasBlockedVariant(candidate.title, query.title)) return null
    if (!sameArtist(candidate.artistDisplay, query.artist)) return null
    val similarity = titleSimilarity(candidate, track)
    if (similarity < 0.8) return null
    val difference = if (candidate.durationSec > 0 && track.durationSec > 0) {
        abs(candidate.durationSec - track.durationSec)
    } else {
        0.0
    }
    if (difference > 45) return null
    val catalogBonus = when {
        candidate.videoType == "MUSIC_VIDEO_TYPE_ATV" ||
            candidate.resultType == "song" -> 30
        candidate.videoType == "MUSIC_VIDEO_TYPE_OMV" -> 0
        else -> 15
    }
    val score = (similarity * 50 + catalogBonus + 10 -
        minOf(difference / 2, 20.0)).roundToInt()
    return ScoredCandidate(candidate, score, similarity)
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

class UnavailableUiPlaybackController : UiPlaybackController, PlayerVolumeControl {
    override val state = MutableStateFlow(
        PlayerUiState(errorMessage = "Player nativo não ligado nesta plataforma."),
    )
    override val volume = MutableStateFlow(1f)
    override val muted = MutableStateFlow(false)
    override fun play(track: LomaTrack, queue: List<LomaTrack>) = Unit
    override fun togglePlayPause() = Unit
    override fun next() = Unit
    override fun previous() = Unit
    override fun seekTo(positionMs: Long) = Unit
    override fun setShuffle(enabled: Boolean) = Unit
    override fun cycleRepeat() = Unit
    override fun toggleLike() = Unit
    override fun switchMediaKind(kind: MediaKind) = Unit
    override fun setVolume(volume: Float) = Unit
    override fun toggleMute() = Unit
}
