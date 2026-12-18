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
 * #1DB954 (no gradient, no light/alpha green) advancing either
 * progressively inside each word/syllable segment or by whole segment
 * (Profile preference, LyricsKaraokeMode) on the same native clock as
 * the progress bar; original script stays primary, romanization and
 * translation are secondary lines; no provider fetching here.
 *
 * Anti-flicker rules (syllable karaoke must never blink):
 * - The interpolated position is monotonic: native poll jitter can
 *   never move it (and therefore the green fill) backwards. Only a
 *   real seek snaps it, and extrapolation is capped so a stalled
 *   native clock cannot run the lyrics ahead into the second half.
 * - Every line keeps the same font size, line height and rendering
 *   branch whether active, past or future, so becoming active never
 *   reflows the list; sung segments stay green instead of flipping
 *   back to white when the line turns past.
 * - Lazy items are keyed by line identity, auto-scroll does not fight
 *   a manual scroll, and only the active line recomposes per frame
 *   (and only when its sung-character signature actually changes).
 */
package com.lomatunes.ui.screen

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
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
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
import com.lomatunes.ui.contract.LyricsKaraokeMode
import com.lomatunes.ui.contract.LyricsKaraokePreference
import com.lomatunes.ui.contract.LyricsResult
import kotlin.math.roundToInt

/**
 * The one green for karaoke and player controls: solid #1DB954.
 * Never a gradient, never a light/alpha variant of it. Shared by
 * NowPlayingScreen and MiniPlayer (same package).
 */
internal val LomaSolidGreen = Color(0xFF1DB954)

/** Backward native jump larger than this is a seek, not poll jitter. */
private const val SEEK_BACK_TOLERANCE_MS = 250L

/** Forward native jump beyond elapsed frame time + this is a seek. */
private const val SEEK_FORWARD_TOLERANCE_MS = 750L

/**
 * How far the interpolated clock may run ahead of the last native
 * position. If the native clock stalls (buffering) while isPlaying
 * stays true, the lyrics stop here instead of racing ahead.
 */
private const val MAX_EXTRAPOLATION_MS = 1_000L

/** Auto-scroll stays out of the way this long after a manual scroll. */
private const val MANUAL_SCROLL_PAUSE_MS = 6_000L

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
    /** Null follows the persisted Profile preference (live). */
    karaokeMode: LyricsKaraokeMode? = null,
) {
    val lines = lyrics.lines
    val preferenceMode by LyricsKaraokePreference.mode.collectAsState()
    val effectiveMode = karaokeMode ?: preferenceMode

    // Same clock as the progress bar: anchored to native position
    // updates, interpolated per frame between them so the fill moves
    // smoothly instead of in poll-sized steps. One frame loop for the
    // whole composition (never restarted per poll), monotonic between
    // seeks: a poll that lands behind the interpolated position does
    // not pull the green fill backwards, which is what made syllables
    // blink. Only the active line reads this state, so per-frame
    // updates recompose one line, not the list.
    val effectivePositionState = remember { mutableLongStateOf(positionMs) }
    val latestPositionMs by rememberUpdatedState(positionMs)
    val latestIsPlaying by rememberUpdatedState(isPlaying)
    LaunchedEffect(Unit) {
        var lastNativeMs = latestPositionMs
        var lastNativeFrameMs = -1L
        var anchorPositionMs = latestPositionMs
        var anchorFrameMs = -1L
        while (true) {
            withFrameMillis { frameMs ->
                if (anchorFrameMs < 0L) {
                    anchorFrameMs = frameMs
                    lastNativeFrameMs = frameMs
                }
                val nativeMs = latestPositionMs
                if (!latestIsPlaying) {
                    // Paused: the native position is the truth (this
                    // also makes seek-while-paused land exactly).
                    effectivePositionState.longValue = nativeMs
                    lastNativeMs = nativeMs
                    lastNativeFrameMs = frameMs
                    anchorPositionMs = nativeMs
                    anchorFrameMs = frameMs
                } else {
                    if (nativeMs != lastNativeMs) {
                        val nativeJumpMs = nativeMs - lastNativeMs
                        val elapsedMs = frameMs - lastNativeFrameMs
                        val isSeek = nativeJumpMs < -SEEK_BACK_TOLERANCE_MS ||
                            nativeJumpMs > elapsedMs + SEEK_FORWARD_TOLERANCE_MS
                        if (isSeek) {
                            effectivePositionState.longValue = nativeMs
                        }
                        lastNativeMs = nativeMs
                        lastNativeFrameMs = frameMs
                        // Re-anchor without ever moving backwards: if
                        // interpolation is slightly ahead of this poll,
                        // keep that lead (bounded by the cap below)
                        // instead of snapping back to the poll value.
                        anchorPositionMs =
                            maxOf(nativeMs, effectivePositionState.longValue)
                        anchorFrameMs = frameMs
                    }
                    val extrapolatedMs = anchorPositionMs + (frameMs - anchorFrameMs)
                    val cappedMs = minOf(extrapolatedMs, nativeMs + MAX_EXTRAPOLATION_MS)
                    if (cappedMs > effectivePositionState.longValue) {
                        effectivePositionState.longValue = cappedMs
                    }
                }
            }
        }
    }
    val activeIndex by remember(lines) {
        derivedStateOf {
            activeLyricIndex(lines, effectivePositionState.longValue)
        }
    }
    val listState = rememberLazyListState()
    var autoScrolling by remember { mutableStateOf(false) }
    var manualScrollUntilFrameMs by remember { mutableLongStateOf(0L) }
    LaunchedEffect(listState.isScrollInProgress) {
        if (listState.isScrollInProgress && !autoScrolling) {
            withFrameMillis { frameMs ->
                manualScrollUntilFrameMs = frameMs + MANUAL_SCROLL_PAUSE_MS
            }
        }
    }
    LaunchedEffect(activeIndex) {
        if (activeIndex < 0) return@LaunchedEffect
        val nowFrameMs = withFrameMillis { it }
        // Never yank the list away while the user is reading another
        // part of the lyric (e.g. scrolled back to the first half).
        if (nowFrameMs < manualScrollUntilFrameMs || listState.isScrollInProgress) {
            return@LaunchedEffect
        }
        val viewportHeight = listState.layoutInfo.viewportSize.height
        val activeItem = listState.layoutInfo.visibleItemsInfo
            .firstOrNull { it.index == activeIndex }
        val comfortablyVisible = activeItem != null && viewportHeight > 0 &&
            activeItem.offset >= viewportHeight / 5 &&
            activeItem.offset + activeItem.size <= viewportHeight * 4 / 5
        if (!comfortablyVisible) {
            autoScrolling = true
            try {
                listState.animateScrollToItem(
                    activeIndex,
                    scrollOffset = -(viewportHeight / 3).coerceAtLeast(0),
                )
            } finally {
                autoScrolling = false
            }
        }
    }

    Column(modifier) {
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize().weight(1f),
            contentPadding = PaddingValues(horizontal = 24.dp, vertical = 48.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            itemsIndexed(
                lines,
                key = { index, line -> "$index:${line.startMs}:${line.text.hashCode()}" },
            ) { index, line ->
                LyricLineText(
                    line = line,
                    isActive = index == activeIndex,
                    isPast = index < activeIndex,
                    positionMs = line.startMs,
                    // Only the active line receives the moving clock.
                    positionState = if (index == activeIndex) {
                        effectivePositionState
                    } else {
                        null
                    },
                    karaokeMode = effectiveMode,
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

/** One rendered word/syllable segment; [spaceAfter] is a real word gap. */
private data class RenderedLyricSegment(
    val startMs: Long,
    val endMs: Long,
    val text: String,
    val spaceAfter: Boolean,
)

/**
 * Segment layout for display: trimmed segment text plus whether a real
 * word space follows it. A boundary is a word space when the provider
 * kept whitespace there OR when the line text has whitespace between
 * this segment and the next. Syllables inside one word stay joined —
 * inserting a space between every segment would split words apart.
 */
private fun layoutLyricSegments(line: LyricLine): List<RenderedLyricSegment> {
    val laidOut = mutableListOf<RenderedLyricSegment>()
    var cursor = 0
    line.words.forEachIndexed { index, word ->
        val text = word.text.trim()
        if (text.isEmpty()) return@forEachIndexed
        var spaceAfter = word.text.lastOrNull()?.isWhitespace() == true ||
            line.words.getOrNull(index + 1)?.text?.firstOrNull()?.isWhitespace() == true
        if (line.text.isNotEmpty()) {
            var found = line.text.indexOf(text, cursor)
            if (found < 0) found = line.text.indexOf(text, cursor, ignoreCase = true)
            if (found >= 0) {
                cursor = found + text.length
                if (line.text.getOrNull(cursor)?.isWhitespace() == true) {
                    spaceAfter = true
                }
            }
        }
        laidOut += RenderedLyricSegment(
            startMs = word.startMs,
            endMs = maxOf(word.endMs, word.startMs),
            text = text,
            spaceAfter = spaceAfter,
        )
    }
    if (laidOut.isNotEmpty()) {
        laidOut[laidOut.lastIndex] = laidOut.last().copy(spaceAfter = false)
    }
    return laidOut
}

/**
 * How many characters of [segment] are green at [positionMs].
 * PROGRESSIVE fills inside the segment by its elapsed fraction
 * (quantized to whole characters, always the full #1DB954, never a
 * lighter tint); SEGMENT lights the whole segment from its start.
 * Segment timing comes from the provider only — never invented here.
 */
private fun sungCharCount(
    segment: RenderedLyricSegment,
    positionMs: Long,
    mode: LyricsKaraokeMode,
): Int = when {
    positionMs < segment.startMs -> 0
    mode == LyricsKaraokeMode.SEGMENT -> segment.text.length
    positionMs >= segment.endMs -> segment.text.length
    segment.endMs <= segment.startMs -> segment.text.length
    else -> {
        val fraction = (positionMs - segment.startMs).toFloat() /
            (segment.endMs - segment.startMs)
        (fraction * segment.text.length).roundToInt()
            .coerceIn(0, segment.text.length)
    }
}

@Composable
private fun LyricLineText(
    line: LyricLine,
    isActive: Boolean,
    isPast: Boolean,
    positionMs: Long,
    positionState: State<Long>?,
    karaokeMode: LyricsKaraokeMode,
    contentColor: Color,
    onClick: () -> Unit,
) {
    // Static emphasis, no alpha/size animation: animating either on
    // activation reflows the list and reads as flicker. Same font size
    // and line height for active, past and future lines.
    val alpha = when {
        isActive -> 1f
        isPast -> 0.55f
        else -> 0.7f
    }
    val effectivePositionMs = when {
        isPast -> Long.MAX_VALUE
        isActive -> positionState?.value ?: positionMs
        else -> Long.MIN_VALUE
    }
    val segments = remember(line) { layoutLyricSegments(line) }

    Column(
        Modifier.fillMaxWidth().alpha(alpha).clickable(onClick = onClick),
    ) {
        if (segments.isNotEmpty()) {
            // Rebuild the annotated string only when a segment's sung
            // character count changes, not on every frame: identical
            // text with new span colors still forces a text relayout.
            val sungChars = segments.map { segment ->
                sungCharCount(segment, effectivePositionMs, karaokeMode)
            }
            val signature = sungChars.joinToString(",")
            val annotated = remember(signature, segments, contentColor) {
                buildAnnotatedString {
                    segments.forEachIndexed { index, segment ->
                        val sung = sungChars[index]
                        if (sung > 0) {
                            withStyle(
                                SpanStyle(
                                    color = LomaSolidGreen,
                                    fontWeight = FontWeight.Bold,
                                ),
                            ) { append(segment.text.substring(0, sung)) }
                        }
                        if (sung < segment.text.length) {
                            withStyle(
                                SpanStyle(
                                    color = contentColor,
                                    fontWeight = FontWeight.Bold,
                                ),
                            ) { append(segment.text.substring(sung)) }
                        }
                        if (segment.spaceAfter) {
                            val spaceSung = sung >= segment.text.length
                            withStyle(
                                SpanStyle(
                                    color = if (spaceSung) {
                                        LomaSolidGreen
                                    } else {
                                        contentColor
                                    },
                                    fontWeight = FontWeight.Bold,
                                ),
                            ) { append(" ") }
                        }
                    }
                }
            }
            Text(
                annotated,
                fontSize = 24.sp,
                lineHeight = 32.sp,
                fontWeight = FontWeight.Bold,
            )
        } else {
            // Line-level timing only: the active (and already sung)
            // line is solid green whole; no per-character timing is
            // invented.
            Text(
                line.text,
                fontSize = 24.sp,
                lineHeight = 32.sp,
                fontWeight = FontWeight.Bold,
                color = if (isActive || isPast) LomaSolidGreen else contentColor,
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
