package com.maxrave.simpmusic.extension

import com.maxrave.domain.extension.decodeHtmlEntities

/**
 * One timed piece of a rich sync line: a word, or one syllable of a word when the provider
 * timed syllables. [spaceAfter] says a word ends here, so a space belongs between this piece
 * and the next; [joinsNext] says the next piece is the rest of the same word, so the two are
 * rendered with nothing between them and never split across lines. Neither is guessed: both
 * come from the whitespace the provider itself left around the piece. Scripts written
 * without spaces get neither — their pieces sit side by side with no gap, but each may
 * still wrap to the next line on its own.
 */
data class WordTiming(
    val text: String,
    val startTimeMs: Long,
    val spaceAfter: Boolean = true,
    val joinsNext: Boolean = false,
)

/** The line as plain text: syllables of one word joined, a space only where a word ends. */
fun List<WordTiming>.joinedText(): String =
    buildString {
        for ((index, piece) in this@joinedText.withIndex()) {
            append(piece.text)
            if (piece.spaceAfter && index < this@joinedText.lastIndex) append(' ')
        }
    }

/**
 * Represents a parsed rich sync line with all word timings
 */
data class ParsedRichSyncLine(
    val words: List<WordTiming>,
    val lineStartTimeMs: Long,
    val lineEndTimeMs: Long,
)

/**
 * Parses rich sync lyrics format into word-level timing data
 *
 * Expected format: <MM:SS.mm> word <MM:SS.mm> word ...
 * Example: <00:16.62> Và <00:16.64> em <00:16.68> nói
 *
 * @param words The rich sync string containing timestamps and words
 * @param lineStartTimeMs The start time of the line as a string
 * @param lineEndTimeMs The end time of the line as a string
 * @return ParsedRichSyncLine if parsing succeeds, null if parsing fails or input is invalid
 */
fun parseRichSyncWords(
    words: String,
    lineStartTimeMs: String,
    lineEndTimeMs: String,
): ParsedRichSyncLine? {
    // Handle edge cases
    if (words.isBlank()) {
        println("[parseRichSyncWords] Input is blank")
        return null
    }

    println("[parseRichSyncWords] Input preview: ${words.take(100)}")

    // Strategy: Find all timestamps first, then extract text between them
    // Regex to match timestamp only: <MM:SS.mm> or <MM:SS.mmm>
    val timestampRegex = Regex("""<(\d{2}):(\d{2})\.(\d{2,3})>""")

    // Find all timestamp matches with their positions
    val timestamps = timestampRegex.findAll(words).toList()

    // The raw text after each timestamp, untrimmed: its edges are the only record of where
    // a word ends. "beau" right against the next timestamp is a syllable of the word the
    // next piece continues; "ful " (or a space opening the next piece) ends the word.
    val rawPieces =
        timestamps.mapIndexedNotNull { index, match ->
            val (minutes, seconds, fraction) = match.destructured
            val fractionMs = fraction.toLongOrNull() ?: 0L
            val timeMs =
                (minutes.toLongOrNull() ?: 0L) * 60000L +
                    (seconds.toLongOrNull() ?: 0L) * 1000L +
                    if (fraction.length == 2) fractionMs * 10L else fractionMs
            val startPos = match.range.last + 1
            val endPos = timestamps.getOrNull(index + 1)?.range?.first ?: words.length
            val raw = words.substring(startPos, endPos)
            if (raw.isBlank()) null else timeMs to raw
        }

    val wordTimings =
        rawPieces.mapIndexed { index, (timeMs, raw) ->
            val nextRaw = rawPieces.getOrNull(index + 1)?.second
            val spaceAfter =
                nextRaw != null && (raw.last().isWhitespace() || nextRaw.first().isWhitespace())
            val text = decodeHtmlEntities(raw.trim())
            val nextText = nextRaw?.let { decodeHtmlEntities(it.trim()) }
            WordTiming(
                text = text,
                startTimeMs = timeMs,
                spaceAfter = spaceAfter,
                joinsNext =
                    nextText != null &&
                        !spaceAfter &&
                        text.lastOrNull()?.isWrittenWithoutSpaces() != true &&
                        nextText.firstOrNull()?.isWrittenWithoutSpaces() != true,
            )
        }

    // If no valid words were parsed, return null (fallback to LINE_SYNCED)
    if (wordTimings.isEmpty()) {
        println("[parseRichSyncWords] No words matched the regex")
        return null
    }

    println("[parseRichSyncWords] Successfully parsed ${wordTimings.size} words")

    // Parse line timing
    val lineStart = lineStartTimeMs.toLongOrNull() ?: 0L
    val lineEnd = lineEndTimeMs.toLongOrNull() ?: Long.MAX_VALUE

    return ParsedRichSyncLine(
        words = wordTimings,
        lineStartTimeMs = lineStart,
        lineEndTimeMs = lineEnd,
    )
}

/** Chinese, Japanese, Thai, Lao, Burmese and Khmer. Korean puts spaces between words, so it is not here. */
private fun Char.isWrittenWithoutSpaces(): Boolean =
    this in '々'..'ヿ' ||
        this in 'ㇰ'..'ㇿ' ||
        this in '㐀'..'䶿' ||
        this in '一'..'鿿' ||
        this in '豈'..'﫿' ||
        this in 'ｦ'..'ﾝ' ||
        this in '฀'..'໿' ||
        this in 'က'..'႟' ||
        this in 'ក'..'៿'
