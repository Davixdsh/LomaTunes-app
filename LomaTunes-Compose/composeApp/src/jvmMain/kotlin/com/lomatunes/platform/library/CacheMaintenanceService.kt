/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.models.LomaTrack
import com.lomatunes.models.MediaKind
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** The four independently clearable caches shown in Profile. */
enum class CacheKind(val label: String) {
    LYRICS("Limpar cache de letras"),
    SONGS("Limpar cache de músicas"),
    VIDEOS("Limpar cache de videoclipes"),
    COVERS("Limpar cache de capas"),
}

data class CacheStats(
    val kind: CacheKind,
    val files: Int,
    val bytes: Long,
    val directory: String,
)

data class CacheClearResult(
    val kind: CacheKind,
    val removed: Int,
    val freedBytes: Long,
    val errors: List<String> = emptyList(),
) {
    val success: Boolean get() = errors.isEmpty()
}

/** One registered temporary media file (songs/videos expiry bookkeeping). */
data class CacheRegistryEntry(
    val key: String,
    val kind: MediaKind,
    val filePath: String,
    val fileSize: Long = 0L,
    val downloadedAt: Long = 0L,
    val lastUsedAt: Long = 0L,
    val used: Boolean = false,
    val inUse: Boolean = false,
) {
    internal fun toJson(): JsonObject = buildJsonObject {
        put("key", key)
        put("kind", kind.wire)
        put("filePath", filePath)
        put("fileSize", fileSize)
        put("downloadedAt", downloadedAt)
        put("lastUsedAt", lastUsedAt)
        put("used", used)
        put("inUse", inUse)
    }

    companion object {
        internal fun fromJson(item: JsonObject): CacheRegistryEntry? = CacheRegistryEntry(
            key = item.str("key") ?: return null,
            kind = if (item.str("kind") == MediaKind.VIDEO.wire) MediaKind.VIDEO else MediaKind.AUDIO,
            filePath = item.str("filePath") ?: return null,
            fileSize = item.long("fileSize") ?: 0L,
            downloadedAt = item.long("downloadedAt") ?: 0L,
            lastUsedAt = item.long("lastUsedAt") ?: 0L,
            used = item.bool("used"),
            inUse = item.bool("inUse"),
        )
    }
}

/**
 * Cache maintenance over the four cache directories (lyrics / songs /
 * videos / covers) plus the temporary-media expiry registry.
 *
 * Rules carried over from the current app:
 *  - each Profile button clears ONLY its own cache kind;
 *  - covers survive version updates — [clearUpdateCaches] clears lyrics,
 *    songs and videos but never covers;
 *  - used media expires after 3 days without use; preloaded-but-never-used
 *    versions are removed after a safety grace once they leave the current
 *    window (current track + next 3 + previous 2 are always protected);
 *  - nothing playing / being prepared is ever removed ([protectedPaths]
 *    plus registry in-use marks);
 *  - user data (playlists, favorites, history, offline downloads) is never
 *    touched: deletion is confined to the cache directories by canonical
 *    path check.
 */
class CacheMaintenanceService(
    private val paths: LibraryPaths,
    /** Paths currently playing/preparing; never deleted. */
    private val protectedPaths: () -> Set<String> = { emptySet() },
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private var registry: Map<String, CacheRegistryEntry> = emptyMap()
    private var loaded = false

    private val store get() = AtomicJsonStore(File(paths.libraryDir, "cache-registry.json"))

    suspend fun stats(): Map<CacheKind, CacheStats> = withContext(Dispatchers.IO) {
        CacheKind.entries.associateWith { kind ->
            val dir = paths.cacheDirFor(kind)
            var files = 0
            var bytes = 0L
            dir.walkTopDown().forEach { file ->
                if (file.isFile) {
                    files++
                    bytes += file.length()
                }
            }
            CacheStats(kind, files, bytes, dir.absolutePath)
        }
    }

    suspend fun stats(kind: CacheKind): CacheStats = stats().getValue(kind)

    /**
     * Delete the contents of exactly one cache directory (the directory
     * itself stays). Protected files are skipped.
     */
    suspend fun clear(kind: CacheKind): CacheClearResult {
        val result = withContext(Dispatchers.IO) {
            val dir = paths.cacheDirFor(kind)
            dir.mkdirs()
            val protected = protectedPaths().map { File(it).canonicalPath }.toSet()
            var removed = 0
            var freed = 0L
            val errors = mutableListOf<String>()
            // Deepest first so directories empty out before their own turn.
            dir.walkBottomUp().forEach { file ->
                if (file == dir) return@forEach
                if (file.isFile) {
                    if (file.canonicalPath in protected) return@forEach
                    val size = file.length()
                    if (file.delete()) {
                        removed++
                        freed += size
                    } else {
                        errors += file.name
                    }
                } else if (file.isDirectory) {
                    file.delete() // only succeeds when empty (no protected child)
                }
            }
            CacheClearResult(kind, removed, freed, errors)
        }
        if (kind == CacheKind.SONGS || kind == CacheKind.VIDEOS) {
            val mediaKind = if (kind == CacheKind.SONGS) MediaKind.AUDIO else MediaKind.VIDEO
            mutex.withLock {
                ensureLoadedLocked()
                registry = registry.filterValues {
                    it.kind != mediaKind || File(it.filePath).exists()
                }
                persistLocked()
            }
        }
        return result
    }

    suspend fun clearLyrics(): CacheClearResult = clear(CacheKind.LYRICS)
    suspend fun clearSongs(): CacheClearResult = clear(CacheKind.SONGS)
    suspend fun clearVideos(): CacheClearResult = clear(CacheKind.VIDEOS)
    suspend fun clearCovers(): CacheClearResult = clear(CacheKind.COVERS)

    /**
     * Update-time clearing: lyrics + songs + videos. Covers are kept (they
     * have their own Profile button) and user data is never touched.
     */
    suspend fun clearUpdateCaches(): List<CacheClearResult> = listOf(
        clear(CacheKind.LYRICS),
        clear(CacheKind.SONGS),
        clear(CacheKind.VIDEOS),
    )

    // ------------------------------------------------------ Expiry registry

    suspend fun refreshRegistry() {
        mutex.withLock { loadLocked() }
    }

    private suspend fun loadLocked() {
        val root = (store.read() as? AtomicJsonStore.ReadResult.Ok)?.root
        registry = root?.arr("entries")?.objects()
            ?.mapNotNull { CacheRegistryEntry.fromJson(it) }
            ?.associateBy { it.key } ?: emptyMap()
        loaded = true
    }

    private suspend fun ensureLoadedLocked() {
        if (!loaded) loadLocked()
    }

    private suspend fun persistLocked() {
        store.write(buildJsonObject {
            put("version", 1)
            putJsonArray("entries") { registry.values.forEach { add(it.toJson()) } }
        })
    }

    private fun keyFor(track: LomaTrack, kind: MediaKind): String = "${kind.wire}:${track.id}"

    /** Register (or refresh) a prepared temporary media file. */
    suspend fun register(track: LomaTrack, kind: MediaKind, filePath: String, fileSize: Long = 0L) {
        mutex.withLock {
            ensureLoadedLocked()
            val key = keyFor(track, kind)
            val previous = registry[key]
            val now = clock()
            registry = registry + (key to CacheRegistryEntry(
                key = key,
                kind = kind,
                filePath = filePath,
                fileSize = if (fileSize > 0) fileSize else File(filePath).length(),
                downloadedAt = previous?.downloadedAt ?: now,
                lastUsedAt = if (previous?.used == true) previous.lastUsedAt else now,
                used = previous?.used == true,
                inUse = previous?.inUse == true,
            ))
            persistLocked()
        }
    }

    suspend fun markUsed(track: LomaTrack, kind: MediaKind) =
        updateEntry(keyFor(track, kind)) { it.copy(used = true, lastUsedAt = clock(), inUse = true) }

    suspend fun markInUse(track: LomaTrack, kind: MediaKind) =
        updateEntry(keyFor(track, kind)) { it.copy(inUse = true) }

    suspend fun releaseInUse(track: LomaTrack, kind: MediaKind) =
        updateEntry(keyFor(track, kind)) { it.copy(inUse = false) }

    suspend fun forget(filePath: String) {
        mutex.withLock {
            ensureLoadedLocked()
            registry = registry.filterValues { it.filePath != filePath }
            persistLocked()
        }
    }

    private suspend fun updateEntry(
        key: String,
        transform: (CacheRegistryEntry) -> CacheRegistryEntry,
    ) {
        mutex.withLock {
            ensureLoadedLocked()
            registry[key]?.let { entry ->
                registry = registry + (key to transform(entry))
                persistLocked()
            }
        }
    }

    /**
     * Background expiry pass. [windowTracks]/[windowIndex] describe the
     * current queue: current + next 3 + previous 2 (both media kinds) are
     * protected, as are [extraProtectedPaths] and in-use entries. With no
     * window (app opening) never-used files get a much longer grace.
     * Returns (removed, freedBytes); never throws.
     */
    suspend fun runCleanup(
        windowTracks: List<LomaTrack> = emptyList(),
        windowIndex: Int = 0,
        hasWindow: Boolean = windowTracks.isNotEmpty(),
        extraProtectedPaths: Set<String> = emptySet(),
    ): Pair<Int, Long> {
        val now = clock()
        val protectedKeys = mutableSetOf<String>()
        if (hasWindow) {
            val from = maxOf(0, windowIndex - WINDOW_BACK)
            val to = minOf(windowTracks.lastIndex, windowIndex + WINDOW_AHEAD)
            for (index in from..to) {
                if (index !in windowTracks.indices) continue
                protectedKeys += keyFor(windowTracks[index], MediaKind.AUDIO)
                protectedKeys += keyFor(windowTracks[index], MediaKind.VIDEO)
            }
        }
        val protected = (protectedPaths() + extraProtectedPaths)
            .map { File(it).canonicalPath }.toSet()
        val unusedGrace = if (hasWindow) UNUSED_GRACE_MS else UNUSED_NO_WINDOW_MS

        val candidates = mutex.withLock {
            ensureLoadedLocked()
            registry.values.filter { entry ->
                if (entry.inUse || entry.key in protectedKeys) return@filter false
                if (File(entry.filePath).canonicalPath in protected) return@filter false
                val since = if (entry.used) {
                    entry.lastUsedAt.takeIf { it > 0 } ?: entry.downloadedAt
                } else {
                    entry.downloadedAt
                }
                if (entry.used) now - since > EXPIRY_MS else now - since > unusedGrace
            }
        }
        if (candidates.isEmpty()) return 0 to 0L

        val removedPaths = withContext(Dispatchers.IO) {
            candidates.mapNotNull { entry ->
                val file = File(entry.filePath).canonicalFile
                val underSongs = file.path.startsWith(
                    paths.songsCacheDir.canonicalPath + File.separator,
                )
                val underVideos = file.path.startsWith(
                    paths.videosCacheDir.canonicalPath + File.separator,
                )
                // Registry entries outside the media caches are dropped
                // from the registry but their files are never deleted here.
                if ((!underSongs && !underVideos) || !file.exists() || file.delete()) {
                    entry.filePath
                } else null
            }.toSet()
        }
        val freed = candidates.filter { it.filePath in removedPaths }.sumOf { it.fileSize }
        mutex.withLock {
            ensureLoadedLocked()
            registry = registry.filterValues { it.filePath !in removedPaths }
            persistLocked()
        }
        return removedPaths.size to freed
    }

    /** Quick check when opening the app (long grace for never-used files). */
    suspend fun startupCleanup(): Pair<Int, Long> =
        runCleanup(hasWindow = false)

    companion object {
        const val EXPIRY_MS: Long = 3L * 24 * 60 * 60 * 1000
        const val UNUSED_GRACE_MS: Long = 60L * 60 * 1000
        const val UNUSED_NO_WINDOW_MS: Long = 24L * 60 * 60 * 1000
        const val WINDOW_BACK: Int = 2
        const val WINDOW_AHEAD: Int = 3
    }
}
