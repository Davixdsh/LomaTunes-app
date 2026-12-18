/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.models.AudioQuality
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.MediaKind
import com.lomatunes.models.VideoQuality
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * One offline download: audio file + cover on disk (written by the Python
 * backend into the offline directory) plus a lyrics snapshot, so the song
 * plays with cover and lyrics with no internet. The registry is USER DATA,
 * not cache: cache maintenance never touches the offline directory.
 */
data class OfflineEntry(
    val key: String,
    val track: LomaTrack,
    val filePath: String,
    val artworkPath: String? = null,
    val ext: String? = null,
    val fileSize: Long = 0L,
    val downloadedAt: Long = 0L,
    /** Lyrics snapshot (opaque JSON from the lyrics engine), if fetched. */
    val lyrics: JsonElement? = null,
) {
    val fileExists: Boolean get() = File(filePath).isFile
    val fileUri: String get() = fileUriForPath(filePath)
    val artworkUri: String? get() = artworkPath?.let { fileUriForPath(it) }

    internal fun toJson(): JsonObject = buildJsonObject {
        put("key", key)
        put("track", TrackCodec.encode(track))
        put("filePath", filePath)
        artworkPath?.let { put("artworkPath", it) }
        ext?.let { put("ext", it) }
        put("fileSize", fileSize)
        put("downloadedAt", downloadedAt)
        lyrics?.let { put("lyrics", it) }
    }

    companion object {
        internal fun fromJson(item: JsonObject): OfflineEntry? {
            val track = item.obj("track")?.let { TrackCodec.decode(it) } ?: return null
            return OfflineEntry(
                key = item.str("key") ?: offlineTrackKey(track) ?: return null,
                track = track,
                filePath = item.str("filePath") ?: return null,
                artworkPath = item.str("artworkPath"),
                ext = item.str("ext"),
                fileSize = item.long("fileSize") ?: 0L,
                downloadedAt = item.long("downloadedAt") ?: 0L,
                lyrics = item["lyrics"],
            )
        }
    }
}

/** Stable registry key for a track (video id preferred, uri fallback). */
fun offlineTrackKey(track: LomaTrack?): String? {
    if (track == null) return null
    if (Regex("^[A-Za-z0-9_-]{6,}$").matches(track.id)) return "vid:${track.id}"
    if (track.uri.isNotBlank()) return "uri:${track.uri}"
    return null
}

/** `file:///` URI for a local path (Windows drive paths included). */
fun fileUriForPath(path: String): String {
    if (path.startsWith("file://", ignoreCase = true)) return path
    val normalized = path.replace('\\', '/')
    return if (normalized.startsWith("/")) "file://$normalized" else "file:///$normalized"
}

enum class OfflineDownloadStatus { DOWNLOADING, DOWNLOADED, SKIPPED, FAILED }

data class OfflineProgress(
    val index: Int,
    val total: Int,
    val track: LomaTrack,
    val status: OfflineDownloadStatus,
    val error: String? = null,
)

data class OfflineBatchResult(
    val downloaded: Int = 0,
    val skipped: Int = 0,
    val failed: List<Pair<LomaTrack, String>> = emptyList(),
)

/**
 * Offline downloads through [YtDlpBackend.offlineDownload] (audio + cover
 * into the offline library). Lyrics are fetched in parallel through the
 * [lyricsFetcher] callback when provided; lyrics/cover failures never fail
 * the audio download.
 */
class OfflineDownloadService(
    private val paths: LibraryPaths,
    private val backend: YtDlpBackend?,
    private val lyricsFetcher: suspend (LomaTrack) -> JsonElement? = { null },
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private var loaded = false
    private var registry: Map<String, OfflineEntry> = emptyMap()

    private val _entries = MutableStateFlow<List<OfflineEntry>>(emptyList())
    val entries: StateFlow<List<OfflineEntry>> = _entries.asStateFlow()

    private val _downloads = MutableStateFlow<List<LomaTrack>>(emptyList())
    /** Downloaded tracks (newest first) for the Library screen. */
    val downloads: StateFlow<List<LomaTrack>> = _downloads.asStateFlow()

    private val store get() = AtomicJsonStore(File(paths.libraryDir, "offline-registry.json"))

    suspend fun refresh() {
        mutex.withLock { loadLocked() }
    }

    private suspend fun loadLocked() {
        val root = (store.read() as? AtomicJsonStore.ReadResult.Ok)?.root
        registry = root?.arr("entries")?.objects()
            ?.mapNotNull { OfflineEntry.fromJson(it) }
            ?.associateBy { it.key } ?: emptyMap()
        loaded = true
        publishLocked()
    }

    private suspend fun ensureLoadedLocked() {
        if (!loaded) loadLocked()
    }

    private fun publishLocked() {
        val sorted = registry.values.sortedByDescending { it.downloadedAt }
        _entries.value = sorted
        _downloads.value = sorted.map { it.track }
    }

    private suspend fun persistLocked() {
        store.write(buildJsonObject {
            put("version", 1)
            putJsonArray("entries") { registry.values.forEach { add(it.toJson()) } }
        })
        publishLocked()
    }

    suspend fun entryFor(track: LomaTrack): OfflineEntry? = mutex.withLock {
        ensureLoadedLocked()
        offlineTrackKey(track)?.let { registry[it] }
    }

    fun isDownloaded(track: LomaTrack): Boolean =
        offlineTrackKey(track)?.let { key ->
            _entries.value.firstOrNull { it.key == key }?.fileExists
        } == true

    /** Track enriched with its offline cover when downloaded. */
    suspend fun withOfflineData(track: LomaTrack): LomaTrack {
        val entry = entryFor(track)?.takeIf { it.fileExists } ?: return track
        return if (entry.artworkUri != null) {
            track.copy(artworkUrl = entry.artworkUri)
        } else track
    }

    /**
     * Download one track for offline. Already-downloaded tracks (file still
     * on disk) return the existing entry unless [force] re-downloads.
     */
    suspend fun downloadTrack(track: LomaTrack, force: Boolean = false): OfflineEntry {
        val key = offlineTrackKey(track)
            ?: throw IllegalArgumentException("Faixa sem identificação para download.")
        val existing = entryFor(track)
        if (!force && existing != null && existing.fileExists) return existing
        val activeBackend = backend
            ?: throw IllegalStateException("Download indisponível: backend não ligado.")
        paths.offlineDir.mkdirs()

        // Lyrics in parallel with the audio download, while online.
        var lyrics: JsonElement? = existing?.lyrics
        val source = withContext(Dispatchers.IO) {
            val lyricsJob = async {
                runCatching { lyricsFetcher(track) }.getOrNull()
            }
            val downloaded = activeBackend.offlineDownload(
                url = track.watchUrl(),
                artworkUrl = track.artworkUrl,
                downloadDir = paths.offlineDir.absolutePath,
            )
            lyricsJob.await()?.let { lyrics = it }
            downloaded
        }
        val filePath = source.filePath?.takeIf { it.isNotBlank() }
            ?: throw IllegalStateException("Falha ao baixar a música.")
        val entry = OfflineEntry(
            key = key,
            track = track,
            filePath = filePath,
            artworkPath = source.artworkPath,
            ext = source.ext,
            fileSize = source.fileSize ?: File(filePath).length(),
            downloadedAt = clock(),
            lyrics = lyrics,
        )
        mutex.withLock {
            ensureLoadedLocked()
            registry = registry + (key to entry)
            persistLocked()
        }
        return entry
    }

    /**
     * Download playlist tracks one by one (never parallel: one extraction
     * at a time keeps playback responsive), reporting progress.
     */
    suspend fun downloadTracks(
        tracks: List<LomaTrack>,
        onProgress: (OfflineProgress) -> Unit = {},
    ): OfflineBatchResult {
        var downloaded = 0
        var skipped = 0
        val failed = mutableListOf<Pair<LomaTrack, String>>()
        tracks.forEachIndexed { index, track ->
            onProgress(OfflineProgress(index, tracks.size, track, OfflineDownloadStatus.DOWNLOADING))
            val already = entryFor(track)?.fileExists == true
            try {
                downloadTrack(track)
                if (already) {
                    skipped++
                    onProgress(OfflineProgress(index + 1, tracks.size, track, OfflineDownloadStatus.SKIPPED))
                } else {
                    downloaded++
                    onProgress(OfflineProgress(index + 1, tracks.size, track, OfflineDownloadStatus.DOWNLOADED))
                }
            } catch (error: Exception) {
                val message = error.message ?: "Falha ao baixar a música."
                failed += track to message
                onProgress(
                    OfflineProgress(index + 1, tracks.size, track, OfflineDownloadStatus.FAILED, message),
                )
            }
        }
        return OfflineBatchResult(downloaded, skipped, failed)
    }

    /**
     * Remove a download from the registry and (by default) delete its
     * files — only files inside the offline directory are ever deleted.
     */
    suspend fun removeDownload(track: LomaTrack, deleteFiles: Boolean = true): Boolean {
        val key = offlineTrackKey(track) ?: return false
        val entry = mutex.withLock {
            ensureLoadedLocked()
            val found = registry[key]
            if (found != null) {
                registry = registry - key
                persistLocked()
            }
            found
        } ?: return false
        if (deleteFiles) {
            withContext(Dispatchers.IO) {
                deleteInsideOfflineDir(entry.filePath)
                entry.artworkPath?.let { deleteInsideOfflineDir(it) }
            }
        }
        return true
    }

    private fun deleteInsideOfflineDir(path: String) {
        val file = File(path).canonicalFile
        val root = paths.offlineDir.canonicalFile
        if (file.path.startsWith(root.path + File.separator)) file.delete()
    }

    fun totalBytes(): Long = _entries.value.sumOf { it.fileSize }
}

// ---------------------------------------------------------------------------
// Plain audio/video downloads (downloadService port): the backend calls are
// synchronous suspend functions, so records land as completed/failed and
// cancellation goes through the backend's cancelCurrent().
// ---------------------------------------------------------------------------

enum class DownloadStatus { DOWNLOADING, COMPLETED, FAILED, CANCELLED }

data class DownloadRecord(
    val id: String,
    val track: LomaTrack?,
    val kind: MediaKind,
    val filePath: String? = null,
    val status: DownloadStatus = DownloadStatus.DOWNLOADING,
    val fileSize: Long = 0L,
    val createdAt: Long = 0L,
    val completedAt: Long? = null,
    val error: String? = null,
) {
    internal fun toJson(): JsonObject = buildJsonObject {
        put("id", id)
        track?.let { put("track", TrackCodec.encode(it)) }
        put("kind", kind.wire)
        filePath?.let { put("filePath", it) }
        put("status", status.name)
        put("fileSize", fileSize)
        put("createdAt", createdAt)
        completedAt?.let { put("completedAt", it) }
        error?.let { put("error", it) }
    }

    companion object {
        internal fun fromJson(item: JsonObject): DownloadRecord? = DownloadRecord(
            id = item.str("id") ?: return null,
            track = item.obj("track")?.let { TrackCodec.decode(it) },
            kind = if (item.str("kind") == MediaKind.VIDEO.wire) MediaKind.VIDEO else MediaKind.AUDIO,
            filePath = item.str("filePath"),
            status = runCatching {
                DownloadStatus.valueOf(item.str("status") ?: DownloadStatus.FAILED.name)
            }.getOrDefault(DownloadStatus.FAILED),
            fileSize = item.long("fileSize") ?: 0L,
            createdAt = item.long("createdAt") ?: 0L,
            completedAt = item.long("completedAt"),
            error = item.str("error"),
        )
    }
}

class MediaDownloadService(
    private val paths: LibraryPaths,
    private val backend: YtDlpBackend?,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private var loaded = false

    private val _history = MutableStateFlow<List<DownloadRecord>>(emptyList())
    val history: StateFlow<List<DownloadRecord>> = _history.asStateFlow()

    private val _active = MutableStateFlow<Set<String>>(emptySet())
    val active: StateFlow<Set<String>> = _active.asStateFlow()

    private val store get() = AtomicJsonStore(File(paths.libraryDir, "download-history.json"))

    val isAvailable: Boolean get() = backend != null

    suspend fun refresh() {
        mutex.withLock { loadLocked() }
    }

    private suspend fun loadLocked() {
        val root = (store.read() as? AtomicJsonStore.ReadResult.Ok)?.root
        _history.value = root?.arr("downloads")?.objects()
            ?.mapNotNull { DownloadRecord.fromJson(it) }
            ?.sortedByDescending { it.createdAt } ?: emptyList()
        loaded = true
    }

    private suspend fun upsert(record: DownloadRecord) {
        mutex.withLock {
            if (!loaded) loadLocked()
            _history.value = (listOf(record) + _history.value.filterNot { it.id == record.id })
                .sortedByDescending { it.createdAt }
            store.write(buildJsonObject {
                put("version", 1)
                putJsonArray("downloads") { _history.value.forEach { add(it.toJson()) } }
            })
        }
    }

    suspend fun downloadAudio(
        track: LomaTrack,
        quality: AudioQuality = AudioQuality.HIGH,
        downloadDir: File = paths.songsCacheDir,
    ): DownloadRecord = download(track, MediaKind.AUDIO) { activeBackend ->
        activeBackend.audioFile(track.watchUrl(), quality, downloadDir.absolutePath)
    }

    suspend fun downloadVideo(
        track: LomaTrack,
        quality: VideoQuality = VideoQuality.P720,
        downloadDir: File = paths.videosCacheDir,
    ): DownloadRecord = download(track, MediaKind.VIDEO) { activeBackend ->
        activeBackend.videoFile(track.watchUrl(), quality, downloadDir.absolutePath)
    }

    private suspend fun download(
        track: LomaTrack,
        kind: MediaKind,
        fetch: suspend (YtDlpBackend) -> com.lomatunes.models.StreamSource,
    ): DownloadRecord {
        val activeBackend = backend
            ?: throw IllegalStateException("Download local ainda não está habilitado.")
        val id = "${kind.wire}:${track.id}:${clock()}"
        var record = DownloadRecord(id, track, kind, createdAt = clock())
        upsert(record)
        _active.value = _active.value + id
        record = try {
            val source = withContext(Dispatchers.IO) { fetch(activeBackend) }
            record.copy(
                filePath = source.filePath,
                status = DownloadStatus.COMPLETED,
                fileSize = source.fileSize
                    ?: source.filePath?.let { File(it).length() } ?: 0L,
                completedAt = clock(),
            )
        } catch (error: Exception) {
            record.copy(
                status = DownloadStatus.FAILED,
                completedAt = clock(),
                error = error.message ?: "Falha ao baixar.",
            )
        } finally {
            _active.value = _active.value - id
        }
        upsert(record)
        if (record.status == DownloadStatus.FAILED) {
            throw IllegalStateException(record.error ?: "Falha ao baixar.")
        }
        return record
    }

    /** Best-effort cancel of in-flight backend work (playback lane). */
    suspend fun cancelActive() {
        backend?.cancelCurrent()
    }

    suspend fun clearHistory() {
        mutex.withLock {
            _history.value = emptyList()
            loaded = true
            store.delete()
        }
    }
}
