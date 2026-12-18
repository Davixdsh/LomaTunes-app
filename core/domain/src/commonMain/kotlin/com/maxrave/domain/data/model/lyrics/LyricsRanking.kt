package com.maxrave.domain.data.model.lyrics

import com.maxrave.domain.data.model.metadata.Lyrics

/**
 * How finely a copy of the lyrics is timed, best first: real syllable times, then word times,
 * then line times, then plain text. This is the LomaLyricsEngine order; the user's provider
 * order in the menu only breaks ties between copies at the same level.
 */
enum class LyricsSyncLevel {
    SYLLABLE,
    WORD,
    LINE,
    PLAIN,
}

private val RICH_TIMESTAMP = Regex("""<(\d{1,2}):(\d{2})\.(\d{2,3})>""")

/**
 * The level of these lyrics, read off the times they actually carry — never invented.
 *
 * Syllable level needs real intra-word segment times: timed pieces joined with no space
 * between them ("beau" "ti" "ful", or one timed character at a time in a script written
 * without spaces), with the segment times moving forward. A word-timed copy whose pieces
 * are whole words separated by spaces stays [LyricsSyncLevel.WORD] however it is labelled.
 */
fun Lyrics.syncLevel(): LyricsSyncLevel {
    val lines = lines.orEmpty().filter { it.words.isNotBlank() }
    if (lines.isEmpty()) return LyricsSyncLevel.PLAIN

    var timedPieces = 0
    var boundaries = 0
    var joins = 0
    for (line in lines) {
        val matches = RICH_TIMESTAMP.findAll(line.words).toList()
        if (matches.isEmpty()) continue
        val pieces =
            matches.mapIndexed { index, match ->
                val start = match.range.last + 1
                val end = matches.getOrNull(index + 1)?.range?.first ?: line.words.length
                val fraction = match.groupValues[3]
                val timeMs =
                    match.groupValues[1].toLong() * 60_000L +
                        match.groupValues[2].toLong() * 1_000L +
                        fraction.toLong() * (if (fraction.length == 2) 10L else 1L)
                timeMs to line.words.substring(start, end)
            }.filter { it.second.isNotBlank() }
        timedPieces += pieces.size
        for (index in 0 until pieces.size - 1) {
            boundaries++
            val (timeMs, text) = pieces[index]
            val (nextTimeMs, nextText) = pieces[index + 1]
            val joined = !text.last().isWhitespace() && !nextText.first().isWhitespace()
            // A segment of a word is short; two long pieces with nothing between them are
            // far more likely whole words a provider wrote without spaces than syllables.
            val segmentSized = text.trim().length <= 4 || nextText.trim().length <= 4
            if (joined && segmentSized && nextTimeMs > timeMs) joins++
        }
    }

    if (timedPieces >= 2) {
        // Enough joined segments, and a real share of the boundaries, so one split word
        // in an otherwise word-timed copy does not promote the whole copy.
        return if (joins >= 3 && joins * 4 >= boundaries) LyricsSyncLevel.SYLLABLE else LyricsSyncLevel.WORD
    }
    if (syncType == "LINE_SYNCED" || lines.any { (it.startTimeMs.toLongOrNull() ?: 0L) > 0L }) {
        return LyricsSyncLevel.LINE
    }
    return LyricsSyncLevel.PLAIN
}

/**
 * Share of the letters that are in a non-Latin script (Hangul, Han, kana, Cyrillic, Arabic,
 * Hebrew, Thai, Devanagari, …), 0 when there are no letters. Used only to tell an original
 * from a romanization of the same song: a copy that is mostly non-Latin is the original.
 */
fun Lyrics.nonLatinLetterShare(): Float {
    var letters = 0
    var nonLatin = 0
    for (line in lines.orEmpty()) {
        val text = RICH_TIMESTAMP.replace(line.words, "")
        for (char in text) {
            if (!char.isLetter()) continue
            letters++
            // Latin and Latin Extended end at U+024F; everything letter-like above is another script.
            if (char.code > 0x024F) nonLatin++
        }
    }
    return if (letters == 0) 0f else nonLatin.toFloat() / letters
}

/**
 * Whether [candidate] should replace [current] when both are copies of the same song:
 * finer timing wins; at the same level an original non-Latin script beats a romanization;
 * anything else keeps [current], which is how the provider order in the menu breaks ties —
 * callers ask providers in that order and only replace on a strict win.
 */
fun lyricsOutranks(
    candidate: Lyrics,
    current: Lyrics,
): Boolean {
    val candidateLevel = candidate.syncLevel()
    val currentLevel = current.syncLevel()
    if (candidateLevel != currentLevel) return candidateLevel.ordinal < currentLevel.ordinal
    return candidate.nonLatinLetterShare() >= 0.3f && current.nonLatinLetterShare() <= 0.1f
}
