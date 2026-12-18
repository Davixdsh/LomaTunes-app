/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * Visual components adapted from SimpMusic
 * (https://github.com/maxrave-dev/SimpMusic), commit
 * 04b39c5f1021d53e4486c074317e1cb0448a207b, files under
 * composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/ui/component/
 * (AdapterItems.kt, FullWidthItems.kt, HomeSectionStyles.kt, Shimmer.kt,
 * ChipGroup.kt, PlaybackIndicators.kt, BlurredPicture.kt), under the GNU
 * General Public License v3.0 (see LICENSE/NOTICE.md).
 * Changes: rewritten over LomaTunes contracts (LomaTrack/LomaPlaylist);
 * no domain models, view models, navigation or InnerTube types.
 */
package com.lomatunes.ui.component

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import coil3.compose.AsyncImagePainter
import coil3.compose.LocalPlatformContext
import coil3.compose.rememberAsyncImagePainter
import coil3.request.ImageRequest
import com.lomatunes.domain.RepeatMode as PlaybackRepeatMode
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.PlaylistProvider
import com.lomatunes.ui.contract.LomaPlaylist
import com.lomatunes.ui.contract.PlayerUiState
import com.lomatunes.ui.contract.UiPlaybackController
import com.lomatunes.ui.icon.Check
import com.lomatunes.ui.icon.Close
import com.lomatunes.ui.icon.Download
import com.lomatunes.ui.icon.Favorite
import com.lomatunes.ui.icon.FavoriteBorder
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.MoreVert
import com.lomatunes.ui.icon.MusicNote
import com.lomatunes.ui.icon.PlaylistAdd
import com.lomatunes.ui.icon.Repeat
import com.lomatunes.ui.icon.RepeatOne
import com.lomatunes.ui.icon.Shuffle
import com.lomatunes.ui.theme.ArtworkShape
import com.lomatunes.ui.theme.LocalAppColors
import kotlin.math.abs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** "3:24" / "1:02:03" from seconds; empty when unknown. */
fun formatDuration(seconds: Double?): String {
    val total = seconds?.toInt() ?: return ""
    if (total <= 0) return ""
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    return if (h > 0) "$h:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}"
    else "$m:${s.toString().padStart(2, '0')}"
}

fun formatMs(ms: Long): String = formatDuration(ms / 1000.0).ifEmpty { "0:00" }

/**
 * Deterministic solid artwork color for tracks without a cover yet.
 * Solid only: no gradient anywhere in the UI, and the green entry is
 * the old #1DB954 itself, never a lighter green.
 */
@Composable
fun artworkBrush(seedText: String): Brush {
    val colors = listOf(
        Color(0xFF1DB954),
        Color(0xFF173F5F),
        Color(0xFF4A0E2E),
        Color(0xFF5C3D00),
        Color(0xFF2A1454),
        Color(0xFF043B35),
    )
    return SolidColor(colors[abs(seedText.hashCode()) % colors.size])
}

@Composable
fun Artwork(
    url: String?,
    contentDescription: String?,
    modifier: Modifier = Modifier,
    shape: Shape = ArtworkShape,
    seedText: String = contentDescription ?: "",
) {
    Box(modifier.clip(shape).background(artworkBrush(seedText)), contentAlignment = Alignment.Center) {
        if (url.isNullOrBlank()) {
            Icon(
                LomaIcons.MusicNote,
                contentDescription = null,
                tint = Color.White.copy(alpha = 0.85f),
                modifier = Modifier.fillMaxSize(0.42f),
            )
        } else {
            AsyncImage(
                model = url,
                contentDescription = contentDescription,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

@Composable
fun TrackArtwork(track: LomaTrack, modifier: Modifier = Modifier, shape: Shape = ArtworkShape) =
    Artwork(track.artworkUrl, track.title, modifier, shape, seedText = track.id + track.title)

/** Animated equalizer bars shown on the playing row (PlaybackIndicators). */
@Composable
fun PlayingIndicator(modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.primary) {
    val transition = rememberInfiniteTransition(label = "eq")
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.Bottom) {
        listOf(420, 300, 540).forEachIndexed { index, duration ->
            val fraction by transition.animateFloat(
                initialValue = 0.25f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(duration, easing = LinearEasing),
                    repeatMode = RepeatMode.Reverse,
                ),
                label = "eq$index",
            )
            Box(
                Modifier.width(3.dp).height((14 * fraction).dp)
                    .clip(RoundedCornerShape(2.dp)).background(color),
            )
        }
    }
}

@Composable
fun TrackRow(
    track: LomaTrack,
    modifier: Modifier = Modifier,
    isCurrent: Boolean = false,
    isPlaying: Boolean = false,
    onClick: () -> Unit,
    onMoreClick: (() -> Unit)? = null,
    /** Offline copy on disk: green down-arrow badge, as in the RN app. */
    isDownloaded: Boolean = false,
    /** Per-track offline download (the RN playlist row's down button). */
    onDownloadClick: (() -> Unit)? = null,
    downloadInProgress: Boolean = false,
) {
    val hoverSource = remember { MutableInteractionSource() }
    val hovered by hoverSource.collectIsHoveredAsState()
    Row(
        modifier.fillMaxWidth()
            .hoverable(hoverSource)
            .background(
                if (hovered) MaterialTheme.colorScheme.surfaceContainer
                else Color.Transparent,
            )
            .pointerHoverIcon(PointerIcon.Hand)
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(contentAlignment = Alignment.Center) {
            TrackArtwork(track, Modifier.size(52.dp))
            if (isCurrent) {
                Box(Modifier.size(52.dp).clip(ArtworkShape).background(Color.Black.copy(alpha = 0.45f)))
                if (isPlaying) PlayingIndicator() else
                    Icon(LomaIcons.MusicNote, null, tint = Color.White, modifier = Modifier.size(22.dp))
            }
        }
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(
                track.title,
                style = MaterialTheme.typography.titleSmall,
                color = if (isCurrent) MaterialTheme.colorScheme.primary
                else MaterialTheme.colorScheme.onBackground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                listOf(track.artistDisplay, track.album?.name).filter { !it.isNullOrBlank() }
                    .joinToString(" • "),
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (isDownloaded) {
            Text(
                "↓",
                style = MaterialTheme.typography.titleMedium,
                color = Color(0xFF1DB954),
            )
            Spacer(Modifier.width(8.dp))
        }
        val duration = track.durationText ?: formatDuration(track.durationSeconds)
        if (duration.isNotBlank()) {
            Text(duration, style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.width(4.dp))
        }
        if (!isDownloaded && onDownloadClick != null) {
            IconButton(onClick = onDownloadClick, enabled = !downloadInProgress) {
                if (downloadInProgress) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                } else {
                    Icon(
                        LomaIcons.Download,
                        contentDescription = "Baixar ${track.title} para offline",
                    )
                }
            }
        }
        if (onMoreClick != null) {
            IconButton(onClick = onMoreClick) {
                Icon(LomaIcons.MoreVert, contentDescription = "Mais opções")
            }
        }
    }
}

@Composable
fun TrackCard(
    track: LomaTrack,
    modifier: Modifier = Modifier,
    width: Dp = 156.dp,
    onClick: () -> Unit,
) {
    Column(modifier.width(width).pointerHoverIcon(PointerIcon.Hand).clickable(onClick = onClick)) {
        TrackArtwork(track, Modifier.size(width), shape = RoundedCornerShape(8.dp))
        Spacer(Modifier.height(8.dp))
        Text(
            track.title,
            style = MaterialTheme.typography.titleSmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            track.artistDisplay,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
fun PlaylistCard(
    playlist: LomaPlaylist,
    modifier: Modifier = Modifier,
    width: Dp = 156.dp,
    onClick: () -> Unit,
    onMoreClick: (() -> Unit)? = null,
) {
    Column(modifier.width(width).pointerHoverIcon(PointerIcon.Hand).clickable(onClick = onClick)) {
        Box {
            Artwork(
                playlist.artworkUrl ?: playlist.tracks.firstOrNull()?.artworkUrl,
                playlist.name,
                Modifier.size(width),
                shape = RoundedCornerShape(8.dp),
                seedText = playlist.id + playlist.name,
            )
            if (onMoreClick != null) {
                IconButton(
                    onClick = onMoreClick,
                    modifier = Modifier.align(Alignment.TopEnd)
                        .padding(4.dp)
                        .clip(CircleShape)
                        .background(Color.Black.copy(alpha = 0.55f))
                        .size(36.dp),
                ) {
                    Icon(
                        LomaIcons.MoreVert,
                        contentDescription = "Opções da playlist ${playlist.name}",
                        tint = Color.White,
                    )
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                playlist.name,
                style = MaterialTheme.typography.titleSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (playlist.isPinned) {
                Text(
                    "Fixada",
                    style = MaterialTheme.typography.labelSmall,
                    color = Color(0xFF1DB954),
                )
            }
        }
        Text(
            "${playlist.trackCount} músicas",
            style = MaterialTheme.typography.bodySmall,
            maxLines = 1,
        )
    }
}

@Composable
fun SectionHeader(title: String, subtitle: String? = null, modifier: Modifier = Modifier) {
    Column(modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
        Text(title, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        if (!subtitle.isNullOrBlank()) {
            Text(subtitle, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
fun ChipRow(
    chips: List<String>,
    selected: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    LazyRow(
        modifier,
        contentPadding = PaddingValues(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        items(chips) { chip ->
            FilterChip(
                selected = chip == selected,
                onClick = { onSelect(chip) },
                label = { Text(chip) },
                shape = CircleShape,
            )
        }
    }
}

/** Shimmer placeholder block (Shimmer.kt): solid color, alpha pulse. */
@Composable
fun ShimmerBox(modifier: Modifier = Modifier, shape: Shape = RoundedCornerShape(8.dp)) {
    val colors = LocalAppColors.current
    val transition = rememberInfiniteTransition(label = "shimmer")
    val alpha by transition.animateFloat(
        initialValue = 0.45f,
        targetValue = 0.9f,
        animationSpec = infiniteRepeatable(
            tween(900, easing = LinearEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "shimmerAlpha",
    )
    Box(
        modifier.clip(shape)
            .background(colors.shimmerLine.copy(alpha = alpha)),
    )
}

@Composable
fun LoadingRows(count: Int = 6, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(16.dp)) {
        repeat(count) {
            Row(Modifier.padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                ShimmerBox(Modifier.size(52.dp), ArtworkShape)
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    ShimmerBox(Modifier.fillMaxWidth(0.6f).height(14.dp))
                    ShimmerBox(Modifier.fillMaxWidth(0.4f).height(12.dp))
                }
            }
        }
    }
}

/**
 * Cover spinning inside the LomaTunes green ring, as in the current
 * app's outside-the-player bar. Rotation advances only while playing:
 * pausing freezes the cover at its current angle instead of snapping
 * back, and resuming continues from there.
 */
@Composable
fun SpinningArtwork(
    track: LomaTrack,
    isPlaying: Boolean,
    modifier: Modifier = Modifier,
    size: Dp = 48.dp,
) {
    val rotation = remember(track.id) { Animatable(0f) }
    LaunchedEffect(isPlaying, track.id) {
        while (isPlaying) {
            // One slow revolution; the loop re-arms from the current
            // angle so pause/resume never jumps.
            rotation.animateTo(
                targetValue = rotation.value + 360f,
                animationSpec = tween(durationMillis = 12_000, easing = LinearEasing),
            )
        }
    }
    Box(
        modifier.size(size).clip(CircleShape)
            .border(2.dp, Color(0xFF1DB954), CircleShape)
            .padding(2.dp),
        contentAlignment = Alignment.Center,
    ) {
        TrackArtwork(
            track,
            Modifier.fillMaxSize().rotate(rotation.value),
            shape = CircleShape,
        )
    }
}

/**
 * Return-to-player bar shown outside the player (desktop parity with
 * the React Native Windows bar): spinning cover in the green circle,
 * title/artist, transport and a seekable progress hairline. Tapping
 * the bar returns to the player via [onExpand] without touching the
 * queue, track or position; [onOpenMiniPlayer], when the platform
 * provides a floating miniplayer window, adds its ⧉ button. The
 * [desktop] variant is the SimpMusic-desktop player bar: full
 * transport (shuffle/previous/play/next/repeat), position/duration
 * times and mouse hover, instead of the compact mobile capsule.
 */
@Composable
fun ReturnToPlayerBar(
    state: PlayerUiState,
    controller: UiPlaybackController,
    onExpand: () -> Unit,
    modifier: Modifier = Modifier,
    onOpenMiniPlayer: (() -> Unit)? = null,
    desktop: Boolean = false,
) {
    val hoverSource = remember { MutableInteractionSource() }
    val hovered by hoverSource.collectIsHoveredAsState()
    AnimatedVisibility(
        visible = state.track != null,
        enter = slideInVertically { it } + fadeIn(),
        exit = slideOutVertically { it } + fadeOut(),
        modifier = modifier,
    ) {
        val track = state.track ?: return@AnimatedVisibility
        Surface(
            modifier = Modifier
                .padding(horizontal = 12.dp, vertical = 8.dp)
                .shadow(12.dp, RoundedCornerShape(16.dp))
                .clip(RoundedCornerShape(16.dp))
                .hoverable(hoverSource)
                .pointerHoverIcon(PointerIcon.Hand)
                .clickable(onClick = onExpand),
            color = if (desktop && hovered) {
                MaterialTheme.colorScheme.surfaceContainerHighest
            } else {
                MaterialTheme.colorScheme.surfaceContainerHigh
            },
            shape = RoundedCornerShape(16.dp),
        ) {
            Column {
                Row(
                    Modifier.fillMaxWidth().padding(start = 8.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    SpinningArtwork(track, state.isPlaying)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            track.title,
                            style = MaterialTheme.typography.titleSmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            state.errorMessage ?: track.artistDisplay,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (state.errorMessage != null) MaterialTheme.colorScheme.error
                            else MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    // The floating-miniplayer button lives ONLY here,
                    // outside the player (never in Now Playing).
                    if (onOpenMiniPlayer != null) {
                        IconButton(
                            onClick = onOpenMiniPlayer,
                            modifier = Modifier.semantics {
                                contentDescription = "Miniplayer flutuante"
                            },
                        ) {
                            Text(
                                "⧉",
                                style = MaterialTheme.typography.titleMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    if (desktop) {
                        IconButton(onClick = { controller.setShuffle(!state.shuffle) }) {
                            Icon(
                                LomaIcons.Shuffle,
                                contentDescription = "Aleatório",
                                tint = if (state.shuffle) MaterialTheme.colorScheme.primary
                                else MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        IconButton(onClick = { controller.previous() }) {
                            MiniPlayerSkipIcon(
                                forward = false,
                                color = MaterialTheme.colorScheme.onSurface,
                                modifier = Modifier.size(26.dp),
                            )
                        }
                    }
                    if (state.isBuffering) {
                        CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp)
                        Spacer(Modifier.width(8.dp))
                    } else {
                        Box(
                            Modifier.size(44.dp).clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary)
                                .clickable { controller.togglePlayPause() },
                            contentAlignment = Alignment.Center,
                        ) {
                            MiniPlayerPlayPauseIcon(
                                isPlaying = state.isPlaying,
                                color = MaterialTheme.colorScheme.onPrimary,
                                modifier = Modifier.size(26.dp),
                            )
                        }
                    }
                    IconButton(onClick = { controller.next() }) {
                        MiniPlayerSkipIcon(
                            forward = true,
                            color = MaterialTheme.colorScheme.onSurface,
                            modifier = Modifier.size(26.dp),
                        )
                    }
                    if (desktop) {
                        IconButton(onClick = { controller.cycleRepeat() }) {
                            Icon(
                                if (state.repeat == PlaybackRepeatMode.ONE) {
                                    LomaIcons.RepeatOne
                                } else {
                                    LomaIcons.Repeat
                                },
                                contentDescription = "Repetir",
                                tint = if (state.repeat != PlaybackRepeatMode.OFF) {
                                    MaterialTheme.colorScheme.primary
                                } else {
                                    MaterialTheme.colorScheme.onSurfaceVariant
                                },
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        Text(
                            "${formatMs(state.positionMs)} / ${formatMs(state.durationMs)}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Spacer(Modifier.width(8.dp))
                    }
                }
                Box(
                    Modifier.fillMaxWidth().height(10.dp)
                        .pointerInput(state.durationMs) {
                            detectTapGestures { offset ->
                                if (state.durationMs > 0 && size.width > 0) {
                                    controller.seekTo(
                                        (offset.x / size.width * state.durationMs).toLong()
                                            .coerceIn(0L, state.durationMs),
                                    )
                                }
                            }
                        },
                    contentAlignment = Alignment.BottomCenter,
                ) {
                    LinearProgressIndicator(
                        progress = { state.progress },
                        modifier = Modifier.fillMaxWidth().height(3.dp),
                        trackColor = MaterialTheme.colorScheme.surfaceVariant,
                    )
                }
            }
        }
    }
}

// ------------------------------------------------------- library actions

/**
 * Write-side library services as the UI sees them: create/import
 * playlists, add/remove tracks, rename/pin/delete, favorite,
 * "Não recomendar" feedback and offline downloads. The read side stays
 * on [com.lomatunes.ui.contract.LibraryRepository]; the platform host
 * (desktop Main.kt) provides the real implementation, backed by
 * LibraryServices, through [LocalLibraryActions] — so App.kt and the
 * contracts do not change. A null action renders disabled, never as a
 * fake working service.
 */
class LibraryActions(
    val playlists: StateFlow<List<LomaPlaylist>>? = null,
    val favorites: StateFlow<List<LomaTrack>>? = null,
    val downloads: StateFlow<List<LomaTrack>>? = null,
        /** Returns the new playlist id. */
    val createPlaylist: (suspend (name: String, description: String) -> String)? = null,
    /** Returns a user-facing result message (name/count/skipped). */
    val importPlaylist: (
        suspend (
            provider: PlaylistProvider,
            input: String,
            onSaving: (saved: Int, total: Int) -> Unit,
        ) -> String
        )? = null,
    val renamePlaylist: (suspend (playlistId: String, name: String) -> Unit)? = null,
    val deletePlaylist: (suspend (playlistId: String) -> Unit)? = null,
    val setPlaylistPinned: (suspend (playlistId: String, pinned: Boolean) -> Unit)? = null,
    /** True when the track was added, false when already present. */
    val addToPlaylist: (suspend (playlistId: String, track: LomaTrack) -> Boolean)? = null,
    val removeFromPlaylist: (suspend (playlistId: String, track: LomaTrack) -> Unit)? = null,
    /** Returns the new favorite state. */
    val toggleFavorite: (suspend (track: LomaTrack) -> Boolean)? = null,
    /** "Não recomendar" (blocked=true) / voltar a recomendar (false). */
    val setBlocked: (suspend (track: LomaTrack, blocked: Boolean) -> Unit)? = null,
    val isBlocked: (suspend (track: LomaTrack) -> Boolean)? = null,
    val downloadTrack: (suspend (track: LomaTrack) -> Unit)? = null,
    /**
     * Sequential offline batch; [onProgress] is (current, total, title)
     * and the result is a user-facing summary message.
     */
    val downloadTracks: (
        suspend (
            tracks: List<LomaTrack>,
            onProgress: (current: Int, total: Int, title: String) -> Unit,
        ) -> String
        )? = null,
    val removeDownload: (suspend (track: LomaTrack) -> Unit)? = null,
)

val LocalLibraryActions = compositionLocalOf<LibraryActions?> { null }

private val EmptyPlaylistsFlow = MutableStateFlow<List<LomaPlaylist>>(emptyList())
private val EmptyTracksFlow = MutableStateFlow<List<LomaTrack>>(emptyList())

/**
 * Per-track actions menu shared by Library, Playlist and Now Playing:
 * add to playlist, offline download/remove, favorite and
 * "Não recomendar" — every entry wired to [LocalLibraryActions].
 * [extraContent] lets Now Playing prepend its style choices to the
 * same menu. [onOverlayChange] reports the add-to-playlist dialog so
 * the caller can hide the native videoclip surface under it.
 */
@Composable
fun TrackActionsMenu(
    track: LomaTrack,
    expanded: Boolean,
    onDismiss: () -> Unit,
    onStatus: (String) -> Unit,
    modifier: Modifier = Modifier,
    currentPlaylistId: String? = null,
    onOverlayChange: (Boolean) -> Unit = {},
    extraContent: (@Composable () -> Unit)? = null,
) {
    val actions = LocalLibraryActions.current
    val scope = rememberCoroutineScope()
    var busy by remember(track.id) { mutableStateOf<String?>(null) }
    var addDialogOpen by remember(track.id) { mutableStateOf(false) }
    var blocked by remember(track.id) { mutableStateOf<Boolean?>(null) }
    val favorites by (actions?.favorites ?: EmptyTracksFlow).collectAsState()
    val downloads by (actions?.downloads ?: EmptyTracksFlow).collectAsState()
    val isFavorite = favorites.any { it.id == track.id }
    val isDownloaded = downloads.any { it.id == track.id }

    LaunchedEffect(expanded, track.id) {
        if (expanded && blocked == null) {
            blocked = runCatching { actions?.isBlocked?.invoke(track) }.getOrNull()
        }
    }
    LaunchedEffect(addDialogOpen) { onOverlayChange(addDialogOpen) }

    fun run(label: String, block: suspend () -> String) {
        if (busy != null) return
        busy = label
        scope.launch {
            val message = runCatching { block() }
                .getOrElse { it.message ?: "Não foi possível concluir agora." }
            busy = null
            onStatus(message)
            onDismiss()
        }
    }

    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss, modifier = modifier) {
        extraContent?.invoke()
        if (extraContent != null) HorizontalDivider()
        if (actions == null) {
            DropdownMenuItem(
                text = { Text("Serviços da biblioteca indisponíveis nesta plataforma") },
                onClick = {},
                enabled = false,
            )
        }
        DropdownMenuItem(
            text = { Text("Adicionar à playlist") },
            leadingIcon = { Icon(LomaIcons.PlaylistAdd, contentDescription = null) },
            onClick = { addDialogOpen = true },
            enabled = actions?.addToPlaylist != null && busy == null,
        )
        if (currentPlaylistId != null) {
            DropdownMenuItem(
                text = { Text("Remover desta playlist") },
                leadingIcon = { Icon(LomaIcons.Close, contentDescription = null) },
                onClick = {
                    run("Removendo…") {
                        actions?.removeFromPlaylist?.invoke(currentPlaylistId, track)
                            ?: error("Serviço indisponível nesta plataforma.")
                        "Removida desta playlist."
                    }
                },
                enabled = actions?.removeFromPlaylist != null && busy == null,
            )
        }
        if (isDownloaded) {
            DropdownMenuItem(
                text = { Text("Remover download offline") },
                leadingIcon = { Icon(LomaIcons.Download, contentDescription = null) },
                onClick = {
                    run("Removendo download…") {
                        actions?.removeDownload?.invoke(track)
                            ?: error("Serviço indisponível nesta plataforma.")
                        "Download offline removido."
                    }
                },
                enabled = actions?.removeDownload != null && busy == null,
            )
        } else {
            DropdownMenuItem(
                text = { Text("Baixar para ouvir offline") },
                leadingIcon = { Icon(LomaIcons.Download, contentDescription = null) },
                onClick = {
                    run("Baixando…") {
                        actions?.downloadTrack?.invoke(track)
                            ?: error("Serviço indisponível nesta plataforma.")
                        "Baixada para ouvir offline."
                    }
                },
                enabled = actions?.downloadTrack != null && busy == null,
            )
        }
        DropdownMenuItem(
            text = {
                Text(if (isFavorite) "Remover dos favoritos" else "Favoritar")
            },
            leadingIcon = {
                Icon(
                    if (isFavorite) LomaIcons.Favorite else LomaIcons.FavoriteBorder,
                    contentDescription = null,
                )
            },
            onClick = {
                run("Salvando…") {
                    val nowFavorite = actions?.toggleFavorite?.invoke(track)
                        ?: error("Serviço indisponível nesta plataforma.")
                    if (nowFavorite) "Adicionada aos favoritos."
                    else "Removida dos favoritos."
                }
            },
            enabled = actions?.toggleFavorite != null && busy == null,
        )
        DropdownMenuItem(
            text = {
                Text(
                    if (blocked == true) "Voltar a recomendar"
                    else "Não recomendar novamente",
                )
            },
            leadingIcon = {
                Icon(
                    if (blocked == true) LomaIcons.Check else LomaIcons.Close,
                    contentDescription = null,
                )
            },
            onClick = {
                val target = blocked != true
                run("Salvando…") {
                    actions?.setBlocked?.invoke(track, target)
                        ?: error("Serviço indisponível nesta plataforma.")
                    blocked = target
                    if (target) "Não vamos recomendar esta música novamente."
                    else "Esta música pode voltar às recomendações."
                }
            },
            enabled = actions?.setBlocked != null && busy == null,
        )
        if (busy != null) {
            DropdownMenuItem(
                text = { Text(busy!!) },
                onClick = {},
                enabled = false,
                leadingIcon = {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                },
            )
        }
    }

    if (addDialogOpen) {
        AddToPlaylistDialog(
            track = track,
            onDismiss = { addDialogOpen = false },
            onStatus = { message ->
                addDialogOpen = false
                onStatus(message)
                onDismiss()
            },
        )
    }
}

/**
 * "Adicionar à playlist" picker (the RN AddToPlaylistModal): existing
 * playlists plus create-and-add in one step.
 */
@Composable
fun AddToPlaylistDialog(
    track: LomaTrack,
    onDismiss: () -> Unit,
    onStatus: (String) -> Unit,
) {
    val actions = LocalLibraryActions.current
    val scope = rememberCoroutineScope()
    val playlists by (actions?.playlists ?: EmptyPlaylistsFlow).collectAsState()
    var newName by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun addTo(playlistId: String, playlistName: String) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            runCatching {
                actions?.addToPlaylist?.invoke(playlistId, track)
                    ?: error("Serviço indisponível nesta plataforma.")
            }.onSuccess { added ->
                busy = false
                onStatus(
                    if (added) "Adicionada a “$playlistName”."
                    else "Já estava em “$playlistName”.",
                )
            }.onFailure {
                busy = false
                error = it.message ?: "Não foi possível adicionar agora."
            }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("Adicionar à playlist") },
        text = {
            Column {
                Text(
                    track.title,
                    style = MaterialTheme.typography.titleSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(12.dp))
                if (playlists.isEmpty()) {
                    Text(
                        "Nenhuma playlist ainda. Crie uma abaixo.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                } else {
                    LazyColumn(Modifier.height(240.dp)) {
                        items(playlists, key = { it.id }) { playlist ->
                            val alreadyIn = playlist.tracks.any { it.id == track.id }
                            Row(
                                Modifier.fillMaxWidth()
                                    .clickable(enabled = !busy) {
                                        addTo(playlist.id, playlist.name)
                                    }
                                    .padding(vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Artwork(
                                    playlist.artworkUrl
                                        ?: playlist.tracks.firstOrNull()?.artworkUrl,
                                    playlist.name,
                                    Modifier.size(44.dp),
                                    shape = RoundedCornerShape(6.dp),
                                    seedText = playlist.id + playlist.name,
                                )
                                Spacer(Modifier.width(12.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        playlist.name,
                                        style = MaterialTheme.typography.titleSmall,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        "${playlist.trackCount} músicas",
                                        style = MaterialTheme.typography.bodySmall,
                                    )
                                }
                                if (alreadyIn) {
                                    Icon(
                                        LomaIcons.Check,
                                        contentDescription = "Já está nesta playlist",
                                        tint = Color(0xFF1DB954),
                                    )
                                }
                            }
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
                OutlinedTextField(
                    value = newName,
                    onValueChange = { newName = it },
                    label = { Text("Nova playlist") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                error?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    val name = newName.trim()
                    if (name.isEmpty() || busy) return@Button
                    busy = true
                    error = null
                    scope.launch {
                        runCatching {
                            val createdId = actions?.createPlaylist?.invoke(name, "")
                                ?: error("Serviço indisponível nesta plataforma.")
                            actions.addToPlaylist?.invoke(createdId, track)
                        }.onSuccess {
                            busy = false
                            onStatus("Playlist “$name” criada com esta música.")
                        }.onFailure {
                            busy = false
                            error = it.message ?: "Não foi possível criar agora."
                        }
                    }
                },
                enabled = newName.isNotBlank() && !busy &&
                    actions?.createPlaylist != null,
            ) { Text("Criar e adicionar") }
        },
        dismissButton = {
            Button(onClick = onDismiss, enabled = !busy) { Text("Cancelar") }
        },
    )
}

// ------------------------------------------------- RN miniplayer glyphs

/**
 * The floating miniplayer's own transport shapes, drawn exactly as in
 * MiniPlayerWindow.cpp (DrawTriangle + bar): previous/next are a
 * triangle with a 3-wide bar beside it, never a Material skip glyph.
 * [modifier] sizes the glyph box; proportions follow the native code
 * (triangle half-height 11, bar 3×22 at scale 1).
 */
@Composable
fun MiniPlayerSkipIcon(
    forward: Boolean,
    color: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier.semantics {
        contentDescription = if (forward) "Próxima" else "Anterior"
    }) {
        val scale = size.minDimension / 26f
        val cx = size.width / 2
        val cy = size.height / 2
        val glyph = 11f * scale
        val direction = if (forward) 1f else -1f
        val path = Path().apply {
            moveTo(cx - direction * glyph * 0.55f, cy - glyph)
            lineTo(cx - direction * glyph * 0.55f, cy + glyph)
            lineTo(cx + direction * glyph * 0.85f, cy)
            close()
        }
        drawPath(path, color)
        val barX = cx + (if (forward) glyph * 1.05f else -glyph * 1.35f)
        drawRect(
            color = color,
            topLeft = Offset(barX, cy - glyph),
            size = androidx.compose.ui.geometry.Size(3f * scale, glyph * 2),
        )
    }
}

/**
 * Play triangle / pause bars exactly as drawn in MiniPlayerWindow.cpp:
 * pause is two 5×24 bars with a 6 gap, play a 12 half-height triangle
 * nudged 2 right of centre (at scale 1, glyph box 32).
 */
@Composable
fun MiniPlayerPlayPauseIcon(
    isPlaying: Boolean,
    color: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier.semantics {
        contentDescription = if (isPlaying) "Pausar" else "Tocar"
    }) {
        val scale = size.minDimension / 32f
        val cx = size.width / 2
        val cy = size.height / 2
        if (isPlaying) {
            val barW = 5f * scale
            val barH = 24f * scale
            drawRect(
                color = color,
                topLeft = Offset(cx - barW - 3f * scale, cy - barH / 2),
                size = androidx.compose.ui.geometry.Size(barW, barH),
            )
            drawRect(
                color = color,
                topLeft = Offset(cx + 3f * scale, cy - barH / 2),
                size = androidx.compose.ui.geometry.Size(barW, barH),
            )
        } else {
            val glyph = 12f * scale
            val px = cx + 2f * scale
            val path = Path().apply {
                moveTo(px - glyph * 0.55f, cy - glyph)
                lineTo(px - glyph * 0.55f, cy + glyph)
                lineTo(px + glyph * 0.85f, cy)
                close()
            }
            drawPath(path, color)
        }
    }
}

/** Lyrics toggle glyph: three lines, the middle one shorter (native). */
@Composable
fun MiniPlayerLyricsIcon(
    color: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier.semantics { contentDescription = "Letra sincronizada" }) {
        val scale = size.minDimension / 24f
        val cx = size.width / 2
        val cy = size.height / 2
        for (i in -1..1) {
            val y = cy + i * 6f * scale
            drawLine(
                color = color,
                start = Offset(cx - 8f * scale, y),
                end = Offset(cx + (if (i == 0) 2f else 8f) * scale, y),
                strokeWidth = 2f * scale,
                cap = StrokeCap.Round,
            )
        }
    }
}

/** Close X glyph: two 2-wide diagonals, half-size 6 (native). */
@Composable
fun MiniPlayerCloseIcon(
    color: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier.semantics { contentDescription = "Fechar miniplayer" }) {
        val scale = size.minDimension / 24f
        val cx = size.width / 2
        val cy = size.height / 2
        val half = 6f * scale
        drawLine(
            color, Offset(cx - half, cy - half), Offset(cx + half, cy + half),
            strokeWidth = 2f * scale, cap = StrokeCap.Round,
        )
        drawLine(
            color, Offset(cx - half, cy + half), Offset(cx + half, cy - half),
            strokeWidth = 2f * scale, cap = StrokeCap.Round,
        )
    }
}

// ------------------------------------------------------ artwork colours

/**
 * Dominant colour of the artwork at [url], darkened for a solid
 * backdrop with white content on top (the Spotify-style Now Playing
 * background: predominant cover colour, never a gradient). Null while
 * loading or when the cover cannot be read; callers fall back to
 * #121212. Pixels are sampled from a 128px Coil decode and bucketed
 * by hue-ish quantisation; near-black/near-white buckets only win
 * when the cover really is monochrome.
 */
@Composable
fun rememberArtworkDominantColor(url: String?): Color? {
    val context = LocalPlatformContext.current
    val painter = rememberAsyncImagePainter(
        model = remember(url) {
            url?.takeIf { it.isNotBlank() }?.let {
                ImageRequest.Builder(context).data(it).size(128, 128).build()
            }
        },
    )
    var dominant by remember(url) { mutableStateOf<Color?>(null) }
    val state = painter.state
    LaunchedEffect(state, url) {
        val success = state as? AsyncImagePainter.State.Success ?: return@LaunchedEffect
        dominant = withContext(Dispatchers.Default) {
            runCatching { dominantColorOf(success.painter) }.getOrNull()
        }
    }
    return dominant
}

private fun dominantColorOf(painter: androidx.compose.ui.graphics.painter.Painter): Color? {
    val image = androidx.compose.ui.graphics.ImageBitmap(128, 128)
    val canvas = androidx.compose.ui.graphics.Canvas(image)
    val scope = androidx.compose.ui.graphics.drawscope.CanvasDrawScope()
    scope.draw(androidx.compose.ui.unit.Density(1f), androidx.compose.ui.unit.LayoutDirection.Ltr, canvas, androidx.compose.ui.geometry.Size(128f, 128f)) {
        with(painter) { draw(androidx.compose.ui.geometry.Size(128f, 128f)) }
    }
    if (image.width <= 0 || image.height <= 0) return null
    val pixels = IntArray(image.width * image.height)
    image.readPixels(pixels, 0, 0, image.width, image.height)
    // Bucket by 4 bits/channel; keep running sums for the true mean
    // of the winning bucket.
    val counts = HashMap<Int, Int>()
    val sums = HashMap<Int, LongArray>()
    val step = maxOf(1, pixels.size / 4096)
    var index = 0
    while (index < pixels.size) {
        val pixel = pixels[index]
        val alpha = (pixel ushr 24) and 0xFF
        if (alpha > 200) {
            val r = (pixel ushr 16) and 0xFF
            val g = (pixel ushr 8) and 0xFF
            val b = pixel and 0xFF
            val key = ((r shr 4) shl 8) or ((g shr 4) shl 4) or (b shr 4)
            counts[key] = (counts[key] ?: 0) + 1
            val sum = sums.getOrPut(key) { LongArray(3) }
            sum[0] += r
            sum[1] += g
            sum[2] += b
        }
        index += step
    }
    if (counts.isEmpty()) return null
    fun luminance(key: Int): Double {
        val sum = sums.getValue(key)
        val count = counts.getValue(key).toDouble()
        return (0.2126 * sum[0] + 0.7152 * sum[1] + 0.0722 * sum[2]) / count
    }
    // Prefer a chromatic bucket: skip near-black/near-white unless
    // nothing else exists (monochrome cover).
    val chromatic = counts.keys.filter { luminance(it) in 24.0..232.0 }
    val winner = (chromatic.ifEmpty { counts.keys.toList() })
        .maxByOrNull { counts.getValue(it) } ?: return null
    val sum = sums.getValue(winner)
    val count = counts.getValue(winner).toDouble()
    var r = sum[0] / count
    var g = sum[1] / count
    var b = sum[2] / count
    // Darken to a backdrop: scale down, then cap luminance so white
    // title/controls stay readable on bright covers.
    val darken = 0.55
    r *= darken
    g *= darken
    b *= darken
    val lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    if (lum > 72.0) {
        val cap = 72.0 / lum
        r *= cap
        g *= cap
        b *= cap
    }
    return Color(
        red = r.toInt().coerceIn(0, 255),
        green = g.toInt().coerceIn(0, 255),
        blue = b.toInt().coerceIn(0, 255),
    )
}
