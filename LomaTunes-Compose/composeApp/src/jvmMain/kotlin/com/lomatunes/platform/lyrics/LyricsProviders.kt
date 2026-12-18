/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.lyrics

import com.lomatunes.models.LomaTrack
import java.io.IOException
import java.io.InputStream
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.net.http.HttpTimeoutException
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import kotlin.math.abs
import kotlin.math.max
import kotlin.random.Random
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Provider HTTP layer, ported from `lyricsService.js`. No endpoint is
 * invented: every URL is the provider's public contract from the JS source.
 * Unison is never contacted. All calls are blocking and must run on an IO
 * dispatcher; failures return null/empty, never throw.
 */
internal class LyricsProviders {

    private val client: HttpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(10))
        .followRedirects(HttpClient.Redirect.NORMAL)
        .build()

    /** LRCLIB rate-limit cooldown (JS `retryAfterAt`). */
    @Volatile
    private var lrclibRetryAfterAtMs: Long = 0L

    private data class HttpResult(
        val status: Int,
        val body: String,
        val contentType: String? = null,
        val retryAfter: String? = null,
        val error: String? = null,
    ) {
        val ok: Boolean get() = status in 200..299
    }

    private fun get(
        url: String,
        timeoutMs: Long = PROVIDER_TIMEOUT_MS,
        headers: Map<String, String> = emptyMap(),
    ): HttpResult {
        val builder = HttpRequest.newBuilder()
            .uri(URI.create(url))
            .timeout(Duration.ofMillis(timeoutMs))
            .header("Accept", "application/json, text/xml, */*")
            .header("User-Agent", USER_AGENT)
            .GET()
        headers.forEach { (name, value) -> builder.setHeader(name, value) }
        return try {
            val response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString())
            HttpResult(
                status = response.statusCode(),
                body = response.body() ?: "",
                contentType = response.headers().firstValue("content-type").orElse(null),
                retryAfter = response.headers().firstValue("Retry-After").orElse(null),
            )
        } catch (e: HttpTimeoutException) {
            HttpResult(0, "", error = "timeout")
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            HttpResult(0, "", error = "interrupted")
        } catch (e: IOException) {
            HttpResult(0, "", error = "network")
        } catch (e: IllegalArgumentException) {
            HttpResult(0, "", error = "bad-url")
        }
    }

    private fun parseJson(text: String): JsonElement? =
        runCatching { Json.parseToJsonElement(text) }.getOrNull()

    /** Blocking backoff between transient-failure retries (IO thread). */
    private fun sleepMs(ms: Long): Boolean = try {
        Thread.sleep(ms)
        true
    } catch (e: InterruptedException) {
        Thread.currentThread().interrupt()
        false
    }

    private fun queryString(params: List<Pair<String, String>>): String =
        params.filter { it.second.isNotEmpty() }
            .joinToString("&") { (key, value) ->
                "${URLEncoder.encode(key, StandardCharsets.UTF_8)}=" +
                    URLEncoder.encode(value, StandardCharsets.UTF_8)
            }

    // -----------------------------------------------------------------------
    // Attribution / finalization (JS `finalizeCandidate`)
    // -----------------------------------------------------------------------

    private fun finalizeCandidate(
        candidate: LyricsCandidate?,
        query: LyricsQuery,
    ): LyricsCandidate? {
        if (candidate == null || !candidateMatches(candidate, query)) return null
        val originKey = (candidate.origin ?: candidate.provider).lowercase()
        val originName = ORIGIN_NAMES[originKey]
            ?: candidate.origin
            ?: ORIGIN_NAMES[candidate.provider]
            ?: candidate.provider
        return candidate.copy(
            origin = candidate.origin ?: candidate.provider,
            attributionName = candidate.attributionName ?: originName,
            attributionUrl = candidate.attributionUrl
                ?: candidate.isrc?.let { "https://lrc.red/s/$it" },
            queriedArtist = query.artist,
            queriedTitle = query.title,
        )
    }

    // -----------------------------------------------------------------------
    // ISRC: from the track when known, else MusicBrainz (JS `resolveIsrc`)
    // -----------------------------------------------------------------------

    fun resolveIsrc(track: LomaTrack, query: LyricsQuery, log: MutableList<String>): String? {
        val known = listOf("isrc", "ISRC", "recordingIsrc", "recording_isrc")
            .firstNotNullOfOrNull { key ->
                (track.extra[key] as? kotlinx.serialization.json.JsonPrimitive)
                    ?.let { runCatching { it.content }.getOrNull() }
            }
            ?.uppercase()
        if (isValidIsrc(known)) return known
        if (query.artist.isBlank() || query.title.isBlank()) return null

        val escape = { value: String -> value.replace("\\", "\\\\").replace("\"", "\\\"") }
        val mbQuery = "recording:\"${escape(query.title)}\" AND artist:\"${escape(query.artist)}\""
        val url = "https://musicbrainz.org/ws/2/recording/?" + queryString(
            listOf("query" to mbQuery, "fmt" to "json", "limit" to "5"),
        )
        // One retry on a transient failure: without an ISRC there is
        // no LRC.RED lyric and no hi-res cover at all, so a single
        // MusicBrainz 503/timeout must not decide the whole track.
        // The pause also respects MusicBrainz's ~1 request/second.
        var res = get(url)
        if (!res.ok && (res.status == 429 || res.status == 503 ||
                res.error == "timeout" || res.error == "network")
        ) {
            if (sleepMs(1_100L)) res = get(url)
        }
        if (!res.ok) {
            log += "musicbrainz:${res.error ?: res.status}"
            return null
        }
        val data = parseJson(res.body).asObject() ?: return null
        for (element in data.arr("recordings") ?: emptyList()) {
            val recording = element.asObject() ?: continue
            val isrc = (recording.arr("isrcs") ?: emptyList())
                .mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
                .firstOrNull { isValidIsrc(it) } ?: continue
            val artist = (recording.arr("artist-credit") ?: emptyList())
                .mapNotNull { it.asObject().str("name") }
                .joinToString(" ")
            val duration = (recording.dbl("length") ?: 0.0) / 1000
            if (textSimilarity(recording.str("title"), query.title) < 0.7) continue
            if (artist.isNotBlank() && textSimilarity(artist, query.artist) < 0.5) continue
            if (duration > 0 && query.durationSeconds > 0 &&
                abs(duration - query.durationSeconds) > 20
            ) {
                continue
            }
            log += "isrc:musicbrainz:${isrc.uppercase()}"
            return isrc.uppercase()
        }
        return null
    }

    // -----------------------------------------------------------------------
    // LRC.RED (by ISRC): metadata JSON + TTML
    // -----------------------------------------------------------------------

    fun fetchLrcRed(isrc: String, query: LyricsQuery, log: MutableList<String>): LyricsCandidate? {
        val metaRes = get("https://lrc.red/s/$isrc.json")
        if (!metaRes.ok) {
            log += "lrc.red:${metaRes.error ?: metaRes.status}"
            return null
        }
        val meta = parseJson(metaRes.body).asObject()
        if (meta == null) {
            log += "lrc.red:invalid-json"
            return null
        }
        val metaTitle = meta.str("title")
        if (metaTitle != null && textSimilarity(metaTitle, query.title) < 0.6) {
            log += "lrc.red:match-rejected"
            return null
        }
        val ttmlRes = get("https://lrc.red/s/$isrc.ttml")
        if (!ttmlRes.ok) {
            log += "lrc.red-ttml:${ttmlRes.error ?: ttmlRes.status}"
            return null
        }
        val parsed = parseTtml(ttmlRes.body, "lrc.red")
        if (parsed == null) {
            log += "lrc.red:invalid-ttml"
            return null
        }
        // The JSON metadata declares the real granularity (sync: "word"); if
        // the TTML carries timed segments, that declaration outranks the
        // coverage heuristic, which background/instrumental lines can dilute
        // below 50%. Segments themselves still come only from the TTML.
        val declared = (meta.str("sync") ?: "").lowercase()
        val hasSegments = parsed.lines.any { it.segments.isNotEmpty() }
        var syncLevel = parsed.syncLevel
        if (hasSegments && "word" in declared && syncLevel == SyncLevel.LINE) {
            syncLevel = SyncLevel.WORD
        }
        if (hasSegments && "syllab" in declared && syncLevel != SyncLevel.SYLLABLE) {
            syncLevel = SyncLevel.SYLLABLE
        }
        return finalizeCandidate(
            parsed.copy(
                syncLevel = syncLevel,
                isrc = isrc,
                title = metaTitle ?: query.title,
                artist = meta.str("artist") ?: query.artist,
                album = meta.str("album"),
                durationSeconds = meta.dbl("duration") ?: 0.0,
                language = meta.str("language") ?: parsed.language,
                origin = "lrc.red",
                attributionUrl = meta.str("page") ?: "https://lrc.red/s/$isrc",
            ),
            query,
        )
    }

    // -----------------------------------------------------------------------
    // LyricsPlus / Better Lyrics / LiriQo
    // -----------------------------------------------------------------------

    fun fetchLyricsPlus(
        query: LyricsQuery,
        isrc: String?,
        log: MutableList<String>,
    ): LyricsCandidate? {
        val params = mutableListOf("title" to query.title, "artist" to query.artist)
        if (query.album.isNotBlank()) params += "album" to query.album
        if (query.durationSeconds > 0) {
            params += "duration" to query.durationSeconds.toInt().toString()
        }
        if (isrc != null) params += "isrc" to isrc
        val res = get("https://lyricsplus.binimum.org/v2/lyrics/get?${queryString(params)}")
        if (!res.ok) {
            log += "lyricsplus:${res.error ?: res.status}"
            return null
        }
        val json = parseJson(res.body).asObject()
        if (json == null) {
            log += "lyricsplus:invalid-json"
            return null
        }
        return finalizeCandidate(parseLyricsPlus(json), query)
    }

    fun fetchBetterLyrics(query: LyricsQuery, log: MutableList<String>): LyricsCandidate? {
        val params = mutableListOf("s" to query.title, "a" to query.artist)
        if (query.album.isNotBlank()) params += "al" to query.album
        if (query.durationSeconds > 0) {
            params += "d" to query.durationSeconds.toInt().toString()
        }
        val res = get("https://api.betterlyrics.org/getLyrics?${queryString(params)}")
        if (!res.ok) {
            log += "betterlyrics:${res.error ?: res.status}"
            return null
        }
        val json = parseJson(res.body).asObject()
        if (json == null) {
            log += "betterlyrics:invalid-json"
            return null
        }
        val ttml = json.str("ttml")
        if (ttml == null) {
            log += "betterlyrics:no-ttml"
            return null
        }
        val parsed = parseTtml(ttml, "betterlyrics")
        if (parsed == null) {
            log += "betterlyrics:invalid-ttml"
            return null
        }
        return finalizeCandidate(
            parsed.copy(title = query.title, artist = query.artist, origin = "betterlyrics"),
            query,
        )
    }

    fun fetchLiriQo(query: LyricsQuery, log: MutableList<String>): List<LyricsCandidate> {
        val q = URLEncoder.encode(
            "${query.artist} ${query.title}".trim(),
            StandardCharsets.UTF_8,
        )
        val res = get("https://api.liriqo-alfarrizi.my.id/v1/lyrics?Q=$q")
        if (!res.ok) {
            log += "liriqo:${res.error ?: res.status}"
            return emptyList()
        }
        val json = parseJson(res.body).asObject()
        if (json == null) {
            log += "liriqo:invalid-json"
            return emptyList()
        }
        return parseLiriQo(json).mapNotNull { finalizeCandidate(it, query) }
    }

    // -----------------------------------------------------------------------
    // LRCLIB: /api/get exact, then /api/search variations (JS `queryLrclib`)
    // -----------------------------------------------------------------------

    private data class LrclibFetch(
        val data: JsonElement? = null,
        val httpError: String? = null,
        val notFound: Boolean = false,
    )

    private fun fetchLrclibJson(path: String, params: List<Pair<String, String>>): LrclibFetch {
        if (System.currentTimeMillis() < lrclibRetryAfterAtMs) {
            return LrclibFetch(httpError = "429")
        }
        val res = get(
            "https://lrclib.net$path?${queryString(params)}",
            timeoutMs = LRCLIB_TIMEOUT_MS,
            headers = mapOf("Accept" to "application/json"),
        )
        if (res.status == 404) return LrclibFetch(notFound = true)
        if (!res.ok) {
            if (res.status == 429 || res.status == 503) {
                val waitMs = retryAfterMs(res.retryAfter)
                val delay = max(1000L, waitMs)
                lrclibRetryAfterAtMs = System.currentTimeMillis() + delay +
                    (Random.nextDouble() * delay * 0.15).toLong()
            }
            return LrclibFetch(httpError = res.error ?: res.status.toString())
        }
        if (res.body.isBlank()) return LrclibFetch(httpError = "500")
        val data = parseJson(res.body) ?: return LrclibFetch(httpError = "500")
        return LrclibFetch(data = data)
    }

    private fun retryAfterMs(header: String?): Long {
        if (header.isNullOrBlank()) return 30_000L
        header.toLongOrNull()?.let { return it * 1000 }
        val date = runCatching {
            ZonedDateTime.parse(header, DateTimeFormatter.RFC_1123_DATE_TIME)
        }.getOrNull() ?: return 30_000L
        return max(1000L, date.toInstant().toEpochMilli() - System.currentTimeMillis())
    }

    private fun buildQueryAttempts(query: LyricsQuery): List<List<Pair<String, String>>> {
        val attempts = mutableListOf<List<Pair<String, String>>>()
        val seen = mutableSetOf<String>()
        fun push(params: List<Pair<String, String>>) {
            val key = params.joinToString("&") { "${it.first}=${it.second}" }
            if (seen.add(key)) attempts += params
        }
        val artistBase = baseArtistName(query.artist)
        val cleanTitle = stripYouTubeArtifacts(query.title)
        val slimTitle = cleanTitleText(
            query.title.replace(Regex("\\[[^\\]]*\\]|\\([^)]*\\)"), " ").trim(),
        )
        if (query.artist.isNotBlank() && cleanTitle.isNotBlank()) {
            push(listOf("q" to "${query.artist} $cleanTitle"))
            push(listOf("artist_name" to query.artist, "track_name" to cleanTitle))
        }
        if (artistBase.isNotBlank() && cleanTitle.isNotBlank()) {
            push(listOf("q" to "$artistBase $cleanTitle"))
            push(listOf("artist_name" to artistBase, "track_name" to cleanTitle))
        }
        if (artistBase.isNotBlank() && slimTitle.isNotBlank() && slimTitle != cleanTitle) {
            push(listOf("q" to "$artistBase $slimTitle"))
        }
        if (query.artist.isNotBlank() && query.title != cleanTitle) {
            push(listOf("q" to "${query.artist} ${query.title}"))
        }
        if (cleanTitle.isNotBlank()) {
            push(listOf("q" to cleanTitle))
            push(listOf("track_name" to cleanTitle))
        }
        return attempts
    }

    private fun pickBestLrclibMatch(
        results: List<JsonObject>,
        query: LyricsQuery,
    ): Pair<JsonObject, Int>? {
        var best: Pair<JsonObject, Int>? = null
        var bestScore = Double.NEGATIVE_INFINITY
        for (record in results) {
            if (!isUsableLrclibRecord(record)) continue
            val confidence = recordConfidence(
                recordTitle = record.str("trackName") ?: record.str("name") ?: "",
                recordArtist = record.str("artistName") ?: "",
                recordDurationSeconds = record.dbl("duration") ?: 0.0,
                query = query,
            )
            if (!confidenceAccepted(confidence)) continue
            val synced = !record.str("syncedLyrics").isNullOrBlank()
            val recordDuration = record.dbl("duration") ?: 0.0
            val durationPenalty = if (query.durationSeconds > 0 && recordDuration > 0) {
                minOf(12.0, max(0.0, abs(recordDuration - query.durationSeconds) / 10))
            } else {
                0.0
            }
            val score = confidence - durationPenalty + if (synced) 8 else 0
            if (score > bestScore) {
                bestScore = score
                best = record to confidence
            }
        }
        return best
    }

    /** Returns the winning LRCLIB candidate, or null; [log] notes failures. */
    fun fetchLrclib(query: LyricsQuery, log: MutableList<String>): LyricsCandidate? {
        if (query.artist.isNotBlank() && query.title.isNotBlank()) {
            val exact = fetchLrclibJson(
                "/api/get",
                listOf("artist_name" to query.artist, "track_name" to query.title),
            )
            val record = exact.data.asObject()
            if (record != null && isUsableLrclibRecord(record)) {
                val confidence = recordConfidence(
                    recordTitle = record.str("trackName") ?: record.str("name") ?: "",
                    recordArtist = record.str("artistName") ?: "",
                    recordDurationSeconds = record.dbl("duration") ?: 0.0,
                    query = query,
                )
                if (confidenceAccepted(confidence)) {
                    return finalizeCandidate(normalizeLrclibRecord(record), query)
                }
            }
        }

        var lastHttpError: String? = null
        for (attempt in buildQueryAttempts(query)) {
            val search = fetchLrclibJson("/api/search", attempt)
            val httpError = search.httpError
            if (httpError != null && httpError != "network") {
                lastHttpError = httpError
                val code = httpError.toIntOrNull() ?: 0
                if (code == 429 || code >= 500) break
                continue
            }
            val results = search.data.asArray()
                ?.mapNotNull { it.asObject() }
                ?: emptyList()
            val best = pickBestLrclibMatch(results, query)
            if (best != null) {
                return finalizeCandidate(normalizeLrclibRecord(best.first), query)
            }
            if (httpError == "network") {
                lastHttpError = "network"
                break
            }
        }
        if (lastHttpError != null) log += "lrclib:$lastHttpError"
        return null
    }

    // -----------------------------------------------------------------------
    // Hi-res cover from LRC.RED (JS `fetchCover`): 2000, then smaller sizes,
    // validated as a square WebP of at least 300px from the header bytes.
    // -----------------------------------------------------------------------

    data class CoverInfo(
        val url: String,
        val requestedSize: Int,
        val width: Int,
        val height: Int,
    )

    fun fetchCover(isrc: String, log: MutableList<String>): CoverInfo? {
        for (size in listOf(2000, 1500, 1000, 500)) {
            val url = "https://lrc.red/s/$isrc.webp?size=$size"
            // A transient failure (timeout, network, 429/5xx) at the
            // largest size must not silently downgrade the cover to a
            // smaller rendition for good: retry that size once before
            // falling through. A definitive answer (404, non-image,
            // invalid WebP) moves straight to the next size.
            var attempt = 0
            while (attempt < 2) {
                attempt++
                val result = getBytesLimited(url, maxBytes = 65_536)
                val bytes = result.bytes
                if (bytes == null) {
                    if (result.transient && attempt < 2 && sleepMs(500L)) continue
                    break
                }
                val dims = webpDimensions(bytes) ?: break
                val (width, height) = dims
                if (width < 300) break
                if (abs(width - height).toDouble() / width > 0.1) break
                log += "cover:lrc.red:${width}x$height"
                return CoverInfo(url, size, width, height)
            }
        }
        log += "cover:unavailable"
        return null
    }

    private data class BytesResult(
        val bytes: ByteArray? = null,
        /** Timeout/network/429/5xx: worth one retry at the same size. */
        val transient: Boolean = false,
    )

    private fun getBytesLimited(
        url: String,
        maxBytes: Int,
        useRange: Boolean = true,
    ): BytesResult {
        val builder = HttpRequest.newBuilder()
            .uri(URI.create(url))
            .timeout(Duration.ofMillis(PROVIDER_TIMEOUT_MS))
            .header("User-Agent", USER_AGENT)
            .header("Accept", "image/webp,image/*,*/*")
            .GET()
        if (useRange) builder.header("Range", "bytes=0-${maxBytes - 1}")
        return try {
            val response = client.send(
                builder.build(),
                HttpResponse.BodyHandlers.ofInputStream(),
            )
            val status = response.statusCode()
            if (status !in 200..299) {
                response.body()?.close()
                // Some CDNs reject Range on this route (416/400): the
                // cover itself may still exist, so retry once reading
                // only the header bytes of the full response.
                if (useRange && (status == 400 || status == 416)) {
                    return getBytesLimited(url, maxBytes, useRange = false)
                }
                return BytesResult(
                    transient = status == 429 || status >= 500,
                )
            }
            val contentType = response.headers().firstValue("content-type").orElse(null)
            if (!contentType.isNullOrBlank() && !contentType.startsWith("image/")) {
                response.body()?.close()
                return BytesResult()
            }
            val bytes = response.body()?.use { stream: InputStream ->
                val buffer = ByteArray(maxBytes)
                var read = 0
                while (read < maxBytes) {
                    val chunk = stream.read(buffer, read, maxBytes - read)
                    if (chunk < 0) break
                    read += chunk
                }
                buffer.copyOf(read)
            }
            BytesResult(bytes = bytes)
        } catch (e: HttpTimeoutException) {
            BytesResult(transient = true)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            BytesResult()
        } catch (e: IOException) {
            BytesResult(transient = true)
        } catch (e: IllegalArgumentException) {
            BytesResult()
        }
    }

    companion object {
        private const val PROVIDER_TIMEOUT_MS = 8_000L
        private const val LRCLIB_TIMEOUT_MS = 10_000L
        private const val USER_AGENT =
            "LomaTunes Compose (https://github.com/Davixdsh/LomaTunes-app)"

        private val ORIGIN_NAMES = mapOf(
            "apple" to "Apple Music",
            "apple_music" to "Apple Music",
            "apple_music_liriqo" to "Apple Music",
            "qq" to "QQ Music",
            "qq_portato" to "QQ Music",
            "musixmatch" to "Musixmatch",
            "lrc.red" to "LRC.RED",
            "lrclib" to "LRCLIB",
            "liriqo" to "LiriQo",
            "lyricsplus" to "LyricsPlus",
            "betterlyrics" to "Better Lyrics",
            "deezer" to "Deezer",
        )
    }
}
