package com.lomatunes.backend

import com.lomatunes.models.AudioQuality
import com.lomatunes.models.BackendStatus
import com.lomatunes.models.CacheCleanupResult
import com.lomatunes.models.ExtractionAttempt
import com.lomatunes.models.ImportedPlaylist
import com.lomatunes.models.LomaAlbum
import com.lomatunes.models.LomaArtist
import com.lomatunes.models.LomaBackendException
import com.lomatunes.models.LomaThumbnail
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.MediaFormat
import com.lomatunes.models.MediaKind
import com.lomatunes.models.PlaylistProvider
import com.lomatunes.models.RomanizationResult
import com.lomatunes.models.SearchResult
import com.lomatunes.models.SearchType
import com.lomatunes.models.StreamInfo
import com.lomatunes.models.StreamInfoFormat
import com.lomatunes.models.StreamSource
import com.lomatunes.models.VideoQuality
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * Typed [YtDlpBackend] over any [PythonTransport]. All JSON shape
 * knowledge lives here, once, for both platforms. Parsing is tolerant:
 * Python payloads mix snake_case (yt-dlp) and camelCase (app fields),
 * durations arrive as seconds or "mm:ss", artists/albums as objects or
 * plain strings depending on the source. Unknown fields are preserved
 * in `extra` instead of being dropped.
 */
open class JsonYtDlpBackend(
    private val transport: PythonTransport
) : YtDlpBackend {

    override suspend fun status(): BackendStatus {
        val root = request("status", buildJsonObject {})
        val deps = root.obj("dependencies")?.obj("yt_dlp")
        return BackendStatus(
            version = root.str("version") ?: "",
            pythonVersion = root.str("python_version") ?: "",
            platform = root.str("platform") ?: "",
            ytDlpVersion = root.str("yt_dlp_version") ?: deps?.str("version"),
            ytDlpInstalled = deps?.bool("installed") ?: (root.str("yt_dlp_version") != null),
            modules = root.obj("modules")?.mapValues { (_, v) ->
                (v as? JsonPrimitive)?.booleanOrNull ?: false
            } ?: emptyMap()
        )
    }

    override suspend fun search(
        query: String,
        maxResults: Int,
        type: SearchType
    ): SearchResult {
        val root = request("search", buildJsonObject {
            put("query", query)
            put("maxResults", maxResults.coerceIn(1, 50))
            put("type", type.wire)
        })
        val tracks = (root.arr("tracks") ?: root.arr("results") ?: JsonArray(emptyList()))
            .mapNotNull { (it as? JsonObject)?.let(::parseTrack) }
            .map { track ->
                // The search type is the truth when Python omits
                // resultType (older video payloads): a Clipes result
                // is a video and a Músicas result is a catalog song.
                // Without this the clip matcher treats every video
                // result as catalog audio and finds no videoclipe.
                if (track.resultType != null) {
                    track
                } else when (type) {
                    SearchType.VIDEO -> track.copy(
                        resultType = "video",
                        sourceName = track.sourceName ?: "youtube",
                    )
                    SearchType.MUSIC -> track.copy(
                        resultType = "song",
                        sourceName = track.sourceName ?: "youtube_music",
                    )
                }
            }
        return SearchResult(
            query = root.str("query") ?: query,
            tracks = tracks,
            count = root.long("count")?.toInt() ?: tracks.size
        )
    }

    override suspend fun searchSuggestions(query: String, limit: Int): List<String> {
        if (query.trim().length < 2) return emptyList()
        val root = request("search_suggestions", buildJsonObject {
            put("query", query.trim())
            put("limit", limit.coerceIn(1, 10))
        })
        return root.arr("suggestions")?.mapNotNull {
            (it as? JsonPrimitive)?.content?.trim()?.takeIf(String::isNotEmpty)
        }?.distinctBy { it.lowercase() } ?: emptyList()
    }

    override suspend fun importPlaylist(
        provider: PlaylistProvider,
        id: String
    ): ImportedPlaylist {
        val root = request("import_playlist", buildJsonObject {
            put("provider", provider.wire)
            put("id", id.trim())
        })
        return ImportedPlaylist(
            name = root.str("name") ?: "Playlist importada",
            tracks = root.arr("tracks")
                ?.mapNotNull { (it as? JsonObject)?.let(::parseTrack) }
                ?: emptyList(),
            artworkUrl = root.str("artworkUrl"),
            skipped = root.long("skipped")?.toInt() ?: 0,
            snapshot = root.str("snapshot")
        )
    }

    override suspend fun info(url: String): LomaTrack {
        val root = request("info", buildJsonObject { put("url", url) })
        val info = root.obj("info") ?: throw backendError(root)
        return parseTrack(info)
    }

    override suspend fun audioFormats(url: String): List<MediaFormat> =
        formats("audio_formats", url)

    override suspend fun videoFormats(url: String): List<MediaFormat> =
        formats("video_formats", url)

    private suspend fun formats(action: String, url: String): List<MediaFormat> {
        val root = request(action, buildJsonObject { put("url", url) })
        return root.arr("formats")
            ?.mapNotNull { (it as? JsonObject)?.let(::parseFormat) }
            ?: emptyList()
    }

    override suspend fun streamUrl(
        url: String,
        formatId: String?,
        kind: MediaKind
    ): StreamSource = stream("stream_url", buildJsonObject {
        put("url", url)
        if (formatId != null) put("formatId", formatId)
        put("type", kind.wire)
    }, kind)

    override suspend fun audioStream(
        url: String,
        quality: AudioQuality,
        alternateClient: Boolean
    ): StreamSource = stream("audio_stream", buildJsonObject {
        put("url", url)
        put("quality", quality.wire)
        if (alternateClient) put("alternateClient", true)
    }, MediaKind.AUDIO)

    override suspend fun videoStream(
        url: String,
        quality: VideoQuality
    ): StreamSource = stream("video_stream", buildJsonObject {
        put("url", url)
        put("quality", quality.wire)
    }, MediaKind.VIDEO)

    override suspend fun streamInfo(url: String): StreamInfo {
        val root = request("stream_info", buildJsonObject { put("url", url) })
        fun list(key: String) = root.arr(key)
            ?.mapNotNull { (it as? JsonObject)?.let(::parseStreamInfoFormat) }
            ?: emptyList()
        return StreamInfo(
            title = root.str("title"),
            durationSeconds = root.durationSeconds("duration"),
            thumbnail = root.str("thumbnail"),
            audioFormats = list("audio_formats"),
            videoFormats = list("video_formats")
        )
    }

    override suspend fun audioFile(
        url: String,
        quality: AudioQuality,
        downloadDir: String?
    ): StreamSource = stream("audio_file", buildJsonObject {
        put("url", url)
        put("quality", quality.wire)
        if (downloadDir != null) put("downloadDir", downloadDir)
    }, MediaKind.AUDIO)

    override suspend fun videoFile(
        url: String,
        quality: VideoQuality,
        downloadDir: String?,
        ffmpegDir: String?
    ): StreamSource = stream("video_file", buildJsonObject {
        put("url", url)
        put("quality", quality.wire)
        if (downloadDir != null) put("downloadDir", downloadDir)
        if (ffmpegDir != null) put("ffmpegDir", ffmpegDir)
    }, MediaKind.VIDEO)

    override suspend fun offlineDownload(
        url: String,
        artworkUrl: String?,
        downloadDir: String?
    ): StreamSource = stream("offline_download", buildJsonObject {
        put("url", url)
        if (artworkUrl != null) put("artworkUrl", artworkUrl)
        if (downloadDir != null) put("downloadDir", downloadDir)
    }, MediaKind.AUDIO)

    override suspend fun cacheCleanup(files: List<String>): CacheCleanupResult {
        val root = request("cache_cleanup", buildJsonObject {
            putJsonArray("files") { files.forEach { add(JsonPrimitive(it)) } }
        })
        fun strings(key: String) = root.arr(key)?.mapNotNull {
            (it as? JsonPrimitive)?.content
        } ?: emptyList()
        return CacheCleanupResult(
            removed = strings("removed"),
            errors = strings("errors"),
            freedBytes = root.long("freedBytes") ?: 0L
        )
    }

    override suspend fun romanize(
        lines: List<String>,
        language: String
    ): RomanizationResult {
        val payload = buildJsonObject {
            putJsonArray("lines") { lines.forEach { add(JsonPrimitive(it)) } }
            put("language", language)
        }
        val root = parseObject(transport.romanizeJson(payload.toString()))
        if (root.bool("success") != true) throw backendError(root)
        return RomanizationResult(
            language = root.str("language") ?: language,
            lines = root.arr("lines")?.map {
                (it as? JsonPrimitive)?.content ?: ""
            } ?: emptyList()
        )
    }

    override suspend fun cancelCurrent() = transport.cancelCurrent()

    override suspend fun rawRequest(action: String, payload: JsonObject): JsonObject =
        parseObject(transport.requestJson(action, payload.toString()))

    override fun close() = transport.close()

    // -- internals ---------------------------------------------------------

    private suspend fun request(action: String, payload: JsonObject): JsonObject {
        val root = rawRequest(action, payload)
        if (root.bool("success") != true) throw backendError(root)
        return root
    }

    private suspend fun stream(
        action: String,
        payload: JsonObject,
        fallbackKind: MediaKind
    ): StreamSource = parseStreamSource(request(action, payload), fallbackKind)

    private fun parseObject(raw: String): JsonObject =
        try {
            Json.parseToJsonElement(raw) as? JsonObject
                ?: throw LomaBackendException(
                    "PYTHON_ERROR", "Resposta do backend não é um objeto JSON.",
                    stage = "PYTHON", exceptionClass = "JsonParseError"
                )
        } catch (error: LomaBackendException) {
            throw error
        } catch (error: Exception) {
            // Never include the raw payload: it may carry a signed URL.
            throw LomaBackendException(
                "PYTHON_ERROR", "Resposta do backend não pôde ser lida.",
                stage = "PYTHON", exceptionClass = error::class.simpleName
            )
        }

    private fun backendError(root: JsonObject): LomaBackendException =
        LomaBackendException(
            code = root.str("code") ?: "YTDLP_ERROR",
            message = root.str("error") ?: root.str("message")
                ?: "Erro desconhecido ao executar yt-dlp.",
            stage = root.str("stage"),
            source = root.str("source"),
            exceptionClass = root.str("exceptionClass"),
            provider = root.str("provider")
        )
}

// -- tolerant field access ---------------------------------------------------

internal fun JsonObject.str(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }
        ?.content?.takeIf { it.isNotEmpty() }

internal fun JsonObject.bool(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.booleanOrNull

internal fun JsonObject.long(key: String): Long? =
    (this[key] as? JsonPrimitive)?.longOrNull
        ?: (this[key] as? JsonPrimitive)?.doubleOrNull?.toLong()

internal fun JsonObject.double(key: String): Double? =
    (this[key] as? JsonPrimitive)?.doubleOrNull

internal fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

internal fun JsonObject.arr(key: String): JsonArray? = this[key] as? JsonArray

/** Duration as seconds (number), "mm:ss"/"hh:mm:ss" (string) or null. */
internal fun JsonObject.durationSeconds(key: String): Double? {
    val value = this[key] as? JsonPrimitive ?: return null
    value.doubleOrNull?.let { return it }
    val parts = value.content.split(":").map { it.toDoubleOrNull() ?: return null }
    return when (parts.size) {
        2 -> parts[0] * 60 + parts[1]
        3 -> parts[0] * 3600 + parts[1] * 60 + parts[2]
        else -> null
    }
}

private val TRACK_KEYS = setOf(
    "id", "videoId", "video_id", "title", "artist", "artists", "album", "uri",
    "url", "webpage_url", "artworkUrl", "thumbnail", "thumbnails", "duration",
    "duration_seconds", "sourceName", "resultType", "videoType", "channel",
    "channel_id", "channel_url", "channel_is_verified", "uploader",
    "uploader_id", "description", "categories", "tags", "track", "is_live",
    "live_status", "view_count", "like_count", "upload_date"
)

internal fun parseTrack(root: JsonObject): LomaTrack {
    val id = root.str("id") ?: root.str("videoId") ?: root.str("video_id") ?: ""
    val artists = root.arr("artists")?.mapNotNull { element ->
        when (element) {
            is JsonObject -> element.str("name")?.let {
                LomaArtist(it, element.str("id"))
            }
            is JsonPrimitive -> element.content.takeIf(String::isNotBlank)
                ?.let { LomaArtist(it) }
            else -> null
        }
    } ?: emptyList()
    val album = when (val raw = root["album"]) {
        is JsonObject -> raw.str("name")?.let { LomaAlbum(it, raw.str("id")) }
        is JsonPrimitive -> raw.content.takeIf(String::isNotBlank)
            ?.let { LomaAlbum(it) }
        else -> null
    }
    val thumbnails = root.arr("thumbnails")?.mapNotNull { element ->
        when (element) {
            is JsonObject -> element.str("url")?.let {
                LomaThumbnail(
                    it,
                    element.long("width")?.toInt(),
                    element.long("height")?.toInt()
                )
            }
            is JsonPrimitive -> element.content.takeIf(String::isNotBlank)
                ?.let { LomaThumbnail(it) }
            else -> null
        }
    } ?: emptyList()
    val durationText = (root["duration"] as? JsonPrimitive)
        ?.takeIf { it.doubleOrNull == null }?.content
    return LomaTrack(
        id = id,
        title = root.str("title") ?: "",
        artist = root.str("artist") ?: artists.joinToString(", ") { it.name },
        artists = artists,
        album = album,
        uri = root.str("uri") ?: root.str("url") ?: root.str("webpage_url")
            ?: if (id.isNotEmpty()) "https://www.youtube.com/watch?v=$id" else "",
        artworkUrl = root.str("artworkUrl") ?: root.str("thumbnail")
            ?: thumbnails.maxByOrNull {
                (it.width ?: 0).toLong() * (it.height ?: 0)
            }?.url,
        thumbnails = thumbnails,
        durationSeconds = root.durationSeconds("duration_seconds")
            ?: root.durationSeconds("duration"),
        durationText = durationText,
        sourceName = root.str("sourceName"),
        resultType = root.str("resultType"),
        videoType = root.str("videoType"),
        channel = root.str("channel"),
        channelId = root.str("channel_id"),
        channelUrl = root.str("channel_url"),
        channelIsVerified = root.bool("channel_is_verified") ?: false,
        uploader = root.str("uploader"),
        uploaderId = root.str("uploader_id"),
        description = root.str("description"),
        categories = root.arr("categories")?.mapNotNull {
            (it as? JsonPrimitive)?.content
        } ?: emptyList(),
        tags = root.arr("tags")?.mapNotNull {
            (it as? JsonPrimitive)?.content
        } ?: emptyList(),
        track = root.str("track"),
        // was_live is a past livestream recording: never the studio
        // clip/audio, same rejection as the RN matcher.
        isLive = (root.bool("is_live") ?: false) ||
            root.str("live_status") in setOf("is_live", "is_upcoming", "was_live"),
        viewCount = root.long("view_count"),
        likeCount = root.long("like_count"),
        uploadDate = root.str("upload_date"),
        extra = root.filterKeys { it !in TRACK_KEYS }
    )
}

private val STREAM_KEYS = setOf(
    "success", "url", "filePath", "http_headers", "mime_type", "ext",
    "container", "protocol", "playback_ext", "format_id", "format", "title",
    "duration", "abr", "acodec", "vcodec", "width", "height", "fps", "type",
    "player_client", "probe_status", "extraction_ms", "extraction_attempts",
    "fromCache", "fileSize", "offline", "artworkPath", "downloadDir", "_timing"
)

internal fun parseStreamSource(
    root: JsonObject,
    fallbackKind: MediaKind
): StreamSource {
    val kind = when (root.str("type")) {
        "video" -> MediaKind.VIDEO
        "audio" -> MediaKind.AUDIO
        else -> fallbackKind
    }
    val headers = root.obj("http_headers")?.mapValues { (_, value) ->
        (value as? JsonPrimitive)?.content ?: ""
    }?.filterValues { it.isNotEmpty() } ?: emptyMap()
    val attempts = root.arr("extraction_attempts")?.mapNotNull { element ->
        (element as? JsonObject)?.let {
            ExtractionAttempt(
                client = it.str("client") ?: "default",
                code = it.str("code"),
                success = it.bool("success") ?: false,
                ms = it.long("ms"),
                probeStatus = it.long("probe_status")?.toInt()
            )
        }
    } ?: emptyList()
    return StreamSource(
        kind = kind,
        url = root.str("url"),
        filePath = root.str("filePath"),
        httpHeaders = headers,
        mimeType = root.str("mime_type"),
        ext = root.str("ext"),
        container = root.str("container"),
        protocol = root.str("protocol"),
        playbackExt = root.str("playback_ext") ?: root.str("ext"),
        formatId = root.str("format_id"),
        format = root.str("format"),
        title = root.str("title"),
        durationSeconds = root.durationSeconds("duration"),
        abrKbps = root.double("abr"),
        acodec = root.str("acodec"),
        vcodec = root.str("vcodec"),
        width = root.long("width")?.toInt(),
        height = root.long("height")?.toInt(),
        fps = root.double("fps"),
        playerClient = root.str("player_client"),
        probeStatus = root.long("probe_status")?.toInt(),
        extractionMs = root.long("extraction_ms"),
        attempts = attempts,
        fromCache = root.bool("fromCache") ?: false,
        fileSize = root.long("fileSize"),
        offline = root.bool("offline") ?: false,
        artworkPath = root.str("artworkPath"),
        downloadDir = root.str("downloadDir"),
        extra = root.filterKeys { it !in STREAM_KEYS }
    )
}

private fun parseFormat(root: JsonObject): MediaFormat = MediaFormat(
    formatId = root.str("format_id") ?: "",
    ext = root.str("ext"),
    acodec = root.str("acodec"),
    vcodec = root.str("vcodec"),
    abrKbps = root.double("abr"),
    height = root.long("height")?.toInt(),
    resolution = root.str("resolution"),
    fps = root.double("fps"),
    quality = root.double("quality"),
    filesizeText = root.str("filesize"),
    extra = root.filterKeys {
        it !in setOf(
            "format_id", "ext", "acodec", "vcodec", "abr", "height",
            "resolution", "fps", "quality", "filesize"
        )
    }
)

private fun parseStreamInfoFormat(root: JsonObject): StreamInfoFormat =
    StreamInfoFormat(
        formatId = root.str("format_id") ?: "",
        ext = root.str("ext"),
        url = root.str("url"),
        filesize = root.long("filesize"),
        acodec = root.str("acodec"),
        vcodec = root.str("vcodec"),
        abrKbps = root.double("abr"),
        width = root.long("width")?.toInt(),
        height = root.long("height")?.toInt(),
        fps = root.double("fps"),
        mimeType = root.str("mime_type")
    )
