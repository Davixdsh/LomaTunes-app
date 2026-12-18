/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.models.LomaTrack
import java.io.File
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

enum class SongFeedback { LIKED, BLOCKED, NEUTRAL }

/** A user-approved studio version for one recording. */
data class ApprovedVersion(
    val videoId: String,
    val title: String = "",
    val artist: String = "",
    val channel: String = "",
) {
    val uri: String get() = "https://www.youtube.com/watch?v=$videoId"
}

/**
 * Per-recording choices: approved studio version, rejected versions,
 * liked/blocked feedback, audio↔video pair offsets and the approved
 * lyrics choice (opaque JSON owned by the lyrics engine).
 */
data class SongPreferences(
    val id: String,
    val approved: ApprovedVersion? = null,
    val rejectedVideoIds: List<String> = emptyList(),
    val feedback: SongFeedback = SongFeedback.NEUTRAL,
    val offsets: Map<String, Long> = emptyMap(),
    val approvedLyrics: JsonElement? = null,
) {
    val hasKnowledge: Boolean
        get() = approved != null || approvedLyrics != null ||
            rejectedVideoIds.isNotEmpty() || offsets.isNotEmpty()
}

/** Player-wide preferences (data saver, lyrics display settings JSON). */
data class PlayerPreferences(
    val dataSaver: Boolean = false,
    val lyricsDisplay: JsonElement? = null,
)

/**
 * Persistent music preferences, scoped like playlists (guest merges into
 * the account scope on sign-in). Local storage is the source of truth;
 * Firestore mirroring, when configured, goes through the generic document
 * API in [FirebaseRestService] from the integration layer — a failed sync
 * never blocks or rewrites local choices.
 */
class MusicPreferencesService(
    private val paths: LibraryPaths,
    private val scopeProvider: () -> String = { GUEST_SCOPE },
) {
    private val mutex = Mutex()
    private var loadedScope: String? = null
    private var entries: Map<String, SongPreferences> = emptyMap()

    private val _player = MutableStateFlow(PlayerPreferences())
    val player: StateFlow<PlayerPreferences> = _player.asStateFlow()

    private val _changes = MutableStateFlow(0L)
    /** Bumped on every mutation so observers can re-read affected songs. */
    val changes: StateFlow<Long> = _changes.asStateFlow()

    private fun storeFor(scope: String) =
        AtomicJsonStore(File(paths.scopeDir(scope), "music-preferences.json"))

    private fun currentScope(): String = scopeProvider().trim().ifBlank { GUEST_SCOPE }

    suspend fun refresh() {
        mutex.withLock { loadLocked() }
    }

    private suspend fun loadLocked() {
        val scope = currentScope()
        if (scope != GUEST_SCOPE) mergeGuestLocked(scope)
        val root = (storeFor(scope).read() as? AtomicJsonStore.ReadResult.Ok)?.root
        entries = root?.obj("entries")?.mapNotNull { (id, value) ->
            (value as? JsonObject)?.let { id to decodeEntry(id, it) }
        }?.toMap() ?: emptyMap()
        _player.value = root?.obj("player")?.let {
            PlayerPreferences(dataSaver = it.bool("dataSaver"), lyricsDisplay = it["lyricsDisplay"])
        } ?: PlayerPreferences()
        loadedScope = scope
    }

    private suspend fun mergeGuestLocked(scope: String) {
        val guestStore = storeFor(GUEST_SCOPE)
        val guestRoot = (guestStore.read() as? AtomicJsonStore.ReadResult.Ok)?.root ?: return
        val accountStore = storeFor(scope)
        val accountRoot = (accountStore.read() as? AtomicJsonStore.ReadResult.Ok)?.root
        val guestEntries = guestRoot.obj("entries")?.mapNotNull { (id, value) ->
            (value as? JsonObject)?.let { id to decodeEntry(id, it) }
        }?.toMap() ?: emptyMap()
        val accountEntries = accountRoot?.obj("entries")?.mapNotNull { (id, value) ->
            (value as? JsonObject)?.let { id to decodeEntry(id, it) }
        }?.toMap() ?: emptyMap()
        // Account choices win; guest knowledge fills the gaps.
        val merged = guestEntries + accountEntries
        val player = accountRoot?.obj("player") ?: guestRoot.obj("player")
        accountStore.write(buildJsonObject {
            put("version", 1)
            putJsonObject("entries") { merged.forEach { (id, entry) -> put(id, encodeEntry(entry)) } }
            player?.let { put("player", it) }
        })
        guestStore.delete()
    }

    private suspend fun ensureLoadedLocked() {
        if (loadedScope != currentScope()) loadLocked()
    }

    private suspend fun persistLocked() {
        storeFor(loadedScope ?: currentScope()).write(buildJsonObject {
            put("version", 1)
            putJsonObject("entries") {
                entries.forEach { (id, entry) -> put(id, encodeEntry(entry)) }
            }
            putJsonObject("player") {
                put("dataSaver", _player.value.dataSaver)
                _player.value.lyricsDisplay?.let { put("lyricsDisplay", it) }
            }
        })
        _changes.value += 1
    }

    private suspend fun mutate(
        track: LomaTrack,
        transform: (SongPreferences) -> SongPreferences,
    ): SongPreferences {
        mutex.withLock {
            ensureLoadedLocked()
            val id = recordingPreferenceId(track)
            val updated = transform(entries[id] ?: SongPreferences(id))
            entries = entries + (id to updated)
            persistLocked()
            return updated
        }
    }

    suspend fun preferencesFor(track: LomaTrack): SongPreferences {
        mutex.withLock {
            ensureLoadedLocked()
            val id = recordingPreferenceId(track)
            return entries[id] ?: SongPreferences(id)
        }
    }

    /** Synchronous read for queue personalization after [refresh]. */
    fun cachedPreferencesFor(track: LomaTrack): SongPreferences {
        val id = recordingPreferenceId(track)
        return entries[id] ?: SongPreferences(id)
    }

    suspend fun approveStudioVersion(track: LomaTrack, source: LomaTrack): SongPreferences {
        require(VIDEO_ID.matches(source.id)) { "Versão sem ID de vídeo válido." }
        return mutate(track) { current ->
            current.copy(
                approved = ApprovedVersion(
                    videoId = source.id,
                    title = source.title.ifBlank { track.title },
                    artist = source.artistDisplay.ifBlank { track.artistDisplay },
                    channel = source.channel ?: "",
                ),
                rejectedVideoIds = current.rejectedVideoIds.filterNot { it == source.id },
            )
        }
    }

    suspend fun rejectStudioVersion(track: LomaTrack, videoId: String): SongPreferences {
        require(VIDEO_ID.matches(videoId)) { "Versão sem ID de vídeo válido." }
        return mutate(track) { current ->
            current.copy(
                approved = current.approved?.takeIf { it.videoId != videoId },
                rejectedVideoIds = (current.rejectedVideoIds + videoId).distinct(),
            )
        }
    }

    suspend fun allowStudioVersion(track: LomaTrack, videoId: String): SongPreferences =
        mutate(track) { it.copy(rejectedVideoIds = it.rejectedVideoIds.filterNot { id -> id == videoId }) }

    suspend fun clearApprovedStudio(track: LomaTrack): SongPreferences =
        mutate(track) { it.copy(approved = null) }

    suspend fun setFeedback(track: LomaTrack, feedback: SongFeedback): SongPreferences =
        mutate(track) { it.copy(feedback = feedback) }

    /** Audio↔video alignment offset for one version pair, clamped ±120s. */
    suspend fun setPairOffset(
        track: LomaTrack,
        audioVideoId: String,
        videoVideoId: String,
        offsetMs: Long,
    ): SongPreferences {
        require(VIDEO_ID.matches(audioVideoId) && VIDEO_ID.matches(videoVideoId)) {
            "Prepare áudio e clipe antes de ajustar."
        }
        return mutate(track) {
            it.copy(offsets = it.offsets + ("${audioVideoId}_$videoVideoId" to
                offsetMs.coerceIn(-120_000L, 120_000L)))
        }
    }

    suspend fun approveLyrics(track: LomaTrack, lyrics: JsonElement): SongPreferences =
        mutate(track) { it.copy(approvedLyrics = lyrics) }

    suspend fun clearApprovedLyrics(track: LomaTrack): SongPreferences =
        mutate(track) { it.copy(approvedLyrics = null) }

    /** Clear saved knowledge for one recording id ("audio"/"lyrics"/all). */
    suspend fun clearSavedChoice(id: String, type: String = "all") {
        require(id.startsWith("song_")) { "Registro musical inválido." }
        mutex.withLock {
            ensureLoadedLocked()
            val current = entries[id] ?: return
            entries = entries + (id to when (type) {
                "audio" -> current.copy(approved = null)
                "lyrics" -> current.copy(approvedLyrics = null)
                else -> SongPreferences(id, feedback = current.feedback)
            })
            persistLocked()
        }
    }

    /** Every recording with saved knowledge, for the Profile manager. */
    suspend fun listApprovedChoices(): List<SongPreferences> {
        mutex.withLock {
            ensureLoadedLocked()
            return entries.values.filter { it.hasKnowledge }
                .sortedBy { it.id }
        }
    }

    suspend fun setDataSaver(enabled: Boolean) {
        mutex.withLock {
            ensureLoadedLocked()
            _player.value = _player.value.copy(dataSaver = enabled)
            persistLocked()
        }
    }

    suspend fun setLyricsDisplay(display: JsonElement?) {
        mutex.withLock {
            ensureLoadedLocked()
            _player.value = _player.value.copy(lyricsDisplay = display)
            persistLocked()
        }
    }

    /**
     * Queue personalization: blocked recordings leave the queue, liked
     * ones move ahead (stable for everything else).
     */
    fun personalizeQueue(tracks: List<LomaTrack>): List<LomaTrack> =
        tracks.mapIndexed { index, track -> Triple(track, cachedPreferencesFor(track), index) }
            .filter { it.second.feedback != SongFeedback.BLOCKED }
            .sortedWith(
                compareByDescending<Triple<LomaTrack, SongPreferences, Int>> {
                    it.second.feedback == SongFeedback.LIKED
                }.thenBy { it.third },
            )
            .map { it.first }

    companion object {
        private val VIDEO_ID = Regex("^[A-Za-z0-9_-]{11}$")

        /**
         * Stable per-recording id: `song_<artist::title>` URL-encoded,
         * with a hash suffix for unusually long names (Firestore document
         * ids are capped at 1500 bytes).
         */
        fun recordingPreferenceId(track: LomaTrack): String {
            val artist = recommendationArtistKey(track)
            val title = recommendationSongKey(track)?.substringAfter("::")
                ?: normalizeMusicName(track.title)
            val identity = "$artist::${title.ifBlank { track.id }}"
            val encoded = URLEncoder.encode(identity, StandardCharsets.UTF_8)
                .replace("+", "%20")
            val id = "song_$encoded"
            if (id.length <= 1200) return id
            val head = URLEncoder.encode(identity.take(80), StandardCharsets.UTF_8)
                .replace("+", "%20")
            return "song_${head}_${sha256Hex(identity).take(16)}"
        }
    }

    // ------------------------------------------------------------ Encoding

    private fun encodeEntry(entry: SongPreferences): JsonObject = buildJsonObject {
        entry.approved?.let { approved ->
            putJsonObject("approved") {
                put("videoId", approved.videoId)
                put("title", approved.title)
                put("artist", approved.artist)
                put("channel", approved.channel)
            }
        }
        putJsonArray("rejectedVideoIds") {
            entry.rejectedVideoIds.forEach {
                add(kotlinx.serialization.json.JsonPrimitive(it))
            }
        }
        put("feedback", entry.feedback.name.lowercase())
        putJsonObject("offsets") { entry.offsets.forEach { (key, value) -> put(key, value) } }
        entry.approvedLyrics?.let { put("approvedLyrics", it) }
    }

    private fun decodeEntry(id: String, item: JsonObject): SongPreferences = SongPreferences(
        id = id,
        approved = item.obj("approved")?.let { approved ->
            approved.str("videoId")?.takeIf { VIDEO_ID.matches(it) }?.let { videoId ->
                ApprovedVersion(
                    videoId = videoId,
                    title = approved.str("title") ?: "",
                    artist = approved.str("artist") ?: "",
                    channel = approved.str("channel") ?: "",
                )
            }
        },
        rejectedVideoIds = item.arr("rejectedVideoIds").strings()
            .filter { VIDEO_ID.matches(it) },
        feedback = when (item.str("feedback")) {
            "liked" -> SongFeedback.LIKED
            "blocked" -> SongFeedback.BLOCKED
            else -> SongFeedback.NEUTRAL
        },
        offsets = item.obj("offsets")?.mapNotNull { (key, value) ->
            val offset = (value as? kotlinx.serialization.json.JsonPrimitive)
                ?.let { it.content.toLongOrNull() }
            if (Regex("^[A-Za-z0-9_-]{11}_[A-Za-z0-9_-]{11}$").matches(key) && offset != null) {
                key to offset.coerceIn(-120_000L, 120_000L)
            } else null
        }?.toMap() ?: emptyMap(),
        approvedLyrics = item["approvedLyrics"],
    )
}
