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

/**
 * Minimal UI-facing contracts for the Compose experiment.
 *
 * This is the ONLY seam between the visual layer (adapted from SimpMusic,
 * GPL-3.0) and LomaTunes itself: catalog/extraction stay behind
 * [com.lomatunes.backend.YtDlpBackend] (ytmusicapi + yt-dlp in Python),
 * playback behind [UiPlaybackController], a thin presenter over
 * com.lomatunes.player.PlaybackController + domain.QueueController, library/lyrics behind the repositories below.
 * No InnerTube, no SimpMusic domain/data modules, no account state here.
 */

/** The four Now Playing layouts SimpMusic ships, kept as a user choice. */
enum class NowPlayingStyle(val label: String) {
    SPOTIFY("Spotify"),
    APPLE_MUSIC("Apple Music"),
    SOUNDCLOUD("SoundCloud"),
    M3_EXPRESSIVE("Material 3 Expressive"),
}

data class PlayerUiState(
    val track: LomaTrack? = null,
    val queue: List<LomaTrack> = emptyList(),
    val queueIndex: Int = -1,
    val isPlaying: Boolean = false,
    val isBuffering: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val shuffle: Boolean = false,
    val repeat: RepeatMode = RepeatMode.OFF,
    val liked: Boolean = false,
    /** Audio vs. music-video version of the same recording (LomaTunes flip). */
    val mediaKind: MediaKind = MediaKind.AUDIO,
    val hasVideoVersion: Boolean = false,
    val errorMessage: String? = null,
) {
    val progress: Float
        get() = if (durationMs > 0) (positionMs.toFloat() / durationMs).coerceIn(0f, 1f) else 0f
}

/**
 * Playback as the UI sees it. Implementations own extraction (via
 * YtDlpBackend), the queue identity rules and URL renewal; the UI only
 * renders [state] and forwards intents. Position comes from the native
 * player, never from a UI clock.
 */
interface UiPlaybackController {
    val state: StateFlow<PlayerUiState>
    fun play(track: LomaTrack, queue: List<LomaTrack> = listOf(track))
    fun togglePlayPause()
    fun next()
    fun previous()
    fun seekTo(positionMs: Long)
    fun setShuffle(enabled: Boolean)
    fun cycleRepeat()
    fun toggleLike()
    /** Flip between the audio and the music-video version, same position. */
    fun switchMediaKind(kind: MediaKind)
}

data class LomaPlaylist(
    val id: String,
    val name: String,
    val artworkUrl: String? = null,
    val tracks: List<LomaTrack> = emptyList(),
    val isPinned: Boolean = false,
) {
    val trackCount: Int get() = tracks.size
}

data class HomeSection(
    val title: String,
    val subtitle: String? = null,
    val tracks: List<LomaTrack> = emptyList(),
    val playlists: List<LomaPlaylist> = emptyList(),
)

/** Offline-first library (AsyncStorage/Firebase in the current app). */
interface LibraryRepository {
    val playlists: StateFlow<List<LomaPlaylist>>
    val favorites: StateFlow<List<LomaTrack>>
    val history: StateFlow<List<LomaTrack>>
    val downloads: StateFlow<List<LomaTrack>>
    suspend fun refresh()
}

/** One timed lyric line; [words] carries word/syllable timing when known. */
data class LyricWord(val startMs: Long, val endMs: Long, val text: String)

data class LyricLine(
    val startMs: Long,
    val endMs: Long,
    val text: String,
    val words: List<LyricWord> = emptyList(),
    val translation: String? = null,
    val romanization: String? = null,
)

data class LyricsResult(
    val lines: List<LyricLine>,
    /** Provider credit shown under the lyrics ("Fonte: …"), as in LomaTunes. */
    val source: String? = null,
    val synced: Boolean = lines.any { it.endMs > it.startMs },
)

/**
 * How the solid-green karaoke fill advances inside a timed word/syllable
 * segment. The user picks this in Profile; it is persisted by the
 * platform layer (desktop Main) and restored on startup.
 */
enum class LyricsKaraokeMode(val label: String) {
    /** Green fills progressively inside the current segment. */
    PROGRESSIVE("Progressivo"),

    /** The whole current segment turns green as soon as it starts. */
    SEGMENT("Por segmento"),
}

/**
 * Process-wide karaoke-mode preference, observed by LyricsView so a
 * Profile change applies to the already-open player immediately,
 * without plumbing the preference through every screen between Profile
 * and Now Playing. This object only holds the current value: the
 * platform layer owns persistence (load on startup, save on change).
 */
object LyricsKaraokePreference {
    private val _mode = MutableStateFlow(LyricsKaraokeMode.PROGRESSIVE)
    val mode: StateFlow<LyricsKaraokeMode> = _mode.asStateFlow()

    fun setMode(mode: LyricsKaraokeMode) {
        _mode.value = mode
    }
}

/**
 * Lyrics seam for LomaLyricsEngine (syllable > word > line > plain,
 * original non-Latin script preferred, never invented syllable timing).
 */
interface LyricsRepository {
    suspend fun lyrics(track: LomaTrack): LyricsResult?
}

/** Home seam: recommendations ("Meu Mix", sections) from the local profile. */
interface HomeRepository {
    suspend fun sections(): List<HomeSection>
}
