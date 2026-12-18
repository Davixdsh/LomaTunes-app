/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 *
 * Profile + Auth screens ported from the current app
 * (screens/Profile.js, screens/profile/, screens/AuthScreen.js):
 * user header, usage statistics, login/register/guest, Firebase probe,
 * the four independent cache-clear buttons with confirmation, and the
 * About block. Pure UI over callbacks — the platform layer owns
 * Firebase, storage and cache directories.
 */
package com.lomatunes.ui.screen

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.lomatunes.ui.contract.LyricsKaraokeMode
import com.lomatunes.ui.icon.LomaIcons
import com.lomatunes.ui.icon.Person

/** The four independently clearable caches (mirrors the platform enum). */
enum class ProfileCacheKind(val label: String) {
    LYRICS("Limpar cache de letras"),
    SONGS("Limpar cache de músicas"),
    VIDEOS("Limpar cache de videoclipes"),
    COVERS("Limpar cache de capas"),
}

/** Everything Profile renders; supplied by the platform layer. */
data class ProfileUiState(
    val displayName: String = "Visitante",
    val email: String? = null,
    val userId: String = "",
    val isAnonymous: Boolean = true,
    val totalPlays: Int = 0,
    val historyCount: Int = 0,
    val favoritesCount: Int = 0,
    val playlistsCount: Int = 0,
    val downloadsCount: Int = 0,
    val firebaseConfigured: Boolean = false,
    val firebaseStatus: String? = null,
    val checkingFirebase: Boolean = false,
    val cacheSizesLabel: Map<ProfileCacheKind, String> = emptyMap(),
    val cacheStatus: String? = null,
    /** Karaoke fill mode (persisted by the platform layer). */
    val karaokeMode: LyricsKaraokeMode = LyricsKaraokeMode.PROGRESSIVE,
    val versionLabel: String = "",
    val runtimeLabel: String? = null,
    val loading: Boolean = false,
    val authBusy: Boolean = false,
    val authError: String? = null,
)

/**
 * Profile screen with inline Auth form (login / register / guest), as in
 * the current app where login is an optional route opened from Profile.
 * All actions are callbacks; nothing here touches storage or network.
 */
@Composable
fun ProfileScreen(
    state: ProfileUiState,
    onLogin: (email: String, password: String) -> Unit = { _, _ -> },
    onRegister: (name: String, email: String, password: String) -> Unit = { _, _, _ -> },
    onLogout: () -> Unit = {},
    onContinueAsGuest: () -> Unit = {},
    onTestFirebase: () -> Unit = {},
    onClearCache: (ProfileCacheKind) -> Unit = {},
    onKaraokeModeChange: (LyricsKaraokeMode) -> Unit = {},
    onOpenApprovedChoices: () -> Unit = {},
    onOpenLyricsSettings: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    var authOpen by remember { mutableStateOf(false) }
    var confirmingCache by remember { mutableStateOf<ProfileCacheKind?>(null) }
    var confirmingLogout by remember { mutableStateOf(false) }

    if (state.loading) {
        Box(modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            CircularProgressIndicator()
        }
        return
    }

    LazyColumn(
        modifier.fillMaxSize(),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Surface(
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.primaryContainer,
                    modifier = Modifier.size(64.dp),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            LomaIcons.Person,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onPrimaryContainer,
                            modifier = Modifier.size(36.dp),
                        )
                    }
                }
                Spacer(Modifier.width(16.dp))
                Column {
                    Text(
                        state.displayName,
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        state.email ?: if (state.isAnonymous) {
                            "Modo visitante — seus dados ficam neste aparelho"
                        } else {
                            ""
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        item {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                ProfileStat("${state.totalPlays}", "Reproduções")
                ProfileStat("${state.playlistsCount}", "Playlists")
                ProfileStat("${state.favoritesCount}", "Favoritas")
                ProfileStat("${state.downloadsCount}", "Downloads")
                ProfileStat("${state.historyCount}", "Histórico")
            }
        }

        if (authOpen && state.isAnonymous) {
            item {
                AuthForm(
                    busy = state.authBusy,
                    error = state.authError,
                    firebaseConfigured = state.firebaseConfigured,
                    onLogin = onLogin,
                    onRegister = onRegister,
                    onContinueAsGuest = {
                        authOpen = false
                        onContinueAsGuest()
                    },
                )
            }
        } else {
            item {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (state.isAnonymous) {
                        Button(
                            onClick = { authOpen = true },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text("Fazer Login") }
                    } else if (confirmingLogout) {
                        Text(
                            "Tem certeza que deseja sair?",
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = {
                                confirmingLogout = false
                                onLogout()
                            }) { Text("Sair") }
                            OutlinedButton(onClick = { confirmingLogout = false }) {
                                Text("Cancelar")
                            }
                        }
                    } else {
                        OutlinedButton(
                            onClick = { confirmingLogout = true },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text("Sair da Conta") }
                    }
                    OutlinedButton(
                        onClick = onOpenApprovedChoices,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("Gerenciar letras e versões aprovadas") }
                    OutlinedButton(
                        onClick = onOpenLyricsSettings,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("Configurar letras") }
                    OutlinedButton(
                        onClick = onTestFirebase,
                        enabled = !state.checkingFirebase,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            if (state.checkingFirebase) {
                                "Verificando conexão…"
                            } else {
                                "Testar Firebase"
                            },
                        )
                    }
                    state.firebaseStatus?.let { status ->
                        Text(status, style = MaterialTheme.typography.bodyMedium)
                    }
                    if (!state.firebaseConfigured) {
                        Text(
                            "Firebase não configurado neste build; " +
                                "playlists e preferências ficam salvas localmente.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }

        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "Letra sincronizada",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    "Como o verde avança nas sílabas e palavras:",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    KaraokeModeOption(
                        selected = state.karaokeMode == LyricsKaraokeMode.PROGRESSIVE,
                        label = LyricsKaraokeMode.PROGRESSIVE.label,
                        description = "Preenche dentro da sílaba",
                        onClick = {
                            onKaraokeModeChange(LyricsKaraokeMode.PROGRESSIVE)
                        },
                        modifier = Modifier.weight(1f),
                    )
                    KaraokeModeOption(
                        selected = state.karaokeMode == LyricsKaraokeMode.SEGMENT,
                        label = LyricsKaraokeMode.SEGMENT.label,
                        description = "Acende a sílaba inteira",
                        onClick = {
                            onKaraokeModeChange(LyricsKaraokeMode.SEGMENT)
                        },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "Gerenciamento de cache",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.Bold,
                )
                ProfileCacheKind.entries.forEach { kind ->
                    OutlinedButton(
                        onClick = { confirmingCache = kind },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        val size = state.cacheSizesLabel[kind]
                        Text(if (size.isNullOrBlank()) kind.label else "${kind.label} ($size)")
                    }
                }
                confirmingCache?.let { kind ->
                    Text(
                        "Apagar somente: ${kind.label.removePrefix("Limpar ")}? " +
                            "Os outros caches e seus dados permanecem.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = {
                            confirmingCache = null
                            onClearCache(kind)
                        }) { Text("Confirmar limpeza") }
                        OutlinedButton(onClick = { confirmingCache = null }) {
                            Text("Cancelar")
                        }
                    }
                }
                state.cacheStatus?.let { status ->
                    Text(status, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }

        item {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    "Sobre o LomaTunes",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.Bold,
                )
                if (state.versionLabel.isNotBlank()) {
                    Text("Versão ${state.versionLabel}", style = MaterialTheme.typography.bodyMedium)
                }
                Text(
                    state.runtimeLabel ?: "Processamento: LOCAL",
                    style = MaterialTheme.typography.bodyMedium,
                )
                if (state.userId.isNotBlank()) {
                    Text(
                        "Seu ID: ${state.userId}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

/** One selectable karaoke-mode option; the chosen one is filled. */
@Composable
private fun KaraokeModeOption(
    selected: Boolean,
    label: String,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (selected) {
        Button(onClick = onClick, modifier = modifier) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text("✓ $label", fontWeight = FontWeight.Bold)
                Text(description, style = MaterialTheme.typography.bodySmall)
            }
        }
    } else {
        OutlinedButton(onClick = onClick, modifier = modifier) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(label, fontWeight = FontWeight.Bold)
                Text(description, style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

@Composable
private fun ProfileStat(value: String, label: String) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Text(value, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
        Text(
            label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** Login / register / guest form with the current app's validation. */
@Composable
private fun AuthForm(
    busy: Boolean,
    error: String?,
    firebaseConfigured: Boolean,
    onLogin: (String, String) -> Unit,
    onRegister: (String, String, String) -> Unit,
    onContinueAsGuest: () -> Unit,
) {
    var registerMode by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var localError by remember { mutableStateOf<String?>(null) }

    fun submit() {
        val cleanEmail = email.trim()
        localError = when {
            registerMode && name.isBlank() -> "Digite seu nome"
            cleanEmail.isBlank() -> "Digite seu email"
            !Regex("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$").matches(cleanEmail) -> "Email inválido"
            password.isEmpty() -> "Digite sua senha"
            password.length < 6 -> "A senha deve ter pelo menos 6 caracteres"
            registerMode && password != confirmPassword -> "As senhas não coincidem"
            else -> null
        }
        if (localError != null) return
        if (registerMode) {
            onRegister(name.trim(), cleanEmail, password)
        } else {
            onLogin(cleanEmail, password)
        }
    }

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.padding(20.dp).widthIn(max = 560.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                "LomaTunes",
                style = MaterialTheme.typography.headlineMedium,
                fontWeight = FontWeight.Bold,
            )
            Text(
                "Descubra sua música.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            (localError ?: error)?.let { message ->
                Text(
                    message,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.error,
                )
            }
            if (!firebaseConfigured) {
                Text(
                    "Login indisponível neste build (Firebase não configurado). " +
                        "Você pode continuar como visitante; nada se perde.",
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
            if (registerMode) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("Nome") },
                    placeholder = { Text("Seu nome") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            OutlinedTextField(
                value = email,
                onValueChange = { email = it },
                label = { Text("Email") },
                placeholder = { Text("seu@email.com") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Email,
                    imeAction = ImeAction.Next,
                ),
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = password,
                onValueChange = { password = it },
                label = { Text("Senha") },
                placeholder = { Text("Mínimo 6 caracteres") },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    imeAction = if (registerMode) ImeAction.Next else ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(onDone = { submit() }),
                modifier = Modifier.fillMaxWidth(),
            )
            if (registerMode) {
                OutlinedTextField(
                    value = confirmPassword,
                    onValueChange = { confirmPassword = it },
                    label = { Text("Confirmar Senha") },
                    placeholder = { Text("Digite a senha novamente") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Done,
                    ),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Button(
                onClick = { submit() },
                enabled = !busy && firebaseConfigured,
                modifier = Modifier.fillMaxWidth().height(52.dp),
            ) {
                if (busy) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(20.dp),
                        color = MaterialTheme.colorScheme.onPrimary,
                    )
                    Spacer(Modifier.width(8.dp))
                }
                Text(if (registerMode) "Criar Conta" else "Entrar")
            }
            TextButton(
                onClick = {
                    registerMode = !registerMode
                    name = ""
                    email = ""
                    password = ""
                    confirmPassword = ""
                    localError = null
                },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    if (registerMode) {
                        "Já tem conta? Fazer login"
                    } else {
                        "Não tem conta? Criar conta"
                    },
                )
            }
            OutlinedButton(
                onClick = onContinueAsGuest,
                modifier = Modifier.fillMaxWidth(),
            ) { Text("Continuar como visitante") }
        }
    }
}
