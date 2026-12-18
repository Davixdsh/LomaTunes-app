/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.res.loadImageBitmap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.FrameWindowScope
import androidx.compose.ui.window.Window
import androidx.compose.foundation.window.WindowDraggableArea
import androidx.compose.ui.window.WindowPlacement
import androidx.compose.ui.window.application
import androidx.compose.ui.window.rememberWindowState
import com.lomatunes.backend.WindowsYtDlpBackend
import com.lomatunes.models.SearchType
import com.lomatunes.platform.library.CacheKind
import com.lomatunes.platform.library.LibraryPaths
import com.lomatunes.platform.library.LibraryServices
import com.lomatunes.platform.lyrics.LomaLyricsEngineRepository
import com.lomatunes.ui.screen.ProfileCacheKind
import com.lomatunes.ui.screen.ProfileScreen
import com.lomatunes.ui.screen.ProfileUiState
import com.lomatunes.player.WindowsMediaPlayerAdapter
import com.lomatunes.ui.component.TrackArtwork
import com.lomatunes.ui.component.formatMs
import com.lomatunes.ui.contract.LyricsRepository
import com.lomatunes.ui.contract.LyricsResult
import com.lomatunes.ui.contract.RealUiPlaybackController
import com.lomatunes.ui.contract.UiPlaybackController
import com.lomatunes.ui.icon.Close
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.Lyrics
import com.lomatunes.ui.icon.Pause
import com.lomatunes.ui.icon.PlayArrow
import com.lomatunes.ui.icon.SkipNext
import com.lomatunes.ui.icon.SkipPrevious
import com.lomatunes.ui.theme.LomaTheme
import java.awt.Frame
import java.awt.Taskbar
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.io.File
import java.time.Instant
import javax.imageio.ImageIO
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking

private data class WindowsRuntime(val appDir: File, val dataDir: File, val logFile: File)

private fun resolveRuntime(): WindowsRuntime {
    val explicit = System.getenv("LOMATUNES_COMPOSE_HOME")?.takeIf { it.isNotBlank() }
    val codeSource = runCatching {
        File(object {}.javaClass.protectionDomain.codeSource.location.toURI())
    }.getOrNull()
    val candidates = listOfNotNull(
        explicit?.let(::File),
        codeSource?.parentFile?.parentFile,
        codeSource?.parentFile,
        File(System.getProperty("user.dir")),
    )
    val appDir = candidates.firstOrNull {
        File(it, "native/lomatunes_backend.dll").isFile || File(it, "python/python312.dll").isFile
    } ?: candidates.first()
    val localAppData = System.getenv("LOCALAPPDATA")?.takeIf { it.isNotBlank() }
        ?: File(System.getProperty("user.home"), "AppData/Local").absolutePath
    val dataDir = File(localAppData, "LomaTunesComposeData").apply { mkdirs() }
    val logFile = File(dataDir, "logs/startup.log").apply { parentFile.mkdirs() }
    return WindowsRuntime(appDir, dataDir, logFile)
}

private fun log(runtime: WindowsRuntime, message: String) {
    runCatching { runtime.logFile.appendText("${Instant.now()} $message\n") }
    println(message)
}

fun main(args: Array<String>) {
    val runtime = resolveRuntime()
    log(runtime, "LomaTunes Compose starting appDir=${runtime.appDir.absolutePath}")
    val nativeLibrary = File(runtime.appDir, "native/lomatunes_backend.dll")
    val backend = try {
        WindowsYtDlpBackend.create(
            nativeLibrary = nativeLibrary,
            pythonHome = File(runtime.appDir, "python"),
            moduleSearchPaths = listOf(File(runtime.appDir, "python-app")),
            dataDir = runtime.dataDir,
        )
    } catch (error: Throwable) {
        log(runtime, "Embedded Python init failed: ${error.javaClass.simpleName}: ${error.message}")
        throw error
    }
    val status = runBlocking { runCatching { backend.status() } }
    status.onSuccess {
        log(runtime, "Python status: version=${it.version} python=${it.pythonVersion} ytDlp=${it.ytDlpVersion} search_ready=${it.ytDlpInstalled}")
    }.onFailure {
        log(runtime, "Python status failed: ${it.javaClass.simpleName}: ${it.message}")
    }
    if ("--self-test" in args) {
        val query = args.dropWhile { it != "--self-test" }.getOrNull(1) ?: "lofi beats"
        val result = runBlocking {
            runCatching { backend.search(query, maxResults = 5, type = SearchType.MUSIC) }
        }
        // Exercise java.net.http (lyrics repository) so a jlink runtime
        // missing that module fails here instead of on the user's PC.
        val httpReady = runCatching { LomaLyricsEngineRepository(runtime.dataDir) }
        httpReady.onSuccess { log(runtime, "http_client_ready=True") }
            .onFailure { log(runtime, "http_client_ready=False error=${it.javaClass.simpleName}: ${it.message}") }
        result.onSuccess { log(runtime, "[SEARCH] type=music success=true count=${it.tracks.size}") }
            .onFailure { log(runtime, "[SEARCH] type=music success=false error=${it.javaClass.simpleName}: ${it.message}") }
        if (status.isFailure || result.isFailure || httpReady.isFailure) kotlin.system.exitProcess(2)
        return
    }
    val lyricsRepository = LomaLyricsEngineRepository(
        dataDir = runtime.dataDir,
        romanize = { line ->
            runCatching { backend.romanize(listOf(line)).lines.firstOrNull() }.getOrNull()
        },
    )
    val library = LibraryServices(
        paths = LibraryPaths(runtime.dataDir),
        backend = backend,
        versionLabel = "0.3.4",
        runtimeLabel = "Windows desktop (Compose)",
    )
    val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    serviceScope.launch {
        runCatching { library.refresh() }
        runCatching { lyricsRepository.warmCoverCache() }
    }
    val playback = RealUiPlaybackController(
        backend = backend,
        adapter = WindowsMediaPlayerAdapter.create(nativeLibrary),
        onTrackStarted = { track ->
            serviceScope.launch {
                runCatching { library.recordPlay(track) }
                runCatching { lyricsRepository.prefetch(track) }
            }
        },
    )
    log(runtime, "Interface starting")
    val appIcon = loadAppIcon(runtime)
    log(
        runtime,
        if (appIcon != null) "Window icon loaded: ${appIcon.awtImages.size} sizes"
        else "Window icon not found; falling back to the executable icon",
    )
    application {
        // Open maximized, like the React Native Windows app; the
        // floating size is only the restore-down fallback.
        val windowState = rememberWindowState(
            placement = WindowPlacement.Maximized,
            width = 1280.dp,
            height = 800.dp,
        )
        var placementBeforeFullscreen by remember {
            mutableStateOf(WindowPlacement.Maximized)
        }
        var mainFrame by remember { mutableStateOf<Frame?>(null) }
        var miniPlayerOpen by remember { mutableStateOf(false) }
        var miniPlayerLyricsOpen by remember { mutableStateOf(false) }
        val miniPlayerState = rememberWindowState(width = 380.dp, height = 200.dp)
        LaunchedEffect(miniPlayerLyricsOpen) {
            miniPlayerState.size = DpSize(
                380.dp,
                if (miniPlayerLyricsOpen) 440.dp else 200.dp,
            )
        }

        Window(
            onCloseRequest = ::exitApplication,
            title = "LomaTunes",
            state = windowState,
            // LomaTunes icon in the title bar/taskbar, never the JDK
            // default. The executable/installer icon comes from
            // desktopApp/build.gradle.kts + the NSIS script.
            icon = appIcon?.painter,
            onPreviewKeyEvent = { event ->
                // F11 toggles true fullscreen and Esc leaves it (the
                // SimpMusic desktop keys), but never while the window
                // is minimized or another window has focus.
                val isFullscreenKey = event.key == Key.F11 ||
                    (event.key == Key.Escape &&
                        windowState.placement == WindowPlacement.Fullscreen)
                if (!isFullscreenKey || event.type != KeyEventType.KeyDown) {
                    false
                } else if (windowState.isMinimized || mainFrame?.isFocused != true) {
                    false
                } else {
                    if (windowState.placement == WindowPlacement.Fullscreen) {
                        windowState.placement = placementBeforeFullscreen
                    } else {
                        placementBeforeFullscreen = windowState.placement
                        windowState.placement = WindowPlacement.Fullscreen
                    }
                    true
                }
            },
        ) {
            SideEffect {
                mainFrame = window
                applyWindowIcon(window, appIcon)
            }
            App(
                backend = backend,
                playbackController = playback,
                homeRepository = library,
                libraryRepository = library,
                lyricsRepository = lyricsRepository,
                onOpenFloatingMiniPlayer = { miniPlayerOpen = true },
                // This JVM host is the desktop entry point (as in
                // SimpMusic's desktopApp/jvmMain): it selects the
                // desktop shell in commonMain, so the mobile bottom
                // navigation is never used on Windows.
                desktopShell = true,
                profileContent = {
                    var profileState by remember { mutableStateOf(ProfileUiState(loading = true, versionLabel = "0.3.4")) }
                    fun reload(status: String? = null, error: String? = null) {
                        serviceScope.launch {
                            val state = runCatching { library.profileState(status) }.getOrNull()
                            profileState = if (state == null) profileState.copy(loading = false, authError = error)
                            else ProfileUiState(
                                displayName = state.user.displayName,
                                email = state.user.email,
                                userId = state.user.uid,
                                isAnonymous = !state.user.isSignedIn,
                                totalPlays = state.totalPlays,
                                historyCount = state.historyCount,
                                favoritesCount = state.favoritesCount,
                                playlistsCount = state.playlistsCount,
                                downloadsCount = state.downloadsCount,
                                firebaseConfigured = state.firebaseConfigured,
                                firebaseStatus = state.firebaseStatus,
                                cacheSizesLabel = state.cacheStats.entries.associate { (kind, stats) ->
                                    ProfileCacheKind.valueOf(kind.name) to
                                        "${stats.files} arquivos, ${stats.bytes / 1024} KB"
                                },
                                versionLabel = state.versionLabel,
                                runtimeLabel = state.runtimeLabel,
                                authError = error,
                            )
                        }
                    }
                    LaunchedEffect(Unit) { reload() }
                    ProfileScreen(
                        state = profileState,
                        onLogin = { email, password ->
                            serviceScope.launch {
                                runCatching { library.signIn(email, password) }
                                    .onSuccess { reload("Conectado") }
                                    .onFailure { reload(error = it.message) }
                            }
                        },
                        onRegister = { name, email, password ->
                            serviceScope.launch {
                                runCatching { library.register(email, password, name) }
                                    .onSuccess { reload("Conta criada") }
                                    .onFailure { reload(error = it.message) }
                            }
                        },
                        onLogout = { serviceScope.launch { runCatching { library.signOut() }; reload() } },
                        onContinueAsGuest = { serviceScope.launch { runCatching { library.continueAsGuest() }; reload() } },
                        onTestFirebase = {
                            serviceScope.launch {
                                val result = runCatching { library.testFirebase() }
                                reload(result.getOrNull(), result.exceptionOrNull()?.message)
                            }
                        },
                        onClearCache = { kind ->
                            serviceScope.launch {
                                when (kind) {
                                    ProfileCacheKind.LYRICS -> runCatching { lyricsRepository.clearLyricsCache() }
                                    ProfileCacheKind.COVERS -> runCatching { lyricsRepository.clearCoverCache() }
                                    else -> runCatching { library.clearCache(CacheKind.valueOf(kind.name)) }
                                }
                                reload()
                            }
                        },
                    )
                },
            )
        }

        if (miniPlayerOpen) {
            Window(
                onCloseRequest = { miniPlayerOpen = false },
                title = "LomaTunes Miniplayer",
                state = miniPlayerState,
                icon = appIcon?.painter,
                undecorated = true,
                resizable = false,
                alwaysOnTop = true,
            ) {
                SideEffect { applyWindowIcon(window, appIcon) }
                LomaTheme {
                    FloatingMiniPlayer(
                        controller = playback,
                        lyricsRepository = lyricsRepository,
                        lyricsOpen = miniPlayerLyricsOpen,
                        onLyricsOpenChange = { miniPlayerLyricsOpen = it },
                        onClose = { miniPlayerOpen = false },
                        onReturnToMainWindow = {
                            miniPlayerOpen = false
                            mainFrame?.let { frame ->
                                if (frame.extendedState and Frame.ICONIFIED != 0) {
                                    frame.extendedState =
                                        frame.extendedState and Frame.ICONIFIED.inv()
                                }
                                frame.toFront()
                                frame.requestFocus()
                            }
                        },
                    )
                }
            }
        }
    }
}

/** Decoded LomaTunes icon: Compose painter plus every AWT size. */
private class AppIcon(
    val painter: BitmapPainter,
    val awtImages: List<BufferedImage>,
)

/**
 * Loads the staged LomaTunes.ico beside the executable (development
 * runs fall back to the Windows project's .ico in the repo). The ICO
 * entries are PNG-compressed, which ImageIO/loadImageBitmap decode
 * directly; a malformed or missing file yields null and the window
 * keeps the executable's embedded icon instead of crashing.
 */
private fun loadAppIcon(runtime: WindowsRuntime): AppIcon? {
    val userDir = File(System.getProperty("user.dir"))
    val candidates = listOf(
        File(runtime.appDir, "LomaTunes.ico"),
        File(userDir, "LomaTunes.ico"),
        File(
            userDir,
            "../LomaTunes-app-for-Windows/windows/LomaTunesWindows/LomaTunesWindows.ico",
        ),
        File(
            userDir,
            "LomaTunes-app-for-Windows/windows/LomaTunesWindows/LomaTunesWindows.ico",
        ),
        File(
            runtime.appDir,
            "LomaTunes-app-for-Windows/windows/LomaTunesWindows/LomaTunesWindows.ico",
        ),
    )
    val iconFile = candidates.firstOrNull { it.isFile } ?: return null
    return runCatching {
        val bytes = iconFile.readBytes()
        fun u16(offset: Int): Int =
            (bytes[offset].toInt() and 0xFF) or ((bytes[offset + 1].toInt() and 0xFF) shl 8)
        fun u32(offset: Int): Int =
            (bytes[offset].toInt() and 0xFF) or
                ((bytes[offset + 1].toInt() and 0xFF) shl 8) or
                ((bytes[offset + 2].toInt() and 0xFF) shl 16) or
                ((bytes[offset + 3].toInt() and 0xFF) shl 24)
        require(bytes.size >= 6 && u16(0) == 0 && u16(2) == 1)
        val count = u16(4)
        val pngEntries = (0 until count).mapNotNull { index ->
            val entry = 6 + index * 16
            if (entry + 16 > bytes.size) return@mapNotNull null
            val size = u32(entry + 8)
            val offset = u32(entry + 12)
            if (offset < 0 || size <= 0 || offset + size > bytes.size) {
                return@mapNotNull null
            }
            val image = bytes.copyOfRange(offset, offset + size)
            // Only PNG-compressed entries are decoded here.
            val isPng = image.size > 8 &&
                image[0] == 0x89.toByte() && image[1] == 'P'.code.toByte() &&
                image[2] == 'N'.code.toByte() && image[3] == 'G'.code.toByte()
            if (isPng) image else null
        }
        require(pngEntries.isNotEmpty())
        val awtImages = pngEntries.mapNotNull { png ->
            ImageIO.read(ByteArrayInputStream(png))
        }.sortedBy { it.width }
        require(awtImages.isNotEmpty())
        val largest = pngEntries.maxByOrNull { it.size } ?: pngEntries.first()
        AppIcon(
            painter = BitmapPainter(loadImageBitmap(ByteArrayInputStream(largest))),
            awtImages = awtImages,
        )
    }.getOrNull()
}

/** Title-bar/taskbar icons at every size Windows may ask for. */
private fun applyWindowIcon(frame: Frame, appIcon: AppIcon?) {
    val images = appIcon?.awtImages ?: return
    runCatching { frame.iconImages = images }
    runCatching {
        if (Taskbar.isTaskbarSupported()) {
            val taskbar = Taskbar.getTaskbar()
            if (taskbar.isSupported(Taskbar.Feature.ICON_IMAGE)) {
                taskbar.iconImage = images.maxByOrNull { it.width }
            }
        }
    }
}

/**
 * Floating always-on-top miniplayer (desktop parity): borderless,
 * draggable by its header, controls + seekable progress revealed on
 * hover, optional synced-lyrics line, same playback controller and
 * lyrics repository as the main window — opening or closing it never
 * restarts the track, queue or position.
 */
@Composable
private fun FrameWindowScope.FloatingMiniPlayer(
    controller: UiPlaybackController,
    lyricsRepository: LyricsRepository,
    lyricsOpen: Boolean,
    onLyricsOpenChange: (Boolean) -> Unit,
    onClose: () -> Unit,
    onReturnToMainWindow: () -> Unit,
) {
    val state by controller.state.collectAsState()
    val track = state.track
    val hoverSource = remember { MutableInteractionSource() }
    val hovered by hoverSource.collectIsHoveredAsState()
    var scrubbing by remember { mutableStateOf<Float?>(null) }
    var lyrics by remember(track?.id) { mutableStateOf<LyricsResult?>(null) }
    var lyricsLoading by remember(track?.id) { mutableStateOf(false) }
    val rootFocus = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { rootFocus.requestFocus() } }
    LaunchedEffect(track?.id, lyricsOpen) {
        if (track == null || !lyricsOpen || lyrics != null) return@LaunchedEffect
        lyricsLoading = true
        lyrics = runCatching { lyricsRepository.lyrics(track) }.getOrNull()
        lyricsLoading = false
    }

    Surface(
        modifier = Modifier.fillMaxSize()
            .focusRequester(rootFocus)
            .focusable()
            .onKeyEvent { event ->
                if (event.type != KeyEventType.KeyDown || track == null) {
                    return@onKeyEvent false
                }
                when (event.key) {
                    Key.Spacebar -> {
                        controller.togglePlayPause()
                        true
                    }
                    Key.DirectionLeft -> {
                        if (event.isShiftPressed) controller.previous()
                        else controller.seekTo((state.positionMs - 10_000L).coerceAtLeast(0L))
                        true
                    }
                    Key.DirectionRight -> {
                        if (event.isShiftPressed) controller.next()
                        else controller.seekTo(
                            (state.positionMs + 10_000L)
                                .coerceAtMost(state.durationMs.coerceAtLeast(0L)),
                        )
                        true
                    }
                    else -> false
                }
            }
            .hoverable(hoverSource),
        color = Color(0xFF121212),
        shape = RoundedCornerShape(16.dp),
    ) {
        Box(Modifier.fillMaxSize()) {
            if (track != null) {
                TrackArtwork(
                    track,
                    Modifier.fillMaxSize().alpha(if (lyricsOpen) 0.35f else 0.55f),
                    shape = RoundedCornerShape(16.dp),
                )
            }
            Box(
                Modifier.fillMaxSize()
                    .background(Color.Black.copy(alpha = if (hovered) 0.45f else 0.25f)),
            )
            Column(Modifier.fillMaxSize().padding(horizontal = 14.dp, vertical = 10.dp)) {
                WindowDraggableArea(Modifier.fillMaxWidth()) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            "⧉ LomaTunes",
                            style = MaterialTheme.typography.labelLarge,
                            color = Color.White.copy(alpha = 0.85f),
                            modifier = Modifier.weight(1f),
                        )
                        IconButton(onClick = onReturnToMainWindow, modifier = Modifier.size(32.dp)) {
                            Text("⤢", color = Color.White, style = MaterialTheme.typography.titleMedium)
                        }
                        IconButton(onClick = onClose, modifier = Modifier.size(32.dp)) {
                            Icon(
                                LomaIcons.Close,
                                contentDescription = "Fechar miniplayer",
                                tint = Color.White,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }

                if (track == null) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text(
                            "Nenhuma música tocando",
                            style = MaterialTheme.typography.bodyMedium,
                            color = Color.White.copy(alpha = 0.8f),
                        )
                    }
                    return@Column
                }

                Spacer(Modifier.height(6.dp))
                Text(
                    track.title,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.Bold,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    state.errorMessage ?: track.artistDisplay,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (state.errorMessage != null) MaterialTheme.colorScheme.error
                    else Color.White.copy(alpha = 0.75f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                if (lyricsOpen) {
                    Spacer(Modifier.height(12.dp))
                    Box(Modifier.weight(1f).fillMaxWidth()) {
                        val result = lyrics
                        when {
                            lyricsLoading -> CircularProgressIndicator(
                                color = Color(0xFF1DB954),
                                modifier = Modifier.align(Alignment.Center).size(28.dp),
                            )
                            result == null || result.lines.isEmpty() -> Text(
                                "Letra não encontrada para esta faixa.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = Color.White.copy(alpha = 0.8f),
                            )
                            else -> {
                                val activeIndex = result.lines
                                    .indexOfLast { state.positionMs >= it.startMs }
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    result.lines.getOrNull(activeIndex)?.let { line ->
                                        Text(
                                            line.text,
                                            style = MaterialTheme.typography.titleMedium,
                                            fontWeight = FontWeight.Bold,
                                            color = Color(0xFF1DB954),
                                        )
                                    }
                                    result.lines.getOrNull(activeIndex + 1)?.let { line ->
                                        Text(
                                            line.text,
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = Color.White.copy(alpha = 0.7f),
                                        )
                                    }
                                    result.source?.let { source ->
                                        Text(
                                            "Fonte: $source",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = Color.White.copy(alpha = 0.55f),
                                        )
                                    }
                                }
                            }
                        }
                    }
                } else {
                    Spacer(Modifier.weight(1f))
                }

                // Controls and progress live on hover, as in the
                // current app; the lyrics toggle stays reachable
                // whenever lyrics are open so it can be closed.
                AnimatedVisibility(
                    visible = hovered || lyricsOpen,
                    enter = fadeIn(),
                    exit = fadeOut(),
                ) {
                    Column {
                        val sliderValue = scrubbing ?: state.progress
                        Slider(
                            value = sliderValue,
                            onValueChange = { scrubbing = it },
                            onValueChangeFinished = {
                                scrubbing?.let {
                                    controller.seekTo((it * state.durationMs).toLong())
                                }
                                scrubbing = null
                            },
                            colors = SliderDefaults.colors(
                                thumbColor = Color.White,
                                activeTrackColor = Color(0xFF1DB954),
                                inactiveTrackColor = Color.White.copy(alpha = 0.3f),
                            ),
                            modifier = Modifier.fillMaxWidth().height(28.dp),
                        )
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                formatMs(
                                    if (scrubbing != null) {
                                        (sliderValue * state.durationMs).toLong()
                                    } else {
                                        state.positionMs
                                    },
                                ),
                                style = MaterialTheme.typography.bodySmall,
                                color = Color.White.copy(alpha = 0.75f),
                            )
                            Text(
                                formatMs(state.durationMs),
                                style = MaterialTheme.typography.bodySmall,
                                color = Color.White.copy(alpha = 0.75f),
                            )
                        }
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            IconButton(onClick = { controller.previous() }) {
                                Icon(
                                    LomaIcons.SkipPrevious,
                                    contentDescription = "Anterior",
                                    tint = Color.White,
                                    modifier = Modifier.size(30.dp),
                                )
                            }
                            Spacer(Modifier.width(8.dp))
                            Box(
                                Modifier.size(52.dp).clip(CircleShape)
                                    .background(Color(0xFF1DB954))
                                    .clickable { controller.togglePlayPause() },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (state.isBuffering) {
                                    CircularProgressIndicator(
                                        color = Color.Black,
                                        modifier = Modifier.size(26.dp),
                                        strokeWidth = 3.dp,
                                    )
                                } else {
                                    Icon(
                                        if (state.isPlaying) LomaIcons.Pause
                                        else LomaIcons.PlayArrow,
                                        contentDescription = if (state.isPlaying) {
                                            "Pausar"
                                        } else {
                                            "Tocar"
                                        },
                                        tint = Color.Black,
                                        modifier = Modifier.size(32.dp),
                                    )
                                }
                            }
                            Spacer(Modifier.width(8.dp))
                            IconButton(onClick = { controller.next() }) {
                                Icon(
                                    LomaIcons.SkipNext,
                                    contentDescription = "Próxima",
                                    tint = Color.White,
                                    modifier = Modifier.size(30.dp),
                                )
                            }
                            Spacer(Modifier.width(8.dp))
                            IconButton(onClick = { onLyricsOpenChange(!lyricsOpen) }) {
                                Icon(
                                    LomaIcons.Lyrics,
                                    contentDescription = if (lyricsOpen) {
                                        "Ocultar letra"
                                    } else {
                                        "Mostrar letra"
                                    },
                                    tint = if (lyricsOpen) Color(0xFF1DB954) else Color.White,
                                    modifier = Modifier.size(26.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
