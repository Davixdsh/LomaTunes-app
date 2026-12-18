/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.lyrics

import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * File caches under the app data directory, mirroring the JS AsyncStorage
 * caches:
 *
 * - Lyrics (`lyrics-cache-v2.json`, JS `@loma_lyrics_cache_v2`): hits live
 *   30 days, failures are NEVER cached, at most 400 entries.
 * - Covers (`cover-cache-v1.json`, JS `@loma_cover_cache_v1`): hi-res
 *   LRC.RED covers in their OWN cache, separate from lyrics — clearing
 *   lyrics (or installing a new version) must not clear covers; only the
 *   explicit clear-cover-cache action removes them. At most 1000 entries.
 */

private fun writeAtomically(file: File, text: String) {
    file.parentFile?.mkdirs()
    val temp = File(file.parentFile, file.name + ".tmp")
    temp.writeText(text)
    if (!temp.renameTo(file)) {
        file.writeText(text)
        temp.delete()
    }
}

private fun readJsonObject(file: File): JsonObject? {
    if (!file.isFile) return null
    return runCatching {
        Json.parseToJsonElement(file.readText()).asObject()
    }.getOrNull()
}

// ---------------------------------------------------------------------------
// Candidate <-> JSON (cache value; shape mirrors the JS cached lyric)
// ---------------------------------------------------------------------------

internal fun LyricsCandidate.toCacheJson(): JsonObject = buildJsonObject {
    put("provider", provider)
    put("source", provider)
    put("syncLevel", syncLevel.wire)
    put("synced", syncLevel != SyncLevel.PLAIN && lines.isNotEmpty())
    put("title", title)
    put("artist", artist)
    album?.let { put("album", it) }
    put("duration", durationSeconds)
    isrc?.let { put("isrc", it) }
    language?.let { put("language", it) }
    origin?.let { put("origin", it) }
    putJsonObject("attribution") {
        put("name", attributionName ?: provider)
        attributionUrl?.let { put("url", it) }
    }
    coverUrl?.let { put("coverUrl", it) }
    put("queriedArtist", queriedArtist)
    put("queriedTitle", queriedTitle)
    plainText?.let { put("plainText", it) }
    putJsonArray("lines") {
        lines.forEach { line ->
            add(buildJsonObject {
                put("startMs", line.startMs)
                line.endMs?.let { put("endMs", it) }
                put("time", line.startMs / 1000.0)
                put("text", line.text)
                line.romanization?.let { put("romanized", it) }
                line.translation?.let { put("translation", it) }
                line.vocalist?.let { put("vocalist", it) }
                if (line.segments.isNotEmpty()) {
                    putJsonArray("segments") {
                        line.segments.forEach { segment ->
                            add(buildJsonObject {
                                put("startMs", segment.startMs)
                                put("endMs", segment.endMs)
                                put("text", segment.text)
                            })
                        }
                    }
                }
            })
        }
    }
}

internal fun candidateFromCacheJson(value: JsonObject?): LyricsCandidate? {
    if (value == null) return null
    val provider = value.str("provider") ?: return null
    val syncLevel = value.str("syncLevel") ?: return null
    val attribution = value.obj("attribution")
    val attributionName = attribution.str("name") ?: return null
    val lines = (value.arr("lines") ?: JsonArray(emptyList())).mapNotNull { element ->
        val line = element.asObject() ?: return@mapNotNull null
        val text = line.str("text") ?: return@mapNotNull null
        val segments = (line.arr("segments") ?: JsonArray(emptyList())).mapNotNull { segElement ->
            val seg = segElement.asObject() ?: return@mapNotNull null
            // Keep blank segments: they carry the word boundary.
            val segText = (seg["text"] as? JsonPrimitive)?.contentOrNull
                ?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            LyricSegment(
                startMs = seg.lng("startMs") ?: 0L,
                endMs = seg.lng("endMs") ?: seg.lng("startMs") ?: 0L,
                text = segText,
            )
        }
        CandidateLine(
            startMs = line.lng("startMs")
                ?: ((line.dbl("time") ?: 0.0) * 1000).toLong(),
            endMs = line.lng("endMs"),
            text = text,
            segments = segments,
            romanization = line.str("romanized"),
            translation = line.str("translation"),
            vocalist = line.str("vocalist"),
        )
    }
    val plainText = value.str("plainText")
    if (lines.isEmpty() && plainText.isNullOrBlank()) return null
    return LyricsCandidate(
        provider = provider,
        syncLevel = SyncLevel.fromWire(syncLevel),
        lines = lines,
        plainText = plainText,
        title = value.str("title") ?: "",
        artist = value.str("artist") ?: "",
        album = value.str("album"),
        durationSeconds = value.dbl("duration") ?: 0.0,
        isrc = value.str("isrc"),
        language = value.str("language"),
        origin = value.str("origin"),
        attributionName = attributionName,
        attributionUrl = attribution.str("url"),
        queriedArtist = value.str("queriedArtist") ?: "",
        queriedTitle = value.str("queriedTitle") ?: "",
        coverUrl = value.str("coverUrl"),
    )
}

// ---------------------------------------------------------------------------
// Lyrics cache: 30-day hits, failures never cached
// ---------------------------------------------------------------------------

internal class LyricsFileCache(private val dataDir: File) {

    private data class Entry(val savedAtMs: Long, val candidate: LyricsCandidate)

    private val file: File get() = File(dataDir, "lyrics-cache-v2.json")
    private val mutex = Mutex()
    private var loaded = false
    private val entries = mutableMapOf<String, Entry>()

    private fun loadLocked() {
        if (loaded) return
        loaded = true
        val root = readJsonObject(file) ?: return
        for ((key, element) in root) {
            val entry = element.asObject() ?: continue
            // Failures are never cached: a miss entry is stale by definition.
            if (entry.bool("found") == false) continue
            val candidate = candidateFromCacheJson(entry.obj("value")) ?: continue
            entries[key] = Entry(entry.lng("savedAt") ?: 0L, candidate)
        }
    }

    private fun persistLocked() {
        if (entries.size > MAX_ENTRIES) {
            val keep = entries.entries
                .sortedBy { it.value.savedAtMs }
                .takeLast(MAX_ENTRIES)
                .map { it.key }
                .toSet()
            entries.keys.retainAll(keep)
        }
        val root = buildJsonObject {
            entries.forEach { (key, entry) ->
                putJsonObject(key) {
                    put("found", true)
                    put("savedAt", entry.savedAtMs)
                    put("value", entry.candidate.toCacheJson())
                }
            }
        }
        runCatching { writeAtomically(file, root.toString()) }
    }

    /**
     * Cached candidate for [key], or null on a miss. Expired entries,
     * pre-engine entries (no provider/syncLevel/attribution) and line/plain
     * lyrics cached while an LRC.RED cover/ISRC was known (possible survivor
     * of a transient LRC.RED failure) are treated as misses and dropped.
     */
    suspend fun get(key: String): LyricsCandidate? = withContext(Dispatchers.IO) {
        mutex.withLock {
            loadLocked()
            val entry = entries[key] ?: return@withLock null
            val candidate = entry.candidate
            val stale = System.currentTimeMillis() - entry.savedAtMs > HIT_TTL_MS
            val inferiorSurvivor =
                (candidate.syncLevel == SyncLevel.LINE ||
                    candidate.syncLevel == SyncLevel.PLAIN) &&
                    candidate.provider != "lrc.red" &&
                    (candidate.isrc != null || candidate.coverUrl != null)
            // A cached lyric covering only part of the song (e.g. only
            // the second half) must not stick for 30 days: drop it so
            // the next request re-runs the provider chain, which now
            // prefers a complete candidate over a partial one.
            val partialSurvivor = isClearlyPartialLyrics(candidate)
            if (stale || inferiorSurvivor || partialSurvivor) {
                entries.remove(key)
                persistLocked()
                return@withLock null
            }
            candidate
        }
    }

    suspend fun put(key: String, candidate: LyricsCandidate) {
        withContext(Dispatchers.IO) {
            mutex.withLock {
                loadLocked()
                entries[key] = Entry(System.currentTimeMillis(), candidate)
                persistLocked()
            }
        }
    }

    suspend fun invalidate(key: String): Boolean = withContext(Dispatchers.IO) {
        mutex.withLock {
            loadLocked()
            val removed = entries.remove(key) != null
            if (removed) persistLocked()
            removed
        }
    }

    suspend fun clear() {
        withContext(Dispatchers.IO) {
            mutex.withLock {
                loaded = true
                entries.clear()
                runCatching { file.delete() }
                runCatching { File(dataDir, "lyrics-cache-v1.json").delete() }
            }
        }
    }

    /** Covers sitting in the lyrics cache, to seed the cover cache once
     *  (JS `coverCacheService` seeding): cover key -> (url, savedAt). */
    suspend fun coverSeeds(): List<Triple<String, String, Long>> =
        withContext(Dispatchers.IO) {
            mutex.withLock {
                loadLocked()
                entries.values.mapNotNull { entry ->
                    val candidate = entry.candidate
                    val url = candidate.coverUrl ?: return@mapNotNull null
                    if (candidate.queriedTitle.isBlank()) return@mapNotNull null
                    val key = "cover:" +
                        normalizeName(candidate.queriedArtist.ifBlank { "unknown" }) +
                        "::" + normalizeName(candidate.queriedTitle)
                    Triple(key, url, entry.savedAtMs)
                }
            }
        }

    companion object {
        private const val MAX_ENTRIES = 400
        private const val HIT_TTL_MS = 30L * 24 * 60 * 60 * 1000
    }
}

// ---------------------------------------------------------------------------
// Cover cache: its own file, only the explicit clear removes entries
// ---------------------------------------------------------------------------

private val LRC_RED_COVER_URL =
    Regex("^https://lrc\\.red/s/([A-Za-z0-9]{12})\\.webp(?:\\?.*)?$")

/**
 * Only a validated LRC.RED cover URL may enter (or stay in) the cover
 * cache. Anything else — a YouTube thumbnail that leaked into a seed,
 * a hand-edited or corrupted entry — is rejected so the hi-res cover
 * is re-resolved instead of a low-res/wrong image sticking forever.
 */
internal fun isTrustedLrcRedCoverUrl(url: String?): Boolean =
    url != null && LRC_RED_COVER_URL.matches(url.trim())

/** ISRC embedded in an LRC.RED cover URL, or null when not one. */
internal fun lrcRedIsrcFromCoverUrl(url: String?): String? =
    url?.trim()?.let { LRC_RED_COVER_URL.matchEntire(it) }
        ?.groupValues?.get(1)?.uppercase()
        ?.takeIf { isValidIsrc(it) }

/** Requested rendition size in a cover URL (`?size=2000`), or null. */
internal fun coverUrlSize(url: String?): Int? =
    url?.let { Regex("[?&]size=(\\d+)").find(it) }
        ?.groupValues?.get(1)?.toIntOrNull()

internal class CoverFileCache(private val dataDir: File) {

    private data class Entry(val url: String, val savedAtMs: Long, val source: String)

    private val file: File get() = File(dataDir, "cover-cache-v1.json")
    private val mutex = Mutex()
    private var loaded = false
    private val entries = mutableMapOf<String, Entry>()

    private val _urls = MutableStateFlow<Map<String, String>>(emptyMap())

    /** All cached covers by cache key (`vid:<id>`, `cover:<artist>::<title>`),
     *  for UI observation; prefer the repository's per-track lookup. */
    val urls: StateFlow<Map<String, String>> = _urls.asStateFlow()

    private fun publishLocked() {
        _urls.value = entries.mapValues { it.value.url }
    }

    private fun loadLocked() {
        if (loaded) return
        loaded = true
        val root = readJsonObject(file) ?: return
        for ((key, element) in root) {
            val entry = element.asObject() ?: continue
            val url = entry.str("url") ?: continue
            if (!isTrustedLrcRedCoverUrl(url)) continue
            entries[key] = Entry(
                url = url,
                savedAtMs = entry.lng("savedAt") ?: 0L,
                source = entry.str("source") ?: "lrc.red",
            )
        }
        publishLocked()
    }

    private fun persistLocked() {
        if (entries.size > MAX_ENTRIES) {
            val keep = entries.entries
                .sortedBy { it.value.savedAtMs }
                .takeLast(MAX_ENTRIES)
                .map { it.key }
                .toSet()
            entries.keys.retainAll(keep)
        }
        val root = buildJsonObject {
            entries.forEach { (key, entry) ->
                putJsonObject(key) {
                    put("url", entry.url)
                    put("savedAt", entry.savedAtMs)
                    put("source", entry.source)
                }
            }
        }
        runCatching { writeAtomically(file, root.toString()) }
    }

    /** Load into memory, seeding from the lyrics cache when empty. */
    suspend fun warm(seeds: suspend () -> List<Triple<String, String, Long>>) {
        withContext(Dispatchers.IO) {
            mutex.withLock {
                loadLocked()
                if (entries.isEmpty()) {
                    val seedEntries = runCatching { seeds() }.getOrDefault(emptyList())
                    var seeded = false
                    for ((key, url, savedAt) in seedEntries) {
                        if (!isTrustedLrcRedCoverUrl(url)) continue
                        entries[key] = Entry(url, savedAt, "lrc.red")
                        seeded = true
                    }
                    if (seeded) {
                        persistLocked()
                        publishLocked()
                    }
                }
            }
        }
    }

    suspend fun get(keys: List<String>): String? = withContext(Dispatchers.IO) {
        mutex.withLock {
            loadLocked()
            keys.firstNotNullOfOrNull { entries[it]?.url }
        }
    }

    /** Synchronous lookup for rendering; null until the cache is warm. */
    fun getCached(keys: List<String>): String? =
        keys.firstNotNullOfOrNull { _urls.value[it] }

    suspend fun remember(keys: List<String>, url: String, source: String = "lrc.red"): Boolean {
        if (keys.isEmpty() || !isTrustedLrcRedCoverUrl(url)) return false
        return withContext(Dispatchers.IO) {
            mutex.withLock {
                loadLocked()
                var changed = false
                for (key in keys) {
                    if (entries[key]?.url != url) {
                        entries[key] = Entry(url, System.currentTimeMillis(), source)
                        changed = true
                    }
                }
                if (changed) {
                    persistLocked()
                    publishLocked()
                }
                changed
            }
        }
    }

    /** Explicit user action only. Returns how many entries were removed. */
    suspend fun clear(): Int = withContext(Dispatchers.IO) {
        mutex.withLock {
            loadLocked()
            val removed = entries.size
            entries.clear()
            runCatching { file.delete() }
            publishLocked()
            removed
        }
    }

    companion object {
        private const val MAX_ENTRIES = 1000
    }
}

/** Same cached LRC.RED cover at a smaller rendition for lists/circles. */
fun sizedCoverUrl(url: String?, size: Int = 500): String? {
    if (url == null) return null
    return url.replace(Regex("([?&]size=)\\d+")) { "${it.groupValues[1]}$size" }
}
