/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.models.LomaTrack
import java.io.File
import java.text.Normalizer
import kotlin.math.abs
import kotlin.math.pow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** Learning signals and their weights (same values as the current app). */
enum class RecommendationSignal(val weight: Double) {
    PLAY(1.0),
    COMPLETE(2.2),
    REPEAT(3.0),
    FAVORITE(5.0),
    PLAYLIST(3.5),
    IMPORT(1.2),
    SEARCH(0.7),
    SKIP(-2.4),
    BLOCKED(-8.0),
    NEUTRAL(0.0),
}

data class ProfileEntry(
    val score: Double = 0.0,
    val count: Int = 0,
    val skips: Int = 0,
    val lastAt: Long = 0L,
    val label: String = "",
)

data class RecentSong(val key: String, val at: Long)

/**
 * Local, offline-first taste profile: decayed aggregates instead of a raw
 * event log, so it learns continuously, stays small and needs no Firebase.
 * Playback, completion, repeats, skips, searches, explicit feedback
 * ("Não recomendar") and playlist membership update the same artist /
 * genre / recording weights the ranking reads. Half-life is 90 days.
 */
data class RecommendationProfile(
    val updatedAt: Long = 0L,
    val artists: Map<String, ProfileEntry> = emptyMap(),
    val genres: Map<String, ProfileEntry> = emptyMap(),
    val tracks: Map<String, ProfileEntry> = emptyMap(),
    val searches: Map<String, ProfileEntry> = emptyMap(),
    val recentSongs: List<RecentSong> = emptyList(),
    /** Song keys the user explicitly blocked ("Não recomendar"). */
    val blockedSongs: Set<String> = emptySet(),
) {
    fun topArtists(limit: Int = 8): List<Pair<String, ProfileEntry>> = top(artists, limit)
    fun topGenres(limit: Int = 8): List<Pair<String, ProfileEntry>> = top(genres, limit)

    private fun top(
        map: Map<String, ProfileEntry>,
        limit: Int,
    ): List<Pair<String, ProfileEntry>> = map.entries
        .filter { it.value.score > 0 }
        .sortedByDescending { it.value.score }
        .take(limit)
        .map { it.key to it.value }
}

/** Lowercase, diacritic-free, punctuation-collapsed comparison form. */
fun normalizeMusicName(value: String?): String {
    if (value.isNullOrBlank()) return ""
    val decomposed = Normalizer.normalize(value, Normalizer.Form.NFD)
    return decomposed
        .replace(Regex("\\p{Mn}+"), "")
        .lowercase()
        .replace(Regex("[^\\p{L}\\p{N}]+"), " ")
        .trim()
        .replace(Regex("\\s+"), " ")
}

/** Artist key: normalized name without channel suffixes (vevo/topic/…). */
fun recommendationArtistKey(track: LomaTrack?): String {
    if (track == null) return ""
    val raw = track.artistDisplay.ifBlank { track.channel ?: track.uploader ?: "" }
    return normalizeMusicName(raw)
        .replace(Regex("\\s+(vevo|official|topic|hq|channel)$"), "")
        .trim()
}

private val versionWords = Regex(
    "\\b(official|audio|video|music|lyric|lyrics|mv|remix|live|cover|version|ver|" +
        "sped up|slowed|instrumental|karaoke)\\b",
)

/**
 * Recording identity (not video): normalized artist + cleaned title, so
 * the audio and the music-video version of one song share a key and are
 * never repeated side by side in a queue / Meu Mix.
 */
fun recommendationSongKey(track: LomaTrack?): String? {
    if (track == null) return null
    var title = track.title
    // "Artist - Title" titles: keep only the title side when it matches.
    val artist = recommendationArtistKey(track)
    if (artist.isNotEmpty() && title.contains(" - ")) {
        val head = normalizeMusicName(title.substringBefore(" - "))
        if (head == artist || artist.contains(head) || head.contains(artist)) {
            title = title.substringAfter(" - ")
        }
    }
    val cleaned = normalizeMusicName(
        title.replace(Regex("\\([^)]*\\)|\\[[^]]*]"), " ")
            .replace(Regex("\\b(feat|ft|featuring)\\b.*$", RegexOption.IGNORE_CASE), " "),
    ).replace(versionWords, " ").replace(Regex("\\s+"), " ").trim()
    if (cleaned.isEmpty()) return null
    return "${artist.ifBlank { "?" }}::$cleaned"
}

/**
 * Genres come only from real genre metadata (categories/tags/extra genre
 * fields). Search text is never treated as a genre.
 */
fun recommendationGenres(track: LomaTrack?): List<String> {
    if (track == null) return emptyList()
    val extraGenres = listOfNotNull(
        (track.extra["genre"] as? kotlinx.serialization.json.JsonPrimitive)?.content,
    ) + ((track.extra["genres"] as? kotlinx.serialization.json.JsonArray)
        ?.strings() ?: emptyList())
    return (extraGenres + track.categories + track.tags)
        .map { normalizeMusicName(it) }
        .filter {
            it.isNotEmpty() && it.length <= 40 &&
                !Regex("\\b(music|song|video|entertainment)\\b").containsMatchIn(it)
        }
        .distinct()
        .take(6)
}

class RecommendationProfileService(
    private val paths: LibraryPaths,
    private val scopeProvider: () -> String = { GUEST_SCOPE },
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private var loadedScope: String? = null

    private val _profile = MutableStateFlow(RecommendationProfile())
    val profile: StateFlow<RecommendationProfile> = _profile.asStateFlow()

    private fun storeFor(scope: String) =
        AtomicJsonStore(File(paths.scopeDir(scope), "recommendation-profile.json"))

    private fun currentScope(): String = scopeProvider().trim().ifBlank { GUEST_SCOPE }

    suspend fun refresh(): RecommendationProfile {
        mutex.withLock { loadLocked() }
        return _profile.value
    }

    private suspend fun loadLocked() {
        val scope = currentScope()
        var root = (storeFor(scope).read() as? AtomicJsonStore.ReadResult.Ok)?.root
        if (root == null && scope != GUEST_SCOPE) {
            // Guest learning moves into the account scope on first sign-in.
            val guestRoot = (storeFor(GUEST_SCOPE).read() as? AtomicJsonStore.ReadResult.Ok)?.root
            if (guestRoot != null) {
                storeFor(scope).write(guestRoot)
                root = guestRoot
            }
        }
        _profile.value = normalize(decode(root), clock())
        loadedScope = scope
    }

    private suspend fun ensureLoadedLocked() {
        if (loadedScope != currentScope()) loadLocked()
    }

    /** Fire-and-forget friendly: failures never block playback or search. */
    suspend fun record(
        signal: RecommendationSignal,
        track: LomaTrack? = null,
        query: String? = null,
    ): RecommendationProfile = recordAll(listOf(Triple(signal, track, query)))

    suspend fun recordAll(
        signals: List<Triple<RecommendationSignal, LomaTrack?, String?>>,
    ): RecommendationProfile {
        mutex.withLock {
            ensureLoadedLocked()
            var next = _profile.value
            signals.take(300).forEach { (signal, track, query) ->
                next = applySignal(next, signal, track, query, clock())
            }
            _profile.value = next
            runCatching { storeFor(loadedScope ?: currentScope()).write(encode(next)) }
            return next
        }
    }

    suspend fun block(track: LomaTrack): RecommendationProfile {
        val key = recommendationSongKey(track)
        mutex.withLock {
            ensureLoadedLocked()
            var next = applySignal(_profile.value, RecommendationSignal.BLOCKED, track, null, clock())
            if (key != null) next = next.copy(blockedSongs = next.blockedSongs + key)
            _profile.value = next
            runCatching { storeFor(loadedScope ?: currentScope()).write(encode(next)) }
            return next
        }
    }

    suspend fun unblock(track: LomaTrack): RecommendationProfile {
        val key = recommendationSongKey(track)
        mutex.withLock {
            ensureLoadedLocked()
            val next = _profile.value.copy(
                blockedSongs = _profile.value.blockedSongs - setOfNotNull(key),
                updatedAt = clock(),
            )
            _profile.value = next
            runCatching { storeFor(loadedScope ?: currentScope()).write(encode(next)) }
            return next
        }
    }

    fun isBlocked(track: LomaTrack): Boolean {
        val key = recommendationSongKey(track) ?: return false
        return key in _profile.value.blockedSongs
    }

    companion object {
        const val HALF_LIFE_MS: Long = 90L * 24 * 60 * 60 * 1000
        const val MAX_ENTRIES: Int = 600

        /** Apply 90-day decay and prune weak entries. Pure; testable. */
        fun normalize(profile: RecommendationProfile, now: Long): RecommendationProfile {
            val factor = if (profile.updatedAt <= 0 || now <= profile.updatedAt) {
                1.0
            } else {
                0.5.pow((now - profile.updatedAt).toDouble() / HALF_LIFE_MS)
            }
            fun decayed(map: Map<String, ProfileEntry>): Map<String, ProfileEntry> =
                map.mapValues { (_, entry) -> entry.copy(score = entry.score * factor) }
                    .filterValues { it.score.isFinite() && abs(it.score) > 0.01 }
                    .entries.sortedByDescending { abs(it.value.score) }
                    .take(MAX_ENTRIES)
                    .associate { it.key to it.value }
            return profile.copy(
                updatedAt = now,
                artists = decayed(profile.artists),
                genres = decayed(profile.genres),
                tracks = decayed(profile.tracks),
                searches = decayed(profile.searches),
                recentSongs = profile.recentSongs.take(100),
            )
        }

        /** One learning step. Pure; testable. */
        fun applySignal(
            profile: RecommendationProfile,
            signal: RecommendationSignal,
            track: LomaTrack?,
            query: String?,
            now: Long,
        ): RecommendationProfile {
            var next = normalize(profile, now)
            val weight = signal.weight
            if (weight == 0.0) return next
            if (track != null) {
                val artist = recommendationArtistKey(track)
                next = next.copy(
                    artists = bump(
                        next.artists, artist, weight, now,
                        track.artistDisplay.ifBlank { artist },
                        signal == RecommendationSignal.SKIP,
                    ),
                    genres = recommendationGenres(track).fold(next.genres) { map, genre ->
                        bump(map, genre, weight * 0.7, now, genre, signal == RecommendationSignal.SKIP)
                    },
                    tracks = bump(
                        next.tracks, recommendationSongKey(track), weight, now,
                        track.title, signal == RecommendationSignal.SKIP,
                    ),
                )
                if (weight > 0 && signal in setOf(
                        RecommendationSignal.PLAY, RecommendationSignal.COMPLETE,
                        RecommendationSignal.REPEAT, RecommendationSignal.FAVORITE,
                        RecommendationSignal.PLAYLIST,
                    )
                ) {
                    recommendationSongKey(track)?.let { key ->
                        next = next.copy(
                            recentSongs = (listOf(RecentSong(key, now)) +
                                next.recentSongs.filterNot { it.key == key }).take(100),
                        )
                    }
                }
            }
            if (signal == RecommendationSignal.SEARCH && !query.isNullOrBlank()) {
                val normalizedQuery = normalizeMusicName(query)
                val last = next.searches[normalizedQuery]?.lastAt ?: 0L
                if (normalizedQuery.isNotEmpty() && now - last >= 10 * 60 * 1000) {
                    var searches = bump(next.searches, normalizedQuery, weight, now, query, false)
                    var artists = next.artists
                    // A search naming a known artist is a weak artist signal.
                    if (normalizedQuery in artists) {
                        artists = bump(artists, normalizedQuery, weight, now, query, false)
                    }
                    next = next.copy(searches = searches, artists = artists)
                }
            }
            return next.copy(updatedAt = now)
        }

        private fun bump(
            map: Map<String, ProfileEntry>,
            key: String?,
            weight: Double,
            now: Long,
            label: String,
            skipped: Boolean,
        ): Map<String, ProfileEntry> {
            if (key.isNullOrBlank() || weight == 0.0) return map
            val current = map[key] ?: ProfileEntry(label = label)
            return map + (key to current.copy(
                score = (current.score + weight).coerceIn(-30.0, 60.0),
                count = current.count + if (weight > 0) 1 else 0,
                skips = current.skips + if (skipped) 1 else 0,
                lastAt = now,
                label = label.ifBlank { key }.take(120),
            ))
        }
    }

    // ------------------------------------------------------------ Encoding

    private fun encode(profile: RecommendationProfile): JsonObject = buildJsonObject {
        put("version", 1)
        put("updatedAt", profile.updatedAt)
        fun entries(name: String, map: Map<String, ProfileEntry>) {
            putJsonObject(name) {
                map.forEach { (key, entry) ->
                    putJsonObject(key) {
                        put("score", entry.score)
                        put("count", entry.count)
                        put("skips", entry.skips)
                        put("lastAt", entry.lastAt)
                        put("label", entry.label)
                    }
                }
            }
        }
        entries("artists", profile.artists)
        entries("genres", profile.genres)
        entries("tracks", profile.tracks)
        entries("searches", profile.searches)
        putJsonArray("recentSongs") {
            profile.recentSongs.forEach { recent ->
                add(buildJsonObject {
                    put("key", recent.key)
                    put("at", recent.at)
                })
            }
        }
        putJsonArray("blockedSongs") {
            profile.blockedSongs.forEach {
                add(kotlinx.serialization.json.JsonPrimitive(it))
            }
        }
    }

    private fun decode(root: JsonObject?): RecommendationProfile {
        if (root == null) return RecommendationProfile()
        fun entries(name: String): Map<String, ProfileEntry> =
            root.obj(name)?.mapValues { (key, value) ->
                val item = value as? JsonObject
                ProfileEntry(
                    score = item?.double("score") ?: 0.0,
                    count = (item?.long("count") ?: 0L).toInt().coerceAtLeast(0),
                    skips = (item?.long("skips") ?: 0L).toInt().coerceAtLeast(0),
                    lastAt = item?.long("lastAt") ?: 0L,
                    label = item?.str("label") ?: key,
                )
            } ?: emptyMap()
        return RecommendationProfile(
            updatedAt = root.long("updatedAt") ?: 0L,
            artists = entries("artists"),
            genres = entries("genres"),
            tracks = entries("tracks"),
            searches = entries("searches"),
            recentSongs = root.arr("recentSongs").objects().mapNotNull { item ->
                item.str("key")?.let { RecentSong(it, item.long("at") ?: 0L) }
            },
            blockedSongs = root.arr("blockedSongs").strings().toSet(),
        )
    }
}
