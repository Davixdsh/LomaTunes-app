package com.lomatunes.backend

import com.lomatunes.models.AudioQuality
import com.lomatunes.models.BackendStatus
import com.lomatunes.models.CacheCleanupResult
import com.lomatunes.models.ImportedPlaylist
import com.lomatunes.models.LomaBackendException
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.MediaFormat
import com.lomatunes.models.MediaKind
import com.lomatunes.models.PlaylistProvider
import com.lomatunes.models.RomanizationResult
import com.lomatunes.models.SearchResult
import com.lomatunes.models.SearchType
import com.lomatunes.models.StreamInfo
import com.lomatunes.models.StreamSource
import com.lomatunes.models.VideoQuality
import kotlinx.serialization.json.JsonObject

/**
 * Complete contract over the local Python backend
 * (`ytdlp.main.request_json` + `romanize_json`), identical on Android
 * (Chaquopy) and Windows (embedded CPython via JNI/C ABI).
 *
 * Every method is a suspend function; failures throw
 * [LomaBackendException] with the Python/native `code` preserved.
 * Implementations run work on separated lanes (see [BackendLane]) so
 * catalog search can never occupy the worker that starts playback, and
 * romanization never delays either. Nothing here logs URLs, header
 * values, tokens or queries.
 */
interface YtDlpBackend {
    /** `status` — versions and dependency diagnostics (safe to log). */
    suspend fun status(): BackendStatus

    /** `search` — MUSIC = YouTube Music songs, VIDEO = regular YouTube. */
    suspend fun search(
        query: String,
        maxResults: Int = 15,
        type: SearchType = SearchType.MUSIC
    ): SearchResult

    /** `search_suggestions` — empty for queries shorter than 2 chars. */
    suspend fun searchSuggestions(query: String, limit: Int = 6): List<String>

    /** `import_playlist` — public/unlisted playlist by provider id. */
    suspend fun importPlaylist(provider: PlaylistProvider, id: String): ImportedPlaylist

    /** `info` — metadata for one watch URL. */
    suspend fun info(url: String): LomaTrack

    /** `audio_formats` / `video_formats` — format catalogue, no URLs. */
    suspend fun audioFormats(url: String): List<MediaFormat>
    suspend fun videoFormats(url: String): List<MediaFormat>

    /** `stream_url` — explicit format id, or default for [kind]. */
    suspend fun streamUrl(
        url: String,
        formatId: String? = null,
        kind: MediaKind = MediaKind.AUDIO
    ): StreamSource

    /**
     * `audio_stream` — signed audio URL + headers.
     * [alternateClient] (Windows) skips the default extraction client after
     * the player refused its URL; Android ignores it (re-extraction already
     * returns a freshly signed URL there).
     */
    suspend fun audioStream(
        url: String,
        quality: AudioQuality = AudioQuality.HIGH,
        alternateClient: Boolean = false
    ): StreamSource

    /** `video_stream` — one muxed progressive/HLS source (never DASH-only). */
    suspend fun videoStream(
        url: String,
        quality: VideoQuality = VideoQuality.P1080
    ): StreamSource

    /** `stream_info` — title/duration plus per-format signed URLs. */
    suspend fun streamInfo(url: String): StreamInfo

    /**
     * `audio_file` — download audio into the platform audio cache and
     * return the local file. [downloadDir] overrides the platform default.
     */
    suspend fun audioFile(
        url: String,
        quality: AudioQuality = AudioQuality.HIGH,
        downloadDir: String? = null
    ): StreamSource

    /**
     * `video_file` — download bestvideo+bestaudio merged to one MP4
     * (ffmpeg) into the platform video cache.
     */
    suspend fun videoFile(
        url: String,
        quality: VideoQuality = VideoQuality.P720,
        downloadDir: String? = null,
        ffmpegDir: String? = null
    ): StreamSource

    /**
     * `offline_download` — audio + cover into the offline library
     * (user data, never cache-cleaned).
     */
    suspend fun offlineDownload(
        url: String,
        artworkUrl: String? = null,
        downloadDir: String? = null
    ): StreamSource

    /**
     * `cache_cleanup` — physically delete cache files. Python only accepts
     * files whose parent dir is `audio_cache`/`video_cache`.
     */
    suspend fun cacheCleanup(files: List<String>): CacheCleanupResult

    /** `romanize_json` — offline reading aid; originals stay authoritative. */
    suspend fun romanize(
        lines: List<String>,
        language: String = "auto"
    ): RomanizationResult

    /**
     * Cancel queued/running playback-lane (and lyrics) work. Catalog
     * searches are deliberately untouched. Best effort: a yt-dlp network
     * call already running may finish in the background; its result is
     * discarded by generation checks in the caller.
     */
    suspend fun cancelCurrent()

    /**
     * Escape hatch: raw `request_json` for actions added to Python before
     * this contract grows a typed method. Returns the parsed object even
     * when `success` is false.
     */
    suspend fun rawRequest(action: String, payload: JsonObject): JsonObject

    /** Release executors/native handles. The backend is unusable after. */
    fun close()
}

/**
 * Work lanes shared by both platforms. Mirrors the existing native
 * schedulers: Android `YtDlpModule` (playback 1 / catalog 2 / lyrics 1)
 * and Windows `EmbeddedPython` (same lane sizes, priority inside lane).
 */
enum class BackendLane { PLAYBACK, CATALOG, LYRICS }

fun laneForAction(action: String, searchType: SearchType? = null): BackendLane =
    when (action) {
        // Catalog: never blocks extraction; music search is ytmusicapi HTTP.
        "search_suggestions", "import_playlist", "offline_download" -> BackendLane.CATALOG
        "search" -> if (searchType == SearchType.VIDEO) BackendLane.PLAYBACK
                    else BackendLane.CATALOG
        // Playback lane: extraction and everything the player waits on.
        // `status` rides it on Android (queued, never cancelling) and is
        // top priority in the Windows catalog lane; either way it must not
        // cancel in-flight work — transports handle that distinction.
        else -> BackendLane.PLAYBACK
    }

/**
 * Lowest platform boundary: JSON string in, JSON string out, exactly the
 * `request_json` / `romanize_json` contract. Platform implementations:
 * Chaquopy (Android), JNI over embedded CPython (Windows).
 */
interface PythonTransport {
    suspend fun requestJson(action: String, payloadJson: String): String
    suspend fun romanizeJson(payloadJson: String): String
    suspend fun cancelCurrent()
    fun close()
}
