package com.lomatunes.platform

import com.lomatunes.models.LomaAlbum
import com.lomatunes.models.LomaArtist
import com.lomatunes.models.LomaTrack
import com.lomatunes.ui.contract.HomeRepository
import com.lomatunes.ui.contract.HomeSection
import com.lomatunes.ui.contract.LibraryRepository
import com.lomatunes.ui.contract.LomaPlaylist
import com.lomatunes.ui.contract.LyricLine
import com.lomatunes.ui.contract.LyricsRepository
import com.lomatunes.ui.contract.LyricsResult
import java.io.File
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.time.Duration
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Windows-local library for the Compose experiment. It deliberately uses
 * its own data directory, so installing it beside the React Native app
 * never overwrites playlists/history from the production install.
 */
class WindowsLibraryRepository(private val dataDir: File) : LibraryRepository {
    override val playlists = MutableStateFlow<List<LomaPlaylist>>(emptyList())
    override val favorites = MutableStateFlow<List<LomaTrack>>(emptyList())
    override val history = MutableStateFlow<List<LomaTrack>>(emptyList())
    override val downloads = MutableStateFlow<List<LomaTrack>>(emptyList())

    private val file: File get() = File(dataDir, "library.json")

    init {
        dataDir.mkdirs()
        load()
    }

    override suspend fun refresh() = load()

    fun recordHistory(track: LomaTrack) {
        history.value = (listOf(track) + history.value.filterNot { it.id == track.id }).take(100)
        save()
    }

    private fun load() {
        if (!file.isFile) return
        runCatching {
            val root = Json.parseToJsonElement(file.readText()).jsonObject
            history.value = root.tracks("history")
            favorites.value = root.tracks("favorites")
            downloads.value = root.tracks("downloads")
            playlists.value = (root["playlists"] as? JsonArray).orEmpty().mapNotNull { element ->
                val item = element as? JsonObject ?: return@mapNotNull null
                LomaPlaylist(
                    id = item.string("id") ?: return@mapNotNull null,
                    name = item.string("name") ?: "Playlist",
                    artworkUrl = item.string("artworkUrl"),
                    tracks = item.tracks("tracks"),
                    isPinned = item.string("isPinned") == "true",
                )
            }
        }
    }

    private fun save() {
        runCatching {
            dataDir.mkdirs()
            val root = buildJsonObject {
                putJsonArray("history") { history.value.forEach { add(it.toJson()) } }
                putJsonArray("favorites") { favorites.value.forEach { add(it.toJson()) } }
                putJsonArray("downloads") { downloads.value.forEach { add(it.toJson()) } }
                putJsonArray("playlists") {
                    playlists.value.forEach { playlist ->
                        add(buildJsonObject {
                            put("id", playlist.id)
                            put("name", playlist.name)
                            playlist.artworkUrl?.let { put("artworkUrl", it) }
                            put("isPinned", playlist.isPinned.toString())
                            putJsonArray("tracks") { playlist.tracks.forEach { add(it.toJson()) } }
                        })
                    }
                }
            }
            val temp = File(dataDir, "library.json.tmp")
            temp.writeText(root.toString())
            if (!temp.renameTo(file)) {
                file.writeText(root.toString())
                temp.delete()
            }
        }
    }

    private fun JsonObject.tracks(key: String): List<LomaTrack> =
        (this[key] as? JsonArray).orEmpty().mapNotNull { element ->
            val item = element as? JsonObject ?: return@mapNotNull null
            LomaTrack(
                id = item.string("id") ?: return@mapNotNull null,
                title = item.string("title") ?: return@mapNotNull null,
                artist = item.string("artist") ?: "",
                artists = item.string("artist")?.takeIf { it.isNotBlank() }
                    ?.let { listOf(LomaArtist(it)) } ?: emptyList(),
                album = item.string("album")?.takeIf { it.isNotBlank() }?.let(::LomaAlbum),
                uri = item.string("uri") ?: "",
                artworkUrl = item.string("artworkUrl"),
                durationSeconds = item["durationSeconds"]?.jsonPrimitive?.doubleOrNull,
                durationText = item.string("durationText"),
                sourceName = item.string("sourceName"),
                resultType = item.string("resultType"),
                videoType = item.string("videoType"),
                channel = item.string("channel"),
            )
        }

    private fun JsonObject.string(key: String): String? =
        this[key]?.jsonPrimitive?.contentOrNull

    private fun LomaTrack.toJson(): JsonObject = buildJsonObject {
        put("id", id)
        put("title", title)
        put("artist", artistDisplay)
        album?.name?.let { put("album", it) }
        put("uri", uri)
        artworkUrl?.let { put("artworkUrl", it) }
        durationSeconds?.let { put("durationSeconds", it) }
        durationText?.let { put("durationText", it) }
        sourceName?.let { put("sourceName", it) }
        resultType?.let { put("resultType", it) }
        videoType?.let { put("videoType", it) }
        channel?.let { put("channel", it) }
    }
}

class WindowsHomeRepository(
    private val library: WindowsLibraryRepository,
) : HomeRepository {
    override suspend fun sections(): List<HomeSection> {
        val sections = mutableListOf<HomeSection>()
        if (library.history.value.isNotEmpty()) {
            sections += HomeSection(
                "Tocadas recentemente",
                "Do seu histórico local",
                tracks = library.history.value.take(20),
            )
        }
        if (library.playlists.value.isNotEmpty()) {
            sections += HomeSection("Suas playlists", playlists = library.playlists.value)
        }
        if (library.favorites.value.isNotEmpty()) {
            sections += HomeSection("Favoritas", tracks = library.favorites.value.take(20))
        }
        return sections
    }
}

/** LRCLIB provider; synced lines when available, plain text otherwise. */
class LrclibLyricsRepository : LyricsRepository {
    private val client = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(10))
        .followRedirects(HttpClient.Redirect.NORMAL)
        .build()

    override suspend fun lyrics(track: LomaTrack): LyricsResult? = withContext(Dispatchers.IO) {
        val query = listOf(
            "track_name" to track.title,
            "artist_name" to track.artistDisplay,
        ).joinToString("&") { (key, value) ->
            "$key=${URLEncoder.encode(value, StandardCharsets.UTF_8)}"
        }
        val request = HttpRequest.newBuilder(URI.create("https://lrclib.net/api/search?$query"))
            .timeout(Duration.ofSeconds(15))
            .header("User-Agent", "LomaTunes Compose experimental")
            .GET()
            .build()
        val response = runCatching {
            client.send(request, HttpResponse.BodyHandlers.ofString())
        }.getOrNull() ?: return@withContext null
        if (response.statusCode() !in 200..299) return@withContext null
        val results = runCatching { Json.parseToJsonElement(response.body()).jsonArray }
            .getOrNull() ?: return@withContext null
        val candidates = results.mapNotNull { it as? JsonObject }
        val chosen = candidates.firstOrNull { it.text("syncedLyrics") != null }
            ?: candidates.firstOrNull { it.text("plainLyrics") != null }
            ?: return@withContext null
        val synced = chosen.text("syncedLyrics")
        if (synced != null) {
            val parsed = synced.lineSequence().mapNotNull { raw ->
                val match = Regex("""\[(\d+):(\d+(?:\.\d+)?)\]\s?(.*)""").matchEntire(raw.trim())
                    ?: return@mapNotNull null
                val start = match.groupValues[1].toLong() * 60_000 +
                    (match.groupValues[2].toDouble() * 1000).toLong()
                start to match.groupValues[3]
            }.toList()
            if (parsed.isNotEmpty()) {
                return@withContext LyricsResult(
                    lines = parsed.mapIndexed { index, (start, text) ->
                        LyricLine(
                            startMs = start,
                            endMs = parsed.getOrNull(index + 1)?.first ?: (start + 4_000),
                            text = text,
                        )
                    },
                    source = "LRCLIB",
                    synced = true,
                )
            }
        }
        val plain = chosen.text("plainLyrics") ?: return@withContext null
        LyricsResult(
            lines = plain.lines().filter { it.isNotBlank() }
                .map { LyricLine(0, 0, it) },
            source = "LRCLIB",
            synced = false,
        )
    }

    private fun JsonObject.text(key: String): String? =
        this[key]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
}
