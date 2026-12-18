/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * Home/Search/Library screens adapted from SimpMusic
 * (https://github.com/maxrave-dev/SimpMusic), commit
 * 04b39c5f1021d53e4486c074317e1cb0448a207b, files
 * composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/ui/screen/
 * home/HomeScreen.kt, other/SearchScreen.kt and library/LibraryScreen.kt
 * (plus ui/component/AppBottomNavigationBar.kt, DesktopSidebar.kt,
 * SearchTextField.kt, GridLibraryPlaylist.kt), under the GNU General
 * Public License v3.0 (see LICENSE/NOTICE.md).
 * Changes: rewritten over LomaTunes contracts — search goes through
 * YtDlpBackend (ytmusicapi/yt-dlp), home/library through the local
 * repositories; no InnerTube, account, mood/genre or domain types.
 */
package com.lomatunes.ui.screen

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.SearchType
import com.lomatunes.ui.component.Artwork
import com.lomatunes.ui.component.ChipRow
import com.lomatunes.ui.component.LoadingRows
import com.lomatunes.ui.component.PlaylistCard
import com.lomatunes.ui.component.SectionHeader
import com.lomatunes.ui.component.TrackCard
import com.lomatunes.ui.component.TrackRow
import com.lomatunes.ui.contract.HomeRepository
import com.lomatunes.ui.contract.HomeSection
import com.lomatunes.ui.contract.LibraryRepository
import com.lomatunes.ui.contract.LomaPlaylist
import com.lomatunes.ui.contract.PlayerUiState
import com.lomatunes.ui.icon.Close
import com.lomatunes.ui.icon.Download
import com.lomatunes.ui.icon.Favorite
import com.lomatunes.ui.icon.GraphicEq
import com.lomatunes.ui.icon.History
import com.lomatunes.ui.icon.LibraryMusic
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.Person
import com.lomatunes.ui.icon.PlayArrow
import com.lomatunes.ui.icon.Search
import com.lomatunes.ui.icon.Settings
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// ---------------------------------------------------------------- Home

@Composable
fun HomeScreen(
    homeRepository: HomeRepository,
    playerState: PlayerUiState,
    onPlay: (LomaTrack, List<LomaTrack>) -> Unit,
    onOpenPlaylist: (LomaPlaylist) -> Unit,
    modifier: Modifier = Modifier,
) {
    var sections by remember { mutableStateOf<List<HomeSection>?>(null) }
    var chip by remember { mutableStateOf("Tudo") }
    LaunchedEffect(homeRepository) { sections = homeRepository.sections() }

    LazyColumn(modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
        item {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Boa noite", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
                    Text("LomaTunes", style = MaterialTheme.typography.bodyMedium)
                }
                IconButton(onClick = {}) { Icon(LomaIcons.Settings, contentDescription = "Configurações") }
            }
            ChipRow(listOf("Tudo", "Músicas", "Playlists", "Clipes"), chip, { chip = it })
            Spacer(Modifier.height(16.dp))
        }

        val loaded = sections
        if (loaded == null) {
            item { LoadingRows() }
            return@LazyColumn
        }

        // "Meu Mix" hero, from the first section with tracks.
        val mix = loaded.firstOrNull { it.tracks.isNotEmpty() }
        if (mix != null && chip != "Playlists") {
            item {
                Box(
                    Modifier.padding(horizontal = 16.dp).fillMaxWidth().height(168.dp)
                        .clip(RoundedCornerShape(16.dp))
                        // Solid old green #1DB954, no gradient.
                        .background(MaterialTheme.colorScheme.primary)
                        .clickable { mix.tracks.firstOrNull()?.let { onPlay(it, mix.tracks) } }
                        .padding(20.dp),
                ) {
                    Column(Modifier.align(Alignment.BottomStart)) {
                        Icon(LomaIcons.GraphicEq, null, tint = Color.Black, modifier = Modifier.size(32.dp))
                        Spacer(Modifier.height(8.dp))
                        Text(mix.title, style = MaterialTheme.typography.headlineSmall, color = Color.Black, fontWeight = FontWeight.Bold)
                        Text(
                            mix.subtitle ?: "${mix.tracks.size} músicas pelo seu perfil",
                            style = MaterialTheme.typography.bodyMedium,
                            color = Color.Black.copy(alpha = 0.8f),
                        )
                    }
                    Box(
                        Modifier.align(Alignment.BottomEnd).size(52.dp).clip(CircleShape)
                            .background(Color.Black),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(LomaIcons.PlayArrow, contentDescription = "Tocar ${mix.title}", tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(30.dp))
                    }
                }
                Spacer(Modifier.height(8.dp))
            }
        }

        loaded.forEach { section ->
            if (section.playlists.isNotEmpty() && chip != "Músicas" && chip != "Clipes") {
                item { SectionHeader(section.title, section.subtitle) }
                item {
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        items(section.playlists, key = { it.id }) { playlist ->
                            PlaylistCard(playlist) { onOpenPlaylist(playlist) }
                        }
                    }
                }
            }
            if (section.tracks.isNotEmpty() && chip != "Playlists") {
                item { SectionHeader(section.title, section.subtitle) }
                item {
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        items(section.tracks, key = { it.id }) { track ->
                            TrackCard(track) { onPlay(track, section.tracks) }
                        }
                    }
                }
            }
        }
    }
}

// -------------------------------------------------------------- Search

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SearchScreen(
    backend: YtDlpBackend?,
    playerState: PlayerUiState,
    onPlay: (LomaTrack, List<LomaTrack>) -> Unit,
    modifier: Modifier = Modifier,
) {
    var query by remember { mutableStateOf("") }
    var type by remember { mutableStateOf(SearchType.MUSIC) }
    var suggestions by remember { mutableStateOf<List<String>>(emptyList()) }
    var results by remember { mutableStateOf<List<LomaTrack>>(emptyList()) }
    var searching by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    fun runSearch(text: String, searchType: SearchType = type) {
        val q = text.trim()
        if (q.isEmpty()) return
        suggestions = emptyList()
        searching = true
        error = null
        scope.launch {
            try {
                val activeBackend = backend
                    ?: throw IllegalStateException("Backend local não ligado nesta plataforma.")
                results = activeBackend.search(q, maxResults = 25, type = searchType).tracks
            } catch (e: Exception) {
                error = e.message ?: "Não foi possível buscar agora."
                results = emptyList()
            } finally {
                searching = false
            }
        }
    }

    LaunchedEffect(query, backend) {
        if (backend == null || query.trim().length < 2) {
            suggestions = emptyList()
            return@LaunchedEffect
        }
        delay(350) // debounce, as the current app does for suggestions
        suggestions = runCatching { backend.searchSuggestions(query) }.getOrDefault(emptyList())
    }

    Column(modifier.fillMaxSize()) {
        Text(
            "Buscar",
            style = MaterialTheme.typography.headlineMedium,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 16.dp),
        )
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            placeholder = { Text(if (type == SearchType.MUSIC) "Músicas, artistas, álbuns" else "Videoclipes") },
            leadingIcon = { Icon(LomaIcons.Search, contentDescription = null) },
            trailingIcon = if (query.isNotEmpty()) {
                {
                    IconButton(onClick = { query = ""; results = emptyList() }) {
                        Icon(LomaIcons.Close, contentDescription = "Limpar")
                    }
                }
            } else null,
            singleLine = true,
            shape = RoundedCornerShape(28.dp),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { runSearch(query) }),
        )
        Spacer(Modifier.height(12.dp))
        // LomaTunes toggle: Músicas (YouTube Music) / Clipes (YouTube).
        // Full-width toggle so it stacks cleanly in narrow windows
        // instead of shrinking to its labels.
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            SegmentedButton(
                selected = type == SearchType.MUSIC,
                onClick = { type = SearchType.MUSIC; if (query.isNotBlank()) runSearch(query, SearchType.MUSIC) },
                shape = SegmentedButtonDefaults.itemShape(0, 2),
                modifier = Modifier.weight(1f),
            ) { Text("Músicas") }
            SegmentedButton(
                selected = type == SearchType.VIDEO,
                onClick = { type = SearchType.VIDEO; if (query.isNotBlank()) runSearch(query, SearchType.VIDEO) },
                shape = SegmentedButtonDefaults.itemShape(1, 2),
                modifier = Modifier.weight(1f),
            ) { Text("Clipes") }
        }
        Spacer(Modifier.height(8.dp))

        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
            if (suggestions.isNotEmpty() && results.isEmpty() && !searching) {
                items(suggestions) { suggestion ->
                    Row(
                        Modifier.fillMaxWidth()
                            .clickable { query = suggestion; runSearch(suggestion) }
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(LomaIcons.Search, null, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(14.dp))
                        Text(suggestion, style = MaterialTheme.typography.bodyLarge)
                    }
                }
            }
            when {
                searching -> item { LoadingRows() }
                error != null -> item {
                    Column(Modifier.padding(16.dp)) {
                        Text(error!!, style = MaterialTheme.typography.bodyMedium)
                        Spacer(Modifier.height(12.dp))
                        Button(onClick = { runSearch(query) }) { Text("Tentar de novo") }
                    }
                }
                results.isNotEmpty() -> items(results, key = { it.id }) { track ->
                    TrackRow(
                        track,
                        isCurrent = playerState.track?.id == track.id,
                        isPlaying = playerState.isPlaying,
                        onClick = { onPlay(track, results) },
                    )
                }
                query.isBlank() -> item {
                    Column(Modifier.padding(16.dp)) {
                        Text("Buscas recentes e sugestões aparecem aqui.", style = MaterialTheme.typography.bodyMedium)
                        if (backend == null) {
                            Spacer(Modifier.height(8.dp))
                            Text(
                                "Backend Python ainda não ligado nesta plataforma.",
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                }
                else -> item {
                    Text(
                        "Nada encontrado para “$query”.",
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(16.dp),
                    )
                }
            }
        }
    }
}

// ------------------------------------------------------------- Library

@Composable
fun LibraryScreen(
    libraryRepository: LibraryRepository,
    playerState: PlayerUiState,
    onPlay: (LomaTrack, List<LomaTrack>) -> Unit,
    onOpenPlaylist: (LomaPlaylist) -> Unit,
    modifier: Modifier = Modifier,
) {
    val playlists by libraryRepository.playlists.collectAsState()
    val favorites by libraryRepository.favorites.collectAsState()
    val history by libraryRepository.history.collectAsState()
    val downloads by libraryRepository.downloads.collectAsState()
    var chip by remember { mutableStateOf("Playlists") }
    LaunchedEffect(libraryRepository) { libraryRepository.refresh() }

    Column(modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "Sua biblioteca",
                style = MaterialTheme.typography.headlineMedium,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = {}) { Icon(LomaIcons.Search, contentDescription = "Buscar na biblioteca") }
        }
        ChipRow(listOf("Playlists", "Favoritas", "Histórico", "Downloads"), chip, { chip = it })
        Spacer(Modifier.height(16.dp))

        when (chip) {
            "Playlists" -> LazyVerticalGrid(
                columns = GridCells.Adaptive(minSize = 156.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
                verticalArrangement = Arrangement.spacedBy(20.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                gridItems(playlists, key = { it.id }) { playlist ->
                    PlaylistCard(playlist, width = 168.dp) { onOpenPlaylist(playlist) }
                }
                if (playlists.isEmpty()) {
                    item {
                        Text("Nenhuma playlist ainda. Crie uma ou importe de outro serviço.")
                    }
                }
            }
            else -> {
                val tracks = when (chip) {
                    "Favoritas" -> favorites
                    "Histórico" -> history
                    else -> downloads
                }
                val icon = when (chip) {
                    "Favoritas" -> LomaIcons.Favorite
                    "Histórico" -> LomaIcons.History
                    else -> LomaIcons.Download
                }
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
                    item {
                        Row(
                            Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(
                                Modifier.size(52.dp).clip(RoundedCornerShape(8.dp))
                                    .background(MaterialTheme.colorScheme.primaryContainer),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(icon, null, tint = MaterialTheme.colorScheme.onPrimaryContainer)
                            }
                            Spacer(Modifier.width(12.dp))
                            Column {
                                Text(chip, style = MaterialTheme.typography.titleMedium)
                                Text("${tracks.size} músicas", style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                    if (tracks.isEmpty()) {
                        item {
                            Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
                                Icon(LomaIcons.LibraryMusic, null)
                                Spacer(Modifier.width(12.dp))
                                Text("Nada aqui ainda.", style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                    }
                    items(tracks, key = { it.id }) { track ->
                        TrackRow(
                            track,
                            isCurrent = playerState.track?.id == track.id,
                            isPlaying = playerState.isPlaying,
                            onClick = { onPlay(track, tracks) },
                        )
                    }
                }
            }
        }
    }
}

/** Playlist detail: header + queue-follows-playlist track list. */
@Composable
fun PlaylistScreen(
    playlist: LomaPlaylist,
    playerState: PlayerUiState,
    onPlay: (LomaTrack, List<LomaTrack>) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    LazyColumn(modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
        item {
            // Adaptive header: cover beside title/actions when there is
            // room, stacked (cover capped, title below) in narrow
            // windows, mirroring the desktop app's narrow stacking.
            BoxWithConstraints(Modifier.fillMaxWidth().padding(16.dp)) {
                val boxMaxWidth = maxWidth
                val artworkUrl = playlist.artworkUrl ?: playlist.tracks.firstOrNull()?.artworkUrl
                if (maxWidth >= 640.dp) {
                    Column {
                        Button(onClick = onBack) { Text("Voltar") }
                        Spacer(Modifier.height(16.dp))
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Artwork(
                                artworkUrl,
                                playlist.name,
                                Modifier.size(192.dp),
                                shape = RoundedCornerShape(12.dp),
                                seedText = playlist.id,
                            )
                            Spacer(Modifier.width(24.dp))
                            Column(Modifier.weight(1f)) {
                                PlaylistHeaderTexts(playlist)
                                Spacer(Modifier.height(16.dp))
                                PlaylistPlayButton(playlist, onPlay)
                            }
                        }
                    }
                } else {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Row(Modifier.fillMaxWidth()) {
                            Button(onClick = onBack) { Text("Voltar") }
                        }
                        Spacer(Modifier.height(16.dp))
                        Artwork(
                            artworkUrl,
                            playlist.name,
                            Modifier.size(minOf(192.dp, boxMaxWidth - 32.dp).coerceAtLeast(96.dp)),
                            shape = RoundedCornerShape(12.dp),
                            seedText = playlist.id,
                        )
                        Spacer(Modifier.height(16.dp))
                        PlaylistHeaderTexts(playlist)
                        Spacer(Modifier.height(16.dp))
                        PlaylistPlayButton(playlist, onPlay)
                    }
                }
            }
        }
        items(playlist.tracks, key = { it.id }) { track ->
            TrackRow(
                track,
                isCurrent = playerState.track?.id == track.id,
                isPlaying = playerState.isPlaying,
                onClick = { onPlay(track, playlist.tracks) },
            )
        }
    }
}

@Composable
private fun PlaylistHeaderTexts(playlist: LomaPlaylist) {
    Text(playlist.name, style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
    Text("${playlist.trackCount} músicas", style = MaterialTheme.typography.bodyMedium)
}

@Composable
private fun PlaylistPlayButton(
    playlist: LomaPlaylist,
    onPlay: (LomaTrack, List<LomaTrack>) -> Unit,
) {
    Button(
        onClick = { playlist.tracks.firstOrNull()?.let { onPlay(it, playlist.tracks) } },
        enabled = playlist.tracks.isNotEmpty(),
    ) {
        Icon(LomaIcons.PlayArrow, null)
        Spacer(Modifier.width(8.dp))
        Text("Tocar")
    }
}

// ------------------------------------------------------------- Profile

/**
 * Integration points for the Profile tab, mirroring the current app's
 * profile services without implementing any of them here. A platform
 * entry point wires the real callbacks later (Firebase Auth/Firestore
 * account + sync, the three cache cleaners, settings); every null
 * callback renders as an explicit disabled "em breve" row, never as a
 * fake working service.
 */
data class ProfileIntegrationPoints(
    /** Account sign-in (Firebase Auth in the current app). */
    val onSignIn: (() -> Unit)? = null,
    /** Clear only the lyrics cache (covers keep their own cache). */
    val onClearLyricsCache: (() -> Unit)? = null,
    /** Clear only the cover cache. */
    val onClearCoverCache: (() -> Unit)? = null,
    /** Clear only cached audio. */
    val onClearMusicCache: (() -> Unit)? = null,
    /** Clear only cached music videos. */
    val onClearVideoCache: (() -> Unit)? = null,
)

/**
 * Profile tab placeholder: guest identity, the account/cache rows
 * above as disabled integration points, and the desktop keyboard
 * shortcuts. Playlists, favorites, history and downloads stay local
 * and keep working as a guest, exactly as in the current app.
 */
@Composable
fun ProfileScreen(
    integrationPoints: ProfileIntegrationPoints = ProfileIntegrationPoints(),
    modifier: Modifier = Modifier,
) {
    LazyColumn(
        modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Text(
                "Perfil",
                style = MaterialTheme.typography.headlineMedium,
                fontWeight = FontWeight.Bold,
            )
            Spacer(Modifier.height(20.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier.size(64.dp).clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primaryContainer),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        LomaIcons.Person,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onPrimaryContainer,
                        modifier = Modifier.size(36.dp),
                    )
                }
                Spacer(Modifier.width(16.dp))
                Column(Modifier.weight(1f)) {
                    Text("Visitante", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                    Text(
                        "Playlists, favoritos e histórico ficam neste aparelho.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
            Spacer(Modifier.height(16.dp))
            Button(
                onClick = { integrationPoints.onSignIn?.invoke() },
                enabled = integrationPoints.onSignIn != null,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    if (integrationPoints.onSignIn != null) "Entrar na conta"
                    else "Entrar na conta (em breve)",
                )
            }
            Text(
                "Conta e sincronização ainda não estão ligadas nesta versão experimental; " +
                    "nada do seu uso como visitante é apagado quando elas chegarem.",
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(top = 8.dp),
            )
        }
        item {
            SectionHeader("Armazenamento", "Limpar caches nunca apaga playlists, favoritos, histórico ou downloads")
        }
        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ProfileCacheRow("Limpar cache de letras", integrationPoints.onClearLyricsCache)
                ProfileCacheRow("Limpar cache de capas", integrationPoints.onClearCoverCache)
                ProfileCacheRow("Limpar cache de músicas", integrationPoints.onClearMusicCache)
                ProfileCacheRow("Limpar cache de videoclipes", integrationPoints.onClearVideoCache)
            }
        }
        item {
            SectionHeader("Atalhos de teclado", "Janela principal e miniplayer flutuante")
            Column(
                Modifier.padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text("Espaço — tocar / pausar", style = MaterialTheme.typography.bodyMedium)
                Text("← / → — voltar / avançar 10 segundos", style = MaterialTheme.typography.bodyMedium)
                Text("Shift + ← / → — faixa anterior / próxima", style = MaterialTheme.typography.bodyMedium)
                Text("F11 — tela cheia (janela principal)", style = MaterialTheme.typography.bodyMedium)
            }
        }
    }
}

@Composable
private fun ProfileCacheRow(label: String, onClear: (() -> Unit)?) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
        Button(onClick = { onClear?.invoke() }, enabled = onClear != null) {
            Text(if (onClear != null) "Limpar" else "Em breve")
        }
    }
}
