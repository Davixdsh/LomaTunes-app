/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.lyrics

import com.lomatunes.ui.contract.LyricWord
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import kotlin.math.roundToLong

/**
 * LomaLyricsEngine, Windows/JVM port of the shared JavaScript engine
 * (`lyricsEngine.js` + `lyricsService.js` + `coverCacheService.js` on the
 * `windows-desktop` branch).
 *
 * Every provider is normalized into one candidate model and ranked by REAL
 * sync granularity first (syllable > word > line > plain), then by provider
 * preference (LRC.RED > LyricsPlus > Better Lyrics > LRCLIB > LiriQo), with
 * an original-script bonus so a lyric in its original non-Latin alphabet
 * (Korean, Japanese, Chinese, Cyrillic, ...) beats a romanized rendering of
 * the same song at the same granularity. Romanization and translation are
 * always kept separate from the original text.
 *
 * Timestamps are never invented: a word/syllable segment only exists when
 * the provider timed it. Internal times are integer milliseconds.
 */

/** Provider preference order, best first (JS `PROVIDER_ORDER`). */
internal val PROVIDER_ORDER = listOf("lrc.red", "lyricsplus", "betterlyrics", "lrclib", "liriqo")

internal enum class SyncLevel(val wire: String, val rank: Int) {
    SYLLABLE("syllable", 3),
    WORD("word", 2),
    LINE("line", 1),
    PLAIN("plain", 0);

    companion object {
        fun fromWire(value: String?): SyncLevel =
            entries.firstOrNull { it.wire == value?.lowercase() } ?: PLAIN
    }
}

/** One provider-timed segment (word or syllable). [text] keeps any trailing
 *  space the provider used as the word boundary. */
internal data class LyricSegment(
    val startMs: Long,
    val endMs: Long,
    val text: String,
)

internal data class CandidateLine(
    val startMs: Long,
    /** Null when the provider did not time the line end. */
    val endMs: Long? = null,
    val text: String,
    val segments: List<LyricSegment> = emptyList(),
    /** Provider transliteration for this line, separate from [text]. */
    val romanization: String? = null,
    /** Provider translation for this line, separate from [text]. */
    val translation: String? = null,
    val vocalist: String? = null,
)

internal data class LyricsCandidate(
    val provider: String,
    val syncLevel: SyncLevel,
    val lines: List<CandidateLine> = emptyList(),
    val plainText: String? = null,
    val title: String = "",
    val artist: String = "",
    val album: String? = null,
    /** Seconds as reported (some providers report ms; matching copes). */
    val durationSeconds: Double = 0.0,
    val isrc: String? = null,
    val language: String? = null,
    val origin: String? = null,
    val attributionName: String? = null,
    val attributionUrl: String? = null,
    val queriedArtist: String = "",
    val queriedTitle: String = "",
    var coverUrl: String? = null,
    /** True when this winner must not poison the 30-day cache (a transient
     *  LRC.RED failure may be hiding a word/syllable lyric). */
    var noCache: Boolean = false,
) {
    val isUsable: Boolean get() = lines.isNotEmpty() || !plainText.isNullOrBlank()
}

/** The single artist/title identity every provider is queried with. */
internal data class LyricsQuery(
    val artist: String,
    val title: String,
    val album: String = "",
    val durationSeconds: Double = 0.0,
    val rawArtist: String = artist,
    val rawTitle: String = title,
)

/**
 * Rank a candidate: sync granularity dominates, provider preference breaks
 * ties, and an original non-Latin script beats a romanized rendering at the
 * same granularity (bonus larger than the whole provider spread, smaller
 * than one granularity step).
 */
internal fun rankCandidate(candidate: LyricsCandidate): Int {
    val idx = PROVIDER_ORDER.indexOf(candidate.provider)
    val provider = if (idx < 0) 0 else PROVIDER_ORDER.size - idx
    return candidate.syncLevel.rank * 100 + provider + originalScriptBonus(candidate)
}

/** First timed line start, or null for plain/no lines. */
internal fun candidateFirstStartMs(candidate: LyricsCandidate): Long? =
    candidate.lines.minOfOrNull { it.startMs }

/** Last timed line/segment end, or null for plain/no lines. */
internal fun candidateLastEndMs(candidate: LyricsCandidate): Long? =
    candidate.lines.maxOfOrNull { line ->
        maxOf(
            line.endMs ?: line.startMs,
            line.segments.maxOfOrNull { it.endMs } ?: line.startMs,
        )
    }

/** Duration in seconds, normalizing providers that report milliseconds. */
internal fun normalizedDurationSeconds(durationSeconds: Double): Double =
    if (durationSeconds > 10_000) durationSeconds / 1000 else durationSeconds

/**
 * True when a timed lyric clearly covers only part of the song: it
 * starts after 40% of the duration (only the second half exists) or
 * ends before 60%. Long intros/outros can approach this, so this is
 * only used to (a) keep looking for a fuller candidate, (b) refuse to
 * cache the partial winner for 30 days, and (c) drop an already
 * cached partial lyric — never to discard the only lyric available.
 * Unknown/short durations cannot be judged and return false.
 */
internal fun isClearlyPartialLyrics(
    candidate: LyricsCandidate,
    durationSeconds: Double = candidate.durationSeconds,
): Boolean {
    val durationMs = normalizedDurationSeconds(durationSeconds) * 1000
    if (durationMs < 60_000 || candidate.lines.size < 4) return false
    val firstStartMs = candidateFirstStartMs(candidate) ?: return false
    val lastEndMs = candidateLastEndMs(candidate) ?: return false
    return firstStartMs > durationMs * 0.40 || lastEndMs < durationMs * 0.60
}

/**
 * True when [candidate] is partial *relative to an alternative*: the
 * alternative starts much earlier (or ends much later) and covers a
 * substantially larger span. This is the "lyrics only in the second
 * half" failure: a word/syllable candidate covering half the song
 * outranked a complete line/plain candidate purely on granularity.
 */
private fun isPartialComparedTo(
    candidate: LyricsCandidate,
    alternatives: List<LyricsCandidate>,
    durationSeconds: Double,
): Boolean {
    val firstStartMs = candidateFirstStartMs(candidate) ?: return false
    val lastEndMs = candidateLastEndMs(candidate) ?: return false
    val spanMs = (lastEndMs - firstStartMs).coerceAtLeast(0L)
    val durationMs = normalizedDurationSeconds(durationSeconds) * 1000
    // A meaningful head/tail gap: at least 20s, or 15% of the song.
    val gapMs = maxOf(20_000.0, durationMs * 0.15)
    return alternatives.any { other ->
        if (other === candidate) return@any false
        val otherFirstMs = candidateFirstStartMs(other) ?: return@any false
        val otherLastMs = candidateLastEndMs(other) ?: return@any false
        val otherSpanMs = (otherLastMs - otherFirstMs).coerceAtLeast(0L)
        val coversMuchMore = otherSpanMs >= spanMs * 1.4 &&
            other.lines.size * 5 >= candidate.lines.size * 4
        val missingHead = firstStartMs - otherFirstMs >= gapMs &&
            otherLastMs >= lastEndMs - gapMs
        val missingTail = otherLastMs - lastEndMs >= gapMs &&
            otherFirstMs <= firstStartMs + gapMs
        coversMuchMore && (missingHead || missingTail)
    }
}

internal fun pickBestCandidate(
    candidates: List<LyricsCandidate>,
    durationSeconds: Double = 0.0,
): LyricsCandidate? {
    val usable = candidates.filter { it.isUsable }
    if (usable.isEmpty()) return null
    val effectiveDuration = normalizedDurationSeconds(durationSeconds)
        .takeIf { it > 0 }
        ?: usable.maxOf { normalizedDurationSeconds(it.durationSeconds) }
    // Completeness beats granularity: a complete line/plain lyric
    // wins over a word/syllable lyric that only covers part of the
    // song. When every candidate is partial, ranking is unchanged.
    val complete = usable.filterNot { candidate ->
        isPartialComparedTo(candidate, usable, effectiveDuration)
    }
    val pool = complete.ifEmpty { usable }
    return pool.maxByOrNull { rankCandidate(it) }
}

/** +10 when at least 30% of the letters are in a non-Latin script. */
internal fun originalScriptBonus(candidate: LyricsCandidate): Int {
    val text = if (candidate.lines.isNotEmpty()) {
        candidate.lines.joinToString(" ") { it.text }
    } else {
        candidate.plainText ?: ""
    }
    var letters = 0
    var nonLatin = 0
    text.codePoints().forEach { cp ->
        if (Character.isLetter(cp)) {
            letters++
            val script = runCatching { Character.UnicodeScript.of(cp) }.getOrNull()
            if (script != null &&
                script != Character.UnicodeScript.LATIN &&
                script != Character.UnicodeScript.COMMON &&
                script != Character.UnicodeScript.INHERITED
            ) {
                nonLatin++
            }
        }
    }
    return if (letters > 0 && nonLatin.toDouble() / letters >= 0.3) 10 else 0
}

/** True when [text] contains a letter outside the Latin script. */
internal fun hasNonLatinLetter(text: String): Boolean =
    text.codePoints().anyMatch { cp ->
        if (!Character.isLetter(cp)) {
            false
        } else {
            val script = runCatching { Character.UnicodeScript.of(cp) }.getOrNull()
            script != null &&
                script != Character.UnicodeScript.LATIN &&
                script != Character.UnicodeScript.COMMON &&
                script != Character.UnicodeScript.INHERITED
        }
    }

/** Script detection from the text itself (JS `detectScript`); a document's
 *  declared xml:lang is never trusted for the content language. */
internal fun detectScript(text: String): String? = when {
    text.any { it in '\uAC00'..'\uD7AF' || it in '\u1100'..'\u11FF' } -> "ko"
    text.any { it in '\u3040'..'\u309F' || it in '\u30A0'..'\u30FF' } -> "ja"
    text.any { it in '\u4E00'..'\u9FFF' } -> "zh"
    else -> null
}

internal fun isValidIsrc(value: String?): Boolean =
    value != null && Regex("^[A-Z]{2}[A-Z0-9]{3}\\d{7}$").matches(value.uppercase())

/** Parse WebP dimensions from header bytes (VP8X / VP8L / VP8). */
internal fun webpDimensions(bytes: ByteArray): Pair<Int, Int>? {
    if (bytes.size < 30) return null
    fun ascii(from: Int, until: Int) = String(bytes, from, until - from, Charsets.US_ASCII)
    if (ascii(0, 4) != "RIFF" || ascii(8, 12) != "WEBP") return null
    fun u8(i: Int) = bytes[i].toInt() and 0xFF
    return when (ascii(12, 16)) {
        "VP8X" -> {
            val width = 1 + (u8(24) or (u8(25) shl 8) or (u8(26) shl 16))
            val height = 1 + (u8(27) or (u8(28) shl 8) or (u8(29) shl 16))
            width to height
        }
        "VP8L" -> {
            if (u8(20) != 0x2F) return null
            val bits = u8(21) or (u8(22) shl 8) or (u8(23) shl 16) or (u8(24) shl 24)
            (1 + (bits and 0x3FFF)) to (1 + ((bits shr 14) and 0x3FFF))
        }
        "VP8 " -> {
            val width = (u8(26) or (u8(27) shl 8)) and 0x3FFF
            val height = (u8(28) or (u8(29) shl 8)) and 0x3FFF
            width to height
        }
        else -> null
    }
}

/**
 * Display layout for timed segments (JS `layoutSegments`): trimmed text plus
 * whether a real word space follows it. A boundary is a word space when the
 * provider kept whitespace there OR when the line text has whitespace
 * between this segment and the next. Syllable segments inside a word stay
 * joined, so a renderer wrapping only between [spaceAfter] boundaries never
 * splits a word and never glues two words together.
 */
data class LyricSegmentLayout(
    val startMs: Long,
    val endMs: Long,
    val text: String,
    val spaceAfter: Boolean,
)

fun layoutSegments(words: List<LyricWord>, lineText: String): List<LyricSegmentLayout> {
    val line = java.text.Normalizer.normalize(lineText, java.text.Normalizer.Form.NFC)
    val lineLower = line.lowercase()
    var cursor = 0
    val laidOut = mutableListOf<LyricSegmentLayout>()
    words.forEachIndexed { index, word ->
        val text = word.text.trim()
        if (text.isEmpty()) return@forEachIndexed
        var spaceAfter = word.text.lastOrNull()?.isWhitespace() == true ||
            words.getOrNull(index + 1)?.text?.firstOrNull()?.isWhitespace() == true
        if (line.isNotEmpty()) {
            val needle = java.text.Normalizer.normalize(text, java.text.Normalizer.Form.NFC)
            var found = line.indexOf(needle, cursor)
            if (found < 0) found = lineLower.indexOf(needle.lowercase(), cursor)
            if (found >= 0) {
                cursor = found + needle.length
                if (line.getOrNull(cursor)?.isWhitespace() == true) spaceAfter = true
            }
        }
        laidOut += LyricSegmentLayout(word.startMs, word.endMs, text, spaceAfter)
    }
    if (laidOut.isNotEmpty()) {
        laidOut[laidOut.lastIndex] = laidOut.last().copy(spaceAfter = false)
    }
    return laidOut
}

/** A whole word: a run of segments with no word space between them. */
data class LyricWordGroup(
    val segments: List<LyricSegmentLayout>,
    val spaceAfter: Boolean,
)

/** Group laid-out segments into whole words for line wrapping. */
fun groupSegmentsIntoWords(laidOut: List<LyricSegmentLayout>): List<LyricWordGroup> {
    val groups = mutableListOf<LyricWordGroup>()
    var current = mutableListOf<LyricSegmentLayout>()
    for (segment in laidOut) {
        current += segment
        if (segment.spaceAfter) {
            groups += LyricWordGroup(current, spaceAfter = true)
            current = mutableListOf()
        }
    }
    if (current.isNotEmpty()) groups += LyricWordGroup(current, spaceAfter = false)
    return groups
}

/** Segment fill progress from the REAL player position. 0..1, never invented. */
fun segmentProgress(startMs: Long, endMs: Long, positionMs: Long): Float = when {
    positionMs <= startMs -> 0f
    endMs <= startMs || positionMs >= endMs -> 1f
    else -> (positionMs - startMs).toFloat() / (endMs - startMs).toFloat()
}

/**
 * Lyrics display preferences (JS `utils/lyricsPreferences.js`):
 * font scale clamped, contrast/script/language validated.
 */
data class LyricsDisplayPreferences(
    val fontScale: Float = 1f,
    val contrast: String = "normal",
    /** "original" | "romanized" | "both" — original script stays primary. */
    val script: String = "both",
    /** "auto" | "ja" | "ko" | "zh" */
    val language: String = "auto",
)

fun normalizeLyricsDisplayPreferences(
    fontScale: Double? = null,
    contrast: String? = null,
    script: String? = null,
    language: String? = null,
): LyricsDisplayPreferences = LyricsDisplayPreferences(
    fontScale = (fontScale?.takeIf { it.isFinite() && it != 0.0 } ?: 1.0)
        .coerceIn(0.75, 1.8).toFloat(),
    contrast = if (contrast in listOf("normal", "high")) contrast!! else "normal",
    script = if (script in listOf("original", "romanized", "both")) script!! else "both",
    language = if (language in listOf("auto", "ja", "ko", "zh")) language!! else "auto",
)

// ---------------------------------------------------------------------------
// Small JSON accessors shared by the provider/cache code in this package.
// ---------------------------------------------------------------------------

internal fun JsonElement?.asObject(): JsonObject? = this as? JsonObject

internal fun JsonElement?.asArray(): JsonArray? = this as? JsonArray

internal fun JsonObject?.str(key: String): String? =
    (this?.get(key) as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }

internal fun JsonObject?.dbl(key: String): Double? {
    val primitive = this?.get(key) as? JsonPrimitive ?: return null
    return primitive.doubleOrNull ?: primitive.contentOrNull?.toDoubleOrNull()
}

internal fun JsonObject?.lng(key: String): Long? {
    val primitive = this?.get(key) as? JsonPrimitive ?: return null
    return primitive.longOrNull
        ?: primitive.doubleOrNull?.roundToLong()
        ?: primitive.contentOrNull?.toLongOrNull()
}

internal fun JsonObject?.bool(key: String): Boolean? =
    (this?.get(key) as? JsonPrimitive)?.booleanOrNull

internal fun JsonObject?.obj(key: String): JsonObject? = this?.get(key) as? JsonObject

internal fun JsonObject?.arr(key: String): JsonArray? = this?.get(key) as? JsonArray
