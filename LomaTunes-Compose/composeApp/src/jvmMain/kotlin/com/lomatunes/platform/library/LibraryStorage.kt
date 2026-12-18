/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.models.LomaAlbum
import com.lomatunes.models.LomaArtist
import com.lomatunes.models.LomaThumbnail
import com.lomatunes.models.LomaTrack
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** Guest scope used while signed out / Firebase is not configured. */
const val GUEST_SCOPE: String = "guest"

/**
 * Filesystem layout for the library port.
 *
 * [dataDir] is user data (playlists, favorites, history, downloads registry,
 * recommendation profile, offline files) and is never cache-cleared.
 * [cacheDir] holds only disposable caches; the four cache kinds live in
 * separate sub-directories so each Profile button clears exactly one kind.
 * Covers deliberately survive update-time cache clearing (see
 * [CacheMaintenanceService.clearUpdateCaches]).
 */
data class LibraryPaths(
    val dataDir: File,
    val cacheDir: File = File(dataDir, "cache"),
    val offlineDir: File = File(dataDir, "offline"),
    val lyricsCacheDir: File = File(cacheDir, "lyrics"),
    val songsCacheDir: File = File(cacheDir, "audio_cache"),
    val videosCacheDir: File = File(cacheDir, "video_cache"),
    val coversCacheDir: File = File(cacheDir, "covers"),
) {
    /** Root for every JSON registry in this package. */
    val libraryDir: File get() = File(dataDir, "library")

    fun scopeDir(scope: String): File = File(libraryDir, scopeDirName(scope))

    fun cacheDirFor(kind: CacheKind): File = when (kind) {
        CacheKind.LYRICS -> lyricsCacheDir
        CacheKind.SONGS -> songsCacheDir
        CacheKind.VIDEOS -> videosCacheDir
        CacheKind.COVERS -> coversCacheDir
    }

    fun ensureDirs() {
        listOf(
            dataDir, libraryDir, offlineDir,
            lyricsCacheDir, songsCacheDir, videosCacheDir, coversCacheDir,
        ).forEach { it.mkdirs() }
    }

    companion object {
        /**
         * Collision-safe directory name for an account scope. Uids are
         * normally filename-safe; anything else is sanitized and a short
         * hash suffix keeps distinct scopes in distinct directories.
         */
        fun scopeDirName(scope: String): String {
            val clean = scope.trim().ifBlank { GUEST_SCOPE }
            if (clean == GUEST_SCOPE) return GUEST_SCOPE
            val safe = clean.replace(Regex("[^A-Za-z0-9._-]"), "_").take(48)
            return if (safe == clean) safe else "$safe-${sha256Hex(clean).take(12)}"
        }
    }
}

internal fun sha256Hex(value: String): String =
    MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(StandardCharsets.UTF_8))
        .joinToString("") { "%02x".format(it) }

/**
 * One JSON document on disk, written atomically (temp file + rename, with a
 * direct-write fallback for filesystems that refuse the rename). A corrupt
 * document is reported, never silently overwritten: callers decide whether
 * rebuilding is safe for their data.
 */
internal class AtomicJsonStore(val file: File) {
    private val mutex = Mutex()

    sealed interface ReadResult {
        data object Missing : ReadResult
        data object Corrupt : ReadResult
        data class Ok(val root: JsonObject) : ReadResult
    }

    suspend fun read(): ReadResult = mutex.withLock { readLocked() }

    fun readBlocking(): ReadResult = readLocked()

    private fun readLocked(): ReadResult {
        if (!file.isFile) return ReadResult.Missing
        return try {
            val parsed = Json.parseToJsonElement(file.readText(StandardCharsets.UTF_8))
            (parsed as? JsonObject)?.let { ReadResult.Ok(it) } ?: ReadResult.Corrupt
        } catch (_: Exception) {
            ReadResult.Corrupt
        }
    }

    suspend fun write(root: JsonObject) {
        mutex.withLock { withContext(Dispatchers.IO) { writeLocked(root) } }
    }

    fun writeBlocking(root: JsonObject) = writeLocked(root)

    private fun writeLocked(root: JsonObject) {
        file.parentFile?.mkdirs()
        val text = root.toString()
        val temp = File(file.parentFile, file.name + ".tmp")
        temp.writeText(text, StandardCharsets.UTF_8)
        if (!temp.renameTo(file)) {
            file.writeText(text, StandardCharsets.UTF_8)
            temp.delete()
        }
    }

    suspend fun delete() {
        mutex.withLock { withContext(Dispatchers.IO) { file.delete() } }
    }
}

// ---------------------------------------------------------------------------
// Small JSON accessors shared by the services in this package.
// ---------------------------------------------------------------------------

internal fun JsonObject.str(key: String): String? =
    (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() }

internal fun JsonObject.long(key: String): Long? =
    (this[key] as? JsonPrimitive)?.let { it.longOrNull ?: it.doubleOrNull?.toLong() }

internal fun JsonObject.double(key: String): Double? =
    (this[key] as? JsonPrimitive)?.doubleOrNull

internal fun JsonObject.bool(key: String): Boolean =
    (this[key] as? JsonPrimitive)?.booleanOrNull == true

internal fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

internal fun JsonObject.arr(key: String): JsonArray =
    (this[key] as? JsonArray) ?: JsonArray(emptyList())

internal fun JsonArray.objects(): List<JsonObject> = mapNotNull { it as? JsonObject }

internal fun JsonArray.strings(): List<String> =
    mapNotNull { (it as? JsonPrimitive)?.contentOrNull }

// ---------------------------------------------------------------------------
// Track codec. Tolerates the legacy JS/Firestore field spellings
// (videoId, thumbnail, duration as number or "mm:ss", album as a plain
// string) so cloud documents written by the React Native app still decode.
// ---------------------------------------------------------------------------

internal object TrackCodec {
    private val knownKeys = setOf(
        "id", "videoId", "title", "artist", "artists", "album", "uri", "url",
        "artworkUrl", "thumbnail", "thumbnails", "durationSeconds", "duration",
        "durationText", "sourceName", "source", "resultType", "videoType",
        "channel", "channelId", "channelUrl", "channelIsVerified", "uploader",
        "uploaderId", "description", "categories", "tags", "track", "isLive",
        "viewCount", "views", "likeCount", "uploadDate", "extra",
    )

    fun encode(track: LomaTrack): JsonObject = buildJsonObject {
        put("id", track.id)
        put("title", track.title)
        put("artist", track.artistDisplay)
        if (track.artists.isNotEmpty()) {
            putJsonArray("artists") {
                track.artists.forEach { artist ->
                    add(buildJsonObject {
                        put("name", artist.name)
                        artist.id?.let { put("id", it) }
                    })
                }
            }
        }
        track.album?.let { album ->
            putJsonObject("album") {
                put("name", album.name)
                album.id?.let { put("id", it) }
            }
        }
        put("uri", track.uri.ifBlank { "https://www.youtube.com/watch?v=${track.id}" })
        track.artworkUrl?.let { put("artworkUrl", it) }
        if (track.thumbnails.isNotEmpty()) {
            putJsonArray("thumbnails") {
                track.thumbnails.forEach { thumb ->
                    add(buildJsonObject {
                        put("url", thumb.url)
                        thumb.width?.let { put("width", it) }
                        thumb.height?.let { put("height", it) }
                    })
                }
            }
        }
        track.durationSeconds?.let { put("durationSeconds", it) }
        track.durationText?.let { put("durationText", it) }
        track.sourceName?.let { put("sourceName", it) }
        track.resultType?.let { put("resultType", it) }
        track.videoType?.let { put("videoType", it) }
        track.channel?.let { put("channel", it) }
        track.channelId?.let { put("channelId", it) }
        track.channelUrl?.let { put("channelUrl", it) }
        if (track.channelIsVerified) put("channelIsVerified", true)
        track.uploader?.let { put("uploader", it) }
        track.uploaderId?.let { put("uploaderId", it) }
        track.description?.let { put("description", it) }
        if (track.categories.isNotEmpty()) {
            putJsonArray("categories") { track.categories.forEach { add(JsonPrimitive(it)) } }
        }
        if (track.tags.isNotEmpty()) {
            putJsonArray("tags") { track.tags.forEach { add(JsonPrimitive(it)) } }
        }
        track.track?.let { put("track", it) }
        if (track.isLive) put("isLive", true)
        track.viewCount?.let { put("viewCount", it) }
        track.likeCount?.let { put("likeCount", it) }
        track.uploadDate?.let { put("uploadDate", it) }
        if (track.extra.isNotEmpty()) {
            putJsonObject("extra") { track.extra.forEach { (key, value) -> put(key, value) } }
        }
    }

    fun decode(item: JsonObject): LomaTrack? {
        val id = item.str("id") ?: item.str("videoId") ?: return null
        val title = item.str("title") ?: return null
        val artists = item.arr("artists").mapNotNull { element ->
            when (element) {
                is JsonObject -> element.str("name")?.let { LomaArtist(it, element.str("id")) }
                is JsonPrimitive -> element.contentOrNull?.let { LomaArtist(it) }
                else -> null
            }
        }
        val album = when (val raw = item["album"]) {
            is JsonObject -> raw.str("name")?.let { LomaAlbum(it, raw.str("id")) }
            is JsonPrimitive -> raw.contentOrNull?.takeIf { it.isNotBlank() }?.let { LomaAlbum(it) }
            else -> null
        }
        val durationSeconds = item.double("durationSeconds")
            ?: item.double("duration")?.takeIf { it > 0 }
        val durationText = item.str("durationText")
            ?: item.str("duration")?.takeIf { durationSeconds == null }
        val extra = LinkedHashMap<String, JsonElement>()
        item.obj("extra")?.forEach { (key, value) -> if (value !is JsonNull) extra[key] = value }
        // Preserve unknown provider fields instead of dropping them.
        item.forEach { (key, value) ->
            if (key !in knownKeys && value !is JsonNull && key !in extra) extra[key] = value
        }
        return LomaTrack(
            id = id,
            title = title,
            artist = item.str("artist") ?: "",
            artists = artists,
            album = album,
            uri = item.str("uri") ?: item.str("url")
                ?: "https://www.youtube.com/watch?v=$id",
            artworkUrl = item.str("artworkUrl") ?: item.str("thumbnail")
                ?: item.arr("thumbnails").objects().lastOrNull()?.str("url"),
            thumbnails = item.arr("thumbnails").objects().mapNotNull { thumb ->
                thumb.str("url")?.let {
                    LomaThumbnail(it, thumb.long("width")?.toInt(), thumb.long("height")?.toInt())
                }
            },
            durationSeconds = durationSeconds,
            durationText = durationText,
            sourceName = item.str("sourceName") ?: item.str("source"),
            resultType = item.str("resultType"),
            videoType = item.str("videoType"),
            channel = item.str("channel"),
            channelId = item.str("channelId"),
            channelUrl = item.str("channelUrl"),
            channelIsVerified = item.bool("channelIsVerified"),
            uploader = item.str("uploader"),
            uploaderId = item.str("uploaderId"),
            description = item.str("description"),
            categories = item.arr("categories").strings(),
            tags = item.arr("tags").strings(),
            track = item.str("track"),
            isLive = item.bool("isLive"),
            viewCount = item.long("viewCount") ?: item.long("views"),
            likeCount = item.long("likeCount"),
            uploadDate = item.str("uploadDate"),
            extra = extra,
        )
    }

    fun encodeList(tracks: List<LomaTrack>): JsonArray =
        JsonArray(tracks.map { encode(it) })

    fun decodeList(array: JsonArray): List<LomaTrack> =
        array.objects().mapNotNull { decode(it) }
}

/** Canonical watch URL for a track, whatever spelling it arrived with. */
fun LomaTrack.watchUrl(): String =
    uri.takeIf { it.startsWith("http://") || it.startsWith("https://") }
        ?: "https://www.youtube.com/watch?v=$id"
