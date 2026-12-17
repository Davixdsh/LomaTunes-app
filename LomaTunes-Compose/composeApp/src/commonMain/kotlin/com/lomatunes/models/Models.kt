package com.lomatunes.models

import kotlinx.serialization.json.JsonElement

/**
 * Shared domain models consumed by the Compose UI.
 *
 * They mirror the JSON produced by `ytdlp.main.request_json` /
 * `romanize_json` (see backend/README.md for the full action inventory).
 * Unknown provider fields are preserved verbatim in [LomaTrack.extra] /
 * [StreamSource.extra] so metadata is never silently dropped when the
 * Python side adds fields; known fields are typed.
 *
 * Signed stream URLs and HTTP headers are secrets-in-transit: they live in
 * [StreamSource] only for the player hand-off, its [StreamSource.toString]
 * is redacted, and nothing in this layer logs them.
 */

enum class SearchType(val wire: String) { MUSIC("music"), VIDEO("video") }

enum class MediaKind(val wire: String) { AUDIO("audio"), VIDEO("video") }

enum class AudioQuality(val wire: String) {
    LOW("low"), MEDIUM("medium"), HIGH("high"), BEST("best")
}

enum class VideoQuality(val wire: String, val height: Int) {
    P360("360p", 360), P480("480p", 480), P720("720p", 720),
    P1080("1080p", 1080), P1440("1440p", 1440)
}

/** Providers accepted by the Python `import_playlist` action. */
enum class PlaylistProvider(val wire: String) {
    YOUTUBE("youtube"),
    YOUTUBE_MUSIC("youtubeMusic"),
    DEEZER("deezer"),
    LISTENBRAINZ("listenbrainz")
}

data class LomaArtist(val name: String, val id: String? = null)

data class LomaAlbum(val name: String, val id: String? = null)

data class LomaThumbnail(
    val url: String,
    val width: Int? = null,
    val height: Int? = null
)

data class LomaTrack(
    /** Video id (11 chars for YouTube). Also the queue identity. */
    val id: String,
    val title: String,
    /** Display artist; never a channel/uploader id (Python guarantees). */
    val artist: String = "",
    val artists: List<LomaArtist> = emptyList(),
    val album: LomaAlbum? = null,
    /** Canonical watch URL (`uri`/`url`/`webpage_url` in Python payloads). */
    val uri: String = "",
    val artworkUrl: String? = null,
    val thumbnails: List<LomaThumbnail> = emptyList(),
    /** Seconds when known. Music search may send a "mm:ss" string instead;
     *  that lands in [durationText] and this stays null. */
    val durationSeconds: Double? = null,
    val durationText: String? = null,
    /** "youtube_music" for song search, "youtube" for video search/import. */
    val sourceName: String? = null,
    val resultType: String? = null,
    val videoType: String? = null,
    val channel: String? = null,
    val channelId: String? = null,
    val channelUrl: String? = null,
    val channelIsVerified: Boolean = false,
    val uploader: String? = null,
    val uploaderId: String? = null,
    val description: String? = null,
    val categories: List<String> = emptyList(),
    val tags: List<String> = emptyList(),
    val track: String? = null,
    val isLive: Boolean = false,
    val viewCount: Long? = null,
    val likeCount: Long? = null,
    val uploadDate: String? = null,
    /** Every other field Python sent, untouched. */
    val extra: Map<String, JsonElement> = emptyMap()
) {
    val artistDisplay: String
        get() = artist.ifBlank { artists.joinToString(", ") { it.name } }
}

data class SearchResult(
    val query: String,
    val tracks: List<LomaTrack>,
    val count: Int = tracks.size
)

data class ImportedPlaylist(
    val name: String,
    val tracks: List<LomaTrack>,
    val artworkUrl: String? = null,
    /** Entries the provider listed that were unavailable/unmatched. */
    val skipped: Int = 0,
    /** SHA-256 of the ordered track ids (Python `snapshot`). */
    val snapshot: String? = null
)

data class BackendStatus(
    val version: String,
    val pythonVersion: String,
    val platform: String,
    val ytDlpVersion: String?,
    val ytDlpInstalled: Boolean,
    val modules: Map<String, Boolean> = emptyMap()
)

/** One extraction attempt (Windows alternate-client retry diagnostics). */
data class ExtractionAttempt(
    val client: String,
    val code: String? = null,
    val success: Boolean = false,
    val ms: Long? = null,
    val probeStatus: Int? = null
)

/**
 * A playable source: either a signed remote [url] (with the exact
 * [httpHeaders] extraction used — the CDN rejects other user agents) or a
 * local [filePath] from `audio_file` / `video_file` / `offline_download`.
 * Exactly one of the two is set on success.
 */
data class StreamSource(
    val kind: MediaKind,
    val url: String? = null,
    val filePath: String? = null,
    val httpHeaders: Map<String, String> = emptyMap(),
    val mimeType: String? = null,
    val ext: String? = null,
    val container: String? = null,
    val protocol: String? = null,
    /** Extension the player should sniff by ("m3u8" for HLS, else [ext]). */
    val playbackExt: String? = null,
    val formatId: String? = null,
    val format: String? = null,
    val title: String? = null,
    val durationSeconds: Double? = null,
    val abrKbps: Double? = null,
    val acodec: String? = null,
    val vcodec: String? = null,
    val width: Int? = null,
    val height: Int? = null,
    val fps: Double? = null,
    val playerClient: String? = null,
    /** Windows only: CDN probe status of the signed URL (200/206 = ok). */
    val probeStatus: Int? = null,
    val extractionMs: Long? = null,
    val attempts: List<ExtractionAttempt> = emptyList(),
    val fromCache: Boolean = false,
    val fileSize: Long? = null,
    /** Offline download only. */
    val offline: Boolean = false,
    val artworkPath: String? = null,
    val downloadDir: String? = null,
    val extra: Map<String, JsonElement> = emptyMap()
) {
    val isLocalFile: Boolean get() = !filePath.isNullOrBlank()
    val isRemote: Boolean get() = !url.isNullOrBlank()

    /** Redacted: never print the signed URL or header values. */
    override fun toString(): String =
        "StreamSource(kind=$kind, remote=$isRemote, local=$isLocalFile, " +
            "ext=$ext, mime=$mimeType, protocol=$protocol, formatId=$formatId, " +
            "height=$height, abr=$abrKbps, client=$playerClient, " +
            "probe=$probeStatus, headers=${httpHeaders.keys})"
}

data class MediaFormat(
    val formatId: String,
    val ext: String? = null,
    val acodec: String? = null,
    val vcodec: String? = null,
    val abrKbps: Double? = null,
    val height: Int? = null,
    val resolution: String? = null,
    val fps: Double? = null,
    val quality: Double? = null,
    /** Human-readable, as formatted by Python ("12.3 MB" / "N/A"). */
    val filesizeText: String? = null,
    val extra: Map<String, JsonElement> = emptyMap()
)

/** `stream_info`: format lists whose entries carry their own signed URLs. */
data class StreamInfo(
    val title: String?,
    val durationSeconds: Double?,
    val thumbnail: String?,
    val audioFormats: List<StreamInfoFormat>,
    val videoFormats: List<StreamInfoFormat>
)

data class StreamInfoFormat(
    val formatId: String,
    val ext: String? = null,
    /** Signed URL — same redaction rule as [StreamSource.url]. */
    val url: String? = null,
    val filesize: Long? = null,
    val acodec: String? = null,
    val vcodec: String? = null,
    val abrKbps: Double? = null,
    val width: Int? = null,
    val height: Int? = null,
    val fps: Double? = null,
    val mimeType: String? = null
) {
    override fun toString(): String =
        "StreamInfoFormat(formatId=$formatId, ext=$ext, height=$height, abr=$abrKbps)"
}

data class CacheCleanupResult(
    val removed: List<String>,
    val errors: List<String>,
    val freedBytes: Long
)

data class RomanizationResult(
    /** Detected/selected language: ja, ko, zh, generic or original. */
    val language: String,
    val lines: List<String>
)

/**
 * Typed failure preserving the Python/native error contract
 * (`code`, `stage`, `source`, `exceptionClass`, sanitized message).
 * Messages coming from Python already have signed-URL queries stripped
 * (`stream._safe_message`); native layers must keep that guarantee.
 */
class LomaBackendException(
    val code: String,
    message: String,
    val stage: String? = null,
    val source: String? = null,
    val exceptionClass: String? = null,
    val provider: String? = null
) : Exception(message) {
    /** Codes where re-extracting (possibly with another client) can help. */
    val isRetryableExtraction: Boolean
        get() = code in RETRYABLE_CODES

    override fun toString(): String =
        "LomaBackendException(code=$code, stage=$stage, message=$message)"

    companion object {
        val RETRYABLE_CODES = setOf(
            "YTDLP_AUTH_REQUIRED",
            "YTDLP_PROVIDER_BLOCKED",
            "YTDLP_FORMAT_NOT_FOUND",
            "STREAM_URL_EXPIRED",
            "PLAYER_LOAD_ERROR"
        )
    }
}
