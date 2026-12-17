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
 * Changes: navigation is a small local state machine over the three
 * LomaTunes tabs (Home/Search/Library) + playlist detail + Now Playing
 * overlay, instead of SimpMusic's full graph; desktop gets the sidebar
 * shell, narrow windows the bottom navigation, both with the capsule
 * mini player; all data comes from LomaTunes contracts.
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.ui.contract.DemoHomeRepository
import com.lomatunes.ui.contract.DemoLibraryRepository
import com.lomatunes.ui.contract.DemoLyricsRepository
import com.lomatunes.ui.contract.HomeRepository
import com.lomatunes.ui.contract.InMemoryUiPlaybackController
import com.lomatunes.ui.contract.LibraryRepository
import com.lomatunes.ui.contract.LomaPlaylist
import com.lomatunes.ui.contract.LyricsRepository
import com.lomatunes.ui.contract.NowPlayingStyle
import com.lomatunes.ui.contract.UiPlaybackController
import com.lomatunes.ui.icon.Home
import com.lomatunes.ui.icon.LibraryMusic
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.Search
import com.lomatunes.ui.icon.Settings
import com.lomatunes.ui.screen.HomeScreen
import com.lomatunes.ui.screen.LegalNoticesScreen
import com.lomatunes.ui.screen.LibraryScreen
import com.lomatunes.ui.screen.MiniPlayer
import com.lomatunes.ui.screen.NowPlayingScreen
import com.lomatunes.ui.screen.PlaylistScreen
import com.lomatunes.ui.screen.SearchScreen
import com.lomatunes.ui.theme.LomaTheme
import com.lomatunes.ui.theme.ThemeMode
import com.lomatunes.ui.theme.desktopPanelDark
import com.lomatunes.ui.theme.desktopWindowDark
import kotlinx.coroutines.delay

enum class LomaTab(val label: String, val icon: ImageVector) {
    HOME("Início", LomaIcons.Home),
    SEARCH("Buscar", LomaIcons.Search),
    LIBRARY("Biblioteca", LomaIcons.LibraryMusic),
    ABOUT("Sobre", LomaIcons.Settings),
}

/**
 * Root composable. Platform entry points pass the real implementations;
 * defaults are the demo stubs so every target renders standalone.
 *
 * @param backend Python catalog/extraction contract (search); null keeps
 *   search on demo data until the platform transport is wired.
 */
@Composable
fun App(
    backend: YtDlpBackend? = null,
    playbackController: UiPlaybackController = remember { InMemoryUiPlaybackController() },
    homeRepository: HomeRepository = remember { DemoHomeRepository() },
    libraryRepository: LibraryRepository = remember { DemoLibraryRepository() },
    lyricsRepository: LyricsRepository = remember { DemoLyricsRepository() },
    themeMode: ThemeMode = ThemeMode.DARK,
) {
    LomaTheme(themeMode = themeMode) {
        val playerState by playbackController.state.collectAsState()
        var tab by remember { mutableStateOf(LomaTab.HOME) }
        var openPlaylist by remember { mutableStateOf<LomaPlaylist?>(null) }
        var nowPlayingOpen by remember { mutableStateOf(false) }
        var nowPlayingStyle by remember { mutableStateOf(NowPlayingStyle.SPOTIFY) }

        // Demo clock only: a real controller reports native position.
        val demoController = playbackController as? InMemoryUiPlaybackController
        LaunchedEffect(demoController, playerState.isPlaying, playerState.track?.id) {
            if (demoController == null) return@LaunchedEffect
            while (playerState.isPlaying) {
                delay(500)
                demoController.advanceBy(500)
            }
        }

        BoxWithConstraints(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
            val wide = maxWidth >= 900.dp

            if (wide) {
                // Desktop shell: black window, raised panels, sidebar nav.
                Row(Modifier.fillMaxSize().background(desktopWindowDark).padding(8.dp)) {
                    DesktopSidebar(
                        selected = tab,
                        onSelect = { tab = it; openPlaylist = null },
                        modifier = Modifier.width(248.dp).fillMaxHeight(),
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
                                onPlay = playbackController::play,
                                onOpenPlaylist = { openPlaylist = it },
                                onBack = { openPlaylist = null },
                            )
                        }
                        MiniPlayer(
                            state = playerState,
                            controller = playbackController,
                            onExpand = { nowPlayingOpen = true },
                        )
                    }
                }
            } else {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.weight(1f)) {
                        TabContent(
                            tab, openPlaylist, backend, homeRepository, libraryRepository,
                            playerState,
                            onPlay = playbackController::play,
                            onOpenPlaylist = { openPlaylist = it },
                            onBack = { openPlaylist = null },
                        )
                    }
                    MiniPlayer(
                        state = playerState,
                        controller = playbackController,
                        onExpand = { nowPlayingOpen = true },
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
            tab == LomaTab.ABOUT -> LegalNoticesScreen()
            else -> LibraryScreen(libraryRepository, playerState, onPlay, onOpenPlaylist)
        }
    }
}

@Composable
private fun DesktopSidebar(
    selected: LomaTab,
    onSelect: (LomaTab) -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(modifier, color = desktopPanelDark, shape = RoundedCornerShape(12.dp)) {
        Column(Modifier.padding(16.dp)) {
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
            Spacer(Modifier.height(24.dp))
            LomaTab.entries.forEach { entry ->
                val isSelected = entry == selected
                Row(
                    Modifier.fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(
                            if (isSelected) MaterialTheme.colorScheme.surfaceContainerHigh
                            else MaterialTheme.colorScheme.surfaceContainerHigh.copy(alpha = 0f),
                        )
                        .clickable { onSelect(entry) }
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        entry.icon,
                        contentDescription = entry.label,
                        tint = if (isSelected) MaterialTheme.colorScheme.primary
                        else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(24.dp),
                    )
                    Spacer(Modifier.width(14.dp))
                    Text(
                        entry.label,
                        style = MaterialTheme.typography.titleSmall,
                        color = if (isSelected) MaterialTheme.colorScheme.onBackground
                        else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Spacer(Modifier.height(4.dp))
            }
            Spacer(Modifier.weight(1f))
            Text(
                "UI adaptada do SimpMusic (GPL-3.0)",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}
