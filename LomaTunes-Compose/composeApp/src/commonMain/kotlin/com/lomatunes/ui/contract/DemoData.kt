/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.ui.contract

import com.lomatunes.domain.RepeatMode
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.MediaKind
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * Demo/stub implementations so the shell renders before the platform
 * backends are wired. They hold no network, account or InnerTube state:
 * search falls back to filtering these tracks only when no
 * [com.lomatunes.backend.YtDlpBackend] is supplied to `App(...)`.
 * Replace with the real repositories/controllers per platform.
 */

private fun demoTrack(id: String, title: String, artist: String, seconds: Double) =
    LomaTrack(
        id = id,
        title = title,
        artist = artist,
        uri = "https://www.youtube.com/watch?v=$id",
        durationSeconds = seconds,
        durationText = "${(seconds / 60).toInt()}:${(seconds % 60).toInt().toString().padStart(2, '0')}",
        sourceName = "demo",
    )

object DemoData {
    val tracks: List<LomaTrack> = listOf(
        demoTrack("demo0000001", "Meu Mix — faixa de demonstração", "LomaTunes", 214.0),
        demoTrack("demo0000002", "Capa em alta resolução", "Artista Exemplo", 187.0),
        demoTrack("demo0000003", "Karaokê palavra a palavra", "LomaLyricsEngine", 243.0),
        demoTrack("demo0000004", "Áudio ou videoclipe, mesma fila", "LomaTunes", 198.0),
        demoTrack("demo0000005", "Playlist offline-first", "Biblioteca", 176.0),
        demoTrack("demo0000006", "Recomendação pelo seu perfil", "Meu Mix", 221.0),
        demoTrack("demo0000007", "Letra no alfabeto original", "LomaLyricsEngine", 205.0),
        demoTrack("demo0000008", "Miniplayer flutuante", "LomaTunes", 169.0),
    )

    val playlists: List<LomaPlaylist> = listOf(
        LomaPlaylist("demo-pl-1", "Favoritas", tracks = tracks.take(4), isPinned = true),
        LomaPlaylist("demo-pl-2", "Para treinar", tracks = tracks.drop(2).take(4)),
        LomaPlaylist("demo-pl-3", "Descobertas da semana", tracks = tracks.drop(4)),
        LomaPlaylist("demo-pl-4", "Clipes", tracks = tracks.take(3)),
    )

    val homeSections: List<HomeSection> = listOf(
        HomeSection("Meu Mix", "Feito pelo seu perfil local", tracks = tracks.take(6)),
        HomeSection("Suas playlists", playlists = playlists),
        HomeSection("Tocadas recentemente", tracks = tracks.drop(2)),
        HomeSection("Para descobrir", "Sem repetir versões da mesma gravação", tracks = tracks.reversed()),
    )

    val lyrics: LyricsResult = LyricsResult(
        source = "Demonstração",
        lines = listOf(
            "Esta é uma letra de demonstração",
            "Sincronizada linha a linha",
            "E palavra a palavra quando há timing",
            "No verde do LomaTunes",
            "Sem inventar sílaba nenhuma",
            "Original antes da romanização",
            "Toque numa linha para buscar o trecho",
            "E a fila continua a mesma",
        ).mapIndexed { index, text ->
            val start = index * 4_000L
            val words = text.split(" ")
            LyricLine(
                startMs = start,
                endMs = start + 4_000L,
                text = text,
                words = words.mapIndexed { w, word ->
                    val wordStart = start + (4_000L * w / words.size)
                    LyricWord(wordStart, wordStart + 4_000L / words.size, word)
                },
            )
        },
    )
}

/** In-memory [UiPlaybackController]: UI-state only, produces no audio. */
class InMemoryUiPlaybackController : UiPlaybackController {
    private val _state = MutableStateFlow(PlayerUiState())
    override val state: StateFlow<PlayerUiState> = _state.asStateFlow()

    override fun play(track: LomaTrack, queue: List<LomaTrack>) {
        val safeQueue = queue.ifEmpty { listOf(track) }
        _state.update {
            it.copy(
                track = track,
                queue = safeQueue,
                queueIndex = safeQueue.indexOfFirst { t -> t.id == track.id }.coerceAtLeast(0),
                isPlaying = true,
                isBuffering = false,
                positionMs = 0L,
                durationMs = ((track.durationSeconds ?: 0.0) * 1000).toLong(),
                errorMessage = null,
            )
        }
    }

    override fun togglePlayPause() = _state.update { it.copy(isPlaying = !it.isPlaying) }

    override fun next() = step(+1)
    override fun previous() = step(-1)

    private fun step(delta: Int) {
        val current = _state.value
        if (current.queue.isEmpty()) return
        val nextIndex = when {
            current.repeat == RepeatMode.ONE -> current.queueIndex
            else -> (current.queueIndex + delta).let { raw ->
                if (current.repeat == RepeatMode.ALL) {
                    ((raw % current.queue.size) + current.queue.size) % current.queue.size
                } else {
                    raw.coerceIn(0, current.queue.lastIndex)
                }
            }
        }
        play(current.queue[nextIndex], current.queue)
    }

    override fun seekTo(positionMs: Long) =
        _state.update { it.copy(positionMs = positionMs.coerceIn(0L, it.durationMs.coerceAtLeast(0L))) }

    override fun setShuffle(enabled: Boolean) = _state.update { it.copy(shuffle = enabled) }

    override fun cycleRepeat() = _state.update {
        it.copy(
            repeat = when (it.repeat) {
                RepeatMode.OFF -> RepeatMode.ALL
                RepeatMode.ALL -> RepeatMode.ONE
                RepeatMode.ONE -> RepeatMode.OFF
            },
        )
    }

    override fun toggleLike() = _state.update { it.copy(liked = !it.liked) }

    override fun switchMediaKind(kind: MediaKind) = _state.update { it.copy(mediaKind = kind) }

    /** Demo clock; real controllers report position from the native player. */
    fun advanceBy(deltaMs: Long) {
        val current = _state.value
        if (!current.isPlaying || current.track == null) return
        val next = current.positionMs + deltaMs
        if (current.durationMs > 0 && next >= current.durationMs) next() else seekTo(next)
    }
}

class DemoLibraryRepository : LibraryRepository {
    override val playlists = MutableStateFlow(DemoData.playlists)
    override val favorites = MutableStateFlow(DemoData.tracks.take(4))
    override val history = MutableStateFlow(DemoData.tracks.drop(2).take(5))
    override val downloads = MutableStateFlow(DemoData.tracks.take(2))
    override suspend fun refresh() = Unit
}

class DemoLyricsRepository : LyricsRepository {
    override suspend fun lyrics(track: LomaTrack): LyricsResult = DemoData.lyrics
}

class DemoHomeRepository : HomeRepository {
    override suspend fun sections(): List<HomeSection> = DemoData.homeSections
}
