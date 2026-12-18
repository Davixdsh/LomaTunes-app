/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * App shell adapted from SimpMusic (https://github.com/maxrave-dev/SimpMusic),
 * commit 04b39c5f1021d53e4486c074317e1cb0448a207b, files
 * composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/App.kt,
 * ui/component/AppBottomNavigationBar.kt, ui/component/DesktopSidebar.kt
 * and ui/navigation/graph/AppNavigationGraph.kt, under the GNU General
 * Public License v3.0 (see LICENSE/NOTICE.md).
 * Changes: navigation is a small local state machine over the
 * LomaTunes tabs + playlist detail + Now Playing overlay, instead of
 * SimpMusic's full graph. Origin verified against SimpMusic: its
 * desktopApp/jvmMain is only the window host; the desktop shell
 * (DesktopSidebar) lives in commonMain and is chosen by platform, not
 * by window width. So here the JVM host passes desktopShell=true and
 * the sidebar shell is always used on desktop — narrowing the window
 * collapses it to an icon rail, never to the mobile bottom
 * navigation, which remains only for non-desktop narrow layouts.
 * All data comes from LomaTunes contracts.
 */
package com.lomatunes

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.ui.component.Artwork
import com.lomatunes.ui.component.ReturnToPlayerBar
import com.lomatunes.ui.contract.EmptyHomeRepository
import com.lomatunes.ui.contract.EmptyLibraryRepository
import com.lomatunes.ui.contract.EmptyLyricsRepository
import com.lomatunes.ui.contract.HomeRepository
import com.lomatunes.ui.contract.LibraryRepository
import com.lomatunes.ui.contract.LomaPlaylist
import com.lomatunes.ui.contract.LyricsRepository
import com.lomatunes.ui.contract.NowPlayingStyle
import com.lomatunes.ui.contract.UiPlaybackController
import com.lomatunes.ui.contract.UnavailableUiPlaybackController
import com.lomatunes.ui.icon.Home
import com.lomatunes.ui.icon.LibraryMusic
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.Person
import com.lomatunes.ui.icon.Search
import com.lomatunes.ui.icon.Settings
import com.lomatunes.ui.screen.HomeScreen
import com.lomatunes.ui.screen.LegalNoticesScreen
import com.lomatunes.ui.screen.LibraryScreen
import com.lomatunes.ui.screen.NowPlayingScreen
import com.lomatunes.ui.screen.PlaylistScreen
import com.lomatunes.ui.screen.ProfileIntegrationPoints
import com.lomatunes.ui.screen.ProfileScreen
import com.lomatunes.ui.screen.SearchScreen
import com.lomatunes.ui.theme.LomaTheme
import com.lomatunes.ui.theme.ThemeMode
import com.lomatunes.ui.theme.desktopPanelDark
import com.lomatunes.ui.theme.desktopWindowDark

enum class LomaTab(val label: String, val icon: ImageVector) {
    HOME("Início", LomaIcons.Home),
    SEARCH("Buscar", LomaIcons.Search),
    LIBRARY("Biblioteca", LomaIcons.LibraryMusic),
    PROFILE("Perfil", LomaIcons.Person),
    ABOUT("Sobre", LomaIcons.Settings),
}

/**
 * Root composable. Platform entry points pass the real implementations;
 * defaults are empty/unavailable until a platform entry point wires real engines.
 *
 * @param backend Python catalog/extraction contract (search); null shows an explicit backend-unavailable error.
 */
@Composable
fun App(
    backend: YtDlpBackend? = null,
    playbackController: UiPlaybackController = remember { UnavailableUiPlaybackController() },
    homeRepository: HomeRepository = remember { EmptyHomeRepository() },
    libraryRepository: LibraryRepository = remember { EmptyLibraryRepository() },
    lyricsRepository: LyricsRepository = remember { EmptyLyricsRepository() },
    themeMode: ThemeMode = ThemeMode.DARK,
    /**
     * Opens the platform's floating always-on-top miniplayer window
     * (desktop). Null hides its ⧉ button on platforms without one.
     */
    onOpenFloatingMiniPlayer: (() -> Unit)? = null,
    /** Profile-tab service hooks; unwired points stay disabled. */
    profileIntegrationPoints: ProfileIntegrationPoints = ProfileIntegrationPoints(),
    /** Real Profile screen supplied by the platform host, if wired. */
    profileContent: (@Composable () -> Unit)? = null,
    /**
     * True only from the desktop (JVM/Windows) host, mirroring how
     * SimpMusic's desktopApp host selects the desktop shell in
     * commonMain. Desktop always gets the sidebar shell + desktop
     * player bar; the mobile bottom navigation is never the desktop
     * fallback, however narrow the window gets.
     */
    desktopShell: Boolean = false,
) {
    LomaTheme(themeMode = themeMode) {
        val playerState by playbackController.state.collectAsState()
        val sidebarPlaylists by libraryRepository.playlists.collectAsState()
        var tab by remember { mutableStateOf(LomaTab.HOME) }
        var openPlaylist by remember { mutableStateOf<LomaPlaylist?>(null) }
        var nowPlayingOpen by remember { mutableStateOf(false) }
        var nowPlayingStyle by remember { mutableStateOf(NowPlayingStyle.SPOTIFY) }
        // The root holds keyboard focus so Space/arrows work without
        // first clicking a control. onKeyEvent (not preview) means a
        // focused text field or button consumes its keys first, so
        // typing a search or activating a button never also toggles
        // playback.
        val rootFocus = remember { FocusRequester() }
        LaunchedEffect(Unit) { runCatching { rootFocus.requestFocus() } }

        BoxWithConstraints(
            Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)
                .focusRequester(rootFocus)
                .focusable()
                .onKeyEvent { event ->
                    if (event.type != KeyEventType.KeyDown) {
                        return@onKeyEvent false
                    }
                    // Desktop keyboard: Esc leaves the player (the
                    // window host takes Esc first to leave fullscreen),
                    // Ctrl+1..5 switch tabs, Ctrl+K/F jumps to search.
                    if (event.key == Key.Escape && nowPlayingOpen) {
                        nowPlayingOpen = false
                        return@onKeyEvent true
                    }
                    if (event.isCtrlPressed) {
                        val target = when (event.key) {
                            Key.One -> LomaTab.HOME
                            Key.Two -> LomaTab.SEARCH
                            Key.Three -> LomaTab.LIBRARY
                            Key.Four -> LomaTab.PROFILE
                            Key.Five -> LomaTab.ABOUT
                            Key.K, Key.F -> LomaTab.SEARCH
                            else -> null
                        }
                        if (target != null) {
                            tab = target
                            openPlaylist = null
                            nowPlayingOpen = false
                            return@onKeyEvent true
                        }
                    }
                    if (playerState.track == null) {
                        return@onKeyEvent false
                    }
                    when (event.key) {
                        Key.Spacebar -> {
                            playbackController.togglePlayPause()
                            true
                        }
                        Key.DirectionLeft -> {
                            if (event.isShiftPressed) playbackController.previous()
                            else playbackController.seekTo(
                                (playerState.positionMs - 10_000L).coerceAtLeast(0L),
                            )
                            true
                        }
                        Key.DirectionRight -> {
                            if (event.isShiftPressed) playbackController.next()
                            else playbackController.seekTo(
                                (playerState.positionMs + 10_000L)
                                    .coerceAtMost(playerState.durationMs.coerceAtLeast(0L)),
                            )
                            true
                        }
                        else -> false
                    }
                },
        ) {
            // Desktop (SimpMusic desktop shell): sidebar always,
            // collapsing to an icon rail when narrow. Only
            // non-desktop narrow layouts get the mobile bottom
            // navigation below.
            val useSidebarShell = desktopShell || maxWidth >= 900.dp
            val sidebarCollapsed = maxWidth < 1100.dp
            val boxMaxWidth = maxWidth

            if (useSidebarShell) {
                // Desktop shell: black window, raised panels, sidebar nav.
                Row(Modifier.fillMaxSize().background(desktopWindowDark).padding(8.dp)) {
                    DesktopSidebar(
                        selected = tab,
                        onSelect = { tab = it; openPlaylist = null },
                        collapsed = sidebarCollapsed,
                        playlists = sidebarPlaylists,
                        openPlaylistId = openPlaylist?.id,
                        onOpenPlaylist = { openPlaylist = it },
                        modifier = Modifier
                            .width(
                                when {
                                    !sidebarCollapsed -> 248.dp
                                    boxMaxWidth < 560.dp -> 64.dp
                                    else -> 80.dp
                                },
                            )
                            .fillMaxHeight(),
                    )
                    Spacer(Modifier.width(8.dp))
                    Column(Modifier.weight(1f).fillMaxHeight()) {
                        Surface(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            color = desktopPanelDark,
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            TabContent(
                                tab, openPlaylist, backend, homeRepository, libraryRepository,
                                playerState,
                                profileIntegrationPoints, profileContent,
                                onPlay = playbackController::play,
                                onOpenPlaylist = { openPlaylist = it },
                                onBack = { openPlaylist = null },
                            )
                        }
                        ReturnToPlayerBar(
                            state = playerState,
                            controller = playbackController,
                            onExpand = { nowPlayingOpen = true },
                            onOpenMiniPlayer = onOpenFloatingMiniPlayer,
                            desktop = desktopShell,
                        )
                    }
                }
            } else {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.weight(1f)) {
                        TabContent(
                            tab, openPlaylist, backend, homeRepository, libraryRepository,
                            playerState,
                            profileIntegrationPoints, profileContent,
                            onPlay = playbackController::play,
                            onOpenPlaylist = { openPlaylist = it },
                            onBack = { openPlaylist = null },
                        )
                    }
                    ReturnToPlayerBar(
                        state = playerState,
                        controller = playbackController,
                        onExpand = { nowPlayingOpen = true },
                        onOpenMiniPlayer = onOpenFloatingMiniPlayer,
                    )
                    NavigationBar {
                        LomaTab.entries.forEach { entry ->
                            NavigationBarItem(
                                selected = tab == entry && openPlaylist == null,
                                onClick = { tab = entry; openPlaylist = null },
                                icon = { Icon(entry.icon, contentDescription = entry.label) },
                                label = { Text(entry.label) },
                            )
                        }
                    }
                }
            }

            AnimatedVisibility(
                visible = nowPlayingOpen && playerState.track != null,
                enter = slideInVertically { it } + fadeIn(),
                exit = slideOutVertically { it } + fadeOut(),
            ) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    NowPlayingScreen(
                        state = playerState,
                        controller = playbackController,
                        lyricsRepository = lyricsRepository,
                        style = nowPlayingStyle,
                        onStyleChange = { nowPlayingStyle = it },
                        onCollapse = { nowPlayingOpen = false },
                    )
                }
            }
        }
    }
}

@Composable
private fun TabContent(
    tab: LomaTab,
    openPlaylist: LomaPlaylist?,
    backend: YtDlpBackend?,
    homeRepository: HomeRepository,
    libraryRepository: LibraryRepository,
    playerState: com.lomatunes.ui.contract.PlayerUiState,
    profileIntegrationPoints: ProfileIntegrationPoints,
    profileContent: (@Composable () -> Unit)?,
    onPlay: (com.lomatunes.models.LomaTrack, List<com.lomatunes.models.LomaTrack>) -> Unit,
    onOpenPlaylist: (LomaPlaylist) -> Unit,
    onBack: () -> Unit,
) {
    AnimatedContent(
        targetState = openPlaylist?.id ?: tab.name,
        transitionSpec = { fadeIn() togetherWith fadeOut() },
        label = "tabContent",
    ) {
        when {
            openPlaylist != null -> PlaylistScreen(openPlaylist, playerState, onPlay, onBack)
            tab == LomaTab.HOME -> HomeScreen(homeRepository, playerState, onPlay, onOpenPlaylist)
            tab == LomaTab.SEARCH -> SearchScreen(backend, playerState, onPlay)
            tab == LomaTab.PROFILE -> profileContent?.invoke() ?: ProfileScreen(profileIntegrationPoints)
            tab == LomaTab.ABOUT -> LegalNoticesScreen()
            else -> LibraryScreen(libraryRepository, playerState, onPlay, onOpenPlaylist)
        }
    }
}

/**
 * SimpMusic desktop sidebar (commonMain DesktopSidebar in the
 * original, selected by the desktop host): navigation on top, "Sua
 * biblioteca" with the user's playlists filling the rest, mouse hover
 * on every row. Collapsed it becomes a narrow icon rail — still the
 * desktop shell, never the mobile bottom navigation.
 */
@Composable
private fun DesktopSidebar(
    selected: LomaTab,
    onSelect: (LomaTab) -> Unit,
    modifier: Modifier = Modifier,
    collapsed: Boolean = false,
    playlists: List<LomaPlaylist> = emptyList(),
    openPlaylistId: String? = null,
    onOpenPlaylist: (LomaPlaylist) -> Unit = {},
) {
    Surface(modifier, color = desktopPanelDark, shape = RoundedCornerShape(12.dp)) {
        Column(
            Modifier.padding(if (collapsed) 8.dp else 16.dp),
            horizontalAlignment = if (collapsed) Alignment.CenterHorizontally
            else Alignment.Start,
        ) {
            if (!collapsed) {
                Text(
                    "LomaTunes",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.onBackground,
                )
                Text(
                    "Compose experimental",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.height(24.dp))
            LomaTab.entries.forEach { entry ->
                val isSelected = entry == selected && openPlaylistId == null
                val hoverSource = remember(entry) { MutableInteractionSource() }
                val hovered by hoverSource.collectIsHoveredAsState()
                Row(
                    Modifier.fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(
                            when {
                                isSelected -> MaterialTheme.colorScheme.surfaceContainerHigh
                                hovered -> MaterialTheme.colorScheme.surfaceContainer
                                else -> Color.Transparent
                            },
                        )
                        .hoverable(hoverSource)
                        .pointerHoverIcon(PointerIcon.Hand)
                        .clickable { onSelect(entry) }
                        .padding(horizontal = if (collapsed) 8.dp else 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = if (collapsed) {
                        Arrangement.Center
                    } else {
                        Arrangement.Start
                    },
                ) {
                    Icon(
                        entry.icon,
                        contentDescription = entry.label,
                        tint = if (isSelected) MaterialTheme.colorScheme.primary
                        else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(24.dp),
                    )
                    if (!collapsed) {
                        Spacer(Modifier.width(14.dp))
                        Text(
                            entry.label,
                            style = MaterialTheme.typography.titleSmall,
                            color = if (isSelected) MaterialTheme.colorScheme.onBackground
                            else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                Spacer(Modifier.height(4.dp))
            }

            if (!collapsed && playlists.isNotEmpty()) {
                Spacer(Modifier.height(20.dp))
                Text(
                    "Sua biblioteca",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.onBackground,
                    modifier = Modifier.padding(horizontal = 14.dp),
                )
                Spacer(Modifier.height(8.dp))
                LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
                    items(playlists, key = { it.id }) { playlist ->
                        val isOpen = playlist.id == openPlaylistId
                        val hoverSource = remember(playlist.id) { MutableInteractionSource() }
                        val hovered by hoverSource.collectIsHoveredAsState()
                        Row(
                            Modifier.fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(
                                    when {
                                        isOpen -> MaterialTheme.colorScheme.surfaceContainerHigh
                                        hovered -> MaterialTheme.colorScheme.surfaceContainer
                                        else -> Color.Transparent
                                    },
                                )
                                .hoverable(hoverSource)
                                .pointerHoverIcon(PointerIcon.Hand)
                                .clickable { onOpenPlaylist(playlist) }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Artwork(
                                playlist.artworkUrl
                                    ?: playlist.tracks.firstOrNull()?.artworkUrl,
                                playlist.name,
                                Modifier.size(40.dp),
                                shape = RoundedCornerShape(6.dp),
                                seedText = playlist.id + playlist.name,
                            )
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(
                                    playlist.name,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = if (isOpen) {
                                        MaterialTheme.colorScheme.primary
                                    } else {
                                        MaterialTheme.colorScheme.onBackground
                                    },
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    "${playlist.trackCount} músicas",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }
            } else {
                Spacer(Modifier.weight(1f))
            }
            if (!collapsed) {
                Spacer(Modifier.height(12.dp))
                Text(
                    "UI adaptada do SimpMusic (GPL-3.0)",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
