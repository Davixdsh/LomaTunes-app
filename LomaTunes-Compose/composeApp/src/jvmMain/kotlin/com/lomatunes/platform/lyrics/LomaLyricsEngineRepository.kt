/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.lyrics

import com.lomatunes.models.LomaTrack
import com.lomatunes.ui.contract.LyricLine
import com.lomatunes.ui.contract.LyricWord
import com.lomatunes.ui.contract.LyricsRepository
import com.lomatunes.ui.contract.LyricsResult
import java.io.File
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * LomaLyricsEngine for Windows/JVM: the multi-provider lyrics engine from
 * the React Native app (`lyricsEngine.js` / `lyricsService.js` /
 * `coverCacheService.js`), behind the Compose [LyricsRepository] seam.
 *
 * Flow, exactly as the JS engine:
 * 1. One artist/title identity is resolved from the track (never the raw
 *    YouTube channel) and the ISRC is taken from the track or MusicBrainz.
 * 2. The hi-res LRC.RED cover starts resolving the moment the ISRC is known,
 *    in parallel with the lyrics, and lands in [coverUrls] as soon as it
 *    validates.
 * 3. LRC.RED is tried first (by ISRC). Unless it already delivered true
 *    syllable sync, LyricsPlus, Better Lyrics and LiriQo are checked in
 *    parallel; LRCLIB is the fallback when the best so far is line/plain.
 *    Candidates are ranked by real sync granularity
 *    (syllable > word > line > plain), then provider preference
 *    (LRC.RED > LyricsPlus > Better Lyrics > LRCLIB > LiriQo), with an
 *    original non-Latin script beating a romanized rendering at the same
 *    granularity.
 * 4. Up to 4 full attempts with progressive backoff. Hits are cached for
 *    30 days in `lyrics-cache-v2.json`; failures are never cached, so a
 *    later request starts fresh. Covers live in their own
 *    `cover-cache-v1.json` and survive [clearLyricsCache].
 *
 * The original script is always primary: provider transliteration /
 * translation stay in [LyricLine.romanization] / [LyricLine.translation],
 * and [romanize] is only a fallback reading aid for lines the provider did
 * not transliterate. Word/syllable timing comes from the provider only —
 * it is never invented here. [LyricWord.text] preserves a trailing space
 * when the provider marked a word boundary there; renderers should use
 * [layoutSegments] / [groupSegmentsIntoWords] instead of joining words
 * with an unconditional space (which would split syllables of one word).
 *
 * @param dataDir app data directory holding the two cache files.
 * @param romanize optional per-line romanization fallback: called with one
 *   original-script line at a time (unique lines only, sequentially),
 *   returning the romanized line or null when unavailable.
 */
class LomaLyricsEngineRepository(
    dataDir: File,
    private val romanize: suspend (String) -> String? = { null },
) : LyricsRepository {

    private val providers = LyricsProviders()
    private val lyricsCache = LyricsFileCache(dataDir)
    private val coverCache = CoverFileCache(dataDir)

    /** Background scope for de-duplicated in-flight searches, so a prefetch
     *  started at click time and the Player joining later share one run. */
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val inFlight = ConcurrentHashMap<String, Deferred<LyricsResult?>>()
    private val inFlightLock = Any()

    /**
     * Last background cover-resolution attempt per track/ISRC, so a
     * track with genuinely no LRC.RED cover is not re-queried on every
     * play, while a transient failure still self-heals on a later play
     * (or next launch) instead of sticking for the 30-day lyric cache.
     */
    private val coverAttempts = ConcurrentHashMap<String, Long>()

    /** Per-line romanization memo (JS `romanizations`), bounded. */
    private val romanizationMemo = Collections.synchronizedMap(
        object : LinkedHashMap<String, String?>(64, 0.75f, true) {
            override fun removeEldestEntry(
                eldest: MutableMap.MutableEntry<String, String?>?,
            ): Boolean = size > 500
        },
    )

    /**
     * All known hi-res covers by cache key (`vid:<videoId>` and
     * `cover:<normalized artist>::<normalized title>`). Updated as soon as
     * a cover validates, even before the lyrics themselves arrive. Prefer
     * [cachedCoverUrl] / [coverUrlFor] for per-track lookup.
     */
    val coverUrls: StateFlow<Map<String, String>> = coverCache.urls

    /** Provider diagnostics from the last search (e.g. `lrc.red:404`,
     *  `cover:lrc.red:2000x2000`). No URLs, tokens or headers. */
    @Volatile
    var lastDiagnostics: List<String> = emptyList()
        private set

    init {
        dataDir.mkdirs()
    }

    // -----------------------------------------------------------------------
    // Lyrics
    // -----------------------------------------------------------------------

    override suspend fun lyrics(track: LomaTrack): LyricsResult? = fetch(track, force = false)

    /** Re-run the provider chain ignoring the lyrics cache. */
    suspend fun refreshLyrics(track: LomaTrack): LyricsResult? = fetch(track, force = true)

    /** Warm the caches for a track ahead of opening the Player. */
    suspend fun prefetch(track: LomaTrack): LyricsResult? = lyrics(track)

    private suspend fun fetch(track: LomaTrack, force: Boolean): LyricsResult? {
        val query = resolveLyricsQuery(track)
        if (query.title.isBlank()) return null
        val cacheKey = lyricsCacheKey(query)

        if (!force && cacheKey != null) {
            val cached = lyricsCache.get(cacheKey)
            if (cached != null) {
                // Covers live in their own cache; keep it fed from every
                // cover we already know.
                cached.coverUrl?.let { url ->
                    coverCache.remember(coverKeysForTrack(track, query), url)
                }
                // A cached lyric must not freeze a missing/downgraded
                // cover: if no 2000px LRC.RED cover is known yet (one
                // transient failure during the original search used to
                // stick for 30 days), resolve/upgrade it in background.
                ensureCoverInBackground(
                    track = track,
                    query = query,
                    isrcHint = cached.isrc,
                    existingCoverUrl = cached.coverUrl
                        ?: coverCache.getCached(coverKeysForTrack(track, query)),
                )
                return toResult(cached)
            }
        }

        val flightKey = cacheKey ?: "track:${track.id}:${normalizeName(query.title)}"
        val deferred = synchronized(inFlightLock) {
            inFlight[flightKey] ?: scope.async {
                searchWithRetries(track, query, cacheKey)
            }.also { created ->
                inFlight[flightKey] = created
                created.invokeOnCompletion {
                    synchronized(inFlightLock) {
                        if (inFlight[flightKey] === created) inFlight.remove(flightKey)
                    }
                }
            }
        }
        return deferred.await()
    }

    /** Up to 4 full attempts with progressive backoff (800ms, 3.2s, 7.2s);
     *  failures are never written to the cache. */
    private suspend fun searchWithRetries(
        track: LomaTrack,
        query: LyricsQuery,
        cacheKey: String?,
    ): LyricsResult? {
        var candidate: LyricsCandidate? = null
        for (attempt in 0 until MAX_ATTEMPTS) {
            if (attempt > 0) delay(800L * attempt * attempt)
            candidate = try {
                queryEngine(track, query)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                null
            }
            if (candidate != null) break
        }
        val winner = candidate ?: return null
        winner.coverUrl?.let { url ->
            coverCache.remember(coverKeysForTrack(track, query), url)
        }
        if (cacheKey != null && !winner.noCache) {
            lyricsCache.put(cacheKey, winner)
        }
        return toResult(winner)
    }

    /**
     * One full provider pass. Returns the winning candidate, or null when no
     * provider delivered usable lyrics.
     */
    private suspend fun queryEngine(
        track: LomaTrack,
        query: LyricsQuery,
    ): LyricsCandidate? = withContext(Dispatchers.IO) {
        val log = Collections.synchronizedList(mutableListOf<String>())
        try {
            val isrc = providers.resolveIsrc(track, query, log)
            val candidates = mutableListOf<LyricsCandidate>()

            // Start the hi-res cover the moment the recording ID is known, in
            // parallel with the lyrics; publish it as soon as it validates
            // instead of after every provider has answered.
            val coverDeferred = if (isrc != null) {
                async {
                    val cachedCover = coverCache.get(coverKeysForTrack(track, query))
                    if (cachedCover != null &&
                        (coverUrlSize(cachedCover) ?: 0) >= 2000
                    ) {
                        cachedCover
                    } else {
                        // No cover yet, or only a smaller rendition
                        // survived an earlier transient failure: try
                        // for the full 2000px now, keeping the smaller
                        // cached one if this attempt fails.
                        val cover = providers.fetchCover(isrc, log)
                        if (cover != null &&
                            cover.requestedSize >= (coverUrlSize(cachedCover) ?: 0)
                        ) {
                            coverCache.remember(coverKeysForTrack(track, query), cover.url)
                            cover.url
                        } else {
                            cachedCover
                        }
                    }
                }
            } else {
                null
            }

            var lrcRed: LyricsCandidate? = null
            if (isrc != null) {
                lrcRed = providers.fetchLrcRed(isrc, query, log)
                if (lrcRed != null) candidates += lrcRed
            }

            val bestSoFar = pickBestCandidate(candidates, query.durationSeconds)
            if (bestSoFar == null || bestSoFar.syncLevel != SyncLevel.SYLLABLE ||
                isClearlyPartialLyrics(bestSoFar, query.durationSeconds)
            ) {
                // Word-level LRC.RED still requires checking the others for
                // true syllable sync; line/plain/none requires the full
                // fallback chain. A syllable lyric covering only part of
                // the song (e.g. only the second half) also keeps
                // looking: completeness beats granularity.
                coroutineScope {
                    val liriqo = async {
                        runCatching { providers.fetchLiriQo(query, log) }
                            .getOrDefault(emptyList())
                    }
                    val lyricsPlus = async {
                        runCatching { providers.fetchLyricsPlus(query, isrc, log) }
                            .getOrNull()
                    }
                    val better = async {
                        runCatching { providers.fetchBetterLyrics(query, log) }
                            .getOrNull()
                    }
                    candidates += liriqo.await()
                    lyricsPlus.await()?.let { candidates += it }
                    better.await()?.let { candidates += it }
                }
            }

            var best = pickBestCandidate(candidates, query.durationSeconds)
            if (best == null ||
                best.syncLevel == SyncLevel.PLAIN ||
                best.syncLevel == SyncLevel.LINE ||
                isClearlyPartialLyrics(best, query.durationSeconds)
            ) {
                val lrclib = runCatching { providers.fetchLrclib(query, log) }.getOrNull()
                if (lrclib != null) {
                    candidates += lrclib
                    best = pickBestCandidate(candidates, query.durationSeconds)
                }
            }

            if (best == null) {
                // Still let an in-flight cover land in the cover cache.
                coverDeferred?.await()
                return@withContext null
            }

            // Cover/ISRC resolved but the LRC.RED lyric itself missing and the
            // winner is only line/plain: a transient LRC.RED failure must not
            // poison the 30-day cache with the inferior lyric.
            if (isrc != null && lrcRed == null &&
                (best.syncLevel == SyncLevel.LINE || best.syncLevel == SyncLevel.PLAIN)
            ) {
                best.noCache = true
                log += "lrc.red:missing-no-cache"
            }
            // A winner that still covers only part of the song is
            // shown now but never cached: the next play re-runs the
            // chain instead of serving half a lyric for 30 days.
            if (isClearlyPartialLyrics(best, query.durationSeconds)) {
                best.noCache = true
                log += "lyrics:partial-no-cache"
            }

            val coverIsrc = best.isrc ?: candidates.firstNotNullOfOrNull { it.isrc } ?: isrc
            if (best.coverUrl == null && coverIsrc != null) {
                best.coverUrl = if (coverDeferred != null && coverIsrc == isrc) {
                    coverDeferred.await()
                } else {
                    val cover = providers.fetchCover(coverIsrc, log)
                    if (cover != null) {
                        coverCache.remember(coverKeysForTrack(track, query), cover.url)
                    }
                    cover?.url
                }
            } else {
                coverDeferred?.await()
            }
            val winner = best.copy(
                isrc = best.isrc ?: isrc,
                // Record the song duration on the winner so the cache
                // can later recognize (and drop) a partial lyric even
                // when the provider reported no duration of its own.
                durationSeconds = normalizedDurationSeconds(best.durationSeconds)
                    .takeIf { it > 0 } ?: query.durationSeconds,
                coverUrl = best.coverUrl,
                noCache = best.noCache,
            )
            log += "selected:${winner.provider}:${winner.syncLevel.wire}"
            winner
        } finally {
            lastDiagnostics = synchronized(log) { log.toList() }
        }
    }

    // -----------------------------------------------------------------------
    // Candidate -> UI result (original primary, romanization/translation apart)
    // -----------------------------------------------------------------------

    private suspend fun toResult(candidate: LyricsCandidate): LyricsResult {
        val source = candidate.attributionName ?: candidate.provider
        if (candidate.lines.isEmpty()) {
            val plainLines = (candidate.plainText ?: "")
                .lines()
                .filter { it.isNotBlank() }
            return LyricsResult(
                lines = plainLines.map { text ->
                    LyricLine(
                        startMs = 0L,
                        endMs = 0L,
                        text = text,
                        romanization = romanizeLine(text),
                    )
                },
                source = source,
                synced = false,
            )
        }
        val lines = candidate.lines.mapIndexed { index, line ->
            val nextStart = candidate.lines.getOrNull(index + 1)?.startMs
            // Line end only: the next line's start, else a display duration.
            // Segment timing below is provider timing, untouched.
            val lineEndMs = line.endMs
            val endMs = when {
                lineEndMs != null && lineEndMs > line.startMs -> lineEndMs
                nextStart != null && nextStart > line.startMs -> nextStart
                else -> line.startMs + 4_000L
            }
            LyricLine(
                startMs = line.startMs,
                endMs = endMs,
                text = line.text,
                words = line.segments.toLyricWords(),
                translation = line.translation?.takeIf {
                    it.isNotBlank() && it.trim() != line.text.trim()
                },
                romanization = line.romanization?.takeIf {
                    it.isNotBlank() && it.trim() != line.text.trim()
                } ?: romanizeLine(line.text),
            )
        }
        return LyricsResult(
            lines = lines,
            source = source,
            synced = candidate.syncLevel != SyncLevel.PLAIN,
        )
    }

    /** Provider segments as UI words. Blank segments only carry the word
     *  boundary, so their space moves onto the previous word. */
    private fun List<LyricSegment>.toLyricWords(): List<LyricWord> {
        val words = mutableListOf<LyricWord>()
        for (segment in this) {
            if (segment.text.isBlank()) {
                val last = words.lastOrNull()
                if (last != null && !last.text.endsWith(" ")) {
                    words[words.lastIndex] = last.copy(text = last.text + " ")
                }
                continue
            }
            words += LyricWord(
                startMs = segment.startMs,
                endMs = maxOf(segment.endMs, segment.startMs),
                text = segment.text,
            )
        }
        return words
    }

    /**
     * Romanization fallback for one line. Only non-Latin originals are sent;
     * a blank or unchanged result means "unavailable" and the original stays
     * alone. Results are memoized per line.
     */
    private suspend fun romanizeLine(text: String): String? {
        if (!hasNonLatinLetter(text)) return null
        synchronized(romanizationMemo) {
            if (romanizationMemo.containsKey(text)) return romanizationMemo[text]
        }
        val result = try {
            romanize(text)?.trim()?.takeIf { it.isNotEmpty() && it != text.trim() }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
        // Failures are not memoized (JS deletes them), so a romanizer that
        // becomes available later is retried on the next request.
        if (result != null) {
            synchronized(romanizationMemo) { romanizationMemo[text] = result }
        }
        return result
    }

    // -----------------------------------------------------------------------
    // Covers
    // -----------------------------------------------------------------------

    /**
     * Resolve (or upgrade to 2000px) the LRC.RED cover in background
     * when none/the smaller rendition is known. Fire-and-forget: the
     * validated cover lands in [coverUrls] for the UI to pick up, and
     * attempts are de-duplicated per track for [COVER_RETRY_TTL_MS] so
     * a song with no LRC.RED cover is not re-queried on every play.
     */
    private fun ensureCoverInBackground(
        track: LomaTrack,
        query: LyricsQuery,
        isrcHint: String?,
        existingCoverUrl: String?,
    ) {
        if (existingCoverUrl != null &&
            isTrustedLrcRedCoverUrl(existingCoverUrl) &&
            (coverUrlSize(existingCoverUrl) ?: 0) >= 2000
        ) {
            return
        }
        val keys = coverKeysForTrack(track, query)
        val attemptKey = isrcHint ?: lrcRedIsrcFromCoverUrl(existingCoverUrl)
            ?: keys.firstOrNull() ?: return
        val now = System.currentTimeMillis()
        val lastAttempt = coverAttempts[attemptKey]
        if (lastAttempt != null && now - lastAttempt < COVER_RETRY_TTL_MS) return
        coverAttempts[attemptKey] = now
        scope.launch {
            withContext(Dispatchers.IO) {
                val log = Collections.synchronizedList(mutableListOf<String>())
                try {
                    val known = coverCache.get(keys)
                    if (known != null && (coverUrlSize(known) ?: 0) >= 2000) {
                        return@withContext
                    }
                    val isrc = isrcHint
                        ?: lrcRedIsrcFromCoverUrl(existingCoverUrl)
                        ?: lrcRedIsrcFromCoverUrl(known)
                        ?: providers.resolveIsrc(track, query, log)
                        ?: return@withContext
                    val cover = providers.fetchCover(isrc, log)
                        ?: return@withContext
                    // Only replace a smaller rendition with a larger
                    // (or equal) validated one.
                    val knownSize = coverUrlSize(known) ?: 0
                    if (known == null || cover.requestedSize >= knownSize) {
                        coverCache.remember(keys, cover.url)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // Background best effort; next play/launch retries.
                } finally {
                    lastDiagnostics = synchronized(log) { log.toList() }
                }
            }
        }
    }

    /** Load the cover cache into memory (Home/player call this on start),
     *  seeding it once from covers already sitting in the lyrics cache. */
    suspend fun warmCoverCache() {
        coverCache.warm { lyricsCache.coverSeeds() }
    }

    /** Synchronous cached-cover lookup for rendering; null until warm or
     *  when no hi-res cover is known yet. */
    fun cachedCoverUrl(track: LomaTrack, size: Int? = null): String? {
        val url = coverCache.getCached(coverKeysForTrack(track)) ?: return null
        return if (size != null) sizedCoverUrl(url, size) else url
    }

    /**
     * Hi-res cover URL for a track: the cached LRC.RED cover when known,
     * otherwise resolved now (ISRC from the track or MusicBrainz, then the
     * validated 2000px WebP, falling back to 1500/1000/500) and remembered
     * in the cover cache. Falls back to the track's own artwork when no
     * LRC.RED cover exists and [fallbackToArtwork] is true.
     */
    suspend fun coverUrlFor(
        track: LomaTrack,
        size: Int? = null,
        fallbackToArtwork: Boolean = true,
    ): String? {
        val query = resolveLyricsQuery(track)
        val keys = coverKeysForTrack(track, query)
        var url = coverCache.get(keys)
        if (url == null) {
            url = withContext(Dispatchers.IO) {
                val log = Collections.synchronizedList(mutableListOf<String>())
                try {
                    val isrc = providers.resolveIsrc(track, query, log)
                        ?: return@withContext null
                    val cover = providers.fetchCover(isrc, log)
                        ?: return@withContext null
                    coverCache.remember(keys, cover.url)
                    cover.url
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    null
                } finally {
                    lastDiagnostics = synchronized(log) { log.toList() }
                }
            }
        }
        if (url != null) {
            // A smaller cached rendition (2000px failed transiently
            // once) upgrades itself in background for the next render.
            ensureCoverInBackground(track, query, isrcHint = null, existingCoverUrl = url)
            return if (size != null) sizedCoverUrl(url, size) else url
        }
        return if (fallbackToArtwork) track.artworkUrl else null
    }

    // -----------------------------------------------------------------------
    // Cache clearing (Profile buttons; covers and lyrics are independent)
    // -----------------------------------------------------------------------

    /** Clear cached lyrics only. Covers are NOT touched. */
    suspend fun clearLyricsCache() {
        synchronized(romanizationMemo) { romanizationMemo.clear() }
        lyricsCache.clear()
    }

    /** Clear cached hi-res covers only. Returns entries removed. */
    suspend fun clearCoverCache(): Int = coverCache.clear()

    /** Drop one track's cached lyric so the next request re-searches. */
    suspend fun invalidateLyricsCache(track: LomaTrack): Boolean {
        val key = lyricsCacheKey(resolveLyricsQuery(track)) ?: return false
        return lyricsCache.invalidate(key)
    }

    companion object {
        private const val MAX_ATTEMPTS = 4

        /** Minimum spacing between background cover re-resolutions. */
        private const val COVER_RETRY_TTL_MS = 30L * 60 * 1000
    }
}
