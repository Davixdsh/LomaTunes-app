/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.lyrics

import com.lomatunes.models.LomaTrack
import java.text.Normalizer
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Query identity + text matching, ported from `lyricsService.js`
 * (resolveQuery / textSimilarity / recordConfidence) and the central
 * identification rules of `trackIdentificationService.js`: ONE artist+title
 * identity feeds every provider, never the raw YouTube channel.
 */

/** Lowercase, strip diacritics and punctuation, collapse whitespace. CJK and
 *  other scripts are kept as-is so original-script titles still match. */
internal fun normalizeName(value: String?): String {
    val decomposed = Normalizer.normalize(value ?: "", Normalizer.Form.NFD)
    val withoutMarks = decomposed.replace(Regex("\\p{Mn}+"), "")
    return withoutMarks.lowercase()
        .replace("&", " and ")
        .replace(Regex("[^\\p{L}\\p{N}]+"), " ")
        .trim()
        .replace(Regex("\\s+"), " ")
}

private val BRACKET_ARTIFACT = Regex(
    "[(\\[]\\s*(official\\s*(video|mv|audio|music\\s*video|lyric\\s*video)|" +
        "video\\s*oficial|clipe\\s*oficial|audio\\s*oficial|lyric\\s*video|lyrics|letra|" +
        "legendado|tradu[cç][aã]o|full\\s*album|full\\s*audio|visualizer|remastered|" +
        "4k|hd|uhd|audio|video|official)\\s*[)\\]]",
    RegexOption.IGNORE_CASE,
)

private val STANDALONE_ARTIFACT = Regex(
    "\\b(official\\s*(video|mv|audio)|music\\s*video|video\\s*oficial|clipe\\s*oficial|" +
        "lyric\\s*video|lyrics|letra|legendado|visualizer|4k|hd|uhd)\\b",
    RegexOption.IGNORE_CASE,
)

/** Remove YouTube packaging words from a title (JS `stripYouTubeArtifacts`). */
internal fun stripYouTubeArtifacts(title: String): String {
    if (title.isBlank()) return ""
    return title
        .replace(BRACKET_ARTIFACT, "")
        .replace(STANDALONE_ARTIFACT, "")
        .replace(Regex("\\s{2,}"), " ")
        .trim()
        .trim('-', '–', '—', '|', '·', ' ')
        .trim()
}

/** Conservative title cleanup for provider queries. */
internal fun cleanTitleText(title: String): String = stripYouTubeArtifacts(title)

private val CHANNEL_NOISE = Regex(
    "vevo|official|labels|records|entertainment|company",
    RegexOption.IGNORE_CASE,
)

private fun cleanChannelName(channel: String?): String {
    var name = (channel ?: "").trim()
    // "Artist - Topic" is the auto-generated artist channel: the artist is
    // the part before the suffix.
    name = name.replace(Regex("\\s*-\\s*Topic\\s*$", RegexOption.IGNORE_CASE), "").trim()
    if (name.isBlank() || CHANNEL_NOISE.containsMatchIn(name)) return ""
    return name
}

private fun parseDurationText(text: String?): Double {
    val parts = (text ?: "").trim().split(":").map { it.toDoubleOrNull() }
    if (parts.isEmpty() || parts.any { it == null }) return 0.0
    return parts.fold(0.0) { total, part -> total * 60 + (part ?: 0.0) }
}

/**
 * Resolve the single query identity for a track: the identified artist/title
 * when known, an "Artist - Title" split of the video title otherwise, and
 * the channel only as a last resort (never a VEVO/label/Topic channel name).
 */
internal fun resolveLyricsQuery(track: LomaTrack): LyricsQuery {
    var artist = track.artistDisplay.trim()
    if (artist.equals("Desconhecido", ignoreCase = true) ||
        artist.equals("Unknown", ignoreCase = true) ||
        artist.equals("Unknown Artist", ignoreCase = true)
    ) {
        artist = ""
    }
    artist = artist.replace(Regex("\\s*-\\s*Topic\\s*$", RegexOption.IGNORE_CASE), "").trim()

    var title = track.title.trim()

    // "Artist - Title" video titles: split when the artist is unknown, and
    // drop the redundant prefix when it just repeats the known artist.
    val separator = listOf(" - ", " – ", " — ").firstOrNull { title.contains(it) }
    if (separator != null) {
        val left = title.substringBefore(separator).trim()
        val right = title.substringAfter(separator).trim()
        if (left.isNotEmpty() && right.isNotEmpty() && left.length <= 80) {
            when {
                artist.isBlank() -> {
                    artist = left
                    title = right
                }
                normalizeName(left) == normalizeName(artist) -> title = right
            }
        }
    }

    if (artist.isBlank()) {
        artist = cleanChannelName(track.channel ?: track.uploader)
    }

    val cleanTitle = cleanTitleText(title).ifBlank { title }
    val duration = track.durationSeconds?.takeIf { it > 0 }
        ?: parseDurationText(track.durationText)
    return LyricsQuery(
        artist = artist,
        title = cleanTitle,
        album = track.album?.name?.trim() ?: "",
        durationSeconds = duration,
        rawArtist = artist,
        rawTitle = title,
    )
}

/** Lyrics cache key (JS `lyricsCacheKeyForTrack`). */
internal fun lyricsCacheKey(query: LyricsQuery): String? {
    if (query.title.isBlank()) return null
    return "lrc:${normalizeName(query.artist.ifBlank { "unknown" })}::${normalizeName(query.title)}"
}

/** Cover cache keys (JS `coverKeysForTrack`): video id + artist::title, plus
 *  the raw track identity so Home cards with uncleaned titles still hit. */
internal fun coverKeysForTrack(track: LomaTrack, query: LyricsQuery? = null): List<String> {
    val keys = mutableListOf<String>()
    if (track.id.isNotBlank()) keys += "vid:${track.id}"
    val resolved = query ?: resolveLyricsQuery(track)
    if (resolved.title.isNotBlank()) {
        keys += "cover:${normalizeName(resolved.artist.ifBlank { "unknown" })}::" +
            normalizeName(resolved.title)
    }
    val rawTitle = cleanTitleText(track.title).ifBlank { track.title }
    if (rawTitle.isNotBlank()) {
        val rawKey = "cover:${normalizeName(track.artistDisplay.ifBlank { "unknown" })}::" +
            normalizeName(rawTitle)
        if (rawKey !in keys) keys += rawKey
    }
    return keys
}

// ---------------------------------------------------------------------------
// Text similarity (JS `textSimilarity`)
// ---------------------------------------------------------------------------

private fun extractCharTokens(value: String): Set<String> {
    val tokens = mutableSetOf<String>()
    val chars = value.replace(Regex("\\s+"), "")
    for (i in chars.indices) {
        tokens += chars[i].toString()
        if (i + 1 < chars.length) tokens += chars.substring(i, i + 2)
    }
    return tokens
}

internal fun textSimilarity(aRaw: String?, bRaw: String?): Double {
    val stripPunct = { s: String? ->
        normalizeName(s).replace(Regex("[.,/#!$%^&*;:{}=\\-_`~()'\"?]"), "")
    }
    val a = stripPunct(aRaw)
    val b = stripPunct(bRaw)
    if (a.isEmpty() || b.isEmpty()) return 0.0
    if (a == b) return 1.0

    val cjk = Regex("[\\uAC00-\\uD7AF\\u3040-\\u309F\\u30A0-\\u30FF\\u4E00-\\u9FFF]")
    val hasCjk = cjk.containsMatchIn(a) || cjk.containsMatchIn(b)
    val tokensA: Set<String>
    val tokensB: Set<String>
    if (hasCjk) {
        tokensA = extractCharTokens(a)
        tokensB = extractCharTokens(b)
    } else {
        tokensA = a.split(" ").filter { it.isNotEmpty() }.toSet()
        tokensB = b.split(" ").filter { it.isNotEmpty() }.toSet()
    }
    if (tokensA.isEmpty() || tokensB.isEmpty()) return if (a == b) 1.0 else 0.0

    val intersection = tokensA.count { it in tokensB }
    val union = (tokensA + tokensB).size
    val jaccard = intersection.toDouble() / max(1, union)
    val containment = max(
        intersection.toDouble() / max(1, tokensA.size),
        intersection.toDouble() / max(1, tokensB.size),
    )
    return min(1.0, max(jaccard, containment * 0.92))
}

/** Does a provider candidate plausibly describe the queried recording? */
internal fun candidateMatches(candidate: LyricsCandidate, query: LyricsQuery): Boolean {
    if (candidate.title.isBlank() && candidate.artist.isBlank()) return true
    val direct = textSimilarity(candidate.title, query.title) * 0.6 +
        textSimilarity(candidate.artist, query.artist) * 0.4
    val swapped = textSimilarity(candidate.title, query.artist) * 0.6 +
        textSimilarity(candidate.artist, query.title) * 0.4
    if (max(direct, swapped) < 0.45) return false
    var duration = candidate.durationSeconds
    if (duration > 10_000) duration /= 1000 // some providers report ms
    if (duration > 0 && query.durationSeconds > 0 &&
        abs(duration - query.durationSeconds) > 45
    ) {
        return false
    }
    return true
}

// ---------------------------------------------------------------------------
// LRCLIB record confidence (JS `recordConfidence` / `pickBestMatch`)
// ---------------------------------------------------------------------------

internal fun recordConfidence(
    recordTitle: String,
    recordArtist: String,
    recordDurationSeconds: Double,
    query: LyricsQuery,
): Int {
    val queryArtistNorm = normalizeName(query.artist)
    val queryTitleNorm = normalizeName(query.title)
    val recordArtistNorm = normalizeName(recordArtist)
    val recordTitleNorm = normalizeName(recordTitle)

    if (recordTitleNorm.isNotEmpty() && recordTitleNorm == queryTitleNorm) {
        if (queryArtistNorm.isEmpty() || recordArtistNorm == queryArtistNorm) return 98
    }

    val titleSim = textSimilarity(recordTitle, query.title)
    val artistSim = if (query.artist.isNotBlank()) {
        textSimilarity(recordArtist, query.artist)
    } else {
        0.8
    }

    var confidence: Int
    if (query.artist.isNotBlank()) {
        val combined = artistSim * 0.40 + titleSim * 0.60
        confidence = (combined * 100).roundToInt()
        if (recordArtistNorm == queryArtistNorm) {
            confidence = max(confidence, 70 + (titleSim * 28).roundToInt())
        }
        if (recordTitleNorm == queryTitleNorm) {
            confidence = max(confidence, 65 + (artistSim * 33).roundToInt())
        }
    } else {
        confidence = (titleSim * 90).roundToInt()
    }

    if (confidence >= 45 && recordDurationSeconds > 0 && query.durationSeconds > 0) {
        val diff = abs(recordDurationSeconds - query.durationSeconds)
        when {
            diff > 90 -> confidence -= 15
            diff > 45 -> confidence -= 8
            diff > 20 -> confidence -= 4
        }
    }
    return confidence.coerceIn(0, 100)
}

internal fun confidenceAccepted(confidence: Int): Boolean = confidence >= 48

/** Artist without featured guests / parentheticals, for query variations. */
internal fun baseArtistName(artist: String): String {
    val base = artist.split(Regex("\\s+(?:feat\\.?|ft\\.?|featuring|with)\\s+", RegexOption.IGNORE_CASE))
        .firstOrNull()?.trim() ?: ""
    return base.replace(Regex("\\s*\\([^)]*\\)\\s*"), " ").trim()
}
