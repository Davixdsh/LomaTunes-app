/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.SearchType
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min

/** Where a recommendation candidate came from (source priority matters). */
enum class RecommendationSource(val priority: Int) {
    PLAYLIST(4),
    ARTIST_TOP(3),
    FAVOURITE_TOP(2),
    HISTORY(1),
    DISCOVERY(0),
}

data class RecommendationCandidate(
    val track: LomaTrack,
    val source: RecommendationSource = RecommendationSource.DISCOVERY,
    /** Position inside its source list; search results arrive in
     *  popularity order, so a low rank means a famous song. */
    val sourceRank: Int = 0,
)

data class RecommendationResult(
    val tracks: List<LomaTrack>,
    val queriesUsed: List<String> = emptyList(),
)

/** Local candidate pools supplied by the integration layer. */
data class LocalCandidates(
    val playlistTracks: List<LomaTrack> = emptyList(),
    val historyTracks: List<LomaTrack> = emptyList(),
    val favoriteTracks: List<LomaTrack> = emptyList(),
)

/**
 * Recommendation ranking + Meu Mix / automatic queue building.
 *
 * Source priority (Davi's rule): songs already in the user's own playlists
 * and the artist's most famous songs lead, ahead of discovery/genre.
 * Score = source priority + learned preference (artist/genre/recording,
 * including skip/block penalties) + seed similarity + provider relevance +
 * discovery bonus; selection is greedy with a growing same-artist /
 * same-genre penalty so one favourite artist cannot fill the whole queue.
 * Different versions of one recording share a song key and are deduped
 * before ranking, so audio and music-video versions never repeat.
 */
class RecommendationService(
    private val profileService: RecommendationProfileService,
    private val preferences: MusicPreferencesService? = null,
    private val localCandidates: suspend () -> LocalCandidates = { LocalCandidates() },
    /** Catalog search callback (backend search); null = local-only mix. */
    private val search: (suspend (query: String, maxResults: Int) -> List<LomaTrack>)? = null,
) {
    /** Rank a candidate pool. Pure apart from the supplied profile. */
    fun rank(
        candidates: List<RecommendationCandidate>,
        profile: RecommendationProfile,
        seedTrack: LomaTrack? = null,
        existingTracks: List<LomaTrack> = emptyList(),
        limit: Int = 10,
    ): List<LomaTrack> {
        if (limit <= 0) return emptyList()
        val seedArtist = recommendationArtistKey(seedTrack)
        val seedGenres = recommendationGenres(seedTrack).toSet()
        val existingArtists = mutableMapOf<String, Int>()
        val existingGenres = mutableMapOf<String, Int>()
        existingTracks.forEach { track ->
            recommendationArtistKey(track).takeIf { it.isNotEmpty() }
                ?.let { existingArtists[it] = (existingArtists[it] ?: 0) + 1 }
            recommendationGenres(track).forEach {
                existingGenres[it] = (existingGenres[it] ?: 0) + 1
            }
        }
        val recent = profile.recentSongs.mapIndexed { index, item -> item.key to index }.toMap()
        val seenVideos = existingTracks.map { it.id }.toMutableSet()
        val seenSongs = existingTracks.mapNotNull { recommendationSongKey(it) }.toMutableSet()
        seedTrack?.let {
            seenVideos += it.id
            recommendationSongKey(it)?.let { key -> seenSongs += key }
        }

        data class Scored(
            val track: LomaTrack,
            val artist: String,
            val genres: List<String>,
            val score: Double,
        )

        val scored = mergePool(candidates).mapIndexedNotNull { index, candidate ->
            val track = candidate.track
            val songKey = recommendationSongKey(track)
            if (track.id in seenVideos || (songKey != null && songKey in seenSongs)) {
                return@mapIndexedNotNull null
            }
            if (songKey != null && songKey in profile.blockedSongs) {
                return@mapIndexedNotNull null
            }
            if (preferences?.cachedPreferencesFor(track)?.feedback == SongFeedback.BLOCKED) {
                return@mapIndexedNotNull null
            }
            val artist = recommendationArtistKey(track)
            val genres = recommendationGenres(track)
            val artistProfile = profile.artists[artist]
            val trackProfile = songKey?.let { profile.tracks[it] }

            var score = max(0.0, 12.0 - index * 0.35) // provider relevance
            score += when (candidate.source) {
                RecommendationSource.PLAYLIST -> 26.0
                RecommendationSource.ARTIST_TOP ->
                    max(0.0, 22.0 - candidate.sourceRank * 0.9)
                RecommendationSource.FAVOURITE_TOP ->
                    max(0.0, 16.0 - candidate.sourceRank * 0.9)
                RecommendationSource.HISTORY -> 8.0
                RecommendationSource.DISCOVERY -> 0.0
            }
            track.viewCount?.takeIf { it > 0 }?.let { views ->
                score += min(10.0, log10(views.toDouble()))
            }
            if (artist.isNotEmpty() && artist == seedArtist) score += 14.0
            score += genres.count { it in seedGenres } * 5.0
            score += (artistProfile?.score ?: 0.0).coerceIn(-18.0, 18.0)
            score += (trackProfile?.score ?: 0.0).coerceIn(-14.0, 10.0)
            score += genres.sumOf {
                (profile.genres[it]?.score ?: 0.0).coerceIn(-8.0, 8.0)
            }
            if (artist.isNotEmpty() && artistProfile == null) score += 4.0 // discovery
            if ((trackProfile?.count ?: 0) > 2) {
                score -= min(8, trackProfile!!.count).toDouble()
            }
            if (songKey != null && songKey in recent) {
                score -= max(2.0, 10.0 - (recent[songKey] ?: 0) * 0.2)
            }
            if (score <= -20.0) null else Scored(track, artist, genres, score)
        }.toMutableList()

        val selected = mutableListOf<LomaTrack>()
        val selectedArtists = existingArtists.toMutableMap()
        val selectedGenres = existingGenres.toMutableMap()
        val selectedSongs = mutableSetOf<String>()
        while (scored.isNotEmpty() && selected.size < limit) {
            val best = scored.maxByOrNull { item ->
                val artistCount = selectedArtists[item.artist] ?: 0
                val genreCount = item.genres.sumOf { selectedGenres[it] ?: 0 }
                // First repeat is cheap, then diversity pressure grows.
                item.score - artistCount * artistCount * 4.0 - genreCount * 1.5
            } ?: break
            scored.remove(best)
            val songKey = recommendationSongKey(best.track)
            if (songKey != null && !selectedSongs.add(songKey)) continue
            selected += best.track
            if (best.artist.isNotEmpty()) {
                selectedArtists[best.artist] = (selectedArtists[best.artist] ?: 0) + 1
            }
            best.genres.forEach { selectedGenres[it] = (selectedGenres[it] ?: 0) + 1 }
        }
        return selected
    }

    /** Merge duplicates keeping the strongest source tag. */
    private fun mergePool(
        pool: List<RecommendationCandidate>,
    ): List<RecommendationCandidate> {
        val byKey = mutableMapOf<String, Int>()
        val result = mutableListOf<RecommendationCandidate>()
        pool.forEach { candidate ->
            val key = "vid:${candidate.track.id}"
            val at = byKey[key]
            if (at == null) {
                byKey[key] = result.size
                result += candidate
            } else {
                val existing = result[at]
                val better = candidate.source.priority > existing.source.priority ||
                    (candidate.source.priority == existing.source.priority &&
                        candidate.sourceRank < existing.sourceRank)
                if (better) result[at] = candidate
            }
        }
        return result
    }

    private fun annotate(
        tracks: List<LomaTrack>,
        source: RecommendationSource,
    ): List<RecommendationCandidate> =
        tracks.mapIndexed { index, track -> RecommendationCandidate(track, source, index) }

    /**
     * Meu Mix: playlist songs and favourite artists' famous songs first,
     * then history/favorites, with discovery filling the rest. Works
     * local-only when no search callback is wired.
     */
    suspend fun buildMeuMix(limit: Int = 30): List<LomaTrack> {
        val profile = profileService.refresh()
        val local = runCatching { localCandidates() }.getOrDefault(LocalCandidates())
        if (profile.artists.isEmpty() &&
            (local.playlistTracks.isNotEmpty() || local.historyTracks.isNotEmpty())
        ) {
            // First run: learn from the library the user already has.
            profileService.recordAll(
                (local.playlistTracks + local.historyTracks).take(100)
                    .map { Triple(RecommendationSignal.PLAY, it, null) },
            )
        }
        val pool = mutableListOf<RecommendationCandidate>()
        pool += annotate(local.playlistTracks, RecommendationSource.PLAYLIST)
        pool += annotate(local.favoriteTracks, RecommendationSource.HISTORY)
        pool += annotate(local.historyTracks, RecommendationSource.HISTORY)

        val activeSearch = search
        if (activeSearch != null) {
            val favouriteArtists = profileService.profile.value.topArtists(3)
            favouriteArtists.forEach { (_, entry) ->
                val label = entry.label.ifBlank { return@forEach }
                val results = runCatching { activeSearch(label, 15) }
                    .getOrDefault(emptyList())
                pool += annotate(results, RecommendationSource.ARTIST_TOP)
            }
            if (pool.size < limit) {
                val genre = profileService.profile.value.topGenres(1).firstOrNull()?.first
                if (genre != null) {
                    val results = runCatching { activeSearch("$genre music", 12) }
                        .getOrDefault(emptyList())
                    pool += annotate(results, RecommendationSource.DISCOVERY)
                }
            }
        }
        return rank(pool, profileService.profile.value, limit = limit)
    }

    /**
     * Automatic queue after [seedTrack]: seed artist's famous songs and
     * the user's playlists lead; favourite artists and genre discovery
     * fill larger pages. Never repeats a video or a recording already in
     * [existingTracks].
     */
    suspend fun buildAutomaticQueue(
        seedTrack: LomaTrack,
        existingTracks: List<LomaTrack> = listOf(seedTrack),
        limit: Int = 10,
        usedQueries: Set<String> = emptySet(),
    ): RecommendationResult {
        val profile = profileService.refresh()
        val local = runCatching { localCandidates() }.getOrDefault(LocalCandidates())
        val pool = mutableListOf<RecommendationCandidate>()
        pool += annotate(local.playlistTracks, RecommendationSource.PLAYLIST)
        pool += annotate(local.historyTracks, RecommendationSource.HISTORY)

        val queriesUsed = mutableListOf<String>()
        val activeSearch = search
        if (activeSearch != null) {
            val artistName = pickArtistQueryName(seedTrack)
            if (artistName != null) {
                val variants = listOf(
                    artistName,
                    "$artistName top hits",
                    "$artistName official audio",
                ).filter { it !in usedQueries }
                for (query in variants.take(2)) {
                    if (pool.size >= limit * 3) break
                    queriesUsed += query
                    val results = runCatching { activeSearch(query, 20) }
                        .getOrDefault(emptyList())
                        .filter { belongsToArtist(it, seedTrack) }
                    pool += annotate(results, RecommendationSource.ARTIST_TOP)
                }
            }
            if (limit > 3 && pool.size < limit * 3) {
                val seedArtist = recommendationArtistKey(seedTrack)
                profile.topArtists(6)
                    .filter { it.first != seedArtist }
                    .take(2)
                    .forEach { (_, entry) ->
                        val query = "${entry.label} top hits"
                        if (query in usedQueries) return@forEach
                        queriesUsed += query
                        val results = runCatching { activeSearch(query, 12) }
                            .getOrDefault(emptyList())
                        pool += annotate(results, RecommendationSource.FAVOURITE_TOP)
                    }
                val genre = recommendationGenres(seedTrack).firstOrNull()
                    ?: profile.topGenres(1).firstOrNull()?.first
                if (genre != null) {
                    val query = "$genre music"
                    if (query !in usedQueries) {
                        queriesUsed += query
                        val results = runCatching { activeSearch(query, 12) }
                            .getOrDefault(emptyList())
                        pool += annotate(results, RecommendationSource.DISCOVERY)
                    }
                }
            }
        }
        val tracks = rank(
            pool, profileService.profile.value,
            seedTrack = seedTrack, existingTracks = existingTracks, limit = limit,
        )
        return RecommendationResult(tracks, queriesUsed)
    }

    /** Append candidates avoiding video/recording duplicates. */
    fun appendUnique(queue: List<LomaTrack>, candidates: List<LomaTrack>): List<LomaTrack> {
        val seenVideos = queue.map { it.id }.toMutableSet()
        val seenSongs = queue.mapNotNull { recommendationSongKey(it) }.toMutableSet()
        val additions = candidates.filter { track ->
            val songKey = recommendationSongKey(track)
            seenVideos.add(track.id) && (songKey == null || seenSongs.add(songKey))
        }
        return queue + additions
    }

    companion object {
        fun fromBackend(
            backend: YtDlpBackend,
            profileService: RecommendationProfileService,
            preferences: MusicPreferencesService? = null,
            localCandidates: suspend () -> LocalCandidates = { LocalCandidates() },
        ): RecommendationService = RecommendationService(
            profileService = profileService,
            preferences = preferences,
            localCandidates = localCandidates,
            search = { query, maxResults ->
                backend.search(query, maxResults, SearchType.MUSIC).tracks
            },
        )

        /** Best artist name to query: never a label/distributor channel. */
        fun pickArtistQueryName(track: LomaTrack): String? {
            val artist = track.artistDisplay.trim()
            if (artist.isNotEmpty() &&
                !Regex("vevo|official|topic|labels|records|entertainment", RegexOption.IGNORE_CASE)
                    .containsMatchIn(artist)
            ) return artist
            val channel = track.channel?.trim().orEmpty()
            if (channel.isNotEmpty() &&
                !Regex("vevo|official|topic|labels|records|entertainment", RegexOption.IGNORE_CASE)
                    .containsMatchIn(channel)
            ) return channel
            return artist.ifBlank { null }
        }

        fun belongsToArtist(candidate: LomaTrack, reference: LomaTrack): Boolean {
            val referenceKey = recommendationArtistKey(reference)
            if (referenceKey.isEmpty()) return true
            val candidateKey = recommendationArtistKey(candidate)
            if (candidateKey.isEmpty()) return false
            if (candidateKey == referenceKey) return true
            return candidateKey.length >= 5 &&
                (candidateKey.contains(referenceKey) || referenceKey.contains(candidateKey))
        }
    }
}
