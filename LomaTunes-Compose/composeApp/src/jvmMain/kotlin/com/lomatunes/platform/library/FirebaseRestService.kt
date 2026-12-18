/*
 * LomaTunes Compose (experimental)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.platform.library

import java.io.File
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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

/**
 * Firebase configuration from the same EXPO_PUBLIC_FIREBASE_* variables the
 * React Native app uses. Values are read from the environment at runtime —
 * never hard-coded, never logged. Without them the app runs visitor /
 * offline-first on local data; that is a supported mode, not an error.
 */
data class FirebaseConfig(
    val apiKey: String? = null,
    val authDomain: String? = null,
    val projectId: String? = null,
    val appId: String? = null,
    val storageBucket: String? = null,
    val messagingSenderId: String? = null,
) {
    val missingKeys: List<String>
        get() = listOf(
            "EXPO_PUBLIC_FIREBASE_API_KEY" to apiKey,
            "EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN" to authDomain,
            "EXPO_PUBLIC_FIREBASE_PROJECT_ID" to projectId,
            "EXPO_PUBLIC_FIREBASE_APP_ID" to appId,
        ).filter { (_, value) -> value.isNullOrBlank() || value.startsWith("YOUR_") }
            .map { it.first }

    val isConfigured: Boolean get() = missingKeys.isEmpty()

    override fun toString(): String =
        "FirebaseConfig(configured=$isConfigured, missing=$missingKeys)"

    companion object {
        fun fromEnvironment(env: Map<String, String> = System.getenv()): FirebaseConfig {
            fun value(name: String): String? = env[name]?.trim()?.takeIf { it.isNotEmpty() }
            val configuredDomain = value("EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN")
            val derivedProjectId = configuredDomain
                ?.let { Regex("^([a-z0-9-]+)\\.(?:firebaseapp\\.com|web\\.app)$", RegexOption.IGNORE_CASE).find(it) }
                ?.groupValues?.get(1)
            val projectId = value("EXPO_PUBLIC_FIREBASE_PROJECT_ID") ?: derivedProjectId
            return FirebaseConfig(
                apiKey = value("EXPO_PUBLIC_FIREBASE_API_KEY"),
                authDomain = configuredDomain ?: projectId?.let { "$it.firebaseapp.com" },
                projectId = projectId,
                appId = value("EXPO_PUBLIC_FIREBASE_APP_ID"),
                storageBucket = value("EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET")
                    ?: value("EXPO_PUBLIC_FIREBASE_STOREGE_BUCKET"),
                messagingSenderId = value("EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID"),
            )
        }
    }
}

/** Public profile state (no tokens ever leave the service). */
data class ProfileUser(
    val uid: String,
    val email: String? = null,
    val displayName: String = "Visitante",
    val photoUrl: String? = null,
    val isAnonymous: Boolean = true,
    /** True only for a real Firebase account session (not guest/anon). */
    val isSignedIn: Boolean = false,
)

class FirebaseRestException(
    val code: String,
    message: String,
) : Exception(message) {
    override fun toString(): String = "FirebaseRestException(code=$code, message=$message)"
}

private data class FirebaseSession(
    val uid: String,
    val email: String?,
    val displayName: String?,
    val photoUrl: String?,
    val isAnonymous: Boolean,
    val idToken: String,
    val refreshToken: String,
    val expiresAt: Long,
)

/**
 * Firebase Auth + Firestore over their public REST APIs (no new
 * dependencies; java.net.http only).
 *
 * - Auth: email/password sign-in and sign-up, anonymous session for the
 *   shared-preferences catalog, refresh-token renewal, persisted session.
 * - Firestore: document get/list/patch/delete and batchWrite, plus the
 *   playlist cloud mirror ([PlaylistCloudSync]) over
 *   `users/{uid}/Playlists/{id}/Tracks/{trackId}` — the same layout the
 *   React Native app writes, so both apps see the same playlists.
 *
 * Sync never deletes local data: migration only adds playlists that are
 * missing locally, and a failed push leaves pendingSync set for retry.
 * Tokens and the API key are never logged or included in exceptions.
 */
class FirebaseRestService(
    private val paths: LibraryPaths,
    val config: FirebaseConfig = FirebaseConfig.fromEnvironment(),
    private val clock: () -> Long = System::currentTimeMillis,
) : PlaylistCloudSync {
    private val mutex = Mutex()
    private var session: FirebaseSession? = null
    private var restored = false

    private val client: HttpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(10))
        .followRedirects(HttpClient.Redirect.NORMAL)
        .build()

    private val _user = MutableStateFlow<ProfileUser?>(null)
    /** Current user; null until [restore] resolves guest vs. session. */
    val user: StateFlow<ProfileUser?> = _user.asStateFlow()

    val isConfigured: Boolean get() = config.isConfigured

    private val sessionStore
        get() = AtomicJsonStore(File(paths.libraryDir, "firebase-session.json"))
    private val guestStore
        get() = AtomicJsonStore(File(paths.libraryDir, "guest-identity.json"))

    // ------------------------------------------------------------- Identity

    /** Stable local guest id (`usr_…`), created once and persisted. */
    suspend fun guestId(): String {
        val existing = (guestStore.read() as? AtomicJsonStore.ReadResult.Ok)
            ?.root?.str("guestId")
        if (!existing.isNullOrBlank()) return existing
        val created = "usr_" + UUID.randomUUID().toString().replace("-", "").take(12)
        guestStore.write(buildJsonObject { put("guestId", created) })
        return created
    }

    /** Restore a persisted session (refreshing it) or fall back to guest. */
    suspend fun restore(): ProfileUser {
        mutex.withLock {
            if (!restored) {
                restored = true
                val root = (sessionStore.read() as? AtomicJsonStore.ReadResult.Ok)?.root
                session = root?.let { decodeSession(it) }
            }
        }
        val current = session
        if (current != null && isConfigured) {
            runCatching { validIdToken() }
                .onFailure {
                    // Expired/revoked refresh token: back to guest, local
                    // account data stays scoped on disk untouched.
                    mutex.withLock {
                        session = null
                        sessionStore.delete()
                    }
                }
        }
        return publishUser()
    }

    private suspend fun publishUser(): ProfileUser {
        val current = session
        val profile = if (current != null) {
            ProfileUser(
                uid = current.uid,
                email = current.email,
                displayName = current.displayName
                    ?: current.email?.substringBefore('@')
                    ?: if (current.isAnonymous) "Visitante" else "Usuário",
                photoUrl = current.photoUrl,
                isAnonymous = current.isAnonymous,
                isSignedIn = !current.isAnonymous,
            )
        } else {
            ProfileUser(uid = guestId(), displayName = "Visitante", isAnonymous = true)
        }
        _user.value = profile
        return profile
    }

    /** Storage scope for library data: account uid, else guest. */
    fun currentScope(): String =
        session?.takeIf { !it.isAnonymous }?.uid ?: GUEST_SCOPE

    fun currentUidOrNull(): String? = session?.uid

    // ----------------------------------------------------------------- Auth

    suspend fun signIn(email: String, password: String): ProfileUser {
        requireConfigured()
        val response = authRequest(
            "accounts:signInWithPassword",
            buildJsonObject {
                put("email", email.trim())
                put("password", password)
                put("returnSecureToken", true)
            },
        )
        adoptSession(response, anonymous = false)
        // Login does not depend on the profile read: a Firestore rule
        // problem must not turn a good login into an error.
        runCatching { loadProfileDocument() }
        return publishUser()
    }

    suspend fun register(
        email: String,
        password: String,
        displayName: String = "",
    ): ProfileUser {
        requireConfigured()
        val response = authRequest(
            "accounts:signUp",
            buildJsonObject {
                put("email", email.trim())
                put("password", password)
                put("returnSecureToken", true)
            },
        )
        adoptSession(
            response,
            anonymous = false,
            displayName = displayName.trim().ifBlank { email.substringBefore('@') },
        )
        // Auth is the login source of truth; profile doc is best-effort.
        runCatching {
            val uid = session!!.uid
            patchDocument(
                "users/$uid",
                buildJsonObject {
                    put("email", email.trim())
                    put("displayName", session!!.displayName ?: email.substringBefore('@'))
                    put("createdAt", java.time.Instant.ofEpochMilli(clock()).toString())
                    put("photoURL", JsonNull)
                },
            )
        }
        return publishUser()
    }

    /**
     * Anonymous Firebase session (shared music-knowledge catalog). Only
     * created on explicit request; plain guest mode never needs it.
     */
    suspend fun ensureAnonymousSession(): ProfileUser {
        requireConfigured()
        if (session != null) {
            runCatching { validIdToken() }.getOrElse {
                mutex.withLock { session = null }
            }
        }
        if (session == null) {
            val response = authRequest(
                "accounts:signUp",
                buildJsonObject { put("returnSecureToken", true) },
            )
            adoptSession(response, anonymous = true)
        }
        return publishUser()
    }

    /** Sign out; never reuse the account uid as the guest identity. */
    suspend fun signOut(): ProfileUser {
        mutex.withLock {
            session = null
            sessionStore.delete()
        }
        return publishUser()
    }

    /**
     * Connectivity probe mirroring the old "Testar Firebase" button:
     * ensures a (possibly anonymous) session and reads the profile doc.
     * Returns a human status; throws [FirebaseRestException] on failure.
     */
    suspend fun testConnection(): String {
        if (!isConfigured) {
            throw FirebaseRestException(
                "firebase/unavailable",
                "Firebase não configurado neste build; modo visitante ativo.",
            )
        }
        val profile = ensureAnonymousSession()
        getDocument("users/${profile.uid}/MusicPreferences/player_settings")
        return "Firebase conectado"
    }

    private fun requireConfigured() {
        if (!isConfigured) {
            throw FirebaseRestException(
                "firebase/unavailable",
                "Firebase não configurado (${config.missingKeys.joinToString(", ")}); " +
                    "continuando como visitante.",
            )
        }
    }

    private suspend fun adoptSession(
        response: JsonObject,
        anonymous: Boolean,
        displayName: String? = null,
    ) {
        val uid = response.str("localId")
            ?: throw FirebaseRestException("auth/invalid-response", "Resposta de login inválida.")
        val adopted = FirebaseSession(
            uid = uid,
            email = response.str("email"),
            displayName = displayName ?: response.str("displayName"),
            photoUrl = response.str("photoUrl"),
            isAnonymous = anonymous,
            idToken = response.str("idToken") ?: "",
            refreshToken = response.str("refreshToken") ?: "",
            expiresAt = clock() + (response.str("expiresIn")?.toLongOrNull() ?: 3600L) * 1000,
        )
        mutex.withLock {
            session = adopted
            restored = true
            persistSessionLocked()
        }
    }

    private suspend fun loadProfileDocument() {
        val current = session ?: return
        val document = getDocument("users/${current.uid}") ?: return
        mutex.withLock {
            val latest = session ?: return
            session = latest.copy(
                displayName = document.str("displayName") ?: latest.displayName,
                photoUrl = document.str("photoURL") ?: latest.photoUrl,
            )
            persistSessionLocked()
        }
    }

    private suspend fun persistSessionLocked() {
        val current = session ?: return
        sessionStore.write(buildJsonObject {
            put("uid", current.uid)
            current.email?.let { put("email", it) }
            current.displayName?.let { put("displayName", it) }
            current.photoUrl?.let { put("photoUrl", it) }
            put("isAnonymous", current.isAnonymous)
            put("idToken", current.idToken)
            put("refreshToken", current.refreshToken)
            put("expiresAt", current.expiresAt)
        })
    }

    private fun decodeSession(root: JsonObject): FirebaseSession? {
        val uid = root.str("uid") ?: return null
        val refreshToken = root.str("refreshToken") ?: return null
        return FirebaseSession(
            uid = uid,
            email = root.str("email"),
            displayName = root.str("displayName"),
            photoUrl = root.str("photoUrl"),
            isAnonymous = root.bool("isAnonymous"),
            idToken = root.str("idToken") ?: "",
            refreshToken = refreshToken,
            expiresAt = root.long("expiresAt") ?: 0L,
        )
    }

    /** A non-expired ID token, refreshing (and persisting) when needed. */
    private suspend fun validIdToken(): String {
        val current = session
            ?: throw FirebaseRestException("auth/no-session", "Sem sessão do Firebase.")
        if (current.idToken.isNotBlank() && clock() < current.expiresAt - 60_000) {
            return current.idToken
        }
        requireConfigured()
        val form = "grant_type=refresh_token&refresh_token=" +
            URLEncoder.encode(current.refreshToken, StandardCharsets.UTF_8)
        val response = httpJson(
            url = "https://securetoken.googleapis.com/v1/token?key=${config.apiKey}",
            body = form,
            contentType = "application/x-www-form-urlencoded",
        )
        val refreshed = current.copy(
            idToken = response.str("id_token") ?: current.idToken,
            refreshToken = response.str("refresh_token") ?: current.refreshToken,
            expiresAt = clock() +
                (response.str("expires_in")?.toLongOrNull() ?: 3600L) * 1000,
        )
        mutex.withLock {
            if (session?.uid == refreshed.uid) {
                session = refreshed
                persistSessionLocked()
            }
        }
        return refreshed.idToken
    }

    private suspend fun authRequest(action: String, payload: JsonObject): JsonObject =
        httpJson(
            url = "https://identitytoolkit.googleapis.com/v1/$action?key=${config.apiKey}",
            body = payload.toString(),
            contentType = "application/json",
        )

    // ------------------------------------------------------------- Firestore

    private fun documentsBase(): String {
        requireConfigured()
        return "https://firestore.googleapis.com/v1/projects/${config.projectId}" +
            "/databases/(default)/documents"
    }

    /** Get one document as plain JSON fields; null when it does not exist. */
    suspend fun getDocument(path: String): JsonObject? {
        val token = validIdToken()
        val response = httpJsonOrNull(
            url = "${documentsBase()}/${encodePath(path)}",
            bearer = token,
        ) ?: return null
        return decodeFields(response.obj("fields") ?: JsonObject(emptyMap()))
    }

    /** List a collection (all pages) as (documentId, plain fields) pairs. */
    suspend fun listCollection(path: String): List<Pair<String, JsonObject>> {
        val token = validIdToken()
        val results = mutableListOf<Pair<String, JsonObject>>()
        var pageToken: String? = null
        do {
            val query = buildString {
                append("?pageSize=300")
                pageToken?.let {
                    append("&pageToken=")
                    append(URLEncoder.encode(it, StandardCharsets.UTF_8))
                }
            }
            val response = httpJsonOrNull(
                url = "${documentsBase()}/${encodePath(path)}$query",
                bearer = token,
            ) ?: break
            response.arr("documents").objects().forEach { document ->
                val name = document.str("name") ?: return@forEach
                val id = name.substringAfterLast('/')
                results += id to decodeFields(document.obj("fields") ?: JsonObject(emptyMap()))
            }
            pageToken = response.str("nextPageToken")
        } while (!pageToken.isNullOrBlank())
        return results
    }

    /** Create or merge-update one document from plain JSON fields. */
    suspend fun patchDocument(path: String, fields: JsonObject) {
        val token = validIdToken()
        val mask = fields.keys.joinToString("&") {
            "updateMask.fieldPaths=${URLEncoder.encode(it, StandardCharsets.UTF_8)}"
        }
        httpJson(
            url = "${documentsBase()}/${encodePath(path)}?$mask",
            body = buildJsonObject { put("fields", encodeFields(fields)) }.toString(),
            contentType = "application/json",
            bearer = token,
            method = "PATCH",
        )
    }

    suspend fun deleteDocument(path: String) {
        val token = validIdToken()
        httpJsonOrNull(
            url = "${documentsBase()}/${encodePath(path)}",
            bearer = token,
            method = "DELETE",
        )
    }

    private sealed interface BatchWrite {
        data class Update(val path: String, val fields: JsonObject) : BatchWrite
        data class Delete(val path: String) : BatchWrite
    }

    /** batchWrite in chunks of 200 (well under the Firestore limit). */
    private suspend fun batchWrite(writes: List<BatchWrite>) {
        if (writes.isEmpty()) return
        val token = validIdToken()
        val base = "projects/${config.projectId}/databases/(default)/documents"
        writes.chunked(200).forEach { chunk ->
            val payload = buildJsonObject {
                putJsonArray("writes") {
                    chunk.forEach { write ->
                        add(buildJsonObject {
                            when (write) {
                                is BatchWrite.Update -> putJsonObject("update") {
                                    put("name", "$base/${write.path}")
                                    put("fields", encodeFields(write.fields))
                                }
                                is BatchWrite.Delete -> put("delete", "$base/${write.path}")
                            }
                        })
                    }
                }
            }
            httpJson(
                url = "${documentsBase()}:batchWrite",
                body = payload.toString(),
                contentType = "application/json",
                bearer = token,
            )
        }
    }

    // ------------------------------------------- PlaylistCloudSync (mirror)

    override suspend fun pull(uid: String): List<PlaylistRecord> {
        val playlists = listCollection("users/$uid/Playlists")
        return playlists.map { (id, fields) ->
            val tracks = listCollection("users/$uid/Playlists/$id/Tracks")
                .mapNotNull { (_, trackFields) -> TrackCodec.decode(trackFields) }
            PlaylistRecord(
                id = id,
                name = fields.str("name") ?: "",
                description = fields.str("description") ?: "",
                artworkUrl = fields.str("artworkUrl"),
                tracks = tracks,
                createdAt = parseInstant(fields.str("createdAt")),
                updatedAt = parseInstant(fields.str("updatedAt")),
                importSource = fields.str("importSource"),
                sourceId = fields.str("sourceId"),
                snapshot = fields.str("snapshot"),
                pendingSync = false,
            )
        }
    }

    override suspend fun push(
        uid: String,
        records: List<PlaylistRecord>,
    ): Set<String> {
        val writes = mutableListOf<BatchWrite>()
        records.forEach { record ->
            val playlistPath = "users/$uid/Playlists/${record.id}"
            if (record.deleted) {
                val seenTrackIds = mutableMapOf<String, Int>()
                record.tracks.forEachIndexed { index, track ->
                    val occurrence = seenTrackIds.getOrDefault(track.id, 0)
                    seenTrackIds[track.id] = occurrence + 1
                    val documentId = if (occurrence == 0) track.id else "${track.id}-$index"
                    writes += BatchWrite.Delete("$playlistPath/Tracks/$documentId")
                }
                writes += BatchWrite.Delete(playlistPath)
            } else {
                writes += BatchWrite.Update(
                    playlistPath,
                    buildJsonObject {
                        put("name", record.name)
                        put("description", record.description)
                        put("artworkUrl", record.artworkUrl ?: "")
                        put("trackCount", record.tracks.size)
                        record.importSource?.let { put("importSource", it) }
                            ?: put("importSource", JsonNull)
                        record.sourceId?.let { put("sourceId", it) }
                            ?: put("sourceId", JsonNull)
                        record.snapshot?.let { put("snapshot", it) }
                            ?: put("snapshot", JsonNull)
                        put("importPending", false)
                        put("createdAt", instant(record.createdAt))
                        put("updatedAt", instant(record.updatedAt))
                    },
                )
                // Duplicate recordings keep distinct documents (the track
                // id inside the fields stays authoritative on pull).
                val seenTrackIds = mutableMapOf<String, Int>()
                record.tracks.forEachIndexed { index, track ->
                    val occurrence = seenTrackIds.getOrDefault(track.id, 0)
                    seenTrackIds[track.id] = occurrence + 1
                    val documentId = if (occurrence == 0) track.id else "${track.id}-$index"
                    writes += BatchWrite.Update(
                        "$playlistPath/Tracks/$documentId",
                        TrackCodec.encode(track),
                    )
                }
            }
        }
        batchWrite(writes)
        return records.map { it.id }.toSet()
    }

    private fun instant(epochMs: Long): String =
        java.time.Instant.ofEpochMilli(if (epochMs > 0) epochMs else clock()).toString()

    private fun parseInstant(value: String?): Long =
        value?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() }.getOrNull() }
            ?: value?.toLongOrNull() ?: 0L

    // ------------------------------------------------------------------ HTTP

    private fun encodePath(path: String): String =
        path.split('/').joinToString("/") {
            URLEncoder.encode(it, StandardCharsets.UTF_8).replace("+", "%20")
        }

    private suspend fun httpJson(
        url: String,
        body: String? = null,
        contentType: String? = null,
        bearer: String? = null,
        method: String = "POST",
    ): JsonObject = httpJsonOrNull(url, body, contentType, bearer, method)
        ?: throw FirebaseRestException("firebase/not-found", "Recurso não encontrado.")

    /** Null only on 404; other failures throw with a sanitized message. */
    private suspend fun httpJsonOrNull(
        url: String,
        body: String? = null,
        contentType: String? = null,
        bearer: String? = null,
        method: String = "GET",
    ): JsonObject? = withContext(Dispatchers.IO) {
        val builder = HttpRequest.newBuilder(URI.create(url))
            .timeout(Duration.ofSeconds(30))
            .header("Accept", "application/json")
        if (contentType != null) builder.header("Content-Type", contentType)
        if (bearer != null) builder.header("Authorization", "Bearer $bearer")
        when {
            body != null -> builder.method(
                method,
                HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8),
            )
            method == "GET" -> builder.GET()
            else -> builder.method(method, HttpRequest.BodyPublishers.noBody())
        }
        val response = try {
            client.send(builder.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
        } catch (error: Exception) {
            throw FirebaseRestException(
                "firebase/network",
                "Sem conexão com o Firebase agora; seus dados locais estão salvos.",
            )
        }
        val parsed = runCatching {
            Json.parseToJsonElement(response.body()) as? JsonObject
        }.getOrNull()
        when {
            response.statusCode() in 200..299 -> parsed ?: JsonObject(emptyMap())
            response.statusCode() == 404 -> null
            else -> throw firebaseError(response.statusCode(), parsed)
        }
    }

    private fun firebaseError(status: Int, body: JsonObject?): FirebaseRestException {
        val rawCode = body?.obj("error")?.str("message")
            ?: body?.str("error")
            ?: "HTTP_$status"
        val code = rawCode.substringBefore(' ').trim().ifBlank { "HTTP_$status" }
        val friendly = when (code) {
            "EMAIL_NOT_FOUND", "INVALID_PASSWORD", "INVALID_LOGIN_CREDENTIALS" ->
                "Email ou senha incorretos."
            "EMAIL_EXISTS" -> "Este email já tem uma conta. Faça login."
            "WEAK_PASSWORD" -> "A senha deve ter pelo menos 6 caracteres."
            "INVALID_EMAIL" -> "Email inválido."
            "USER_DISABLED" -> "Esta conta foi desativada."
            "TOO_MANY_ATTEMPTS_TRY_LATER" ->
                "Muitas tentativas. Aguarde um pouco e tente de novo."
            "OPERATION_NOT_ALLOWED" ->
                "Este método de login não está habilitado no Firebase."
            "PERMISSION_DENIED" -> "Sem permissão no Firebase para esta operação."
            "UNAUTHENTICATED" -> "Sessão expirada. Faça login novamente."
            else -> "Firebase: $code"
        }
        return FirebaseRestException(code, friendly)
    }

    // ------------------------------------------- Firestore value conversion

    private fun encodeFields(fields: JsonObject): JsonObject = buildJsonObject {
        fields.forEach { (key, value) -> put(key, encodeValue(value)) }
    }

    private fun encodeValue(value: JsonElement): JsonObject = when (value) {
        is JsonNull -> buildJsonObject { put("nullValue", JsonNull) }
        is JsonPrimitive -> when {
            value.booleanOrNull != null ->
                buildJsonObject { put("booleanValue", value.booleanOrNull!!) }
            value.isString -> buildJsonObject { put("stringValue", value.content) }
            value.longOrNull != null && !value.content.contains('.') &&
                !value.content.contains('e', ignoreCase = true) ->
                buildJsonObject { put("integerValue", value.longOrNull.toString()) }
            else -> buildJsonObject {
                put("doubleValue", value.doubleOrNull ?: 0.0)
            }
        }
        is JsonArray -> buildJsonObject {
            putJsonObject("arrayValue") {
                putJsonArray("values") { value.forEach { add(encodeValue(it)) } }
            }
        }
        is JsonObject -> buildJsonObject {
            putJsonObject("mapValue") { put("fields", encodeFields(value)) }
        }
    }

    private fun decodeFields(fields: JsonObject): JsonObject = buildJsonObject {
        fields.forEach { (key, value) ->
            (value as? JsonObject)?.let { put(key, decodeValue(it)) }
        }
    }

    private fun decodeValue(value: JsonObject): JsonElement = when {
        "nullValue" in value -> JsonNull
        "booleanValue" in value -> JsonPrimitive(value.bool("booleanValue"))
        "integerValue" in value ->
            JsonPrimitive(value.str("integerValue")?.toLongOrNull() ?: 0L)
        "doubleValue" in value -> JsonPrimitive(value.double("doubleValue") ?: 0.0)
        "stringValue" in value -> JsonPrimitive(value.str("stringValue") ?: "")
        "timestampValue" in value -> JsonPrimitive(value.str("timestampValue") ?: "")
        "arrayValue" in value -> JsonArray(
            value.obj("arrayValue")?.arr("values")?.objects()
                ?.map { decodeValue(it) } ?: emptyList(),
        )
        "mapValue" in value ->
            decodeFields(value.obj("mapValue")?.obj("fields") ?: JsonObject(emptyMap()))
        else -> JsonNull
    }
}
