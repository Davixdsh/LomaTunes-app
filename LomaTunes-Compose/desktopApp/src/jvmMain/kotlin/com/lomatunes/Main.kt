/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes

import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Window
import androidx.compose.ui.window.application
import androidx.compose.ui.window.rememberWindowState
import com.lomatunes.backend.WindowsYtDlpBackend
import com.lomatunes.models.SearchType
import com.lomatunes.platform.LrclibLyricsRepository
import com.lomatunes.platform.WindowsHomeRepository
import com.lomatunes.platform.WindowsLibraryRepository
import com.lomatunes.player.WindowsMediaPlayerAdapter
import com.lomatunes.ui.contract.RealUiPlaybackController
import java.io.File
import java.time.Instant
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
        val httpReady = runCatching { LrclibLyricsRepository() }
        httpReady.onSuccess { log(runtime, "http_client_ready=True") }
            .onFailure { log(runtime, "http_client_ready=False error=${it.javaClass.simpleName}: ${it.message}") }
        result.onSuccess { log(runtime, "[SEARCH] type=music success=true count=${it.tracks.size}") }
            .onFailure { log(runtime, "[SEARCH] type=music success=false error=${it.javaClass.simpleName}: ${it.message}") }
        if (status.isFailure || result.isFailure || httpReady.isFailure) kotlin.system.exitProcess(2)
        return
    }
    val library = WindowsLibraryRepository(runtime.dataDir)
    val playback = RealUiPlaybackController(
        backend = backend,
        adapter = WindowsMediaPlayerAdapter.create(nativeLibrary),
        onTrackStarted = library::recordHistory,
    )
    log(runtime, "Interface starting")
    application {
        val windowState = rememberWindowState(width = 1280.dp, height = 800.dp)
        Window(onCloseRequest = ::exitApplication, title = "LomaTunes", state = windowState) {
            App(
                backend = backend,
                playbackController = playback,
                homeRepository = WindowsHomeRepository(library),
                libraryRepository = library,
                lyricsRepository = LrclibLyricsRepository(),
            )
        }
    }
}
