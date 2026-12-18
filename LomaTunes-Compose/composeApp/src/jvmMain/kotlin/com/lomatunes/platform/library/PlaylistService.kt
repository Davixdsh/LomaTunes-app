/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.models.ImportedPlaylist
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.PlaylistProvider
import com.lomatunes.ui.contract.LomaPlaylist
import java.io.File
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * One stored playlist. Richer than the UI-facing [LomaPlaylist]: it carries
 * the sync/import bookkeeping the old playlistStore kept (pendingSync,
 * tombstone, import provenance). Local storage is the source of truth;
 * the cloud is an optional mirror that never deletes or overwrites local
 * data on failure.
 */
data class PlaylistRecord(
    val id: String,
    val name: String,
    val description: String = "",
    val artworkUrl: String? = null,
    val tracks: List<LomaTrack> = emptyList(),
    val isPinned: Boolean = false,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val importSource: String? = null,
    val sourceId: String? = null,
    val snapshot: String? = null,
    val pendingSync: Boolean = false,
    val deleted: Boolean = false,
    val deletedAt: Long? = null,
    val cloudSyncedAt: Long? = null,
) {
    fun toUiPlaylist(): LomaPlaylist = LomaPlaylist(
        id = id,
        name = name,
        artworkUrl = artworkUrl ?: tracks.firstOrNull { it.artworkUrl != null }?.artworkUrl,
        tracks = tracks,
        isPinned = isPinned,
    )

    internal fun toJson(): JsonObject = buildJsonObject {
        put("id", id)
        put("name", name)
        put("description", description)
        artworkUrl?.let { put("artworkUrl", it) }
        put("isPinned", isPinned)
        put("createdAt", createdAt)
        put("updatedAt", updatedAt)
        importSource?.let { put("importSource", it) }
        sourceId?.let { put("sourceId", it) }
        snapshot?.let { put("snapshot", it) }
        put("pendingSync", pendingSync)
        put("deleted", deleted)
        deletedAt?.let { put("deletedAt", it) }
        cloudSyncedAt?.let { put("cloudSyncedAt", it) }
        putJsonArray("tracks") { tracks.forEach { add(TrackCodec.encode(it)) } }
    }

    companion object {
        internal fun fromJson(item: JsonObject): PlaylistRecord? {
            val id = item.str("id") ?: return null
            return PlaylistRecord(
                id = id,
                name = item.str("name") ?: "",
                description = item.str("description") ?: "",
                artworkUrl = item.str("artworkUrl"),
                tracks = TrackCodec.decodeList(item.arr("tracks")),
                isPinned = item.bool("isPinned"),
                createdAt = item.long("createdAt") ?: 0L,
                updatedAt = item.long("updatedAt") ?: 0L,
                importSource = item.str("importSource"),
                sourceId = item.str("sourceId"),
                snapshot = item.str("snapshot"),
                pendingSync = item.bool("pendingSync"),
                deleted = item.bool("deleted"),
                deletedAt = item.long("deletedAt"),
                cloudSyncedAt = item.long("cloudSyncedAt"),
            )
        }
    }
}

/** Result of a playlist import (deterministic id: re-import is a no-op). */
data class PlaylistImportResult(
    val playlistId: String,
    val name: String,
    val count: Int,
    val skipped: Int = 0,
    val existing: Boolean = false,
)

/** Result of one cloud migration/sync round; local data is never lost. */
data class PlaylistSyncResult(
    val migrated: Int = 0,
    val skipped: Int = 0,
    val synced: Int = 0,
    val failed: Int = 0,
    val reason: String? = null,
)

/**
 * Backend seam for importing a public playlist. The integration layer
 * passes [YtDlpBackend.importPlaylist] (see [fromBackend]) or any callback
 * with the same shape; this service never talks to Python directly.
 */
fun interface PlaylistImporter {
    suspend fun import(provider: PlaylistProvider, id: String): ImportedPlaylist

    companion object {
        fun fromBackend(backend: YtDlpBackend): PlaylistImporter =
            PlaylistImporter { provider, id -> backend.importPlaylist(provider, id) }
    }
}

/**
 * Optional cloud mirror (Firebase REST implements this). [pull] returns
 * every cloud playlist with its tracks; [push] upserts the given records
 * (tombstones delete their cloud copy) and returns the ids that landed.
 * Implementations must throw on failure so pendingSync stays set.
 */
interface PlaylistCloudSync {
    suspend fun pull(uid: String): List<PlaylistRecord>
    suspend fun push(uid: String, records: List<PlaylistRecord>): Set<String>
}

/**
 * Offline-first playlists, scoped by account ("guest" while signed out,
 * otherwise the Firebase uid from [scopeProvider]).
 *
 * Guest playlists move into the account scope the first time a session
 * appears, so signing in never makes them disappear. Deleting under an
 * account keeps a tombstone until the cloud copy is deleted too; deleting
 * as guest purges immediately (no cloud copy can exist).
 */
class PlaylistService(
    private val paths: LibraryPaths,
    private val scopeProvider: () -> String = { GUEST_SCOPE },
    private val importer: PlaylistImporter? = null,
    private val cloudSync: PlaylistCloudSync? = null,
    /** Called with imported tracks so the profile can learn from them. */
    private val onImported: suspend (List<LomaTrack>) -> Unit = {},
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private var loadedScope: String? = null
    private var records: List<PlaylistRecord> = emptyList()
    private var cloudMigratedFor: String? = null
    private var corrupt = false

    private val _records = MutableStateFlow<List<PlaylistRecord>>(emptyList())
    /** Visible (non-deleted) records, pinned first, then most recent. */
    val playlistRecords: StateFlow<List<PlaylistRecord>> = _records.asStateFlow()

    private val _playlists = MutableStateFlow<List<LomaPlaylist>>(emptyList())
    val playlists: StateFlow<List<LomaPlaylist>> = _playlists.asStateFlow()

    private fun storeFor(scope: String) =
        AtomicJsonStore(File(paths.scopeDir(scope), "playlists.json"))

    private fun currentScope(): String =
        scopeProvider().trim().ifBlank { GUEST_SCOPE }

    /** (Re)load for the current scope, merging guest playlists on sign-in. */
    suspend fun refresh() {
        mutex.withLock { loadLocked() }
    }

    private suspend fun loadLocked() {
        val scope = currentScope()
        if (scope != GUEST_SCOPE) mergeGuestLocked(scope)
        when (val result = storeFor(scope).read()) {
            is AtomicJsonStore.ReadResult.Ok -> {
                records = result.root.arr("playlists").objects()
                    .mapNotNull { PlaylistRecord.fromJson(it) }
                cloudMigratedFor = result.root.str("cloudMigratedFor")
                corrupt = false
            }
            AtomicJsonStore.ReadResult.Missing -> {
                records = emptyList()
                cloudMigratedFor = null
                corrupt = false
            }
            AtomicJsonStore.ReadResult.Corrupt -> {
                // Keep the corrupt file untouched; mutations refuse to run
                // rather than overwrite playlists we could not read.
                records = emptyList()
                corrupt = true
            }
        }
        loadedScope = scope
        publishLocked()
    }

    private suspend fun ensureLoadedLocked() {
        if (loadedScope != currentScope()) loadLocked()
        check(!corrupt) { "A playlist local está corrompida e não foi alterada." }
    }

    private suspend fun mergeGuestLocked(scope: String) {
        val guestStore = storeFor(GUEST_SCOPE)
        val guest = (guestStore.read() as? AtomicJsonStore.ReadResult.Ok)?.root ?: return
        val guestRecords = guest.arr("playlists").objects()
            .mapNotNull { PlaylistRecord.fromJson(it) }
            .filter { !it.deleted }
        if (guestRecords.isEmpty()) {
            guestStore.delete()
            return
        }
        val accountStore = storeFor(scope)
        val accountRoot = (accountStore.read() as? AtomicJsonStore.ReadResult.Ok)?.root
        val accountRecords = accountRoot?.arr("playlists")?.objects()
            ?.mapNotNull { PlaylistRecord.fromJson(it) } ?: emptyList()
        val knownIds = accountRecords.map { it.id }.toSet()
        val moved = guestRecords.filter { it.id !in knownIds }
            .map { it.copy(pendingSync = true, updatedAt = clock()) }
        if (moved.isNotEmpty()) {
            accountStore.write(buildJsonObject {
                put("version", 1)
                accountRoot?.str("cloudMigratedFor")?.let { put("cloudMigratedFor", it) }
                accountRoot?.long("cloudMigratedAt")?.let { put("cloudMigratedAt", it) }
                putJsonArray("playlists") {
                    (accountRecords + moved).forEach { add(it.toJson()) }
                }
            })
        }
        // Guest tombstones only ever referred to the guest copy: drop them
        // together with the merged records.
        guestStore.delete()
    }

    private suspend fun persistLocked() {
        val scope = loadedScope ?: currentScope()
        storeFor(scope).write(buildJsonObject {
            put("version", 1)
            cloudMigratedFor?.let { put("cloudMigratedFor", it) }
            if (cloudMigratedFor == scope) put("cloudMigratedAt", clock())
            putJsonArray("playlists") { records.forEach { add(it.toJson()) } }
        })
        publishLocked()
    }

    private fun publishLocked() {
        val visible = records.filter { !it.deleted }
            .sortedWith(
                compareByDescending<PlaylistRecord> { it.isPinned }
                    .thenByDescending { it.updatedAt },
            )
        _records.value = visible
        _playlists.value = visible.map { it.toUiPlaylist() }
    }

    private suspend fun mutate(transform: (List<PlaylistRecord>) -> List<PlaylistRecord>) {
        mutex.withLock {
            ensureLoadedLocked()
            records = transform(records)
            persistLocked()
        }
    }

    private fun touch(record: PlaylistRecord): PlaylistRecord =
        record.copy(updatedAt = clock(), pendingSync = true)

    // ---------------------------------------------------------------- CRUD

    suspend fun create(name: String, description: String = ""): PlaylistRecord {
        val cleanName = name.trim()
        require(cleanName.isNotEmpty()) { "Digite um nome para a playlist." }
        val now = clock()
        val record = PlaylistRecord(
            id = "local-${now.toString(36)}-${UUID.randomUUID().toString().take(8)}",
            name = cleanName,
            description = description.trim(),
            createdAt = now,
            updatedAt = now,
            pendingSync = true,
        )
        mutate { it + record }
        return record
    }

    suspend fun createFromTracks(
        name: String,
        tracks: List<LomaTrack>,
        description: String = "",
    ): PlaylistRecord {
        val created = create(name, description)
        if (tracks.isNotEmpty()) addTracks(created.id, tracks)
        return get(created.id) ?: created
    }

    suspend fun get(playlistId: String): PlaylistRecord? = mutex.withLock {
        ensureLoadedLocked()
        records.firstOrNull { it.id == playlistId && !it.deleted }
    }

    suspend fun rename(playlistId: String, name: String, description: String? = null) {
        val cleanName = name.trim()
        require(cleanName.isNotEmpty()) { "Digite um nome para a playlist." }
        mutate { list ->
            list.map {
                if (it.id == playlistId && !it.deleted) {
                    touch(it.copy(name = cleanName, description = description?.trim() ?: it.description))
                } else it
            }
        }
    }

    suspend fun setPinned(playlistId: String, pinned: Boolean) {
        mutate { list ->
            list.map { if (it.id == playlistId && !it.deleted) touch(it.copy(isPinned = pinned)) else it }
        }
    }

    suspend fun setArtwork(playlistId: String, artworkUrl: String?) {
        mutate { list ->
            list.map { if (it.id == playlistId && !it.deleted) touch(it.copy(artworkUrl = artworkUrl)) else it }
        }
    }

    /** Add one track; duplicates (same id or uri) are a no-op success. */
    suspend fun addTrack(playlistId: String, track: LomaTrack): Boolean {
        var added = false
        mutate { list ->
            list.map { record ->
                if (record.id != playlistId || record.deleted) return@map record
                val duplicated = record.tracks.any {
                    it.id == track.id || (track.uri.isNotBlank() && it.uri == track.uri)
                }
                if (duplicated) record else {
                    added = true
                    touch(
                        record.copy(
                            tracks = record.tracks + track,
                            artworkUrl = record.artworkUrl ?: track.artworkUrl,
                        ),
                    )
                }
            }
        }
        return added
    }

    suspend fun addTracks(playlistId: String, tracks: List<LomaTrack>): Int {
        var added = 0
        mutate { list ->
            list.map { record ->
                if (record.id != playlistId || record.deleted) return@map record
                val seen = record.tracks.map { it.id }.toMutableSet()
                val fresh = tracks.filter { seen.add(it.id) }
                added = fresh.size
                if (fresh.isEmpty()) record else {
                    touch(
                        record.copy(
                            tracks = record.tracks + fresh,
                            artworkUrl = record.artworkUrl
                                ?: fresh.firstOrNull { it.artworkUrl != null }?.artworkUrl,
                        ),
                    )
                }
            }
        }
        return added
    }

    suspend fun removeTrack(playlistId: String, trackId: String) {
        mutate { list ->
            list.map { record ->
                if (record.id != playlistId || record.deleted) record
                else touch(record.copy(tracks = record.tracks.filterNot { it.id == trackId }))
            }
        }
    }

    suspend fun moveTrack(playlistId: String, fromIndex: Int, toIndex: Int) {
        mutate { list ->
            list.map { record ->
                if (record.id != playlistId || record.deleted) return@map record
                if (fromIndex !in record.tracks.indices || toIndex !in record.tracks.indices) {
                    return@map record
                }
                val reordered = record.tracks.toMutableList()
                reordered.add(toIndex, reordered.removeAt(fromIndex))
                touch(record.copy(tracks = reordered))
            }
        }
    }

    suspend fun containsTrack(playlistId: String, track: LomaTrack): Boolean =
        get(playlistId)?.tracks?.any {
            it.id == track.id || (track.uri.isNotBlank() && it.uri == track.uri)
        } == true

    /**
     * Delete a playlist. As guest it is purged; under an account a
     * tombstone remains until [syncPending] deletes the cloud copy, so a
     * later migration cannot resurrect it.
     */
    suspend fun delete(playlistId: String) {
        mutex.withLock {
            ensureLoadedLocked()
            val scope = loadedScope ?: GUEST_SCOPE
            records = if (scope == GUEST_SCOPE) {
                records.filterNot { it.id == playlistId }
            } else {
                val now = clock()
                val existing = records.firstOrNull { it.id == playlistId }
                if (existing == null) {
                    records + PlaylistRecord(
                        id = playlistId, name = "", createdAt = now, updatedAt = now,
                        pendingSync = true, deleted = true, deletedAt = now,
                    )
                } else {
                    records.map {
                        if (it.id == playlistId) {
                            it.copy(deleted = true, deletedAt = now, updatedAt = now, pendingSync = true)
                        } else it
                    }
                }
            }
            persistLocked()
        }
    }

    // -------------------------------------------------------------- Import

    /**
     * Import a public/unlisted playlist by provider id or pasted URL.
     * The public read happens first; nothing local or cloud is touched
     * until the backend returns a valid ordered track list. The id is
     * deterministic (source + source id + snapshot of ordered track ids),
     * so importing the same snapshot again returns the existing playlist.
     */
    suspend fun importPlaylist(
        provider: PlaylistProvider,
        input: String,
        onSaving: (saved: Int, total: Int) -> Unit = { _, _ -> },
    ): PlaylistImportResult {
        val activeImporter = importer
            ?: throw IllegalStateException("Importação indisponível: backend não ligado.")
        val sourceId = extractPlaylistId(provider, input)
            ?: throw IllegalArgumentException("Informe somente o ID após o endereço exibido.")
        val imported = withContext(Dispatchers.IO) { activeImporter.import(provider, sourceId) }
        require(imported.tracks.isNotEmpty()) {
            "A plataforma não retornou uma lista de faixas válida."
        }
        require(imported.tracks.all { Regex("^[A-Za-z0-9_-]{11}$").matches(it.id) }) {
            "A playlist contém um identificador de faixa inválido."
        }
        val snapshot = imported.snapshot?.takeIf { Regex("^[0-9a-f]{64}$").matches(it) }
            ?: sha256Hex(imported.tracks.joinToString(",") { it.id })
        val canonical = if (provider == PlaylistProvider.YOUTUBE_MUSIC) "youtube" else provider.wire
        val normalizedId = if (provider == PlaylistProvider.LISTENBRAINZ) {
            sourceId.lowercase()
        } else sourceId
        val playlistId = "import-$canonical-$normalizedId-$snapshot"

        var result: PlaylistImportResult? = null
        mutex.withLock {
            ensureLoadedLocked()
            val existing = records.firstOrNull { it.id == playlistId && !it.deleted }
            if (existing != null) {
                result = PlaylistImportResult(
                    playlistId, existing.name, existing.tracks.size,
                    imported.skipped, existing = true,
                )
                return@withLock
            }
            val now = clock()
            onSaving(imported.tracks.size, imported.tracks.size)
            val record = PlaylistRecord(
                id = playlistId,
                name = imported.name.ifBlank { "Playlist importada" },
                artworkUrl = imported.artworkUrl
                    ?: imported.tracks.firstOrNull { it.artworkUrl != null }?.artworkUrl,
                tracks = imported.tracks,
                createdAt = records.firstOrNull { it.id == playlistId }?.createdAt ?: now,
                updatedAt = now,
                importSource = provider.wire,
                sourceId = sourceId,
                snapshot = snapshot,
                pendingSync = true,
            )
            records = records.filterNot { it.id == playlistId } + record
            persistLocked()
            result = PlaylistImportResult(
                playlistId, record.name, record.tracks.size, imported.skipped,
            )
        }
        val finalResult = result!!
        if (!finalResult.existing) {
            runCatching { onImported(imported.tracks) }
        }
        return finalResult
    }

    // ---------------------------------------------------------------- Sync

    /**
     * One-time cloud -> local migration for the signed-in scope. Local
     * copies (and tombstones) always win; a failure leaves local data
     * exactly as it was and migration retries on a later call.
     */
    suspend fun migrateFromCloud(): PlaylistSyncResult {
        val scope = currentScope()
        val cloud = cloudSync
        if (scope == GUEST_SCOPE || cloud == null) {
            return PlaylistSyncResult(reason = "no-session")
        }
        mutex.withLock {
            ensureLoadedLocked()
            if (cloudMigratedFor == scope) {
                return PlaylistSyncResult(reason = "already-migrated")
            }
        }
        val cloudRecords = try {
            withContext(Dispatchers.IO) { cloud.pull(scope) }
        } catch (error: Exception) {
            return PlaylistSyncResult(failed = 1, reason = error.message ?: "migration-failed")
        }
        var migrated = 0
        var skipped = 0
        mutex.withLock {
            ensureLoadedLocked()
            val knownIds = records.map { it.id }.toSet()
            val fresh = cloudRecords.filter { it.id !in knownIds && !it.deleted }
                .map { it.copy(pendingSync = false) }
            migrated = fresh.size
            skipped = cloudRecords.size - fresh.size
            records = records + fresh
            cloudMigratedFor = scope
            persistLocked()
        }
        return PlaylistSyncResult(migrated = migrated, skipped = skipped)
    }

    /**
     * Push every pendingSync record (tombstones delete their cloud copy).
     * On failure nothing local changes and pendingSync stays set.
     */
    suspend fun syncPending(): PlaylistSyncResult {
        val scope = currentScope()
        val cloud = cloudSync
        if (scope == GUEST_SCOPE || cloud == null) {
            return PlaylistSyncResult(reason = "no-session")
        }
        val pending = mutex.withLock {
            ensureLoadedLocked()
            records.filter { it.pendingSync }
        }
        if (pending.isEmpty()) return PlaylistSyncResult()
        val syncedIds = try {
            withContext(Dispatchers.IO) { cloud.push(scope, pending) }
        } catch (error: Exception) {
            return PlaylistSyncResult(failed = pending.size, reason = error.message ?: "sync-failed")
        }
        val pushedAt = pending.associate { it.id to it.updatedAt }
        mutex.withLock {
            ensureLoadedLocked()
            records = records.mapNotNull { record ->
                when {
                    record.id !in syncedIds -> record
                    // Changed while syncing: stays pending for the next round.
                    pushedAt[record.id] != record.updatedAt -> record
                    record.deleted -> null // tombstone fulfilled: purge
                    else -> record.copy(pendingSync = false, cloudSyncedAt = clock())
                }
            }
            persistLocked()
        }
        return PlaylistSyncResult(synced = syncedIds.size)
    }

    /** Migration (once) followed by a pending push; safe to call often. */
    suspend fun syncNow(): PlaylistSyncResult {
        val migration = migrateFromCloud()
        val push = syncPending()
        return PlaylistSyncResult(
            migrated = migration.migrated,
            skipped = migration.skipped,
            synced = push.synced,
            failed = migration.failed + push.failed,
            reason = push.reason ?: migration.reason,
        )
    }

    companion object {
        private val youtubeId = Regex("^[A-Za-z0-9_-]{10,128}$")
        private val deezerId = Regex("^[1-9][0-9]{0,19}$")
        private val listenBrainzId =
            Regex("^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")

        /**
         * Accept a bare id or a pasted playlist URL
         * (`youtube.com/playlist?list=…`, `music.youtube.com/playlist?list=…`,
         * `deezer.com/playlist/…`, `listenbrainz.org/playlist/…`).
         */
        fun extractPlaylistId(provider: PlaylistProvider, input: String): String? {
            val raw = input.trim()
            if (raw.isEmpty()) return null
            val candidate = when (provider) {
                PlaylistProvider.YOUTUBE, PlaylistProvider.YOUTUBE_MUSIC -> {
                    val listParam = Regex("[?&]list=([^&#]+)").find(raw)?.groupValues?.get(1)
                    listParam?.let { URLDecoder.decode(it, StandardCharsets.UTF_8) } ?: raw
                }
                PlaylistProvider.DEEZER, PlaylistProvider.LISTENBRAINZ ->
                    raw.substringAfter("/playlist/", raw).substringBefore('?')
                        .substringBefore('#').substringBefore('/').trim()
            }
            val pattern = when (provider) {
                PlaylistProvider.YOUTUBE, PlaylistProvider.YOUTUBE_MUSIC -> youtubeId
                PlaylistProvider.DEEZER -> deezerId
                PlaylistProvider.LISTENBRAINZ -> listenBrainzId
            }
            return candidate.takeIf { pattern.matches(it) }
        }
    }
}
