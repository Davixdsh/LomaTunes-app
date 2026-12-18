/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * Mini player adapted from SimpMusic
 * (https://github.com/maxrave-dev/SimpMusic), commit
 * 04b39c5f1021d53e4486c074317e1cb0448a207b, file
 * composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/ui/screen/
 * MiniPlayer.kt (capsule above the bottom navigation, artwork + title +
 * transport, progress hairline, tap to expand), under the GNU General
 * Public License v3.0 (see LICENSE/NOTICE.md).
 * Changes: rewritten over PlayerUiState/UiPlaybackController; liquid-glass
 * blur replaced by a solid elevated surface; desktop capsule gains
 * previous + volume on wide windows; play button and progress are
 * solid #1DB954 (no gradient/light green). Video keeps playing as
 * audio here: the native surface lives in Now Playing (airspace), the
 * capsule only marks the clip with the movie icon.
 */
package com.lomatunes.ui.screen

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lomatunes.ui.component.TrackArtwork
import com.lomatunes.ui.contract.UiPlaybackController
import com.lomatunes.models.MediaKind
import com.lomatunes.ui.contract.PlayerUiState
import com.lomatunes.ui.contract.PlayerVolumeControl
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.Pause
import com.lomatunes.ui.icon.Movie
import com.lomatunes.ui.icon.PlayArrow
import com.lomatunes.ui.icon.SkipNext
import com.lomatunes.ui.icon.SkipPrevious
import com.lomatunes.ui.icon.VolumeOff
import com.lomatunes.ui.icon.VolumeUp
import com.lomatunes.ui.theme.ArtworkShape

@Composable
fun MiniPlayer(
    state: PlayerUiState,
    controller: UiPlaybackController,
    onExpand: () -> Unit,
    modifier: Modifier = Modifier,
) {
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
                .clickable(onClick = onExpand),
            color = MaterialTheme.colorScheme.surfaceContainerHigh,
            shape = RoundedCornerShape(16.dp),
        ) {
            BoxWithConstraints {
            val wide = maxWidth >= 640.dp
            Column {
                Row(
                    Modifier.fillMaxWidth().padding(start = 8.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box {
                        TrackArtwork(track, Modifier.size(48.dp), shape = ArtworkShape)
                        if (state.mediaKind == MediaKind.VIDEO) {
                            Icon(
                                LomaIcons.Movie,
                                contentDescription = "Videoclipe",
                                tint = LomaSolidGreen,
                                modifier = Modifier.size(18.dp)
                                    .align(Alignment.BottomEnd)
                                    .background(Color.Black, CircleShape)
                                    .padding(2.dp),
                            )
                        }
                    }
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
                    if (wide) {
                        IconButton(onClick = { controller.previous() }) {
                            Icon(LomaIcons.SkipPrevious, contentDescription = "Anterior")
                        }
                    }
                    if (state.isBuffering) {
                        CircularProgressIndicator(Modifier.size(28.dp), color = LomaSolidGreen, strokeWidth = 3.dp)
                        Spacer(Modifier.width(8.dp))
                    } else {
                        Box(
                            Modifier.size(44.dp).clip(CircleShape)
                                .background(LomaSolidGreen)
                                .clickable { controller.togglePlayPause() },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                if (state.isPlaying) LomaIcons.Pause else LomaIcons.PlayArrow,
                                contentDescription = if (state.isPlaying) "Pausar" else "Tocar",
                                tint = Color.White,
                                modifier = Modifier.size(26.dp),
                            )
                        }
                    }
                    IconButton(onClick = { controller.next() }) {
                        Icon(LomaIcons.SkipNext, contentDescription = "Próxima")
                    }
                    val volumeControl = controller as? PlayerVolumeControl
                    if (wide && volumeControl != null) {
                        val volume by volumeControl.volume.collectAsState()
                        val muted by volumeControl.muted.collectAsState()
                        IconButton(onClick = { volumeControl.toggleMute() }) {
                            Icon(
                                if (muted || volume == 0f) {
                                    LomaIcons.VolumeOff
                                } else {
                                    LomaIcons.VolumeUp
                                },
                                contentDescription = if (muted) "Ativar som" else "Silenciar",
                            )
                        }
                        Slider(
                            value = if (muted) 0f else volume,
                            onValueChange = { volumeControl.setVolume(it) },
                            modifier = Modifier.widthIn(max = 140.dp).width(140.dp),
                            colors = SliderDefaults.colors(
                                thumbColor = LomaSolidGreen,
                                activeTrackColor = LomaSolidGreen,
                                inactiveTrackColor = MaterialTheme.colorScheme
                                    .onSurfaceVariant.copy(alpha = 0.3f),
                            ),
                        )
                    }
                }
                LinearProgressIndicator(
                    progress = { state.progress },
                    modifier = Modifier.fillMaxWidth().height(3.dp),
                    color = LomaSolidGreen,
                    trackColor = MaterialTheme.colorScheme.surfaceVariant,
                )
            }
            }
        }
    }
}
