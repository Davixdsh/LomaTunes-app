/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import com.lomatunes.backend.YtDlpBackend
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.PlaylistProvider
import com.lomatunes.ui.contract.HomeRepository
import com.lomatunes.ui.contract.HomeSection
import com.lomatunes.ui.contract.LibraryRepository
import com.lomatunes.ui.contract.LomaPlaylist
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

/** Everything the Profile screen renders, in one snapshot. */
data class ProfileState(
    val user: ProfileUser,
    val totalPlays: Int = 0,
    val mostPlayedCount: Int = 0,
    val historyCount: Int = 0,
    val favoritesCount: Int = 0,
    val playlistsCount: Int = 0,
    val downloadsCount: Int = 0,
    val firebaseConfigured: Boolean = false,
    val firebaseStatus: String? = null,
    val cacheStats: Map<CacheKind, CacheStats> = emptyMap(),
    val versionLabel: String = "",
    val runtimeLabel: String? = null,
)

/**
 * Wiring facade for the whole library port. Integration creates one of
 * these with the platform data directory (and the Python backend when
 * available) and hands it to the UI as both [LibraryRepository] and
 * [HomeRepository]; every sub-service stays reachable for the screens
 * that need more than the minimal contracts.
 *
 * Scope rule shared by all services: signed-in Firebase uid, otherwise
 * guest. Guest data merges into the account scope on sign-in; signing out
 * returns to guest without deleting account data. Firebase is optional —
 * without EXPO_PUBLIC_FIREBASE_* everything below runs visitor/offline.
 */
class LibraryServices(
    val paths: LibraryPaths,
    backend: YtDlpBackend? = null,
    firebaseConfig: FirebaseConfig = FirebaseConfig.fromEnvironment(),
    lyricsFetcher: suspend (LomaTrack) -> JsonElement? = { null },
    private val versionLabel: String = "",
    private val runtimeLabel: String? = null,
    private val backgroundScope: CoroutineScope =
        CoroutineScope(SupervisorJob() + Dispatchers.Default),
) : LibraryRepository, HomeRepository {

    val firebase = FirebaseRestService(paths, firebaseConfig)

    private val scopeProvider: () -> String = { firebase.currentScope() }

    val profile = RecommendationProfileService(paths, scopeProvider)
    val preferences = MusicPreferencesService(paths, scopeProvider)
    val userLibrary = UserLibraryService(paths, scopeProvider)
    val playlistsService = PlaylistService(
        paths = paths,
        scopeProvider = scopeProvider,
        importer = backend?.let { PlaylistImporter.fromBackend(it) },
        cloudSync = firebase,
        onImported = { tracks ->
            profile.recordAll(
                tracks.map { Triple(RecommendationSignal.IMPORT, it, null) },
            )
        },
    )
    val offline = OfflineDownloadService(paths, backend, lyricsFetcher)
    val mediaDownloads = MediaDownloadService(paths, backend)
    val cache = CacheMaintenanceService(paths)
    val recommendations: RecommendationService =
        if (backend != null) {
            RecommendationService.fromBackend(
                backend, profile, preferences,
                localCandidates = { localCandidates() },
            )
        } else {
            RecommendationService(
                profile, preferences,
                localCandidates = { localCandidates() },
            )
        }

    // ------------------------------------------------- LibraryRepository

    override val playlists: StateFlow<List<LomaPlaylist>>
        get() = playlistsService.playlists
    override val favorites: StateFlow<List<LomaTrack>>
        get() = userLibrary.favorites
    override val history: StateFlow<List<LomaTrack>>
        get() = userLibrary.history
    override val downloads: StateFlow<List<LomaTrack>>
        get() = offline.downloads

    override suspend fun refresh() {
        paths.ensureDirs()
        firebase.restore()
        refreshScoped()
        offline.refresh()
        mediaDownloads.refresh()
        cache.refreshRegistry()
    }

    private suspend fun refreshScoped() {
        playlistsService.refresh()
        userLibrary.refresh()
        preferences.refresh()
        profile.refresh()
    }

    // ---------------------------------------------------- HomeRepository

    override suspend fun sections(): List<HomeSection> {
        val sections = mutableListOf<HomeSection>()
        val mix = runCatching { recommendations.buildMeuMix(limit = 30) }
            .getOrDefault(emptyList())
        if (mix.isNotEmpty()) {
            sections += HomeSection(
                title = "Meu Mix",
                subtitle = "${mix.size} músicas pelo seu perfil",
                tracks = mix,
            )
        }
        if (history.value.isNotEmpty()) {
            sections += HomeSection(
                "Tocadas recentemente",
                "Do seu histórico local",
                tracks = history.value.take(20),
            )
        }
        if (playlists.value.isNotEmpty()) {
            sections += HomeSection("Suas playlists", playlists = playlists.value)
        }
        if (favorites.value.isNotEmpty()) {
            sections += HomeSection("Favoritas", tracks = favorites.value.take(20))
        }
        if (downloads.value.isNotEmpty()) {
            sections += HomeSection(
                "Downloads",
                "Disponíveis offline",
                tracks = downloads.value.take(20),
            )
        }
        return sections
    }

    private suspend fun localCandidates(): LocalCandidates = LocalCandidates(
        playlistTracks = playlistsService.playlistRecords.value.flatMap { it.tracks },
        historyTracks = (userLibrary.mostPlayed(50).map { it.track } + history.value)
            .distinctBy { it.id },
        favoriteTracks = favorites.value,
    )

    // ------------------------------------------------------------ Playback

    /** History + play count + profile learning for one started track. */
    suspend fun recordPlay(track: LomaTrack) {
        userLibrary.recordPlay(track)
        profile.record(RecommendationSignal.PLAY, track)
    }

    suspend fun recordComplete(track: LomaTrack) {
        profile.record(RecommendationSignal.COMPLETE, track)
    }

    suspend fun recordRepeat(track: LomaTrack) {
        profile.record(RecommendationSignal.REPEAT, track)
    }

    suspend fun recordSkip(track: LomaTrack) {
        profile.record(RecommendationSignal.SKIP, track)
    }

    suspend fun recordSearch(query: String) {
        userLibrary.recordSearch(query)
        profile.record(RecommendationSignal.SEARCH, query = query)
    }

    /** Toggle favorite; returns the new state and teaches the profile. */
    suspend fun toggleFavorite(track: LomaTrack): Boolean {
        val nowFavorite = userLibrary.toggleFavorite(track)
        if (nowFavorite) profile.record(RecommendationSignal.FAVORITE, track)
        return nowFavorite
    }

    /** Liked / blocked ("Não recomendar") / neutral feedback. */
    suspend fun setFeedback(track: LomaTrack, feedback: SongFeedback) {
        preferences.setFeedback(track, feedback)
        when (feedback) {
            SongFeedback.LIKED -> profile.record(RecommendationSignal.FAVORITE, track)
            SongFeedback.BLOCKED -> profile.block(track)
            SongFeedback.NEUTRAL -> profile.unblock(track)
        }
    }

    // ------------------------------------------------------------ Playlists

    suspend fun createPlaylist(name: String, description: String = ""): PlaylistRecord {
        val record = playlistsService.create(name, description)
        scheduleSync()
        return record
    }

    suspend fun addToPlaylist(playlistId: String, track: LomaTrack): Boolean {
        val added = playlistsService.addTrack(playlistId, track)
        if (added) {
            profile.record(RecommendationSignal.PLAYLIST, track)
            scheduleSync()
        }
        return added
    }

    suspend fun deletePlaylist(playlistId: String) {
        playlistsService.delete(playlistId)
        scheduleSync()
    }

    suspend fun importPlaylist(
        provider: PlaylistProvider,
        input: String,
        onSaving: (saved: Int, total: Int) -> Unit = { _, _ -> },
    ): PlaylistImportResult {
        val result = playlistsService.importPlaylist(provider, input, onSaving)
        scheduleSync()
        return result
    }

    /** Background migration + push; failures keep local data and retry later. */
    fun scheduleSync() {
        if (!firebase.isConfigured || firebase.currentScope() == GUEST_SCOPE) return
        backgroundScope.launch {
            runCatching { playlistsService.syncNow() }
        }
    }

    suspend fun syncPlaylistsNow(): PlaylistSyncResult = playlistsService.syncNow()

    // ----------------------------------------------------------------- Auth

    suspend fun signIn(email: String, password: String): ProfileUser {
        val user = firebase.signIn(email, password)
        afterAuthChange()
        return user
    }

    suspend fun register(
        email: String,
        password: String,
        displayName: String = "",
    ): ProfileUser {
        val user = firebase.register(email, password, displayName)
        afterAuthChange()
        return user
    }

    suspend fun signOut(): ProfileUser {
        val user = firebase.signOut()
        refreshScoped()
        return user
    }

    /** Continue as visitor: no account, everything stays local. */
    suspend fun continueAsGuest(): ProfileUser {
        val user = firebase.restore()
        refreshScoped()
        return user
    }

    private suspend fun afterAuthChange() {
        // Guest playlists/favorites/history/preferences/profile merge into
        // the account scope during refresh; then cloud migration + push.
        refreshScoped()
        scheduleSync()
    }

    suspend fun testFirebase(): String = firebase.testConnection()

    // --------------------------------------------------------------- Profile

    suspend fun profileState(firebaseStatus: String? = null): ProfileState {
        val user = firebase.user.value ?: firebase.restore()
        return ProfileState(
            user = user,
            totalPlays = userLibrary.totalPlays(),
            mostPlayedCount = userLibrary.mostPlayed(1000).size,
            historyCount = history.value.size,
            favoritesCount = favorites.value.size,
            playlistsCount = playlists.value.size,
            downloadsCount = downloads.value.size,
            firebaseConfigured = firebase.isConfigured,
            firebaseStatus = firebaseStatus,
            cacheStats = cache.stats(),
            versionLabel = versionLabel,
            runtimeLabel = runtimeLabel,
        )
    }

    suspend fun clearCache(kind: CacheKind): CacheClearResult = cache.clear(kind)

    companion object {
        /**
         * Default Windows layout: user data under
         * `%LOCALAPPDATA%\LomaTunes` (or [appName] variant for the Compose
         * experiment so it can sit beside the production install), caches
         * under its `cache` sub-directory, offline files under `offline`.
         */
        fun windowsPaths(appName: String = "LomaTunes"): LibraryPaths {
            val localAppData = System.getenv("LOCALAPPDATA")
                ?: File(System.getProperty("user.home"), "AppData/Local").absolutePath
            return LibraryPaths(File(localAppData, appName))
        }
    }
}
