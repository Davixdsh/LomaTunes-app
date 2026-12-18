package com.lomatunes.domain

import com.lomatunes.models.LomaTrack
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlin.random.Random

/**
 * Pure queue logic shared by both platforms (no player, no backend).
 *
 * Rules carried over from the RN apps:
 * - A playlist queue is closed: it follows the playlist order exactly
 *   and recommendations are never mixed into it.
 * - Every other start (search, home, favorites, history) seeds a
 *   recommendation queue built/appended by the playback layer; the
 *   search-result list itself is never the queue.
 * - Only audio<->video pairs are cached elsewhere; queue, order and
 *   positions are session state and are not persisted by this layer.
 * - Repeat-one replays the same track; shuffle keeps the current track
 *   first and is reproducible for a given seed (tests, restore).
 */

enum class RepeatMode { OFF, ALL, ONE }

/** Where the queue came from; only [PLAYLIST] is a closed queue. */
enum class QueueOrigin { RECOMMENDATION, PLAYLIST }

/**
 * Origin marker carried in [LomaTrack.extra] from the playlist screen
 * to the playback layer. The UI contract only has play(track, queue),
 * so this is how a playlist start is told apart from a search/home
 * start; the playback layer strips it before queueing/persisting.
 */
const val QUEUE_ORIGIN_MARKER = "lomaQueueOrigin"

fun LomaTrack.withPlaylistQueueOrigin(): LomaTrack =
    copy(extra = extra + (QUEUE_ORIGIN_MARKER to JsonPrimitive("playlist")))

val LomaTrack.isPlaylistQueueTrack: Boolean
    get() = (extra[QUEUE_ORIGIN_MARKER] as? JsonPrimitive)
        ?.contentOrNull == "playlist"

fun LomaTrack.withoutQueueOriginMarker(): LomaTrack =
    if (QUEUE_ORIGIN_MARKER in extra) {
        copy(extra = extra - QUEUE_ORIGIN_MARKER)
    } else {
        this
    }

data class QueueState(
    val tracks: List<LomaTrack> = emptyList(),
    val index: Int = -1,
    val repeatMode: RepeatMode = RepeatMode.OFF,
    val shuffle: Boolean = false,
    val origin: QueueOrigin = QueueOrigin.RECOMMENDATION,
    /** Play order as indices into [tracks]; identity when not shuffled. */
    val order: List<Int> = emptyList(),
    val orderPosition: Int = -1
) {
    val current: LomaTrack? get() = tracks.getOrNull(index)
    val hasNext: Boolean
        get() = orderPosition in 0 until order.lastIndex ||
            (repeatMode == RepeatMode.ALL && tracks.isNotEmpty())
    val hasPrevious: Boolean get() = orderPosition > 0
}

class QueueController(
    private val random: Random = Random.Default
) {
    private val _state = MutableStateFlow(QueueState())
    val state: StateFlow<QueueState> = _state.asStateFlow()

    /** Replace the queue and start at [startIndex] (clamped). */
    fun setQueue(
        tracks: List<LomaTrack>,
        startIndex: Int = 0,
        origin: QueueOrigin = QueueOrigin.RECOMMENDATION
    ) {
        val previous = _state.value
        val index = if (tracks.isEmpty()) -1
        else startIndex.coerceIn(0, tracks.lastIndex)
        val order = buildOrder(tracks.size, index, previous.shuffle)
        _state.value = previous.copy(
            tracks = tracks,
            index = index,
            origin = origin,
            order = order,
            orderPosition = order.indexOf(index)
        )
    }

    /**
     * Append recommendation candidates, skipping videos and recordings
     * (same artist+title, so audio/clip versions) already in the queue.
     * Returns how many were added. Playlist queues never call this.
     */
    fun appendUnique(candidates: List<LomaTrack>): Int {
        val current = _state.value
        if (current.origin == QueueOrigin.PLAYLIST || candidates.isEmpty()) {
            return 0
        }
        val seenIds = current.tracks.map { it.id }.toMutableSet()
        val seenRecordings = current.tracks
            .mapNotNull { recordingKey(it) }.toMutableSet()
        val additions = candidates.filter { track ->
            val key = recordingKey(track)
            track.id.isNotBlank() && seenIds.add(track.id) &&
                (key == null || seenRecordings.add(key))
        }
        if (additions.isEmpty()) return 0
        val tracks = current.tracks + additions
        _state.value = current.copy(
            tracks = tracks,
            // Appended tracks join the end of the play order, shuffled
            // or not, without disturbing what is already queued.
            order = current.order + (current.tracks.size until tracks.size)
        )
        return additions.size
    }

    private fun recordingKey(track: LomaTrack): String? {
        fun fold(raw: String) = raw.lowercase()
            .filter { it.isLetterOrDigit() || it.isWhitespace() }
            .split(' ').filter { it.isNotBlank() }.joinToString(" ")
        val artist = fold(track.artistDisplay)
        val title = fold(track.title)
        return if (artist.isBlank() || title.isBlank()) null
        else "$artist::$title"
    }

    fun playAt(index: Int): LomaTrack? {
        val current = _state.value
        if (index !in current.tracks.indices) return null
        _state.value = current.copy(
            index = index,
            orderPosition = current.order.indexOf(index)
                .takeIf { it >= 0 } ?: current.orderPosition
        )
        return current.tracks[index]
    }

    /** Next track, or null at the end (repeat OFF). Repeat ONE returns current. */
    fun next(autoAdvance: Boolean = false): LomaTrack? {
        val current = _state.value
        if (current.tracks.isEmpty()) return null
        if (autoAdvance && current.repeatMode == RepeatMode.ONE) {
            return current.current
        }
        val nextPosition = current.orderPosition + 1
        if (nextPosition <= current.order.lastIndex) {
            return moveToOrderPosition(nextPosition)
        }
        if (current.repeatMode == RepeatMode.ALL) {
            // Reshuffle on wrap so a shuffled queue does not repeat its
            // exact order forever; keep it simple and deterministic-ish.
            val order = buildOrder(current.tracks.size, -1, current.shuffle)
            _state.value = current.copy(order = order, orderPosition = -1)
            return moveToOrderPosition(0)
        }
        return null
    }

    fun previous(): LomaTrack? {
        val current = _state.value
        if (current.orderPosition <= 0) return null
        return moveToOrderPosition(current.orderPosition - 1)
    }

    fun setRepeatMode(mode: RepeatMode) {
        _state.value = _state.value.copy(repeatMode = mode)
    }

    fun setShuffle(enabled: Boolean) {
        val current = _state.value
        if (current.shuffle == enabled) return
        val order = buildOrder(current.tracks.size, current.index, enabled)
        _state.value = current.copy(
            shuffle = enabled,
            order = order,
            orderPosition = order.indexOf(current.index)
        )
    }

    /** Append without disturbing the current track/order position. */
    fun enqueue(track: LomaTrack) {
        val current = _state.value
        val tracks = current.tracks + track
        _state.value = current.copy(
            tracks = tracks,
            order = current.order + tracks.lastIndex,
            index = if (current.index < 0) 0 else current.index,
            orderPosition = if (current.orderPosition < 0) 0
            else current.orderPosition
        )
    }

    fun removeAt(index: Int) {
        val current = _state.value
        if (index !in current.tracks.indices) return
        val tracks = current.tracks.toMutableList().apply { removeAt(index) }
        val newIndex = when {
            tracks.isEmpty() -> -1
            index < current.index -> current.index - 1
            index == current.index -> index.coerceAtMost(tracks.lastIndex)
            else -> current.index
        }
        val order = buildOrder(tracks.size, newIndex, current.shuffle)
        _state.value = current.copy(
            tracks = tracks,
            index = newIndex,
            order = order,
            orderPosition = order.indexOf(newIndex)
        )
    }

    fun clear() {
        _state.value = QueueState(
            repeatMode = _state.value.repeatMode,
            shuffle = _state.value.shuffle
        )
    }

    private fun moveToOrderPosition(position: Int): LomaTrack? {
        val current = _state.value
        val index = current.order.getOrNull(position) ?: return null
        _state.value = current.copy(index = index, orderPosition = position)
        return current.tracks.getOrNull(index)
    }

    /** Identity order, or shuffled with [pinnedIndex] first. */
    private fun buildOrder(size: Int, pinnedIndex: Int, shuffle: Boolean): List<Int> {
        if (size <= 0) return emptyList()
        if (!shuffle) return (0 until size).toList()
        val rest = (0 until size).filter { it != pinnedIndex }.shuffled(random)
        return if (pinnedIndex in 0 until size) listOf(pinnedIndex) + rest else rest
    }
}
