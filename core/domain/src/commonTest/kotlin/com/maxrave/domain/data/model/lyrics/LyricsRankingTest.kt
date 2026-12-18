package com.maxrave.domain.data.model.lyrics

import com.maxrave.domain.data.model.metadata.Line
import com.maxrave.domain.data.model.metadata.Lyrics
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LyricsRankingTest {
    private fun lyrics(
        syncType: String?,
        vararg lines: String,
    ) = Lyrics(
        lines =
            lines.mapIndexed { index, words ->
                Line(
                    endTimeMs = "0",
                    startTimeMs = if (syncType == "UNSYNCED") "0" else (index * 5_000).toString(),
                    syllables = emptyList(),
                    words = words,
                )
            },
        syncType = syncType,
    )

    private val syllable =
        lyrics(
            "RICH_SYNCED",
            "<00:01.00>beau<00:01.20>ti<00:01.40>ful <00:01.90>day",
            "<00:05.00>to<00:05.20>ge<00:05.40>ther <00:05.90>now",
        )
    private val word =
        lyrics(
            "RICH_SYNCED",
            "<00:01.00>beautiful <00:01.90>day",
            "<00:05.00>together <00:05.90>now",
        )
    private val line = lyrics("LINE_SYNCED", "beautiful day", "together now")
    private val plain = lyrics("UNSYNCED", "beautiful day", "together now")

    @Test
    fun levelsComeFromTheTimesCarried() {
        assertEquals(LyricsSyncLevel.SYLLABLE, syllable.syncLevel())
        assertEquals(LyricsSyncLevel.WORD, word.syncLevel())
        assertEquals(LyricsSyncLevel.LINE, line.syncLevel())
        assertEquals(LyricsSyncLevel.PLAIN, plain.syncLevel())
        // Timed characters in a script written without spaces are segment times too.
        assertEquals(
            LyricsSyncLevel.SYLLABLE,
            lyrics("RICH_SYNCED", "<00:01.00>空<00:01.50>と<00:02.00>海<00:02.50>の").syncLevel(),
        )
        // One split word does not promote an otherwise word-timed copy.
        assertEquals(
            LyricsSyncLevel.WORD,
            lyrics(
                "RICH_SYNCED",
                "<00:01.00>beau<00:01.20>tiful <00:01.90>day <00:02.40>is <00:02.90>here <00:03.40>now",
            ).syncLevel(),
        )
    }

    @Test
    fun finerTimingWinsAndTiesKeepTheEarlierProvider() {
        assertTrue(lyricsOutranks(syllable, word))
        assertTrue(lyricsOutranks(word, line))
        assertTrue(lyricsOutranks(line, plain))
        assertFalse(lyricsOutranks(word, syllable))
        assertFalse(lyricsOutranks(line, word))
        assertFalse(lyricsOutranks(word, word.copy()))
    }

    @Test
    fun originalScriptBeatsRomanizationAtTheSameLevel() {
        val original = lyrics("LINE_SYNCED", "너의 목소리가 들려", "밤하늘 아래 우리")
        val romanized = lyrics("LINE_SYNCED", "neoui moksoriga deullyeo", "bamhaneul arae uri")
        assertTrue(lyricsOutranks(original, romanized))
        assertFalse(lyricsOutranks(romanized, original))
        // Finer timing still wins over script.
        assertTrue(lyricsOutranks(word, original))
    }
}
