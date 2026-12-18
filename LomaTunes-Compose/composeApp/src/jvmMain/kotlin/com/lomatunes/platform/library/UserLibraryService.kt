/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.models.LomaTrack
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** A track with its local play count (Profile stats / most played). */
data class PlayedTrack(
    val track: LomaTrack,
    val count: Int,
    val lastPlayedAt: Long,
)

/**
 * Favorites, listening history, play counts and recent searches.
 * Persistent and offline-first, scoped like playlists: guest data merges
 * into the account scope on sign-in instead of disappearing. This is user
 * data — cache maintenance never touches it.
 */
class UserLibraryService(
    private val paths: LibraryPaths,
    private val scopeProvider: () -> String = { GUEST_SCOPE },
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private var loadedScope: String? = null
    private var playCounts: Map<String, PlayedTrack> = emptyMap()
    private var corrupt = false

    private val _favorites = MutableStateFlow<List<LomaTrack>>(emptyList())
    val favorites: StateFlow<List<LomaTrack>> = _favorites.asStateFlow()

    private val _history = MutableStateFlow<List<LomaTrack>>(emptyList())
    val history: StateFlow<List<LomaTrack>> = _history.asStateFlow()

    private val _recentSearches = MutableStateFlow<List<String>>(emptyList())
    val recentSearches: StateFlow<List<String>> = _recentSearches.asStateFlow()

    private fun storeFor(scope: String) =
        AtomicJsonStore(File(paths.scopeDir(scope), "user-library.json"))

    private fun currentScope(): String = scopeProvider().trim().ifBlank { GUEST_SCOPE }

    suspend fun refresh() {
        mutex.withLock { loadLocked() }
    }

    private suspend fun loadLocked() {
        val scope = currentScope()
        if (scope != GUEST_SCOPE) mergeGuestLocked(scope)
        when (val result = storeFor(scope).read()) {
            is AtomicJsonStore.ReadResult.Ok -> applyRoot(result.root)
            AtomicJsonStore.ReadResult.Missing -> applyRoot(null)
            AtomicJsonStore.ReadResult.Corrupt -> {
                applyRoot(null)
                corrupt = true
            }
        }
        loadedScope = scope
    }

    private fun applyRoot(root: JsonObject?) {
        corrupt = false
        _favorites.value = root?.let { TrackCodec.decodeList(it.arr("favorites")) } ?: emptyList()
        _history.value = root?.let { TrackCodec.decodeList(it.arr("history")) } ?: emptyList()
        _recentSearches.value = root?.arr("recentSearches")?.strings() ?: emptyList()
        playCounts = root?.arr("playCounts")?.objects()?.mapNotNull { item ->
            val track = item.obj("track")?.let { TrackCodec.decode(it) } ?: return@mapNotNull null
            track.id to PlayedTrack(
                track = track,
                count = (item.long("count") ?: 0L).toInt().coerceAtLeast(0),
                lastPlayedAt = item.long("lastPlayedAt") ?: 0L,
            )
        }?.toMap() ?: emptyMap()
    }

    private suspend fun mergeGuestLocked(scope: String) {
        val guestStore = storeFor(GUEST_SCOPE)
        val guestRoot = (guestStore.read() as? AtomicJsonStore.ReadResult.Ok)?.root ?: return
        val accountStore = storeFor(scope)
        val accountRoot = (accountStore.read() as? AtomicJsonStore.ReadResult.Ok)?.root

        fun tracks(root: JsonObject?, key: String): List<LomaTrack> =
            root?.let { TrackCodec.decodeList(it.arr(key)) } ?: emptyList()

        val favorites = (tracks(accountRoot, "favorites") + tracks(guestRoot, "favorites"))
            .distinctBy { it.id }
        val history = (tracks(guestRoot, "history") + tracks(accountRoot, "history"))
            .distinctBy { it.id }.take(MAX_HISTORY)
        val searches = ((accountRoot?.arr("recentSearches")?.strings() ?: emptyList()) +
            (guestRoot.arr("recentSearches").strings()))
            .distinctBy { it.lowercase() }.take(MAX_SEARCHES)

        fun counts(root: JsonObject?): Map<String, PlayedTrack> =
            root?.arr("playCounts")?.objects()?.mapNotNull { item ->
                val track = item.obj("track")?.let { TrackCodec.decode(it) }
                    ?: return@mapNotNull null
                track.id to PlayedTrack(
                    track,
                    (item.long("count") ?: 0L).toInt().coerceAtLeast(0),
                    item.long("lastPlayedAt") ?: 0L,
                )
            }?.toMap() ?: emptyMap()

        val mergedCounts = counts(accountRoot).toMutableMap()
        counts(guestRoot).forEach { (id, guest) ->
            val existing = mergedCounts[id]
            mergedCounts[id] = if (existing == null) guest else PlayedTrack(
                track = if (guest.lastPlayedAt > existing.lastPlayedAt) guest.track else existing.track,
                count = existing.count + guest.count,
                lastPlayedAt = maxOf(existing.lastPlayedAt, guest.lastPlayedAt),
            )
        }

        accountStore.write(
            buildRoot(favorites, history, searches, mergedCounts.values.toList()),
        )
        guestStore.delete()
    }

    private fun buildRoot(
        favorites: List<LomaTrack>,
        history: List<LomaTrack>,
        searches: List<String>,
        counts: List<PlayedTrack>,
    ): JsonObject = buildJsonObject {
        put("version", 1)
        putJsonArray("favorites") { favorites.forEach { add(TrackCodec.encode(it)) } }
        putJsonArray("history") { history.forEach { add(TrackCodec.encode(it)) } }
        putJsonArray("recentSearches") { searches.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } }
        putJsonArray("playCounts") {
            counts.forEach { played ->
                add(buildJsonObject {
                    put("track", TrackCodec.encode(played.track))
                    put("count", played.count)
                    put("lastPlayedAt", played.lastPlayedAt)
                })
            }
        }
    }

    private suspend fun ensureLoadedLocked() {
        if (loadedScope != currentScope()) loadLocked()
        check(!corrupt) { "A biblioteca local está corrompida e não foi alterada." }
    }

    private suspend fun persistLocked() {
        storeFor(loadedScope ?: currentScope()).write(
            buildRoot(
                _favorites.value, _history.value, _recentSearches.value,
                playCounts.values.sortedByDescending { it.lastPlayedAt }.take(MAX_PLAY_COUNTS),
            ),
        )
    }

    // ------------------------------------------------------------ Favorites

    fun isFavorite(trackId: String): Boolean =
        _favorites.value.any { it.id == trackId }

    /** Returns the new favorite state. */
    suspend fun toggleFavorite(track: LomaTrack): Boolean {
        var nowFavorite = false
        mutex.withLock {
            ensureLoadedLocked()
            nowFavorite = !isFavorite(track.id)
            _favorites.value = if (nowFavorite) {
                listOf(track) + _favorites.value.filterNot { it.id == track.id }
            } else {
                _favorites.value.filterNot { it.id == track.id }
            }
            persistLocked()
        }
        return nowFavorite
    }

    suspend fun addFavorite(track: LomaTrack) {
        if (!isFavorite(track.id)) toggleFavorite(track)
    }

    suspend fun removeFavorite(trackId: String) {
        mutex.withLock {
            ensureLoadedLocked()
            _favorites.value = _favorites.value.filterNot { it.id == trackId }
            persistLocked()
        }
    }

    // -------------------------------------------------------------- History

    /** Record a play: history (deduped, newest first) + play count. */
    suspend fun recordPlay(track: LomaTrack) {
        mutex.withLock {
            ensureLoadedLocked()
            _history.value = (listOf(track) + _history.value.filterNot { it.id == track.id })
                .take(MAX_HISTORY)
            val previous = playCounts[track.id]
            playCounts = playCounts + (track.id to PlayedTrack(
                track = track,
                count = (previous?.count ?: 0) + 1,
                lastPlayedAt = clock(),
            ))
            persistLocked()
        }
    }

    suspend fun clearHistory() {
        mutex.withLock {
            ensureLoadedLocked()
            _history.value = emptyList()
            persistLocked()
        }
    }

    fun mostPlayed(limit: Int = 50): List<PlayedTrack> =
        playCounts.values
            .sortedWith(compareByDescending<PlayedTrack> { it.count }.thenByDescending { it.lastPlayedAt })
            .take(limit)

    fun totalPlays(): Int = playCounts.values.sumOf { it.count }

    // -------------------------------------------------------------- Searches

    suspend fun recordSearch(query: String) {
        val clean = query.trim()
        if (clean.length < 2) return
        mutex.withLock {
            ensureLoadedLocked()
            _recentSearches.value = (listOf(clean) +
                _recentSearches.value.filterNot { it.equals(clean, ignoreCase = true) })
                .take(MAX_SEARCHES)
            persistLocked()
        }
    }

    suspend fun clearRecentSearches() {
        mutex.withLock {
            ensureLoadedLocked()
            _recentSearches.value = emptyList()
            persistLocked()
        }
    }

    companion object {
        const val MAX_HISTORY = 200
        const val MAX_SEARCHES = 30
        const val MAX_PLAY_COUNTS = 1000
    }
}
