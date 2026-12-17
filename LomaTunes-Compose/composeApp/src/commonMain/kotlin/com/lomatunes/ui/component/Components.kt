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

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import com.lomatunes.models.LomaTrack
import com.lomatunes.ui.contract.LomaPlaylist
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.MoreVert
import com.lomatunes.ui.icon.MusicNote
import com.lomatunes.ui.theme.ArtworkShape
import com.lomatunes.ui.theme.LocalAppColors
import kotlin.math.abs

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

/** Deterministic artwork gradient for tracks without a cover yet. */
@Composable
fun artworkBrush(seedText: String): Brush {
    val palettes = listOf(
        listOf(Color(0xFF1DB954), Color(0xFF0B3D24)),
        listOf(Color(0xFF8ECAE6), Color(0xFF173F5F)),
        listOf(Color(0xFFFF4081), Color(0xFF4A0E2E)),
        listOf(Color(0xFFFFB703), Color(0xFF5C3D00)),
        listOf(Color(0xFF9B5DE5), Color(0xFF2A1454)),
        listOf(Color(0xFF00C2A8), Color(0xFF043B35)),
    )
    val colors = palettes[abs(seedText.hashCode()) % palettes.size]
    return Brush.linearGradient(colors, start = Offset.Zero, end = Offset.Infinite)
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
) {
    Row(
        modifier.fillMaxWidth().clickable(onClick = onClick)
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
        val duration = track.durationText ?: formatDuration(track.durationSeconds)
        if (duration.isNotBlank()) {
            Text(duration, style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.width(4.dp))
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
    Column(modifier.width(width).clickable(onClick = onClick)) {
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
) {
    Column(modifier.width(width).clickable(onClick = onClick)) {
        Artwork(
            playlist.artworkUrl ?: playlist.tracks.firstOrNull()?.artworkUrl,
            playlist.name,
            Modifier.size(width),
            shape = RoundedCornerShape(8.dp),
            seedText = playlist.id + playlist.name,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            playlist.name,
            style = MaterialTheme.typography.titleSmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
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

/** Shimmer placeholder block (Shimmer.kt), theme-aware via AppColors. */
@Composable
fun ShimmerBox(modifier: Modifier = Modifier, shape: Shape = RoundedCornerShape(8.dp)) {
    val colors = LocalAppColors.current
    val transition = rememberInfiniteTransition(label = "shimmer")
    val offset by transition.animateFloat(
        initialValue = -400f,
        targetValue = 800f,
        animationSpec = infiniteRepeatable(tween(1200, easing = LinearEasing)),
        label = "shimmerOffset",
    )
    Box(
        modifier.clip(shape).background(
            Brush.linearGradient(
                listOf(colors.shimmerBackground, colors.shimmerLine, colors.shimmerBackground),
                start = Offset(offset, 0f),
                end = Offset(offset + 400f, 0f),
            ),
        ),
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
