/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.lyrics

import kotlinx.serialization.json.JsonObject
import kotlin.math.roundToLong

/**
 * Provider payload parsers, ported from `lyricsEngine.js` (TTML, LyricsPlus
 * V2 JSON, LiriQo) and `lyricsService.js` (LRC / LRCLIB records).
 *
 * Original text comes only from the timed body; translations and
 * transliterations are kept separate, keyed by line id. A segment only
 * exists when the source timed it — syllable/word timing is never invented,
 * and word/syllable level requires real coverage (at least half the lines
 * carry timed segments with positive duration), whatever label the document
 * declares.
 */

private val DOTALL = setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL)

/** TTML clock: "0:10.435", "1:02:03.5", "10.5s", "500ms". Returns ms or null. */
internal fun parseTtmlTime(value: String?): Long? {
    val text = value?.trim() ?: return null
    Regex("^(\\d+(?:\\.\\d+)?)ms$").matchEntire(text)?.let {
        return it.groupValues[1].toDouble().roundToLong()
    }
    Regex("^(\\d+(?:\\.\\d+)?)s$").matchEntire(text)?.let {
        return (it.groupValues[1].toDouble() * 1000).roundToLong()
    }
    val match = Regex("^(?:(\\d+):)?(\\d{1,2}):(\\d{2})(?:\\.(\\d{1,3}))?$")
        .matchEntire(text) ?: return null
    val hours = match.groupValues[1].toLongOrNull() ?: 0L
    val minutes = match.groupValues[2].toLong()
    val seconds = match.groupValues[3].toLong()
    val fraction = match.groupValues[4].takeIf { it.isNotEmpty() }
        ?.let { "0.$it".toDouble() } ?: 0.0
    return (((hours * 60 + minutes) * 60 + seconds) + fraction).times(1000).roundToLong()
}

internal fun decodeEntities(text: String): String {
    var result = Regex("&#x([0-9a-fA-F]+);").replace(text) { match ->
        val code = match.groupValues[1].toIntOrNull(16)
        if (code != null && Character.isValidCodePoint(code)) {
            String(Character.toChars(code))
        } else {
            match.value
        }
    }
    result = Regex("&#(\\d+);").replace(result) { match ->
        val code = match.groupValues[1].toIntOrNull()
        if (code != null && Character.isValidCodePoint(code)) {
            String(Character.toChars(code))
        } else {
            match.value
        }
    }
    return result
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

private fun stripTags(fragment: String): String =
    decodeEntities(fragment.replace(Regex("<[^>]+>"), ""))

private fun attr(attrs: String, name: String): String? {
    val match = Regex(
        "(?:^|\\s)(?:[\\w-]+:)?${Regex.escape(name)}\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')",
        RegexOption.IGNORE_CASE,
    ).find(attrs) ?: return null
    val value = match.groupValues[1].ifEmpty { match.groupValues[2] }
    return decodeEntities(value)
}

/**
 * Real structure wins over the declared label: timed spans are kept even
 * when a document declares Line, and word/syllable requires real coverage.
 */
internal fun normalizeSyncLevel(
    declared: String?,
    hasSegments: Boolean,
    lines: List<CandidateLine>,
): SyncLevel {
    var coverage = if (hasSegments) 1.0 else 0.0
    if (lines.isNotEmpty()) {
        val timed = lines.count { line -> line.segments.any { it.endMs > it.startMs } }
        coverage = timed.toDouble() / lines.size
    }
    val segmented = hasSegments && coverage >= 0.5
    val value = (declared ?: "").lowercase()
    return when {
        "syllab" in value -> when {
            segmented -> SyncLevel.SYLLABLE
            hasSegments -> SyncLevel.WORD
            else -> SyncLevel.LINE
        }
        "word" in value && hasSegments -> SyncLevel.WORD
        segmented -> SyncLevel.WORD
        else -> SyncLevel.LINE
    }
}

/**
 * Parse TTML (LRC.RED / Better Lyrics / Apple style). xml:lang is NOT
 * trusted for the content language (real documents ship Korean text with
 * xml:lang="en"); the script is detected from the text itself.
 */
internal fun parseTtml(xml: String, provider: String): LyricsCandidate? {
    if (!Regex("<tt[\\s>]", RegexOption.IGNORE_CASE).containsMatchIn(xml)) return null
    val rootTag = Regex("<tt\\b[^>]*>", RegexOption.IGNORE_CASE).find(xml)?.value ?: ""
    val timing = attr(rootTag, "timing")

    // Head translations/transliterations, keyed by line id, kept separate.
    val localized = mutableMapOf<String, MutableMap<String, String>>()
    for (kind in listOf("translation", "transliteration")) {
        val block = Regex("<$kind\\b[^>]*>(.*?)</$kind>", DOTALL).find(xml) ?: continue
        val byKey = mutableMapOf<String, String>()
        for (m in Regex("<text\\b([^>]*)>(.*?)</text>", DOTALL).findAll(block.groupValues[1])) {
            val key = attr(m.groupValues[1], "for") ?: continue
            byKey[key] = stripTags(m.groupValues[2]).trim()
        }
        localized[kind] = byKey
    }

    val body = Regex("<body\\b[^>]*>(.*?)</body>", DOTALL).find(xml)?.groupValues?.get(1) ?: ""
    val lines = mutableListOf<CandidateLine>()
    for (m in Regex("<p\\b([^>]*)>(.*?)</p>", DOTALL).findAll(body)) {
        val beginMs = parseTtmlTime(attr(m.groupValues[1], "begin"))
        val endMs = parseTtmlTime(attr(m.groupValues[1], "end"))
        val key = attr(m.groupValues[1], "key") ?: attr(m.groupValues[1], "id")
        val vocalist = attr(m.groupValues[1], "agent")
        val inner = m.groupValues[2]

        val segments = mutableListOf<LyricSegment>()
        var cursor = 0
        for (s in Regex("<span\\b([^>]*)>(.*?)</span>", DOTALL).findAll(inner)) {
            val between = stripTags(inner.substring(cursor, s.range.first))
            if (segments.isNotEmpty() && between.any { it.isWhitespace() }) {
                val last = segments.last()
                if (!last.text.endsWith(" ")) {
                    segments[segments.lastIndex] = last.copy(text = last.text + " ")
                }
            }
            val startMs = parseTtmlTime(attr(s.groupValues[1], "begin"))
            val segEndMs = parseTtmlTime(attr(s.groupValues[1], "end"))
            val text = stripTags(s.groupValues[2])
            if (text.isNotEmpty() && startMs != null) {
                segments += LyricSegment(
                    startMs = startMs,
                    endMs = if (segEndMs != null && segEndMs >= startMs) segEndMs else startMs,
                    text = text,
                )
            }
            cursor = s.range.last + 1
        }

        val text = if (segments.isNotEmpty()) {
            segments.joinToString("") { it.text }.trim()
        } else {
            stripTags(inner).replace(Regex("\\s+"), " ").trim()
        }
        if (text.isEmpty()) continue
        val startMs = beginMs ?: segments.firstOrNull()?.startMs ?: continue
        lines += CandidateLine(
            startMs = startMs,
            endMs = endMs ?: segments.lastOrNull()?.endMs,
            text = text,
            segments = segments,
            romanization = key?.let { localized["transliteration"]?.get(it) }
                ?.takeIf { it.isNotBlank() },
            translation = key?.let { localized["translation"]?.get(it) }
                ?.takeIf { it.isNotBlank() },
            vocalist = vocalist,
        )
    }
    if (lines.isEmpty()) return null
    lines.sortBy { it.startMs }
    val hasSegments = lines.any { it.segments.isNotEmpty() }
    return LyricsCandidate(
        provider = provider,
        syncLevel = normalizeSyncLevel(timing, hasSegments, lines),
        lines = lines,
        plainText = lines.joinToString("\n") { it.text },
        language = detectScript(lines.joinToString(" ") { it.text }),
    )
}

/** LyricsPlus V2 JSON. `syllabus` is only syllable sync when type says so. */
internal fun parseLyricsPlus(json: JsonObject?): LyricsCandidate? {
    val entries = json.arr("lyrics") ?: return null
    if (entries.isEmpty()) return null
    val lines = entries.mapNotNull { element ->
        val entry = element.asObject() ?: return@mapNotNull null
        val startMs = (entry.dbl("time") ?: 0.0).roundToLong()
        val durationMs = (entry.dbl("duration") ?: 0.0).roundToLong()
        val segments = entry.arr("syllabus")?.mapNotNull { segElement ->
            val seg = segElement.asObject() ?: return@mapNotNull null
            val text = seg.str("text") ?: return@mapNotNull null
            val segStart = (seg.dbl("time") ?: 0.0).roundToLong()
            LyricSegment(
                startMs = segStart,
                endMs = segStart + (seg.dbl("duration") ?: 0.0).roundToLong(),
                text = text,
            )
        } ?: emptyList()
        val text = entry.str("text")?.trim() ?: return@mapNotNull null
        CandidateLine(
            startMs = startMs,
            endMs = startMs + durationMs,
            text = text,
            segments = segments,
            vocalist = entry.obj("element").str("singer"),
        )
    }.sortedBy { it.startMs }
    if (lines.isEmpty()) return null

    val meta = json.obj("metadata")
    val sourceUrl = meta.str("sourceUrl")
    val isrc = sourceUrl
        ?.let { Regex("lrc\\.red/s/([A-Z0-9]{12})", RegexOption.IGNORE_CASE).find(it) }
        ?.groupValues?.get(1)?.uppercase()
        ?: json.obj("processingTime").obj("selectedSongMetadata").str("songISRC")
    val hasSegments = lines.any { it.segments.isNotEmpty() }
    return LyricsCandidate(
        provider = "lyricsplus",
        syncLevel = normalizeSyncLevel(json.str("type"), hasSegments, lines),
        lines = lines,
        plainText = lines.joinToString("\n") { it.text },
        title = meta.str("title") ?: "",
        artist = meta.str("artist") ?: "",
        album = meta.str("album"),
        isrc = isrc?.takeIf { isValidIsrc(it) },
        language = meta.str("language")
            ?: detectScript(lines.joinToString(" ") { it.text }),
        origin = meta.str("source"),
        attributionUrl = sourceUrl,
    )
}

/** LiriQo: candidates in primary/tracks; real granularity from structure. */
internal fun parseLiriQo(json: JsonObject?): List<LyricsCandidate> {
    val raw = mutableListOf<JsonObject>()
    json.obj("primary")?.let { raw += it }
    json.arr("tracks")?.forEach { element -> element.asObject()?.let { raw += it } }

    val seen = mutableSetOf<String>()
    val candidates = mutableListOf<LyricsCandidate>()
    for (entry in raw) {
        val signature = "${entry.str("provider")}:${entry.str("title")}:" +
            (entry.arr("timed")?.size ?: 0)
        if (!seen.add(signature)) continue

        val lines = (entry.arr("timed") ?: emptyList()).mapNotNull { element ->
            val timed = element.asObject() ?: return@mapNotNull null
            val words = timed.arr("words")?.mapNotNull { wordElement ->
                val word = wordElement.asObject() ?: return@mapNotNull null
                val text = word.str("text") ?: word.str("word") ?: return@mapNotNull null
                LyricSegment(
                    startMs = (word.dbl("start") ?: word.dbl("startMs") ?: 0.0).roundToLong(),
                    endMs = (word.dbl("end") ?: word.dbl("endMs") ?: 0.0).roundToLong(),
                    text = text,
                )
            } ?: emptyList()
            val text = timed.str("text")?.trim() ?: return@mapNotNull null
            CandidateLine(
                startMs = (timed.dbl("start") ?: 0.0).roundToLong(),
                endMs = (timed.dbl("end") ?: 0.0).roundToLong(),
                text = text,
                segments = words,
            )
        }.sortedBy { it.startMs }
        val plainText = entry.str("plain")?.trim()?.takeIf { it.isNotEmpty() }
        if (lines.isEmpty() && plainText == null) continue

        val hasSegments = lines.any { it.segments.isNotEmpty() }
        candidates += LyricsCandidate(
            provider = "liriqo",
            syncLevel = if (lines.isNotEmpty()) {
                normalizeSyncLevel(entry.str("syncLevel"), hasSegments, lines)
            } else {
                SyncLevel.PLAIN
            },
            lines = lines,
            plainText = plainText,
            title = entry.str("title") ?: "",
            artist = entry.str("artist") ?: "",
            album = entry.str("album"),
            durationSeconds = entry.dbl("duration") ?: 0.0,
            isrc = entry.str("isrc")?.takeIf { isValidIsrc(it) },
            origin = entry.str("upstreamProvider") ?: entry.str("provider"),
            language = detectScript(lines.joinToString(" ") { it.text }),
        )
    }
    return candidates
}

// ---------------------------------------------------------------------------
// LRC (LRCLIB synced lyrics)
// ---------------------------------------------------------------------------

private fun parseLrcTimestamp(token: String): Double? {
    val match = Regex("\\[(\\d{1,3}):(\\d{2})(?:[.:](\\d{1,3}))?\\]").matchEntire(token)
        ?: return null
    val minutes = match.groupValues[1].toIntOrNull() ?: 0
    val seconds = match.groupValues[2].toIntOrNull() ?: 0
    val fraction = match.groupValues[3].takeIf { it.isNotEmpty() }
        ?.let { "0.$it".toDouble() } ?: 0.0
    return minutes * 60 + seconds + fraction
}

/** Parse LRC text into line-timed lines (multiple tags per line supported,
 *  near-duplicate timestamps within 50 ms collapsed). */
internal fun parseLrc(text: String?): List<CandidateLine> {
    val tagRegex = Regex("\\[\\d{1,3}:\\d{2}(?:[.:]\\d{1,3})?\\]")
    val parsed = mutableListOf<Pair<Double, String>>()
    for (rawLine in (text ?: "").split(Regex("\\r?\\n"))) {
        if (rawLine.isBlank()) continue
        val tags = tagRegex.findAll(rawLine).map { it.value }.toList()
        if (tags.isEmpty()) continue
        val content = rawLine.replace(tagRegex, "").trim()
        if (content.isEmpty()) continue
        for (tag in tags) {
            parseLrcTimestamp(tag)?.let { parsed += it to content }
        }
    }
    parsed.sortBy { it.first }
    val unique = mutableListOf<Pair<Double, String>>()
    var previousTime: Double? = null
    for (line in parsed) {
        val previous = previousTime
        if (previous != null && kotlin.math.abs(line.first - previous) < 0.05) continue
        unique += line
        previousTime = line.first
    }
    return unique.mapIndexed { index, (time, content) ->
        CandidateLine(
            startMs = (time * 1000).roundToLong(),
            endMs = unique.getOrNull(index + 1)?.first?.times(1000)?.roundToLong(),
            text = content,
        )
    }
}

/** One LRCLIB record normalized into a candidate (null when unusable). */
internal fun normalizeLrclibRecord(record: JsonObject?): LyricsCandidate? {
    if (record == null || record.bool("instrumental") == true) return null
    val syncedRaw = record.str("syncedLyrics")?.trim()
    val plainRaw = record.str("plainLyrics")?.trim()
    if (syncedRaw.isNullOrEmpty() && plainRaw.isNullOrEmpty()) return null
    val lines = parseLrc(syncedRaw)
    val synced = lines.isNotEmpty()
    return LyricsCandidate(
        provider = "lrclib",
        syncLevel = if (synced) SyncLevel.LINE else SyncLevel.PLAIN,
        lines = lines,
        plainText = plainRaw?.takeIf { it.isNotEmpty() },
        title = record.str("trackName") ?: record.str("name") ?: "",
        artist = record.str("artistName") ?: "",
        album = record.str("albumName"),
        durationSeconds = record.dbl("duration") ?: 0.0,
        origin = "lrclib",
        attributionName = "LRCLIB",
        attributionUrl = "https://lrclib.net",
        language = detectScript(lines.joinToString(" ") { it.text }),
    )
}

internal fun isUsableLrclibRecord(record: JsonObject?): Boolean {
    if (record == null || record.bool("instrumental") == true) return false
    return !record.str("syncedLyrics").isNullOrBlank() ||
        !record.str("plainLyrics").isNullOrBlank()
}
