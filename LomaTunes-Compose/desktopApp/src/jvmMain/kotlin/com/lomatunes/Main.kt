/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.focusable
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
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
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.loadImageBitmap
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.FrameWindowScope
import androidx.compose.ui.window.WindowPosition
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
import com.lomatunes.platform.library.SongFeedback
import com.lomatunes.platform.lyrics.LomaLyricsEngineRepository
import com.lomatunes.ui.screen.ProfileCacheKind
import com.lomatunes.ui.screen.ProfileScreen
import com.lomatunes.ui.screen.ProfileUiState
import com.lomatunes.player.WindowsMediaPlayerAdapter
import com.lomatunes.ui.component.LibraryActions
import com.lomatunes.ui.component.LocalLibraryActions
import com.lomatunes.ui.component.MiniPlayerCloseIcon
import com.lomatunes.ui.component.MiniPlayerLyricsIcon
import com.lomatunes.ui.component.MiniPlayerPlayPauseIcon
import com.lomatunes.ui.component.MiniPlayerSkipIcon
import com.lomatunes.ui.component.TrackArtwork
import com.lomatunes.ui.component.formatMs
import com.lomatunes.ui.contract.LyricsKaraokeMode
import com.lomatunes.ui.contract.LyricsKaraokePreference
import com.lomatunes.ui.contract.LyricsRepository
import com.lomatunes.ui.contract.LyricsResult
import com.lomatunes.ui.contract.RealUiPlaybackController
import com.lomatunes.ui.contract.UiPlaybackController
import com.lomatunes.ui.theme.LomaTheme
import java.awt.Frame
import java.awt.GraphicsEnvironment
import java.awt.Taskbar
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.io.File
import java.time.Instant
import javax.imageio.ImageIO
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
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

/**
 * Persisted karaoke fill mode (Profile choice): progressive inside the
 * syllable/word segment, or whole segment at once. Stored as a tiny
 * properties file in the app data directory, next to the lyrics and
 * cover caches; a missing or unreadable file means the progressive
 * default. LyricsView observes [LyricsKaraokePreference], so changing
 * the option in Profile applies to the open player immediately.
 */
private fun karaokeModeFile(dataDir: File): File =
    File(dataDir, "lyrics-preferences.properties")

private fun loadKaraokeMode(dataDir: File): LyricsKaraokeMode =
    runCatching {
        karaokeModeFile(dataDir).takeIf { it.isFile }
            ?.readLines()
            ?.firstOrNull { it.startsWith("karaokeMode=") }
            ?.substringAfter('=')
            ?.trim()
            ?.let { name ->
                LyricsKaraokeMode.entries.firstOrNull { it.name == name }
            }
    }.getOrNull() ?: LyricsKaraokeMode.PROGRESSIVE

private fun saveKaraokeMode(dataDir: File, mode: LyricsKaraokeMode) {
    runCatching {
        val file = karaokeModeFile(dataDir)
        file.parentFile?.mkdirs()
        val text = "karaokeMode=${mode.name}\n"
        val temp = File(file.parentFile, file.name + ".tmp")
        temp.writeText(text)
        if (!temp.renameTo(file)) {
            file.writeText(text)
            temp.delete()
        }
    }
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
        // Recommendation queue from the local profile (playlist songs
        // and the seed artist's famous songs first). Playlist starts
        // are closed queues and never reach this builder. Home uses
        // the same library as homeRepository, so Meu Mix/history
        // refresh as listening is recorded above. The miniplayer
        // button stays only in the below-player bar via
        // onOpenFloatingMiniPlayer; Now Playing gets no such button.
        recommendationQueue = { seed, existing ->
            library.recommendations
                .buildAutomaticQueue(seed, existing, limit = 10)
                .tracks
        },
    )
    val karaokeMode = loadKaraokeMode(runtime.dataDir)
    LyricsKaraokePreference.setMode(karaokeMode)
    log(runtime, "Lyrics karaoke mode: ${karaokeMode.name}")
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
        // Floating miniplayer exactly as the RN native window
        // (MiniPlayerWindow.cpp): 320x420, bottom-right of the work
        // area with a 16px margin, resizable by width 240..520 with
        // the height following as width + 100. Lyrics overlay the
        // cover; the window never resizes for them.
        val miniPlayerState = rememberWindowState(
            width = 320.dp,
            height = 420.dp,
            position = remember {
                val workArea = runCatching {
                    GraphicsEnvironment.getLocalGraphicsEnvironment()
                        .maximumWindowBounds
                }.getOrNull()
                if (workArea != null) {
                    WindowPosition.Absolute(
                        x = (workArea.x + workArea.width - 320 - 16).dp,
                        y = (workArea.y + workArea.height - 420 - 16).dp,
                    )
                } else {
                    WindowPosition.PlatformDefault
                }
            },
        )
        LaunchedEffect(miniPlayerState.size) {
            val width = miniPlayerState.size.width.value
                .coerceIn(240f, 520f)
            val target = DpSize(width.dp, (width + 100f).dp)
            if (miniPlayerState.size != target) {
                miniPlayerState.size = target
            }
        }
        // Write-side library services for the UI buttons (create/
        // import playlist, offline download, "Não recomendar", …),
        // provided through a CompositionLocal so App.kt/contracts
        // stay untouched. Every entry calls the existing
        // LibraryServices; nothing here is a stub.
        val libraryActions = remember(library) {
            LibraryActions(
                playlists = library.playlists,
                favorites = library.favorites,
                downloads = library.downloads,
                createPlaylist = { name, description ->
                    library.createPlaylist(name, description).id
                },
                importPlaylist = { provider, input, onSaving ->
                    val result = library.importPlaylist(provider, input, onSaving)
                    val title = if (result.existing) {
                        "Playlist já importada"
                    } else {
                        "Playlist importada"
                    }
                    val skipped = if (result.skipped > 0) {
                        " ${result.skipped} " +
                            if (result.skipped == 1) {
                                "faixa ficou de fora"
                            } else {
                                "faixas ficaram de fora"
                            } +
                            " por indisponibilidade ou falta de correspondência."
                    } else {
                        ""
                    }
                    "$title: ${result.name} · ${result.count} " +
                        (if (result.count == 1) "faixa" else "faixas") + "." + skipped
                },
                renamePlaylist = { playlistId, name ->
                    library.playlistsService.rename(playlistId, name)
                    library.scheduleSync()
                },
                deletePlaylist = { playlistId ->
                    library.deletePlaylist(playlistId)
                },
                setPlaylistPinned = { playlistId, pinned ->
                    library.playlistsService.setPinned(playlistId, pinned)
                    library.scheduleSync()
                },
                addToPlaylist = { playlistId, track ->
                    library.addToPlaylist(playlistId, track)
                },
                removeFromPlaylist = { playlistId, track ->
                    library.playlistsService.removeTrack(playlistId, track.id)
                    library.scheduleSync()
                },
                toggleFavorite = { track -> library.toggleFavorite(track) },
                setBlocked = { track, blocked ->
                    library.setFeedback(
                        track,
                        if (blocked) SongFeedback.BLOCKED else SongFeedback.NEUTRAL,
                    )
                },
                isBlocked = { track ->
                    library.preferences.preferencesFor(track).feedback ==
                        SongFeedback.BLOCKED
                },
                downloadTrack = { track ->
                    library.offline.downloadTrack(track)
                    Unit
                },
                downloadTracks = { tracks, onProgress ->
                    val result = library.offline.downloadTracks(tracks) { progress ->
                        onProgress(
                            minOf(progress.total, progress.index + 1),
                            progress.total,
                            progress.track.title,
                        )
                    }
                    val parts = mutableListOf<String>()
                    if (result.downloaded > 0) {
                        parts += "${result.downloaded} baixada(s)"
                    }
                    if (result.skipped > 0) {
                        parts += "${result.skipped} já estava(m) offline"
                    }
                    if (result.failed.isNotEmpty()) {
                        parts += "${result.failed.size} falhou(aram): " +
                            result.failed.first().second
                    }
                    if (parts.isEmpty()) {
                        "Nada para baixar."
                    } else {
                        "Download offline: " + parts.joinToString(" · ") + "."
                    }
                },
                removeDownload = { track ->
                    library.offline.removeDownload(track)
                    Unit
                },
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
            CompositionLocalProvider(LocalLibraryActions provides libraryActions) {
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
                    var profileState by remember {
                        mutableStateOf(
                            ProfileUiState(
                                loading = true,
                                versionLabel = "0.3.4",
                                karaokeMode = LyricsKaraokePreference.mode.value,
                            ),
                        )
                    }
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
                                karaokeMode = LyricsKaraokePreference.mode.value,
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
                        onKaraokeModeChange = { mode ->
                            // Apply live (LyricsView observes the
                            // preference) and persist for next launch.
                            LyricsKaraokePreference.setMode(mode)
                            saveKaraokeMode(runtime.dataDir, mode)
                            profileState = profileState.copy(karaokeMode = mode)
                        },
                    )
                },
            )
            }
        }

        if (miniPlayerOpen) {
            Window(
                onCloseRequest = { miniPlayerOpen = false },
                title = "LomaTunes Miniplayer",
                state = miniPlayerState,
                icon = appIcon?.painter,
                undecorated = true,
                resizable = true,
                alwaysOnTop = true,
            ) {
                SideEffect { applyWindowIcon(window, appIcon) }
                LomaTheme {
                    FloatingMiniPlayer(
                        controller = playback,
                        lyricsRepository = lyricsRepository,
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
 * Floating always-on-top miniplayer, reimplemented from the RN app's
 * native window (LomaTunes-app-for-Windows/native/LomaTunesMiniPlayer/
 * MiniPlayerWindow.cpp) with its exact layout and glyphs:
 *
 * - borderless 320x420 window (see the Window call), #121212, cover
 *   square inset by a 14dp margin with 10dp corners, title (19sp
 *   bold) and artist (15sp, #B3B3B3) under the cover;
 * - hover reveals a black 47% veil over the cover with previous/next
 *   (bar+triangle) at ±64dp, a 60dp white play disc with black glyph,
 *   and close X / lyrics-lines buttons at the cover's top-right
 *   (lyrics lines green #1DB954 while lyrics are open);
 * - progress sits at the cover's bottom edge: thin white line always,
 *   thicker with position/duration times on hover, clickable to seek
 *   either way;
 * - optional synced lyrics overlay the cover on a #121212 84% veil:
 *   five centred lines, the active one 19sp bold with the green
 *   karaoke fill advancing word by word, neighbours dimmed; plain
 *   lyrics / "Buscando letra…" / "Letra indisponível" as fallbacks;
 * - drag anywhere except the buttons/progress, double-click brings
 *   the main window forward. Same playback controller and lyrics
 *   repository as the main window — opening, closing or seeking here
 *   never restarts the track, queue or position.
 */
@Composable
private fun FrameWindowScope.FloatingMiniPlayer(
    controller: UiPlaybackController,
    lyricsRepository: LyricsRepository,
    onClose: () -> Unit,
    onReturnToMainWindow: () -> Unit,
) {
    val state by controller.state.collectAsState()
    val track = state.track
    val hoverSource = remember { MutableInteractionSource() }
    val hovered by hoverSource.collectIsHoveredAsState()
    var lyricsOpen by remember { mutableStateOf(false) }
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
    // Interpolated position on the native 33ms tick, so the progress
    // line and karaoke fill move smoothly between player updates
    // (capped at the duration, as in InterpolatedPosition).
    var displayPositionMs by remember(track?.id) { mutableStateOf(state.positionMs) }
    LaunchedEffect(state.positionMs, state.isPlaying, track?.id) {
        displayPositionMs = state.positionMs
        while (state.isPlaying) {
            delay(33)
            displayPositionMs = minOf(
                displayPositionMs + 33,
                state.durationMs.coerceAtLeast(displayPositionMs),
            )
        }
    }
    val progress = if (state.durationMs > 0) {
        (displayPositionMs.toFloat() / state.durationMs).coerceIn(0f, 1f)
    } else {
        0f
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
        shape = RoundedCornerShape(0.dp),
    ) {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val scale = maxOf(0.7f, maxWidth.value / 320f)
            val margin = (14f * scale).dp
            val coverSize = minOf(
                maxWidth - margin * 2,
                maxHeight - (86f * scale).dp - margin,
            ).coerceAtLeast(80.dp)

            // Draggable body (cover + title/artist), double-click
            // returns to the main window — HTCAPTION / WM_NCLBUTTONDBLCLK
            // in the native window. Buttons and progress overlay this.
            WindowDraggableArea(Modifier.fillMaxSize()) {
                Column(
                    Modifier.fillMaxSize()
                        .pointerInput(Unit) {
                            detectTapGestures(
                                onDoubleTap = { onReturnToMainWindow() },
                            )
                        },
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Spacer(Modifier.height(margin))
                    Box(
                        Modifier.size(coverSize)
                            .clip(RoundedCornerShape((10f * scale).dp))
                            .background(Color(0xFF282828)),
                    ) {
                        if (track != null) {
                            TrackArtwork(
                                track,
                                Modifier.fillMaxSize(),
                                shape = RoundedCornerShape((10f * scale).dp),
                            )
                        }
                        if (lyricsOpen) {
                            Box(
                                Modifier.fillMaxSize()
                                    .background(Color(0xFF121212).copy(alpha = 0.84f)),
                            )
                            MiniPlayerLyrics(
                                lyrics = lyrics,
                                loading = lyricsLoading,
                                positionMs = displayPositionMs,
                                scale = scale,
                                modifier = Modifier.fillMaxSize()
                                    .padding(
                                        start = (18f * scale).dp,
                                        end = (18f * scale).dp,
                                        top = (44f * scale).dp,
                                        bottom = (32f * scale).dp,
                                    ),
                            )
                        }
                        if (hovered) {
                            Box(
                                Modifier.fillMaxSize()
                                    .background(Color.Black.copy(alpha = 120f / 255f)),
                            )
                        }
                    }
                    Spacer(Modifier.height((10f * scale).dp))
                    Column(
                        Modifier.width(coverSize),
                    ) {
                        Text(
                            track?.title ?: "Nenhuma música tocando",
                            fontSize = (19f * scale).sp,
                            fontWeight = FontWeight.Bold,
                            color = Color.White,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.height((2f * scale).dp))
                        Text(
                            state.errorMessage ?: track?.artistDisplay ?: "",
                            fontSize = (15f * scale).sp,
                            color = if (state.errorMessage != null) {
                                MaterialTheme.colorScheme.error
                            } else {
                                Color(0xFFB3B3B3)
                            },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            // Hover controls over the cover (native hit rects:
            // play radius 30, previous/next radius 20 at ±64,
            // close/lyrics radius 15 at the top-right).
            if (hovered && track != null) {
                val coverTop = margin
                val centerY = coverTop + coverSize / 2
                IconButton(
                    onClick = { controller.previous() },
                    modifier = Modifier
                        .offset(
                            x = maxWidth / 2 - (64f * scale).dp - (20f * scale).dp,
                            y = centerY - (20f * scale).dp,
                        )
                        .size((40f * scale).dp),
                ) {
                    MiniPlayerSkipIcon(
                        forward = false,
                        color = Color.White,
                        modifier = Modifier.size((26f * scale).dp),
                    )
                }
                Box(
                    Modifier
                        .offset(
                            x = maxWidth / 2 - (30f * scale).dp,
                            y = centerY - (30f * scale).dp,
                        )
                        .size((60f * scale).dp)
                        .clip(CircleShape)
                        .background(Color.White)
                        .clickable { controller.togglePlayPause() },
                    contentAlignment = Alignment.Center,
                ) {
                    MiniPlayerPlayPauseIcon(
                        isPlaying = state.isPlaying,
                        color = Color.Black,
                        modifier = Modifier.size((32f * scale).dp),
                    )
                }
                IconButton(
                    onClick = { controller.next() },
                    modifier = Modifier
                        .offset(
                            x = maxWidth / 2 + (64f * scale).dp - (20f * scale).dp,
                            y = centerY - (20f * scale).dp,
                        )
                        .size((40f * scale).dp),
                ) {
                    MiniPlayerSkipIcon(
                        forward = true,
                        color = Color.White,
                        modifier = Modifier.size((26f * scale).dp),
                    )
                }
                val coverRight = (maxWidth - coverSize) / 2 + coverSize
                IconButton(
                    onClick = { lyricsOpen = !lyricsOpen },
                    modifier = Modifier
                        .offset(
                            x = coverRight - (56f * scale).dp - (15f * scale).dp,
                            y = coverTop + (20f * scale).dp - (15f * scale).dp,
                        )
                        .size((30f * scale).dp),
                ) {
                    MiniPlayerLyricsIcon(
                        color = if (lyricsOpen) Color(0xFF1DB954) else Color.White,
                        modifier = Modifier.size((24f * scale).dp),
                    )
                }
                IconButton(
                    onClick = onClose,
                    modifier = Modifier
                        .offset(
                            x = coverRight - (20f * scale).dp - (15f * scale).dp,
                            y = coverTop + (20f * scale).dp - (15f * scale).dp,
                        )
                        .size((30f * scale).dp),
                ) {
                    MiniPlayerCloseIcon(
                        color = Color.White,
                        modifier = Modifier.size((24f * scale).dp),
                    )
                }
            }

            // Progress at the cover's bottom edge: thin always,
            // thicker with times on hover, clickable to seek.
            if (track != null) {
                val coverLeft = (maxWidth - coverSize) / 2
                val coverBottom = margin + coverSize
                if (hovered) {
                    Text(
                        formatMs(displayPositionMs),
                        fontSize = (12f * scale).sp,
                        color = Color.White,
                        modifier = Modifier.offset(
                            x = coverLeft + 2.dp,
                            y = coverBottom - (32f * scale).dp,
                        ),
                    )
                    Text(
                        formatMs(state.durationMs),
                        fontSize = (12f * scale).sp,
                        color = Color.White,
                        textAlign = TextAlign.End,
                        modifier = Modifier
                            .offset(
                                x = coverLeft + coverSize - (62f * scale).dp,
                                y = coverBottom - (32f * scale).dp,
                            )
                            .width((60f * scale).dp),
                    )
                }
                Box(
                    Modifier
                        .offset(
                            x = coverLeft,
                            y = coverBottom - (if (hovered) 16f else 10f).dp * scale,
                        )
                        .width(coverSize)
                        .height((if (hovered) 16f else 10f).dp * scale)
                        .pointerInput(state.durationMs) {
                            detectTapGestures { offset ->
                                if (state.durationMs > 0 && size.width > 0) {
                                    controller.seekTo(
                                        (offset.x / size.width * state.durationMs)
                                            .toLong()
                                            .coerceIn(0L, state.durationMs),
                                    )
                                }
                            }
                        },
                    contentAlignment = Alignment.BottomCenter,
                ) {
                    Box(
                        Modifier.fillMaxWidth()
                            .height((if (hovered) 4f else 3f).dp * scale)
                            .offset(y = -(if (hovered) 10f else 2f).dp * scale)
                            .background(Color.White.copy(alpha = 120f / 255f)),
                    ) {
                        Box(
                            Modifier.fillMaxWidth(progress)
                                .height((if (hovered) 4f else 3f).dp * scale)
                                .background(Color.White),
                        )
                    }
                }
            }
        }
    }
}

/**
 * Synced lyrics over the cover, as PaintLyrics/PaintKaraokeLine in
 * the native window: five centred lines around the active one, the
 * active line bold with the solid-green #1DB954 fill advancing word
 * by word on the same clock as the progress line, neighbours dimmed.
 * Unsynced lyrics show as plain centred text.
 */
@Composable
private fun MiniPlayerLyrics(
    lyrics: LyricsResult?,
    loading: Boolean,
    positionMs: Long,
    scale: Float,
    modifier: Modifier = Modifier,
) {
    val activeFontSize = (19f * scale).sp
    val dimFontSize = (16f * scale).sp
    Box(modifier, contentAlignment = Alignment.Center) {
        val result = lyrics
        when {
            loading -> Text(
                "Buscando letra…",
                fontSize = dimFontSize,
                color = Color.White.copy(alpha = 160f / 255f),
                textAlign = TextAlign.Center,
            )
            result == null || result.lines.isEmpty() -> Text(
                "Letra indisponível",
                fontSize = dimFontSize,
                color = Color.White.copy(alpha = 160f / 255f),
                textAlign = TextAlign.Center,
            )
            !result.synced -> Text(
                result.lines.joinToString("\n") { it.text },
                fontSize = dimFontSize,
                color = Color.White.copy(alpha = 160f / 255f),
                textAlign = TextAlign.Center,
                overflow = TextOverflow.Ellipsis,
            )
            else -> {
                val activeIndex = result.lines
                    .indexOfLast { positionMs >= it.startMs - 50 }
                Column(
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    if (activeIndex < 0) {
                        Text(
                            result.lines.first().text,
                            fontSize = dimFontSize,
                            color = Color.White.copy(alpha = 160f / 255f),
                            textAlign = TextAlign.Center,
                            modifier = Modifier.height((52f * scale).dp)
                                .fillMaxWidth(),
                        )
                    }
                    for (offset in -2..2) {
                        val line = result.lines.getOrNull(activeIndex + offset)
                        Box(
                            Modifier.height((52f * scale).dp).fillMaxWidth(),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (line != null) {
                                if (offset == 0 && line.words.isNotEmpty()) {
                                    Text(
                                        buildAnnotatedString {
                                            line.words.forEachIndexed { index, word ->
                                                if (index > 0) append(" ")
                                                val sung = positionMs >= word.endMs ||
                                                    (word.endMs <= word.startMs &&
                                                        positionMs >= word.startMs)
                                                val singing = !sung &&
                                                    positionMs >= word.startMs
                                                val base = Color.White
                                                    .copy(alpha = 110f / 255f)
                                                when {
                                                    sung -> withStyle(
                                                        SpanStyle(
                                                            color = Color(0xFF1DB954),
                                                        ),
                                                    ) { append(word.text) }
                                                    singing &&
LyricsKaraokePreference.mode.value ==
                                                            LyricsKaraokeMode.PROGRESSIVE -> {
                                                        // Progressive fill
                                                        // inside the segment,
                                                        // as PaintKaraokeLine
                                                        // clips the green.
                                                        val fraction = (
                                                            (positionMs - word.startMs)
                                                                .toFloat() /
                                                                (word.endMs - word.startMs)
                                                                    .coerceAtLeast(1)
                                                            ).coerceIn(0f, 1f)
                                                        val greenChars = (
                                                            word.text.length * fraction
                                                            ).toInt()
                                                        withStyle(
                                                            SpanStyle(
                                                                color = Color(0xFF1DB954),
                                                            ),
                                                        ) {
                                                            append(
                                                                word.text.take(greenChars),
                                                            )
                                                        }
                                                        withStyle(
                                                            SpanStyle(color = base),
                                                        ) {
                                                            append(
                                                                word.text.drop(greenChars),
                                                            )
                                                        }
                                                    }
                                                    singing -> withStyle(
                                                        SpanStyle(
                                                            color = Color(0xFF1DB954),
                                                        ),
                                                    ) { append(word.text) }
                                                    else -> withStyle(
                                                        SpanStyle(color = base),
                                                    ) { append(word.text) }
                                                }
                                            }
                                        },
                                        fontSize = activeFontSize,
                                        fontWeight = FontWeight.Bold,
                                        textAlign = TextAlign.Center,
                                    )
                                } else {
                                    Text(
                                        line.text,
                                        fontSize = if (offset == 0) {
                                            activeFontSize
                                        } else {
                                            dimFontSize
                                        },
                                        fontWeight = if (offset == 0) {
                                            FontWeight.Bold
                                        } else {
                                            FontWeight.Normal
                                        },
                                        color = if (offset == 0) {
                                            Color.White
                                        } else {
                                            Color.White.copy(alpha = 160f / 255f)
                                        },
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
