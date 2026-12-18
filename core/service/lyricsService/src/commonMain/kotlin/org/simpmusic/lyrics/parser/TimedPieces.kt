package org.simpmusic.lyrics.parser

import org.simpmusic.lyrics.domain.Lyrics

/** A piece of a line and when it is sung. [text] keeps its own spaces: they say where a word ends. */
internal data class TimedPiece(
    val startMs: Long,
    val text: String,
)

/**
 * The line in the app's word-by-word form, `<mm:ss.xx>word <mm:ss.xx>word`.
 *
 * Providers split a sung word into syllables ("beau" "ti" "ful") and only leave out the space between
 * them. The reader puts a gap after every piece, so the syllables of one word are joined here and light
 * up together. Scripts written without spaces have no such mark, and keep a time per piece.
 */
internal fun List<TimedPiece>.toRichSyncWords(): String {
    // LomaTunes syllable karaoke: keep every timed piece (syllable) separate so the
    // reader wipes syllable by syllable. A piece that ended a word keeps its space.
    val out = StringBuilder()
    for (piece in this) {
        val body = piece.text.trim()
        if (body.isEmpty()) continue
        out.append("<").append(formatMsToLrc(piece.startMs)).append(">").append(body)
        if (piece.text.last().isWhitespace()) out.append(' ')
    }
    return out.toString().trim()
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

/**
 * Where a KuGou or NetEase line ends for the reader, which keeps lighting the last word until then. Both
 * give every word its own length: the end of the last sung word is used when it falls inside the line
 * the file gives, the file's own end otherwise.
 */
internal fun sungLineEnd(
    startMs: Long,
    fileEndMs: Long,
    sungEndMs: Long?,
): Long = sungEndMs?.takeIf { it in (startMs + 1)..fileEndMs } ?: fileEndMs

/** One line of a KuGou or NetEase file, before its credits are taken out. */
internal class SungLine(
    val startMs: Long,
    val endMs: Long,
    val pieces: List<TimedPiece>,
) {
    val text: String = pieces.joinToString("") { it.text }.trim()
}

/**
 * KuGou and NetEase files open with the song's own name and its writers as if they were sung, and mark
 * who sings with a line of its own ("JENNIE："). Null when too little is left to be lyrics: an
 * instrumental comes as one line saying so.
 */
internal fun List<SungLine>.withoutCredits(titleLineOf: List<String> = emptyList()): List<SungLine>? {
    val sung = ArrayList<SungLine>()
    for (line in this) {
        val text = line.text
        if (text.isEmpty() || CREDIT.containsMatchIn(text) || text.last() == ':' || text.last() == '：') continue
        if (sung.isEmpty()) {
            if ('：' in text || " : " in text) continue
            val names = titleLineOf.filter { it.isNotBlank() }
            if (" - " in text && names.any { text.contains(it, ignoreCase = true) }) continue
        }
        sung.add(line)
    }
    return sung.takeIf { it.size >= MIN_SUNG_LINES }
}

internal fun List<SungLine>.toLyrics(
    id: String,
    wordByWord: Boolean,
): Lyrics =
    Lyrics(
        lyrics =
            Lyrics.LyricsX(
                lines =
                    map { line ->
                        Lyrics.LyricsX.Line(
                            startTimeMs = line.startMs.toString(),
                            endTimeMs = line.endMs.toString(),
                            syllables = emptyList(),
                            words = if (wordByWord) line.pieces.toRichSyncWords() else line.text,
                        )
                    },
                syncType = if (wordByWord) "RICH_SYNCED" else "LINE_SYNCED",
            ),
        id = id,
    )

private const val MIN_SUNG_LINES = 4

private val CREDIT =
    Regex(
        "^(?:作词|作詞|作曲|词|詞|曲|编曲|編曲|制作人|製作人|制作|监制|監製|混音|母带|母帶|录音|錄音|和声|和聲|吉他|贝斯|鼓|弦乐|人声|出品|发行|" +
            "OP|SP|lyrics?(?: by)?|lyricist|written by|composed by|composer|produced by|producer|arranged by|arranger|mixed by|mastered by)\\s*[:：]",
        RegexOption.IGNORE_CASE,
    )
