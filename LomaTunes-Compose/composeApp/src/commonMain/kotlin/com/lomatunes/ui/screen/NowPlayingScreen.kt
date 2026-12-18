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
 * cast, comments or domain types. Desktop-first: wide windows get a
 * two-pane layout (media left, controls/lyrics/queue right), narrow
 * windows stack; controls and karaoke are solid #1DB954, no gradients
 * and no light-green tints. The videoclip itself is a native surface
 * ([LomaVideoSurface]), never a Compose-drawn fake.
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
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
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
import com.lomatunes.domain.RepeatMode
import com.lomatunes.models.MediaKind
import com.lomatunes.ui.component.Artwork
import com.lomatunes.ui.component.LocalLibraryActions
import com.lomatunes.ui.component.TrackActionsMenu
import com.lomatunes.ui.component.rememberArtworkDominantColor
import com.lomatunes.ui.component.TrackArtwork
import com.lomatunes.ui.component.TrackRow
import com.lomatunes.ui.component.formatMs
import com.lomatunes.ui.contract.LyricsRepository
import com.lomatunes.ui.contract.LyricsResult
import com.lomatunes.ui.contract.NowPlayingStyle
import com.lomatunes.ui.contract.PlayerUiState
import com.lomatunes.ui.contract.PlayerVolumeControl
import com.lomatunes.ui.contract.UiPlaybackController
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
import com.lomatunes.ui.icon.VolumeOff
import com.lomatunes.ui.icon.VolumeUp
import com.lomatunes.ui.theme.LocalAppColors
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import kotlinx.coroutines.launch

private enum class NowPlayingPanel { NONE, LYRICS, QUEUE }

/**
 * Platform videoclip surface: real pixels from the single native
 * player (Windows: child HWND + Windows.UI.Composition target bound
 * to PlayerEngine's MediaPlayer; see jvmMain player/VideoSurface.kt).
 * Heavyweight airspace: no Compose content may overlap its rectangle,
 * and [visible] must go false before a sheet opens above it.
 */
@Composable
expect fun LomaVideoSurface(visible: Boolean, modifier: Modifier = Modifier)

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
    var actionStatus by remember(track.id) { mutableStateOf<String?>(null) }
    var actionOverlayOpen by remember { mutableStateOf(false) }
    var queueMenuTrack by remember {
        mutableStateOf<com.lomatunes.models.LomaTrack?>(null)
    }
    var lyrics by remember(track.id) { mutableStateOf<LyricsResult?>(null) }
    var lyricsLoading by remember(track.id) { mutableStateOf(false) }

    LaunchedEffect(track.id) {
        lyricsLoading = true
        lyrics = runCatching { lyricsRepository.lyrics(track) }.getOrNull()
        lyricsLoading = false
    }

    val immersive = style == NowPlayingStyle.APPLE_MUSIC || style == NowPlayingStyle.SPOTIFY
    val contentColor = if (immersive) Color.White else MaterialTheme.colorScheme.onBackground

    BoxWithConstraints(modifier.fillMaxSize()) {
        // Desktop-first: wide windows are two-pane, narrow windows
        // stack media over controls (never a stretched phone layout).
        val desktopWide = maxWidth >= 980.dp
        val narrow = maxWidth < 700.dp
        val compactHeight = maxHeight < 620.dp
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
                onActionStatus = { actionStatus = it },
                onActionOverlayChange = { actionOverlayOpen = it },
            )

            actionStatus?.let { message ->
                Text(
                    message,
                    color = LomaSolidGreen,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.fillMaxWidth()
                        .padding(horizontal = 24.dp, vertical = 4.dp),
                )
            }

            state.errorMessage?.let { message ->
                Text(
                    message,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.fillMaxWidth()
                        .padding(horizontal = 24.dp, vertical = 4.dp),
                )
            }

            AnimatedContent(
                targetState = style,
                transitionSpec = { fadeIn() togetherWith fadeOut() },
                label = "nowPlayingStyle",
                modifier = Modifier.weight(1f),
            ) { currentStyle ->
                val panelOpen = panel != NowPlayingPanel.NONE || actionOverlayOpen
                if (desktopWide) {
                    DesktopLayout(
                        state, controller, lyrics, contentColor, panelOpen,
                    ) { panel = NowPlayingPanel.LYRICS }
                } else {
                    // Stacked layouts keep a readable measure instead of
                    // stretching artwork/controls across the window.
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
                        Box(Modifier.widthIn(max = 720.dp).fillMaxSize()) {
                            when (currentStyle) {
                                NowPlayingStyle.SPOTIFY -> SpotifyLayout(
                                    state, controller, contentColor, panelOpen, narrow, compactHeight,
                                )
                                NowPlayingStyle.APPLE_MUSIC -> AppleMusicLayout(
                                    state, controller, lyrics, contentColor, panelOpen, narrow, compactHeight,
                                ) { panel = NowPlayingPanel.LYRICS }
                                NowPlayingStyle.SOUNDCLOUD -> SoundCloudLayout(
                                    state, controller, panelOpen, narrow, compactHeight,
                                )
                                NowPlayingStyle.M3_EXPRESSIVE -> M3ExpressiveLayout(
                                    state, controller, panelOpen, narrow, compactHeight,
                                )
                            }
                        }
                    }
                }
            }

            VolumeRow(controller, contentColor)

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
                        isPlaying = state.isPlaying,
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
                        Box {
                            TrackRow(
                                item,
                                isCurrent = index == state.queueIndex,
                                isPlaying = state.isPlaying,
                                onClick = { controller.play(item, state.queue) },
                                onMoreClick = { queueMenuTrack = item },
                            )
                            TrackActionsMenu(
                                track = item,
                                expanded = queueMenuTrack?.id == item.id,
                                onDismiss = { queueMenuTrack = null },
                                onStatus = { actionStatus = it },
                            )
                        }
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
            // Blurred cover backdrop (AppleMusicMeshBackdrop): the
            // artwork itself, heavily blurred and scaled past the
            // edges so the blur never fades to transparent corners,
            // under a dark veil for white content.
            Artwork(
                track.artworkUrl, null,
                Modifier.fillMaxSize().scale(1.25f).blur(64.dp).alpha(0.95f),
                shape = RoundedCornerShape(0.dp),
                seedText = track.id,
            )
            Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.35f)))
        }
        NowPlayingStyle.SPOTIFY -> {
            // Predominant cover colour, darkened, as one solid
            // backdrop (no gradient anywhere in the UI); #121212
            // until the colour is read or when there is no cover.
            val dominant = rememberArtworkDominantColor(track.artworkUrl)
            Box(
                Modifier.fillMaxSize()
                    .background(dominant ?: Color(0xFF121212)),
            )
        }
        // SoundCloud / M3 Expressive keep the theme background.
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
    onActionStatus: (String) -> Unit,
    onActionOverlayChange: (Boolean) -> Unit,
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
                tint = if (state.mediaKind == MediaKind.VIDEO) LomaSolidGreen else contentColor,
            )
        }
        Box {
            IconButton(onClick = { menuOpen = true }) {
                Icon(LomaIcons.MoreVert, contentDescription = "Opções do player", tint = contentColor)
            }
            // One menu: style choices on top, then the track actions
            // (adicionar à playlist, baixar offline, favoritar,
            // "Não recomendar") wired to the library services.
            // Deliberately NO floating-miniplayer button here: the
            // ⧉ button lives only outside the player.
            val track = state.track
            if (track != null) {
                TrackActionsMenu(
                    track = track,
                    expanded = menuOpen,
                    onDismiss = { menuOpen = false },
                    onStatus = onActionStatus,
                    onOverlayChange = onActionOverlayChange,
                    extraContent = {
                        NowPlayingStyle.entries.forEach { entry ->
                            DropdownMenuItem(
                                text = { Text("Estilo: ${entry.label}") },
                                onClick = { onStyleChange(entry); menuOpen = false },
                                trailingIcon = if (entry == style) {
                                    { Text("✓") }
                                } else null,
                            )
                        }
                    },
                )
            }
        }
    }
}

// ---------------------------------------------------------- shared bits

/**
 * Artwork for audio, real native videoclip surface for video. The
 * surface rectangle carries no Compose overlay (heavyweight airspace);
 * buffering shows as a solid-green bar under it, not on top of it.
 */
@Composable
private fun MediaPane(
    state: PlayerUiState,
    panelOpen: Boolean,
    modifier: Modifier = Modifier,
    shape: RoundedCornerShape = RoundedCornerShape(8.dp),
) {
    val track = state.track ?: return
    if (state.mediaKind == MediaKind.VIDEO) {
        Column(modifier) {
            LomaVideoSurface(
                visible = !panelOpen,
                modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f)
                    .background(Color.Black),
            )
            if (state.isBuffering) {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth().height(3.dp),
                    color = LomaSolidGreen,
                    trackColor = Color.Black,
                )
            }
        }
    } else {
        TrackArtwork(track, modifier.aspectRatio(1f), shape = shape)
    }
}

@Composable
private fun VolumeRow(controller: UiPlaybackController, contentColor: Color) {
    val volumeControl = controller as? PlayerVolumeControl ?: return
    val volume by volumeControl.volume.collectAsState()
    val muted by volumeControl.muted.collectAsState()
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 24.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = { volumeControl.toggleMute() }) {
            Icon(
                if (muted || volume == 0f) LomaIcons.VolumeOff else LomaIcons.VolumeUp,
                contentDescription = if (muted) "Ativar som" else "Silenciar",
                tint = contentColor,
            )
        }
        Slider(
            value = if (muted) 0f else volume,
            onValueChange = { volumeControl.setVolume(it) },
            modifier = Modifier.widthIn(max = 320.dp).weight(1f, fill = false),
            colors = SliderDefaults.colors(
                thumbColor = LomaSolidGreen,
                activeTrackColor = LomaSolidGreen,
                inactiveTrackColor = contentColor.copy(alpha = 0.3f),
            ),
        )
        Text(
            "${((if (muted) 0f else volume) * 100).toInt()}%",
            style = MaterialTheme.typography.bodySmall,
            color = contentColor.copy(alpha = 0.7f),
            modifier = Modifier.width(44.dp),
            textAlign = TextAlign.End,
        )
    }
}

@Composable
private fun SeekBar(
    state: PlayerUiState,
    controller: UiPlaybackController,
    contentColor: Color,
    modifier: Modifier = Modifier,
) {
    var scrubbing by remember { mutableStateOf<Float?>(null) }
    val value = scrubbing ?: state.progress
    Column(modifier.fillMaxWidth()) {
        Slider(
            value = value,
            onValueChange = { scrubbing = it },
            onValueChangeFinished = {
                scrubbing?.let { controller.seekTo((it * state.durationMs).toLong()) }
                scrubbing = null
            },
            colors = SliderDefaults.colors(
                thumbColor = LomaSolidGreen,
                activeTrackColor = LomaSolidGreen,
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
    playButtonColor: Color = LomaSolidGreen,
    playIconColor: Color = Color.White,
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
                tint = if (state.shuffle) LomaSolidGreen else contentColor.copy(alpha = 0.7f),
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
                tint = if (state.repeat != RepeatMode.OFF) LomaSolidGreen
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
        val actions = LocalLibraryActions.current
        val favorites by (actions?.favorites
            ?: remember {
                kotlinx.coroutines.flow.MutableStateFlow(emptyList<com.lomatunes.models.LomaTrack>())
            }).collectAsState()
        val scope = androidx.compose.runtime.rememberCoroutineScope()
        val liked = if (actions?.toggleFavorite != null) {
            favorites.any { it.id == track.id }
        } else {
            state.liked
        }
        val heartScale by animateFloatAsState(if (liked) 1.2f else 1f, label = "heart")
        IconButton(onClick = {
            val toggleFavorite = actions?.toggleFavorite
            if (toggleFavorite != null) {
                scope.launch { runCatching { toggleFavorite(track) } }
            } else {
                controller.toggleLike()
            }
        }) {
            Icon(
                if (liked) LomaIcons.Favorite else LomaIcons.FavoriteBorder,
                contentDescription = if (liked) "Remover dos favoritos" else "Favoritar",
                tint = if (liked) LocalAppColors.current.favorite else contentColor,
                modifier = Modifier.scale(heartScale),
            )
        }
    }
}


// ---------------------------------------------------------- Desktop

/**
 * Wide-window desktop layout (SimpMusic desktop, not a stretched phone
 * screen): media pane left, title/seek/transport plus lyric preview
 * and up-next queue right. Style choice still drives the backdrop and
 * the stacked narrow layout.
 */
@Composable
private fun DesktopLayout(
    state: PlayerUiState,
    controller: UiPlaybackController,
    lyrics: LyricsResult?,
    contentColor: Color,
    panelOpen: Boolean,
    onOpenLyrics: () -> Unit,
) {
    if (state.track == null) return
    Row(
        Modifier.fillMaxSize().padding(horizontal = 32.dp, vertical = 20.dp),
        horizontalArrangement = Arrangement.spacedBy(36.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.weight(1.15f),
            contentAlignment = Alignment.Center,
        ) {
            MediaPane(
                state, panelOpen,
                if (state.mediaKind == MediaKind.VIDEO) {
                    Modifier.fillMaxWidth()
                } else {
                    Modifier.widthIn(max = 520.dp).fillMaxWidth(0.92f)
                },
                shape = RoundedCornerShape(12.dp),
            )
        }
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()),
        ) {
            TitleBlock(state, controller, contentColor)
            Spacer(Modifier.height(20.dp))
            SeekBar(state, controller, contentColor)
            Spacer(Modifier.height(12.dp))
            TransportRow(state, controller, contentColor)
            Spacer(Modifier.height(24.dp))
            val activeLine = lyrics?.let { result ->
                val index = activeLyricIndex(result.lines, state.positionMs)
                result.lines.getOrNull(index)?.text
                    ?: result.lines.getOrNull(index + 1)?.text
            }
            Box(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp))
                    .background(Color.White.copy(alpha = 0.08f))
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
            val upcoming = state.queue
                .drop(state.queueIndex + 1)
                .take(3)
            if (upcoming.isNotEmpty()) {
                Spacer(Modifier.height(24.dp))
                Text(
                    "A seguir",
                    style = MaterialTheme.typography.titleMedium,
                    color = contentColor,
                )
                Spacer(Modifier.height(8.dp))
                upcoming.forEach { item ->
                    TrackRow(
                        item,
                        isCurrent = false,
                        isPlaying = false,
                        onClick = { controller.play(item, state.queue) },
                    )
                }
            }
        }
    }
}

// ------------------------------------------------------------- Spotify

/** Artwork measure when stacked: capped on short/narrow windows. */
private fun stackedMediaFraction(narrow: Boolean, compactHeight: Boolean): Float =
    when {
        compactHeight -> 0.58f
        narrow -> 0.82f
        else -> 0.94f
    }

@Composable
private fun SpotifyLayout(
    state: PlayerUiState,
    controller: UiPlaybackController,
    contentColor: Color,
    panelOpen: Boolean,
    narrow: Boolean,
    compactHeight: Boolean,
) {
    if (state.track == null) return
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        MediaPane(
            state, panelOpen,
            Modifier.fillMaxWidth(
                if (state.mediaKind == MediaKind.VIDEO) 1f
                else stackedMediaFraction(narrow, compactHeight),
            ),
        )
        Spacer(Modifier.height(if (compactHeight) 16.dp else 28.dp))
        TitleBlock(state, controller, contentColor)
        Spacer(Modifier.height(16.dp))
        SeekBar(state, controller, contentColor)
        Spacer(Modifier.height(8.dp))
        TransportRow(state, controller, contentColor)
    }
}

// ---------------------------------------------------------- Apple Music

@Composable
private fun AppleMusicLayout(
    state: PlayerUiState,
    controller: UiPlaybackController,
    lyrics: LyricsResult?,
    contentColor: Color,
    panelOpen: Boolean,
    narrow: Boolean,
    compactHeight: Boolean,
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
        MediaPane(
            state, panelOpen,
            Modifier.fillMaxWidth(
                if (state.mediaKind == MediaKind.VIDEO) 1f
                else stackedMediaFraction(narrow, compactHeight),
            ).scale(if (state.mediaKind == MediaKind.VIDEO) 1f else artworkScale),
            shape = RoundedCornerShape(12.dp),
        )
        Spacer(Modifier.height(28.dp))
        TitleBlock(state, controller, contentColor)
        Spacer(Modifier.height(12.dp))
        SeekBar(state, controller, contentColor)
        Spacer(Modifier.height(8.dp))
        TransportRow(state, controller, contentColor)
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
private fun SoundCloudLayout(
    state: PlayerUiState,
    controller: UiPlaybackController,
    panelOpen: Boolean,
    narrow: Boolean,
    compactHeight: Boolean,
) {
    val track = state.track ?: return
    val contentColor = MaterialTheme.colorScheme.onBackground
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (state.mediaKind == MediaKind.VIDEO) {
            // No title overlay: it would paint under the native surface.
            MediaPane(state, panelOpen, Modifier.fillMaxWidth())
        } else {
            Box(
                Modifier.fillMaxWidth(stackedMediaFraction(narrow, compactHeight))
                    .aspectRatio(1.35f).clip(RoundedCornerShape(8.dp)),
            ) {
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
        }
        Spacer(Modifier.height(24.dp))
        WaveformSeekBar(state, controller, Modifier.fillMaxWidth().height(96.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(formatMs(state.positionMs), style = MaterialTheme.typography.bodySmall)
            Text(formatMs(state.durationMs), style = MaterialTheme.typography.bodySmall)
        }
        Spacer(Modifier.height(16.dp))
        TransportRow(state, controller, contentColor)
        Spacer(Modifier.height(16.dp))
        TitleBlock(state, controller, contentColor)
    }
}

/** Deterministic waveform bars; played part solid #1DB954, tap/drag to seek. */
@Composable
private fun WaveformSeekBar(
    state: PlayerUiState,
    controller: UiPlaybackController,
    modifier: Modifier = Modifier,
) {
    val played = LomaSolidGreen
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
private fun M3ExpressiveLayout(
    state: PlayerUiState,
    controller: UiPlaybackController,
    panelOpen: Boolean,
    narrow: Boolean,
    compactHeight: Boolean,
) {
    val track = state.track ?: return
    val contentColor = MaterialTheme.colorScheme.onBackground
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Solid backdrop only (no gradient brush); the native video
        // surface is rectangular, artwork keeps the squircle shape.
        MediaPane(
            state, panelOpen,
            Modifier.fillMaxWidth(
                if (state.mediaKind == MediaKind.VIDEO) 1f
                else stackedMediaFraction(narrow, compactHeight),
            ),
            shape = RoundedCornerShape(48.dp),
        )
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
                    tint = if (state.shuffle) LomaSolidGreen else contentColor,
                )
            }
            IconButton(onClick = { controller.previous() }, modifier = Modifier.size(60.dp)) {
                Icon(LomaIcons.SkipPrevious, contentDescription = "Anterior", modifier = Modifier.size(38.dp))
            }
            Box(
                Modifier.width(104.dp).height(76.dp)
                    .clip(RoundedCornerShape(28.dp))
                    .background(LomaSolidGreen)
                    .clickable { controller.togglePlayPause() },
                contentAlignment = Alignment.Center,
            ) {
                if (state.isBuffering) {
                    CircularProgressIndicator(color = Color.White)
                } else {
                    Icon(
                        if (state.isPlaying) LomaIcons.Pause else LomaIcons.PlayArrow,
                        contentDescription = if (state.isPlaying) "Pausar" else "Tocar",
                        tint = Color.White,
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
                    tint = if (state.repeat != RepeatMode.OFF) LomaSolidGreen else contentColor,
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
    val active = LomaSolidGreen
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
