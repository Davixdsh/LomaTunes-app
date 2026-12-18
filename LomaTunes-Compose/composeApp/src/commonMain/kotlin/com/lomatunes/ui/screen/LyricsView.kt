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
 * (LyricLine/LyricWord from LomaLyricsEngine); karaoke fill is solid
 * #1DB954 (no gradient, no light/alpha green) advancing fractionally
 * inside each word/syllable segment on the same native clock as the
 * progress bar; original script stays primary, romanization and
 * translation are secondary lines; no provider fetching here.
 */
package com.lomatunes.ui.screen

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
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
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
import kotlin.math.roundToInt

/**
 * The one green for karaoke and player controls: solid #1DB954.
 * Never a gradient, never a light/alpha variant of it. Shared by
 * NowPlayingScreen and MiniPlayer (same package).
 */
internal val LomaSolidGreen = Color(0xFF1DB954)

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
    isPlaying: Boolean = true,
) {
    val lines = lyrics.lines
    // Same clock as the progress bar: anchored to every native position
    // update, interpolated per frame between updates so the fractional
    // segment fill moves smoothly instead of in poll-sized steps. The
    // anchor always wins on seek/pause, so this never drifts from the
    // player's own position.
    var effectivePositionMs by remember { mutableLongStateOf(positionMs) }
    LaunchedEffect(positionMs, isPlaying) {
        effectivePositionMs = positionMs
        if (isPlaying) {
            var anchorFrameMs = -1L
            while (true) {
                withFrameMillis { frameMs ->
                    if (anchorFrameMs < 0L) anchorFrameMs = frameMs
                    effectivePositionMs = positionMs + (frameMs - anchorFrameMs)
                }
            }
        }
    }
    val activeIndex = remember(lines, effectivePositionMs) {
        activeLyricIndex(lines, effectivePositionMs)
    }
    val listState = rememberLazyListState()

    LaunchedEffect(activeIndex) {
        if (activeIndex >= 0) {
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
                    // Only the active line receives the moving clock, so
                    // per-frame updates recompose one line, not the list.
                    positionMs = when {
                        index == activeIndex -> effectivePositionMs
                        index < activeIndex -> line.endMs
                        else -> line.startMs
                    },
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
    val alpha by animateFloatAsState(
        targetValue = when {
            isActive -> 1f
            isPast -> 0.45f
            else -> 0.65f
        },
        label = "lyricAlpha",
    )
    val baseColor = contentColor.copy(alpha = if (isActive) 1f else 0.8f)

    Column(
        Modifier.fillMaxWidth().alpha(alpha).clickable(onClick = onClick),
    ) {
        if (isActive && line.words.isNotEmpty()) {
            // Word/syllable karaoke: inside the current segment the
            // solid-green fill advances by the segment's elapsed
            // fraction (quantized to whole characters, always the full
            // #1DB954, never a lighter tint). Segment timing comes from
            // the provider only — never invented here.
            val annotated = buildAnnotatedString {
                line.words.forEachIndexed { index, word ->
                    if (index > 0) {
                        val previousSung = positionMs >= line.words[index - 1].endMs
                        withStyle(
                            SpanStyle(
                                color = if (previousSung) LomaSolidGreen else baseColor,
                                fontWeight = FontWeight.Bold,
                            ),
                        ) { append(" ") }
                    }
                    val fraction = when {
                        positionMs >= word.endMs -> 1f
                        positionMs <= word.startMs -> 0f
                        word.endMs > word.startMs ->
                            (positionMs - word.startMs).toFloat() /
                                (word.endMs - word.startMs)
                        else -> 0f
                    }
                    val sungChars = (fraction * word.text.length)
                        .roundToInt()
                        .coerceIn(0, word.text.length)
                    if (sungChars > 0) {
                        withStyle(
                            SpanStyle(
                                color = LomaSolidGreen,
                                fontWeight = FontWeight.Bold,
                            ),
                        ) { append(word.text.substring(0, sungChars)) }
                    }
                    if (sungChars < word.text.length) {
                        withStyle(
                            SpanStyle(
                                color = baseColor,
                                fontWeight = FontWeight.Bold,
                            ),
                        ) { append(word.text.substring(sungChars)) }
                    }
                }
            }
            Text(annotated, fontSize = 26.sp, lineHeight = 34.sp)
        } else {
            // Line-level timing (or inactive): the active line is solid
            // green whole; no per-character timing is invented.
            Text(
                line.text,
                fontSize = if (isActive) 26.sp else 22.sp,
                lineHeight = if (isActive) 34.sp else 30.sp,
                fontWeight = FontWeight.Bold,
                color = if (isActive) LomaSolidGreen else baseColor,
            )
        }
        line.romanization?.takeIf { it.isNotBlank() }?.let {
            Spacer(Modifier.height(4.dp))
            Text(
                it,
                style = MaterialTheme.typography.bodyMedium,
                color = contentColor.copy(alpha = 0.55f),
            )
        }
        line.translation?.takeIf { it.isNotBlank() }?.let {
            Spacer(Modifier.height(2.dp))
            Text(
                it,
                style = MaterialTheme.typography.bodyMedium,
                color = contentColor.copy(alpha = 0.55f),
            )
        }
    }
}
