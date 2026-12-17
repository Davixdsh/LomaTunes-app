/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * Now Playing adapted from SimpMusic
 * (https://github.com/maxrave-dev/SimpMusic), commit
 * 04b39c5f1021d53e4486c074317e1cb0448a207b, files
 * composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/ui/screen/
 * player/NowPlayingScreen.kt and player/content/
 * NowPlayingContentSpotify.kt, NowPlayingContentAppleMusic.kt,
 * NowPlayingContentSoundCloud.kt, NowPlayingContentM3Expressive.kt
 * (plus applemusic/AppleMusicMeshBackdrop.kt, soundcloud/
 * SoundCloudWaveform.kt, expressive/WavySeekBar.kt and
 * ExpressiveTransportRow.kt), under the GNU General Public License v3.0
 * (see LICENSE/NOTICE.md).
 * Changes: the four layouts are reimplemented compactly over
 * PlayerUiState/UiPlaybackController instead of SimpMusic's view models;
 * artwork-pager/queue gestures simplified to a queue sheet; LomaTunes
 * audio<->video flip and LomaLyricsEngine lyrics added; no InnerTube,
 * cast, comments or domain types.
 */
package com.lomatunes.ui.screen

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lomatunes.models.MediaKind
import com.lomatunes.ui.component.Artwork
import com.lomatunes.ui.component.TrackArtwork
import com.lomatunes.ui.component.TrackRow
import com.lomatunes.ui.component.artworkBrush
import com.lomatunes.ui.component.formatMs
import com.lomatunes.ui.contract.LyricsRepository
import com.lomatunes.ui.contract.LyricsResult
import com.lomatunes.ui.contract.NowPlayingStyle
import com.lomatunes.ui.contract.UiPlaybackController
import com.lomatunes.ui.contract.PlayerUiState
import com.lomatunes.domain.RepeatMode
import com.lomatunes.ui.icon.Favorite
import com.lomatunes.ui.icon.FavoriteBorder
import com.lomatunes.ui.icon.KeyboardArrowDown
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.Lyrics
import com.lomatunes.ui.icon.MoreVert
import com.lomatunes.ui.icon.Movie
import com.lomatunes.ui.icon.MovieOff
import com.lomatunes.ui.icon.Pause
import com.lomatunes.ui.icon.PlayArrow
import com.lomatunes.ui.icon.QueueMusic
import com.lomatunes.ui.icon.Repeat
import com.lomatunes.ui.icon.RepeatOne
import com.lomatunes.ui.icon.Shuffle
import com.lomatunes.ui.icon.SkipNext
import com.lomatunes.ui.icon.SkipPrevious
import com.lomatunes.ui.theme.LocalAppColors
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin

private enum class NowPlayingPanel { NONE, LYRICS, QUEUE }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NowPlayingScreen(
    state: PlayerUiState,
    controller: UiPlaybackController,
    lyricsRepository: LyricsRepository,
    style: NowPlayingStyle,
    onStyleChange: (NowPlayingStyle) -> Unit,
    onCollapse: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val track = state.track ?: return
    var panel by remember { mutableStateOf(NowPlayingPanel.NONE) }
    var lyrics by remember(track.id) { mutableStateOf<LyricsResult?>(null) }
    var lyricsLoading by remember(track.id) { mutableStateOf(false) }

    LaunchedEffect(track.id) {
        lyricsLoading = true
        lyrics = runCatching { lyricsRepository.lyrics(track) }.getOrNull()
        lyricsLoading = false
    }

    val immersive = style == NowPlayingStyle.APPLE_MUSIC || style == NowPlayingStyle.SPOTIFY
    val contentColor = if (immersive) Color.White else MaterialTheme.colorScheme.onBackground

    Box(modifier.fillMaxSize()) {
        NowPlayingBackdrop(state, style)

        Column(Modifier.fillMaxSize()) {
            NowPlayingTopBar(
                state = state,
                style = style,
                contentColor = contentColor,
                onCollapse = onCollapse,
                onStyleChange = onStyleChange,
                onToggleMediaKind = {
                    controller.switchMediaKind(
                        if (state.mediaKind == MediaKind.AUDIO) MediaKind.VIDEO else MediaKind.AUDIO,
                    )
                },
            )

            AnimatedContent(
                targetState = style,
                transitionSpec = { fadeIn() togetherWith fadeOut() },
                label = "nowPlayingStyle",
                modifier = Modifier.weight(1f),
            ) { currentStyle ->
                when (currentStyle) {
                    NowPlayingStyle.SPOTIFY -> SpotifyLayout(state, controller, contentColor)
                    NowPlayingStyle.APPLE_MUSIC -> AppleMusicLayout(state, controller, lyrics, contentColor) {
                        panel = NowPlayingPanel.LYRICS
                    }
                    NowPlayingStyle.SOUNDCLOUD -> SoundCloudLayout(state, controller)
                    NowPlayingStyle.M3_EXPRESSIVE -> M3ExpressiveLayout(state, controller)
                }
            }

            // Bottom actions, shared by every style (SimpMusic keeps
            // lyrics/queue reachable from all four layouts).
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 12.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = { panel = NowPlayingPanel.LYRICS }) {
                    Icon(LomaIcons.Lyrics, contentDescription = "Letra", tint = contentColor)
                }
                Text(
                    style.label,
                    style = MaterialTheme.typography.labelMedium,
                    color = contentColor.copy(alpha = 0.7f),
                )
                IconButton(onClick = { panel = NowPlayingPanel.QUEUE }) {
                    Icon(LomaIcons.QueueMusic, contentDescription = "Fila", tint = contentColor)
                }
            }
        }
    }

    when (panel) {
        NowPlayingPanel.NONE -> Unit
        NowPlayingPanel.LYRICS -> ModalBottomSheet(
            onDismissRequest = { panel = NowPlayingPanel.NONE },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        ) {
            Column(Modifier.fillMaxSize()) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(track.title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(track.artistDisplay, style = MaterialTheme.typography.bodySmall, maxLines = 1)
                    }
                    IconButton(onClick = { panel = NowPlayingPanel.NONE }) {
                        Icon(LomaIcons.KeyboardArrowDown, contentDescription = "Fechar letra")
                    }
                }
                when {
                    lyricsLoading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                    lyrics != null -> LyricsView(
                        lyrics = lyrics!!,
                        positionMs = state.positionMs,
                        onSeekToLine = { controller.seekTo(it.startMs) },
                        modifier = Modifier.fillMaxSize(),
                    )
                    else -> Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                        Text("Letra não encontrada para esta faixa.", textAlign = TextAlign.Center)
                    }
                }
            }
        }
        NowPlayingPanel.QUEUE -> ModalBottomSheet(
            onDismissRequest = { panel = NowPlayingPanel.NONE },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        ) {
            Column(Modifier.fillMaxSize()) {
                Text(
                    "Fila",
                    style = MaterialTheme.typography.titleLarge,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                )
                LazyColumn(Modifier.fillMaxSize()) {
                    itemsIndexed(state.queue, key = { _, item -> item.id }) { index, item ->
                        TrackRow(
                            item,
                            isCurrent = index == state.queueIndex,
                            isPlaying = state.isPlaying,
                            onClick = { controller.play(item, state.queue) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun NowPlayingBackdrop(state: PlayerUiState, style: NowPlayingStyle) {
    val track = state.track ?: return
    when (style) {
        NowPlayingStyle.APPLE_MUSIC -> {
            // Blurred artwork mesh backdrop (AppleMusicMeshBackdrop).
            Artwork(
                track.artworkUrl, null,
                Modifier.fillMaxSize().blur(64.dp).alpha(0.9f),
                shape = RoundedCornerShape(0.dp),
                seedText = track.id,
            )
            Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.35f)))
        }
        NowPlayingStyle.SPOTIFY -> Box(
            Modifier.fillMaxSize().background(
                Brush.verticalGradient(
                    listOf(Color(0xFF2A2A2A), Color(0xFF121212), Color.Black),
                ),
            ),
        )
        NowPlayingStyle.SOUNDCLOUD, NowPlayingStyle.M3_EXPRESSIVE -> Box(
            Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background),
        )
    }
}

@Composable
private fun NowPlayingTopBar(
    state: PlayerUiState,
    style: NowPlayingStyle,
    contentColor: Color,
    onCollapse: () -> Unit,
    onStyleChange: (NowPlayingStyle) -> Unit,
    onToggleMediaKind: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = onCollapse) {
            Icon(LomaIcons.KeyboardArrowDown, contentDescription = "Minimizar", tint = contentColor)
        }
        Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                "TOCANDO DA FILA",
                style = MaterialTheme.typography.labelSmall,
                color = contentColor.copy(alpha = 0.7f),
            )
            Text(
                state.track?.album?.name ?: state.track?.artistDisplay ?: "",
                style = MaterialTheme.typography.titleSmall,
                color = contentColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        // Audio <-> music-video flip (LomaTunes), same queue and position.
        IconButton(onClick = onToggleMediaKind) {
            Icon(
                if (state.mediaKind == MediaKind.VIDEO) LomaIcons.Movie else LomaIcons.MovieOff,
                contentDescription = if (state.mediaKind == MediaKind.VIDEO) "Ouvir áudio" else "Ver videoclipe",
                tint = contentColor,
            )
        }
        Box {
            IconButton(onClick = { menuOpen = true }) {
                Icon(LomaIcons.MoreVert, contentDescription = "Opções do player", tint = contentColor)
            }
            DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                NowPlayingStyle.entries.forEach { entry ->
                    DropdownMenuItem(
                        text = { Text("Estilo: ${entry.label}") },
                        onClick = { onStyleChange(entry); menuOpen = false },
                        trailingIcon = if (entry == style) {
                            { Text("✓") }
                        } else null,
                    )
                }
            }
        }
    }
}

// ---------------------------------------------------------- shared bits

@Composable
private fun SeekBar(
    state: PlayerUiState,
    controller: UiPlaybackController,
    contentColor: Color,
    modifier: Modifier = Modifier,
) {
    var scrubbing by remember { mutableStateOf<Float?>(null) }
    val value = scrubbing ?: state.progress
    Column(modifier) {
        Slider(
            value = value,
            onValueChange = { scrubbing = it },
            onValueChangeFinished = {
                scrubbing?.let { controller.seekTo((it * state.durationMs).toLong()) }
                scrubbing = null
            },
            colors = SliderDefaults.colors(
                thumbColor = contentColor,
                activeTrackColor = contentColor,
                inactiveTrackColor = contentColor.copy(alpha = 0.3f),
            ),
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(
                formatMs(if (scrubbing != null) (value * state.durationMs).toLong() else state.positionMs),
                style = MaterialTheme.typography.bodySmall,
                color = contentColor.copy(alpha = 0.7f),
            )
            Text(
                "-${formatMs((state.durationMs - state.positionMs).coerceAtLeast(0))}",
                style = MaterialTheme.typography.bodySmall,
                color = contentColor.copy(alpha = 0.7f),
            )
        }
    }
}

@Composable
private fun TransportRow(
    state: PlayerUiState,
    controller: UiPlaybackController,
    contentColor: Color,
    playButtonColor: Color = contentColor,
    playIconColor: Color = Color.Black,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = { controller.setShuffle(!state.shuffle) }) {
            Icon(
                LomaIcons.Shuffle,
                contentDescription = "Aleatório",
                tint = if (state.shuffle) MaterialTheme.colorScheme.primary else contentColor.copy(alpha = 0.7f),
            )
        }
        IconButton(onClick = { controller.previous() }, modifier = Modifier.size(56.dp)) {
            Icon(LomaIcons.SkipPrevious, contentDescription = "Anterior", tint = contentColor, modifier = Modifier.size(40.dp))
        }
        Box(
            Modifier.size(72.dp).clip(CircleShape).background(playButtonColor)
                .clickable { controller.togglePlayPause() },
            contentAlignment = Alignment.Center,
        ) {
            if (state.isBuffering) {
                CircularProgressIndicator(color = playIconColor, modifier = Modifier.size(32.dp))
            } else {
                Icon(
                    if (state.isPlaying) LomaIcons.Pause else LomaIcons.PlayArrow,
                    contentDescription = if (state.isPlaying) "Pausar" else "Tocar",
                    tint = playIconColor,
                    modifier = Modifier.size(40.dp),
                )
            }
        }
        IconButton(onClick = { controller.next() }, modifier = Modifier.size(56.dp)) {
            Icon(LomaIcons.SkipNext, contentDescription = "Próxima", tint = contentColor, modifier = Modifier.size(40.dp))
        }
        IconButton(onClick = { controller.cycleRepeat() }) {
            Icon(
                if (state.repeat == RepeatMode.ONE) LomaIcons.RepeatOne else LomaIcons.Repeat,
                contentDescription = "Repetir",
                tint = if (state.repeat != RepeatMode.OFF) MaterialTheme.colorScheme.primary
                else contentColor.copy(alpha = 0.7f),
            )
        }
    }
}

@Composable
private fun TitleBlock(state: PlayerUiState, controller: UiPlaybackController, contentColor: Color) {
    val track = state.track ?: return
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(
                track.title,
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold,
                color = contentColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                track.artistDisplay,
                style = MaterialTheme.typography.bodyLarge,
                color = contentColor.copy(alpha = 0.7f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        val heartScale by animateFloatAsState(if (state.liked) 1.2f else 1f, label = "heart")
        IconButton(onClick = { controller.toggleLike() }) {
            Icon(
                if (state.liked) LomaIcons.Favorite else LomaIcons.FavoriteBorder,
                contentDescription = if (state.liked) "Remover dos favoritos" else "Favoritar",
                tint = if (state.liked) LocalAppColors.current.favorite else contentColor,
                modifier = Modifier.scale(heartScale),
            )
        }
    }
}

// ------------------------------------------------------------- Spotify

@Composable
private fun SpotifyLayout(state: PlayerUiState, controller: UiPlaybackController, contentColor: Color) {
    val track = state.track ?: return
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 16.dp),
    ) {
        TrackArtwork(
            track,
            Modifier.fillMaxWidth().aspectRatio(1f),
            shape = RoundedCornerShape(8.dp),
        )
        Spacer(Modifier.height(28.dp))
        TitleBlock(state, controller, contentColor)
        Spacer(Modifier.height(16.dp))
        SeekBar(state, controller, contentColor)
        Spacer(Modifier.height(8.dp))
        TransportRow(state, controller, contentColor)
        state.errorMessage?.let {
            Spacer(Modifier.height(16.dp))
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

// ---------------------------------------------------------- Apple Music

@Composable
private fun AppleMusicLayout(
    state: PlayerUiState,
    controller: UiPlaybackController,
    lyrics: LyricsResult?,
    contentColor: Color,
    onOpenLyrics: () -> Unit,
) {
    val track = state.track ?: return
    // Artwork shrinks while paused, grows while playing (Apple Music).
    val artworkScale by animateFloatAsState(if (state.isPlaying) 1f else 0.86f, label = "artworkScale")
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(horizontal = 28.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        TrackArtwork(
            track,
            Modifier.fillMaxWidth(0.92f).aspectRatio(1f).scale(artworkScale),
            shape = RoundedCornerShape(12.dp),
        )
        Spacer(Modifier.height(28.dp))
        TitleBlock(state, controller, contentColor)
        Spacer(Modifier.height(12.dp))
        SeekBar(state, controller, contentColor)
        Spacer(Modifier.height(8.dp))
        TransportRow(state, controller, contentColor, playButtonColor = Color.Transparent, playIconColor = contentColor)
        Spacer(Modifier.height(20.dp))
        // Lyric strip preview; tap opens the full synced lyrics.
        val activeLine = lyrics?.let { result ->
            val index = activeLyricIndex(result.lines, state.positionMs)
            result.lines.getOrNull(index)?.text
                ?: result.lines.getOrNull(index + 1)?.text
        }
        Box(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp))
                .background(Color.White.copy(alpha = 0.14f))
                .clickable(onClick = onOpenLyrics)
                .padding(18.dp),
        ) {
            Column {
                Text(
                    "LETRA",
                    style = MaterialTheme.typography.labelSmall,
                    color = contentColor.copy(alpha = 0.65f),
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    activeLine ?: "Toque para ver a letra sincronizada",
                    fontSize = 20.sp,
                    lineHeight = 27.sp,
                    fontWeight = FontWeight.Bold,
                    color = contentColor,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

// ---------------------------------------------------------- SoundCloud

@Composable
private fun SoundCloudLayout(state: PlayerUiState, controller: UiPlaybackController) {
    val track = state.track ?: return
    val contentColor = MaterialTheme.colorScheme.onBackground
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 16.dp),
    ) {
        Box(Modifier.fillMaxWidth().aspectRatio(1.35f).clip(RoundedCornerShape(8.dp))) {
            Artwork(track.artworkUrl, track.title, Modifier.fillMaxSize(), RoundedCornerShape(8.dp), track.id)
            Column(
                Modifier.align(Alignment.TopStart).padding(14.dp)
                    .clip(RoundedCornerShape(4.dp)).background(Color.Black.copy(alpha = 0.72f))
                    .padding(horizontal = 10.dp, vertical = 6.dp),
            ) {
                Text(track.artistDisplay, color = Color(0xFFCCCCCC), style = MaterialTheme.typography.bodySmall, maxLines = 1)
                Text(track.title, color = Color.White, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Spacer(Modifier.height(24.dp))
        WaveformSeekBar(state, controller, Modifier.fillMaxWidth().height(96.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(formatMs(state.positionMs), style = MaterialTheme.typography.bodySmall)
            Text(formatMs(state.durationMs), style = MaterialTheme.typography.bodySmall)
        }
        Spacer(Modifier.height(16.dp))
        TransportRow(
            state, controller, contentColor,
            playButtonColor = MaterialTheme.colorScheme.primary,
            playIconColor = MaterialTheme.colorScheme.onPrimary,
        )
        Spacer(Modifier.height(16.dp))
        TitleBlock(state, controller, contentColor)
    }
}

/** Deterministic waveform bars; played part in primary, tap/drag to seek. */
@Composable
private fun WaveformSeekBar(
    state: PlayerUiState,
    controller: UiPlaybackController,
    modifier: Modifier = Modifier,
) {
    val played = MaterialTheme.colorScheme.primary
    val unplayed = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f)
    val bars = remember(state.track?.id) {
        val seed = abs(state.track?.id?.hashCode() ?: 7)
        List(72) { index ->
            val wave = abs(sin((index + seed % 13) * 0.55)) * 0.65 +
                abs(sin(index * 1.7 + seed % 7)) * 0.35
            (0.18 + wave * 0.82).toFloat().coerceIn(0.12f, 1f)
        }
    }
    Canvas(
        modifier.pointerInput(state.durationMs) {
            detectTapGestures { offset ->
                if (state.durationMs > 0) {
                    controller.seekTo((offset.x / size.width * state.durationMs).toLong())
                }
            }
        },
    ) {
        val barWidth = size.width / bars.size
        bars.forEachIndexed { index, fraction ->
            val x = index * barWidth + barWidth / 2
            val barHeight = size.height * fraction
            val color = if (index.toFloat() / bars.size <= state.progress) played else unplayed
            drawLine(
                color = color,
                start = Offset(x, (size.height - barHeight) / 2),
                end = Offset(x, (size.height + barHeight) / 2),
                strokeWidth = barWidth * 0.55f,
                cap = StrokeCap.Round,
            )
        }
    }
}

// ------------------------------------------------------- M3 Expressive

@Composable
private fun M3ExpressiveLayout(state: PlayerUiState, controller: UiPlaybackController) {
    val track = state.track ?: return
    val contentColor = MaterialTheme.colorScheme.onBackground
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier.fillMaxWidth(0.88f).aspectRatio(1f)
                .clip(RoundedCornerShape(48.dp))
                .background(artworkBrush(track.id)),
            contentAlignment = Alignment.Center,
        ) {
            TrackArtwork(track, Modifier.fillMaxSize(), shape = RoundedCornerShape(48.dp))
        }
        Spacer(Modifier.height(24.dp))
        TitleBlock(state, controller, contentColor)
        Spacer(Modifier.height(20.dp))
        WavySeekBar(state, controller, Modifier.fillMaxWidth().height(44.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(formatMs(state.positionMs), style = MaterialTheme.typography.bodySmall)
            Text(formatMs(state.durationMs), style = MaterialTheme.typography.bodySmall)
        }
        Spacer(Modifier.height(16.dp))
        // Expressive transport: oversized play in a squircle container.
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceEvenly,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = { controller.setShuffle(!state.shuffle) }) {
                Icon(
                    LomaIcons.Shuffle, contentDescription = "Aleatório",
                    tint = if (state.shuffle) MaterialTheme.colorScheme.primary else contentColor,
                )
            }
            IconButton(onClick = { controller.previous() }, modifier = Modifier.size(60.dp)) {
                Icon(LomaIcons.SkipPrevious, contentDescription = "Anterior", modifier = Modifier.size(38.dp))
            }
            Box(
                Modifier.width(104.dp).height(76.dp)
                    .clip(RoundedCornerShape(28.dp))
                    .background(MaterialTheme.colorScheme.primaryContainer)
                    .clickable { controller.togglePlayPause() },
                contentAlignment = Alignment.Center,
            ) {
                if (state.isBuffering) {
                    CircularProgressIndicator(color = MaterialTheme.colorScheme.onPrimaryContainer)
                } else {
                    Icon(
                        if (state.isPlaying) LomaIcons.Pause else LomaIcons.PlayArrow,
                        contentDescription = if (state.isPlaying) "Pausar" else "Tocar",
                        tint = MaterialTheme.colorScheme.onPrimaryContainer,
                        modifier = Modifier.size(42.dp),
                    )
                }
            }
            IconButton(onClick = { controller.next() }, modifier = Modifier.size(60.dp)) {
                Icon(LomaIcons.SkipNext, contentDescription = "Próxima", modifier = Modifier.size(38.dp))
            }
            IconButton(onClick = { controller.cycleRepeat() }) {
                Icon(
                    if (state.repeat == RepeatMode.ONE) LomaIcons.RepeatOne else LomaIcons.Repeat,
                    contentDescription = "Repetir",
                    tint = if (state.repeat != RepeatMode.OFF) MaterialTheme.colorScheme.primary else contentColor,
                )
            }
        }
        Spacer(Modifier.height(24.dp))
        Button(onClick = { controller.seekTo(0) }) { Text("Recomeçar faixa") }
    }
}

/** Wavy progress line (M3 Expressive), flat remainder, tap to seek. */
@Composable
private fun WavySeekBar(
    state: PlayerUiState,
    controller: UiPlaybackController,
    modifier: Modifier = Modifier,
) {
    val active = MaterialTheme.colorScheme.primary
    val inactive = MaterialTheme.colorScheme.surfaceVariant
    Canvas(
        modifier.pointerInput(state.durationMs) {
            detectTapGestures { offset ->
                if (state.durationMs > 0) {
                    controller.seekTo((offset.x / size.width * state.durationMs).toLong())
                }
            }
        },
    ) {
        val midY = size.height / 2
        val progressX = size.width * state.progress
        // Inactive remainder.
        drawLine(inactive, Offset(progressX, midY), Offset(size.width, midY), strokeWidth = 6f, cap = StrokeCap.Round)
        // Active sine wave.
        val path = Path()
        var x = 0f
        while (x <= progressX) {
            val y = midY + sin(x / 14f * PI.toFloat()) * 7f
            if (x == 0f) path.moveTo(x, y) else path.lineTo(x, y)
            x += 4f
        }
        drawPath(path, active, style = Stroke(width = 6f, cap = StrokeCap.Round))
        drawCircle(active, radius = 9f, center = Offset(progressX, midY))
    }
}
