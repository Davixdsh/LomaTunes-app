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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import com.lomatunes.domain.withPlaylistQueueOrigin
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.PlaylistProvider
import com.lomatunes.models.SearchType
import com.lomatunes.ui.component.Artwork
import com.lomatunes.ui.component.ChipRow
import com.lomatunes.ui.component.LoadingRows
import com.lomatunes.ui.component.LocalLibraryActions
import com.lomatunes.ui.component.PlaylistCard
import com.lomatunes.ui.component.SectionHeader
import com.lomatunes.ui.component.TrackCard
import com.lomatunes.ui.component.TrackActionsMenu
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
import com.lomatunes.ui.icon.MoreVert
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.Person
import com.lomatunes.ui.icon.PlayArrow
import com.lomatunes.ui.icon.Search
import com.lomatunes.ui.icon.Shuffle
import com.lomatunes.ui.icon.Settings
import kotlinx.coroutines.CancellationException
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
    val listState = rememberLazyListState()
    // Home follows listening: every new track started refreshes the
    // sections (Meu Mix/history learn from it) in the background.
    // The old sections stay on screen while loading — no loading
    // flash, no scroll reset, and playback is never touched. A short
    // debounce lets the play be recorded first and collapses rapid
    // skips into one refresh; generation guards stale responses.
    val homeGeneration = remember { intArrayOf(0) }
    LaunchedEffect(homeRepository, playerState.track?.id) {
        val generation = ++homeGeneration[0]
        if (sections != null) delay(1_200)
        val loaded = runCatching { homeRepository.sections() }.getOrNull()
        if (loaded != null && generation == homeGeneration[0]) {
            sections = loaded
        } else if (sections == null && generation == homeGeneration[0]) {
            sections = emptyList()
        }
    }

    LazyColumn(
        modifier.fillMaxSize(),
        state = listState,
        contentPadding = PaddingValues(bottom = 24.dp),
    ) {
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
                        // Recommendation seed: the queue is built from
                        // the profile, not frozen to this section list.
                        .clickable { mix.tracks.firstOrNull()?.let { onPlay(it, listOf(it)) } }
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
                            PlaylistCard(playlist, onClick = { onOpenPlaylist(playlist) })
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
                            TrackCard(track) { onPlay(track, listOf(track)) }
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
    // Query+type the visible results belong to; typing ahead of it
    // brings suggestions back over the previous results.
    var searchedKey by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    // Generation guards: only the newest search/suggestion response
    // may land; superseded ones are discarded (RN requestId).
    val searchGeneration = remember { intArrayOf(0) }
    val suggestionGeneration = remember { intArrayOf(0) }

    fun runSearch(text: String, searchType: SearchType = type) {
        val q = text.trim()
        if (q.isEmpty()) return
        val generation = ++searchGeneration[0]
        searchedKey = "$searchType:$q"
        suggestions = emptyList()
        searching = true
        error = null
        scope.launch {
            try {
                val activeBackend = backend
                    ?: throw IllegalStateException("Backend local não ligado nesta plataforma.")
                val tracks = activeBackend
                    .search(q, maxResults = 25, type = searchType).tracks
                if (generation != searchGeneration[0]) return@launch
                results = tracks
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation != searchGeneration[0]) return@launch
                error = e.message ?: "Não foi possível buscar agora."
                results = emptyList()
            } finally {
                if (generation == searchGeneration[0]) searching = false
            }
        }
    }

    // Automatic search while typing (RN: 600 ms debounce), no Enter
    // needed. Re-typing the same query+type does not re-search.
    LaunchedEffect(query, type, backend) {
        val q = query.trim()
        if (q.isEmpty()) {
            searchGeneration[0]++
            results = emptyList()
            error = null
            searching = false
            searchedKey = null
            return@LaunchedEffect
        }
        if (searchedKey == "$type:$q") return@LaunchedEffect
        delay(600)
        if (searchedKey != "$type:$q") runSearch(q, type)
    }

    LaunchedEffect(query, type, backend) {
        val generation = ++suggestionGeneration[0]
        if (backend == null || type != SearchType.MUSIC ||
            query.trim().length < 2
        ) {
            suggestions = emptyList()
            return@LaunchedEffect
        }
        delay(180) // RN suggestion debounce
        val loaded = runCatching { backend.searchSuggestions(query) }
            .getOrDefault(emptyList())
        if (generation == suggestionGeneration[0]) suggestions = loaded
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
                    IconButton(
                        onClick = {
                            searchGeneration[0]++
                            suggestionGeneration[0]++
                            query = ""
                            results = emptyList()
                            suggestions = emptyList()
                            error = null
                            searching = false
                            searchedKey = null
                        },
                    ) {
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
            if (suggestions.isNotEmpty() &&
                searchedKey != "$type:${query.trim()}"
            ) {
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
                // Previous results stay while the next automatic
                // search runs; loading rows only for the first one.
                searching && results.isEmpty() -> item { LoadingRows() }
                error != null && results.isEmpty() -> item {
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
                        // Recommendation seed, never the search list.
                        onClick = { onPlay(track, listOf(track)) },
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
    val actions = LocalLibraryActions.current
    val scope = rememberCoroutineScope()
    var chip by remember { mutableStateOf("Playlists") }
    var filterOpen by remember { mutableStateOf(false) }
    var filter by remember { mutableStateOf("") }
    var createOpen by remember { mutableStateOf(false) }
    var importOpen by remember { mutableStateOf(false) }
    var status by remember { mutableStateOf<String?>(null) }
    var menuPlaylist by remember { mutableStateOf<LomaPlaylist?>(null) }
    var menuTrack by remember { mutableStateOf<LomaTrack?>(null) }
    var downloadingTrackId by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(libraryRepository) { libraryRepository.refresh() }

    fun matches(text: String): Boolean =
        filter.isBlank() || text.contains(filter.trim(), ignoreCase = true)

    fun downloadOne(track: LomaTrack) {
        if (downloadingTrackId != null) return
        downloadingTrackId = track.id
        status = "Baixando “${track.title}”…"
        scope.launch {
            status = runCatching {
                actions?.downloadTrack?.invoke(track)
                    ?: error("Download indisponível nesta plataforma.")
                "Baixada para ouvir offline."
            }.getOrElse { it.message ?: "Falha ao baixar a música." }
            downloadingTrackId = null
        }
    }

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
            // RN library header: "+ Nova" and "Importar playlist".
            TextButton(
                onClick = { createOpen = true },
                enabled = actions?.createPlaylist != null,
            ) { Text("+ Nova") }
            TextButton(
                onClick = { importOpen = true },
                enabled = actions?.importPlaylist != null,
            ) { Text("Importar playlist") }
            IconButton(onClick = { filterOpen = !filterOpen; if (!filterOpen) filter = "" }) {
                Icon(
                    if (filterOpen) LomaIcons.Close else LomaIcons.Search,
                    contentDescription = "Buscar na biblioteca",
                )
            }
        }
        if (filterOpen) {
            OutlinedTextField(
                value = filter,
                onValueChange = { filter = it },
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                placeholder = { Text("Filtrar playlists, músicas e artistas") },
                leadingIcon = { Icon(LomaIcons.Search, contentDescription = null) },
                singleLine = true,
                shape = RoundedCornerShape(28.dp),
            )
            Spacer(Modifier.height(12.dp))
        }
        ChipRow(listOf("Playlists", "Favoritas", "Histórico", "Downloads"), chip, { chip = it })
        status?.let { message ->
            Text(
                message,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
        }
        Spacer(Modifier.height(16.dp))

        when (chip) {
            "Playlists" -> {
                val visible = playlists.filter { matches(it.name) }
                LazyVerticalGrid(
                    columns = GridCells.Adaptive(minSize = 156.dp),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                    verticalArrangement = Arrangement.spacedBy(20.dp),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    gridItems(visible, key = { it.id }) { playlist ->
                        Box {
                            PlaylistCard(
                                playlist,
                                width = 168.dp,
                                onClick = { onOpenPlaylist(playlist) },
                                onMoreClick = { menuPlaylist = playlist },
                            )
                            PlaylistActionsMenu(
                                playlist = playlist,
                                expanded = menuPlaylist?.id == playlist.id,
                                onDismiss = { menuPlaylist = null },
                                onOpen = {
                                    menuPlaylist = null
                                    onOpenPlaylist(playlist)
                                },
                                onStatus = { status = it },
                            )
                        }
                    }
                    if (visible.isEmpty()) {
                        item {
                            Text(
                                if (playlists.isEmpty()) {
                                    "Nenhuma playlist ainda. Crie uma ou importe de outro serviço."
                                } else {
                                    "Nenhuma playlist com esse nome."
                                },
                            )
                        }
                    }
                }
            }
            else -> {
                val allTracks = when (chip) {
                    "Favoritas" -> favorites
                    "Histórico" -> history
                    else -> downloads
                }
                val tracks = allTracks.filter {
                    matches(it.title) || matches(it.artistDisplay)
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
                        val downloaded = downloads.any { it.id == track.id }
                        Box {
                            TrackRow(
                                track,
                                isCurrent = playerState.track?.id == track.id,
                                isPlaying = playerState.isPlaying,
                                onClick = { onPlay(track, listOf(track)) },
                                onMoreClick = { menuTrack = track },
                                isDownloaded = downloaded,
                                onDownloadClick = if (downloaded) null else {
                                    { downloadOne(track) }
                                },
                                downloadInProgress = downloadingTrackId == track.id,
                            )
                            TrackActionsMenu(
                                track = track,
                                expanded = menuTrack?.id == track.id,
                                onDismiss = { menuTrack = null },
                                onStatus = { status = it },
                            )
                        }
                    }
                }
            }
        }
    }

    if (createOpen) {
        CreatePlaylistDialog(
            onDismiss = { createOpen = false },
            onStatus = { status = it; createOpen = false },
        )
    }
    if (importOpen) {
        ImportPlaylistDialog(
            onDismiss = { importOpen = false },
            onStatus = { status = it; importOpen = false },
        )
    }
}

/** Create-playlist dialog (RN "+ Nova" inline form, as a dialog). */
@Composable
private fun CreatePlaylistDialog(
    onDismiss: () -> Unit,
    onStatus: (String) -> Unit,
) {
    val actions = LocalLibraryActions.current
    val scope = rememberCoroutineScope()
    var name by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("Nova playlist") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("Nome da playlist") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = description,
                    onValueChange = { description = it },
                    label = { Text("Descrição (opcional)") },
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    if (name.isBlank()) {
                        error = "Digite um nome para a playlist"
                        return@Button
                    }
                    busy = true
                    error = null
                    scope.launch {
                        runCatching {
                            actions?.createPlaylist?.invoke(name.trim(), description.trim())
                                ?: error("Serviço indisponível nesta plataforma.")
                        }.onSuccess {
                            busy = false
                            onStatus("Playlist criada!")
                        }.onFailure {
                            busy = false
                            error = it.message ?: "Não foi possível criar a playlist"
                        }
                    }
                },
                enabled = !busy && actions?.createPlaylist != null,
            ) { Text(if (busy) "Criando…" else "Criar") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !busy) { Text("Cancelar") }
        },
    )
}

private data class ImportSource(
    val provider: PlaylistProvider,
    val name: String,
    val prefix: String,
)

private val ImportSources = listOf(
    ImportSource(PlaylistProvider.YOUTUBE, "YouTube", "youtube.com/playlist?list="),
    ImportSource(
        PlaylistProvider.YOUTUBE_MUSIC, "YouTube Music",
        "music.youtube.com/playlist?list=",
    ),
    ImportSource(PlaylistProvider.DEEZER, "Deezer", "deezer.com/playlist/"),
    ImportSource(
        PlaylistProvider.LISTENBRAINZ, "ListenBrainz",
        "listenbrainz.org/playlist/",
    ),
)

/**
 * Import dialog, same flow as the RN PlaylistImporter: pick the
 * platform, paste only the ID after the shown prefix (a full URL is
 * also accepted by the service), public/unlisted playlists only.
 */
@Composable
private fun ImportPlaylistDialog(
    onDismiss: () -> Unit,
    onStatus: (String) -> Unit,
) {
    val actions = LocalLibraryActions.current
    val scope = rememberCoroutineScope()
    var source by remember { mutableStateOf<ImportSource?>(null) }
    var id by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var status by remember { mutableStateOf<String?>(null) }

    fun submit() {
        val activeSource = source ?: return
        if (busy) return
        busy = true
        status = "Localizando as faixas…"
        scope.launch {
            runCatching {
                actions?.importPlaylist?.invoke(activeSource.provider, id) { saved, total ->
                    status = "Salvando $saved de $total faixas…"
                } ?: error("Importação indisponível nesta plataforma.")
            }.onSuccess { message ->
                busy = false
                onStatus(message)
            }.onFailure {
                busy = false
                status = it.message
                    ?: "Falha ao importar. Tente novamente com o mesmo ID."
            }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = {
            Text(source?.name ?: "De onde quer importar a playlist?")
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    "A playlist precisa ser pública ou não listada, " +
                        "se a plataforma oferecer essa opção.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                val activeSource = source
                if (activeSource == null) {
                    ImportSources.forEach { candidate ->
                        Button(
                            onClick = { source = candidate },
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(candidate.name) }
                    }
                } else {
                    Text(
                        activeSource.prefix,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedTextField(
                        value = id,
                        onValueChange = { id = it },
                        label = { Text("ID da playlist") },
                        singleLine = true,
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    TextButton(
                        onClick = { id = ""; status = null; source = null },
                        enabled = !busy,
                    ) { Text("Trocar plataforma") }
                }
                status?.let { message ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (busy) {
                            CircularProgressIndicator(
                                Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                            )
                            Spacer(Modifier.width(10.dp))
                        }
                        Text(message, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        },
        confirmButton = {
            if (source != null) {
                Button(
                    onClick = { submit() },
                    enabled = !busy && id.isNotBlank() &&
                        actions?.importPlaylist != null,
                ) { Text("Importar") }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !busy) { Text("Cancelar") }
        },
    )
}

/**
 * Playlist options: open, download offline, rename, pin/unpin and
 * delete (with confirmation) — all through [LocalLibraryActions].
 */
@Composable
private fun PlaylistActionsMenu(
    playlist: LomaPlaylist,
    expanded: Boolean,
    onDismiss: () -> Unit,
    onOpen: () -> Unit,
    onStatus: (String) -> Unit,
    onDeleted: (() -> Unit)? = null,
) {
    val actions = LocalLibraryActions.current
    val scope = rememberCoroutineScope()
    var busy by remember(playlist.id) { mutableStateOf<String?>(null) }
    var renameOpen by remember(playlist.id) { mutableStateOf(false) }
    var deleteOpen by remember(playlist.id) { mutableStateOf(false) }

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

    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss) {
        DropdownMenuItem(
            text = { Text("Abrir") },
            onClick = onOpen,
        )
        DropdownMenuItem(
            text = { Text("Baixar playlist para ouvir offline") },
            leadingIcon = { Icon(LomaIcons.Download, contentDescription = null) },
            onClick = {
                run("Baixando…") {
                    actions?.downloadTracks?.invoke(playlist.tracks) { current, total, title ->
                        onStatus("Baixando $current de $total · $title")
                    } ?: error("Download indisponível nesta plataforma.")
                }
            },
            enabled = actions?.downloadTracks != null &&
                playlist.tracks.isNotEmpty() && busy == null,
        )
        HorizontalDivider()
        DropdownMenuItem(
            text = { Text("Renomear") },
            onClick = { renameOpen = true },
            enabled = actions?.renamePlaylist != null && busy == null,
        )
        DropdownMenuItem(
            text = { Text(if (playlist.isPinned) "Desafixar" else "Fixar") },
            onClick = {
                run("Salvando…") {
                    actions?.setPlaylistPinned?.invoke(playlist.id, !playlist.isPinned)
                        ?: error("Serviço indisponível nesta plataforma.")
                    if (playlist.isPinned) "Playlist desafixada."
                    else "Playlist fixada."
                }
            },
            enabled = actions?.setPlaylistPinned != null && busy == null,
        )
        DropdownMenuItem(
            text = { Text("Excluir playlist") },
            leadingIcon = { Icon(LomaIcons.Close, contentDescription = null) },
            onClick = { deleteOpen = true },
            enabled = actions?.deletePlaylist != null && busy == null,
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

    if (renameOpen) {
        var name by remember(playlist.id) { mutableStateOf(playlist.name) }
        AlertDialog(
            onDismissRequest = { renameOpen = false },
            title = { Text("Renomear playlist") },
            text = {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("Nome da playlist") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        renameOpen = false
                        run("Renomeando…") {
                            actions?.renamePlaylist?.invoke(playlist.id, name.trim())
                                ?: error("Serviço indisponível nesta plataforma.")
                            "Playlist renomeada."
                        }
                    },
                    enabled = name.isNotBlank(),
                ) { Text("Salvar") }
            },
            dismissButton = {
                TextButton(onClick = { renameOpen = false }) { Text("Cancelar") }
            },
        )
    }
    if (deleteOpen) {
        AlertDialog(
            onDismissRequest = { deleteOpen = false },
            title = { Text("Excluir playlist?") },
            text = {
                Text(
                    "“${playlist.name}” será excluída. As músicas baixadas " +
                        "para offline não são apagadas.",
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        deleteOpen = false
                        if (busy == null) {
                            busy = "Excluindo…"
                            scope.launch {
                                val result = runCatching {
                                    actions?.deletePlaylist?.invoke(playlist.id)
                                        ?: error("Serviço indisponível nesta plataforma.")
                                }
                                busy = null
                                result.onSuccess {
                                    onStatus("Playlist excluída.")
                                    onDismiss()
                                    onDeleted?.invoke()
                                }.onFailure {
                                    onStatus(
                                        it.message
                                            ?: "Não foi possível excluir agora.",
                                    )
                                    onDismiss()
                                }
                            }
                        }
                    },
                ) { Text("Excluir") }
            },
            dismissButton = {
                TextButton(onClick = { deleteOpen = false }) { Text("Cancelar") }
            },
        )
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
    val actions = LocalLibraryActions.current
    val scope = rememberCoroutineScope()
    // Live copy from the library flow: rename/remove/pin made here (or
    // in the library) reflect immediately instead of showing the
    // snapshot the screen was opened with.
    val livePlaylists by (actions?.playlists
        ?: remember { kotlinx.coroutines.flow.MutableStateFlow(emptyList<LomaPlaylist>()) })
        .collectAsState()
    val downloads by (actions?.downloads
        ?: remember { kotlinx.coroutines.flow.MutableStateFlow(emptyList<LomaTrack>()) })
        .collectAsState()
    var deleted by remember(playlist.id) { mutableStateOf(false) }
    val current = livePlaylists.firstOrNull { it.id == playlist.id } ?: playlist
    var sortMode by remember(playlist.id) { mutableStateOf("playlist") }
    var status by remember(playlist.id) { mutableStateOf<String?>(null) }
    var downloadingAll by remember(playlist.id) { mutableStateOf(false) }
    var downloadingTrackId by remember(playlist.id) { mutableStateOf<String?>(null) }
    var menuOpen by remember(playlist.id) { mutableStateOf(false) }
    var menuTrack by remember(playlist.id) { mutableStateOf<LomaTrack?>(null) }

    val visibleTracks = when (sortMode) {
        "title" -> current.tracks.sortedBy { it.title.lowercase() }
        "artist" -> current.tracks.sortedBy { it.artistDisplay.lowercase() }
        else -> current.tracks
    }

    fun downloadAll() {
        if (downloadingAll || current.tracks.isEmpty()) return
        downloadingAll = true
        status = "Baixando 1 de ${current.tracks.size}…"
        scope.launch {
            status = runCatching {
                actions?.downloadTracks?.invoke(current.tracks) { index, total, title ->
                    status = "Baixando $index de $total · $title"
                } ?: error("Download indisponível nesta plataforma.")
            }.getOrElse { it.message ?: "Falha ao baixar a playlist." }
            downloadingAll = false
        }
    }

    fun downloadOne(track: LomaTrack) {
        if (downloadingTrackId != null) return
        downloadingTrackId = track.id
        status = "Baixando “${track.title}”…"
        scope.launch {
            status = runCatching {
                actions?.downloadTrack?.invoke(track)
                    ?: error("Download indisponível nesta plataforma.")
                "Baixada para ouvir offline."
            }.getOrElse { it.message ?: "Falha ao baixar a música." }
            downloadingTrackId = null
        }
    }

    if (deleted) {
        Column(
            modifier.fillMaxSize().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Button(onClick = onBack) { Text("Voltar") }
            Text("Playlist excluída.", style = MaterialTheme.typography.bodyLarge)
        }
        return
    }

    LazyColumn(modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
        item {
            // Adaptive header: cover beside title/actions when there is
            // room, stacked (cover capped, title below) in narrow
            // windows, mirroring the desktop app's narrow stacking.
            BoxWithConstraints(Modifier.fillMaxWidth().padding(16.dp)) {
                val boxMaxWidth = maxWidth
                val artworkUrl = current.artworkUrl
                    ?: current.tracks.firstOrNull()?.artworkUrl
                val headerActions: @Composable () -> Unit = {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        PlaylistPlayButton(current, visibleTracks, onPlay)
                        // RN playlist actions: download offline (↓),
                        // shuffle play (⇄) and the options menu.
                        IconButton(
                            onClick = { downloadAll() },
                            enabled = actions?.downloadTracks != null &&
                                current.tracks.isNotEmpty() && !downloadingAll,
                            modifier = Modifier.size(48.dp).clip(CircleShape)
                                .background(MaterialTheme.colorScheme.surfaceContainerHigh),
                        ) {
                            if (downloadingAll) {
                                CircularProgressIndicator(
                                    Modifier.size(22.dp),
                                    strokeWidth = 2.dp,
                                )
                            } else {
                                Icon(
                                    LomaIcons.Download,
                                    contentDescription =
                                        "Baixar playlist para ouvir offline",
                                )
                            }
                        }
                        IconButton(
                            onClick = {
                                val shuffled = visibleTracks.shuffled()
                                    .map { it.withPlaylistQueueOrigin() }
                                shuffled.firstOrNull()?.let { onPlay(it, shuffled) }
                            },
                            enabled = visibleTracks.isNotEmpty(),
                            modifier = Modifier.size(48.dp).clip(CircleShape)
                                .background(MaterialTheme.colorScheme.surfaceContainerHigh),
                        ) {
                            Icon(
                                LomaIcons.Shuffle,
                                contentDescription =
                                    "Reproduzir em ordem aleatória",
                            )
                        }
                        Box {
                            IconButton(
                                onClick = { menuOpen = true },
                                modifier = Modifier.size(48.dp).clip(CircleShape)
                                    .background(
                                        MaterialTheme.colorScheme.surfaceContainerHigh,
                                    ),
                            ) {
                                Icon(
                                    LomaIcons.MoreVert,
                                    contentDescription = "Opções da playlist",
                                )
                            }
                            PlaylistActionsMenu(
                                playlist = current,
                                expanded = menuOpen,
                                onDismiss = { menuOpen = false },
                                onOpen = { menuOpen = false },
                                onStatus = { status = it },
                                onDeleted = { deleted = true },
                            )
                        }
                    }
                }
                if (maxWidth >= 640.dp) {
                    Column {
                        Button(onClick = onBack) { Text("Voltar") }
                        Spacer(Modifier.height(16.dp))
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Artwork(
                                artworkUrl,
                                current.name,
                                Modifier.size(192.dp),
                                shape = RoundedCornerShape(12.dp),
                                seedText = current.id,
                            )
                            Spacer(Modifier.width(24.dp))
                            Column(Modifier.weight(1f)) {
                                PlaylistHeaderTexts(current)
                                Spacer(Modifier.height(16.dp))
                                headerActions()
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
                            current.name,
                            Modifier.size(minOf(192.dp, boxMaxWidth - 32.dp).coerceAtLeast(96.dp)),
                            shape = RoundedCornerShape(12.dp),
                            seedText = current.id,
                        )
                        Spacer(Modifier.height(16.dp))
                        PlaylistHeaderTexts(current)
                        Spacer(Modifier.height(16.dp))
                        headerActions()
                    }
                }
            }
            status?.let { message ->
                Text(
                    message,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }
            // RN sort row: Playlist / Título / Artista. The queue
            // follows the visible order, as in the RN detail page.
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("☰ Ordenar", style = MaterialTheme.typography.bodyMedium)
                listOf(
                    "playlist" to "Playlist",
                    "title" to "Título",
                    "artist" to "Artista",
                ).forEach { (mode, label) ->
                    if (sortMode == mode) {
                        Button(onClick = { sortMode = mode }) { Text(label) }
                    } else {
                        TextButton(onClick = { sortMode = mode }) { Text(label) }
                    }
                }
            }
            if (visibleTracks.isEmpty()) {
                Text(
                    "Esta playlist ainda não tem músicas.",
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(16.dp),
                )
            }
        }
        items(visibleTracks, key = { it.id }) { track ->
            val downloaded = downloads.any { it.id == track.id }
            Box {
                TrackRow(
                    track,
                    isCurrent = playerState.track?.id == track.id,
                    isPlaying = playerState.isPlaying,
                    // Closed playlist queue, in playlist order.
                    onClick = {
                        onPlay(
                            track.withPlaylistQueueOrigin(),
                            visibleTracks.map { it.withPlaylistQueueOrigin() },
                        )
                    },
                    onMoreClick = { menuTrack = track },
                    isDownloaded = downloaded,
                    onDownloadClick = if (downloaded) null else {
                        { downloadOne(track) }
                    },
                    downloadInProgress = downloadingTrackId == track.id,
                )
                TrackActionsMenu(
                    track = track,
                    expanded = menuTrack?.id == track.id,
                    onDismiss = { menuTrack = null },
                    onStatus = { status = it },
                    currentPlaylistId = current.id,
                )
            }
        }
    }
}

@Composable
private fun PlaylistHeaderTexts(playlist: LomaPlaylist) {
    Text("Playlist", style = MaterialTheme.typography.labelLarge)
    Text(playlist.name, style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
    Text(
        "${playlist.trackCount} músicas" +
            if (playlist.isPinned) " · Fixada" else "",
        style = MaterialTheme.typography.bodyMedium,
    )
}

@Composable
private fun PlaylistPlayButton(
    playlist: LomaPlaylist,
    queue: List<LomaTrack>,
    onPlay: (LomaTrack, List<LomaTrack>) -> Unit,
) {
    Button(
        onClick = {
            val marked = queue.map { it.withPlaylistQueueOrigin() }
            marked.firstOrNull()?.let { onPlay(it, marked) }
        },
        enabled = queue.isNotEmpty(),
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
