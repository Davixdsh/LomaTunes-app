/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * Synced-lyrics view adapted from SimpMusic
 * (https://github.com/maxrave-dev/SimpMusic), commit
 * 04b39c5f1021d53e4486c074317e1cb0448a207b, files
 * composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/ui/component/
 * LyricsView.kt, AppleMusicLyricsLines.kt, LyricText.kt and
 * FullscreenLyricsContent.kt, under the GNU General Public License v3.0
 * (see LICENSE/NOTICE.md).
 * Changes: rewritten over the LomaTunes lyrics contract
 * (LyricLine/LyricWord from LomaLyricsEngine); karaoke fill is the
 * LomaTunes green on the same clock as the progress bar; original
 * script stays primary, romanization/translation are secondary lines;
 * no provider fetching here.
 */
package com.lomatunes.ui.screen

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lomatunes.ui.contract.LyricLine
import com.lomatunes.ui.contract.LyricsResult
import com.lomatunes.ui.theme.LocalAppColors

/** Index of the line active at [positionMs], or -1 before the first. */
fun activeLyricIndex(lines: List<LyricLine>, positionMs: Long): Int =
    lines.indexOfLast { positionMs >= it.startMs }

@Composable
fun LyricsView(
    lyrics: LyricsResult,
    positionMs: Long,
    onSeekToLine: (LyricLine) -> Unit,
    modifier: Modifier = Modifier,
    contentColor: Color = MaterialTheme.colorScheme.onBackground,
) {
    val lines = lyrics.lines
    val activeIndex = remember(lines, positionMs) { activeLyricIndex(lines, positionMs) }
    val listState = rememberLazyListState()

    LaunchedEffect(activeIndex) {
        if (activeIndex >= 0) {
            // Keep the active line a little above centre, Apple-Music style.
            listState.animateScrollToItem(activeIndex, scrollOffset = -160)
        }
    }

    Column(modifier) {
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize().weight(1f),
            contentPadding = PaddingValues(horizontal = 24.dp, vertical = 48.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            itemsIndexed(lines) { index, line ->
                LyricLineText(
                    line = line,
                    isActive = index == activeIndex,
                    isPast = index < activeIndex,
                    positionMs = positionMs,
                    contentColor = contentColor,
                    onClick = { onSeekToLine(line) },
                )
            }
        }
        lyrics.source?.let { source ->
            Text(
                "Fonte: $source",
                style = MaterialTheme.typography.bodySmall,
                color = contentColor.copy(alpha = 0.6f),
                modifier = Modifier.padding(horizontal = 24.dp, vertical = 12.dp),
            )
        }
    }
}

@Composable
private fun LyricLineText(
    line: LyricLine,
    isActive: Boolean,
    isPast: Boolean,
    positionMs: Long,
    contentColor: Color,
    onClick: () -> Unit,
) {
    val karaoke = LocalAppColors.current.lyricActive
    val alpha by animateFloatAsState(
        targetValue = when {
            isActive -> 1f
            isPast -> 0.45f
            else -> 0.65f
        },
        label = "lyricAlpha",
    )
    val baseColor by animateColorAsState(
        targetValue = if (isActive) contentColor else contentColor.copy(alpha = 0.8f),
        label = "lyricColor",
    )

    Column(
        Modifier.fillMaxWidth().alpha(alpha).clickable(onClick = onClick),
    ) {
        if (isActive && line.words.isNotEmpty()) {
            // Word/syllable karaoke: sung words fill with the LomaTunes
            // green, driven by the same position as the progress bar.
            // Timing comes from the provider only — never invented here.
            val annotated = buildAnnotatedString {
                line.words.forEachIndexed { index, word ->
                    if (index > 0) append(" ")
                    val sung = positionMs >= word.endMs
                    val singing = positionMs in word.startMs until word.endMs
                    withStyle(
                        SpanStyle(
                            color = when {
                                sung -> karaoke
                                singing -> karaoke.copy(alpha = 0.75f)
                                else -> baseColor
                            },
                            fontWeight = FontWeight.Bold,
                        ),
                    ) { append(word.text) }
                }
            }
            Text(annotated, fontSize = 26.sp, lineHeight = 34.sp)
        } else {
            Text(
                line.text,
                fontSize = if (isActive) 26.sp else 22.sp,
                lineHeight = if (isActive) 34.sp else 30.sp,
                fontWeight = FontWeight.Bold,
                color = if (isActive) karaoke else baseColor,
            )
        }
        line.romanization?.takeIf { it.isNotBlank() }?.let {
            Spacer(Modifier.height(4.dp))
            Text(it, style = MaterialTheme.typography.bodyMedium, color = contentColor.copy(alpha = 0.55f))
        }
        line.translation?.takeIf { it.isNotBlank() }?.let {
            Spacer(Modifier.height(2.dp))
            Text(it, style = MaterialTheme.typography.bodyMedium, color = contentColor.copy(alpha = 0.55f))
        }
    }
}
