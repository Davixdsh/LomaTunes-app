/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
 * General Public License for more details (LICENSE/NOTICE.md).
 */
package com.lomatunes.ui.screen

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

/**
 * In-app legal notices (GPL-3.0 appropriate legal notices): copyright,
 * absence of warranty, license and third-party attribution, reachable
 * from the "Sobre" tab without disturbing playback.
 */
@Composable
fun LegalNoticesScreen() {
    Column(
        Modifier.fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 20.dp),
    ) {
        Text(
            "Sobre e avisos legais",
            style = MaterialTheme.typography.headlineSmall,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(16.dp))
        LegalSection(
            "LomaTunes Compose (experimental)",
            "Copyright (C) 2026 Davi and contributors.\n\n" +
                "Este programa é software livre: você pode redistribuí-lo e/ou " +
                "modificá-lo sob os termos da GNU General Public License, " +
                "versão 3 (GPL-3.0), conforme publicada pela Free Software " +
                "Foundation. O texto completo da licença acompanha o código-fonte " +
                "em LomaTunes-Compose/LICENSE, e o código-fonte correspondente " +
                "está disponível no repositório do projeto.\n\n" +
                "Este programa é distribuído na esperança de ser útil, mas SEM " +
                "QUALQUER GARANTIA; sem mesmo a garantia implícita de " +
                "COMERCIALIZAÇÃO ou ADEQUAÇÃO A UM PROPÓSITO ESPECÍFICO. Veja a " +
                "GNU General Public License para mais detalhes.",
        )
        LegalSection(
            "SimpMusic (GPL-3.0)",
            "A camada visual desta interface experimental (tema, navegação, " +
                "Home/Busca/Biblioteca, miniplayer, os quatro estilos do player " +
                "e a visualização de letras sincronizadas) foi copiada/adaptada " +
                "do SimpMusic — https://github.com/maxrave-dev/SimpMusic — de " +
                "maxrave-dev e demais colaboradores, commit " +
                "04b39c5f1021d53e4486c074317e1cb0448a207b, sob a GNU GPL v3.0. " +
                "As modificações do LomaTunes estão documentadas em NOTICE.md e " +
                "THIRD_PARTY_NOTICES.md no código-fonte. O submódulo core do " +
                "SimpMusic não foi incorporado. Não há parceria, associação ou " +
                "aprovação dos desenvolvedores do SimpMusic.",
        )
        LegalSection(
            "Outros componentes",
            "Compose Multiplatform / Material 3 (JetBrains/Google, Apache-2.0), " +
                "Coil 3 (Apache-2.0), MaterialKolor (MIT), " +
                "kotlinx-coroutines e kotlinx-serialization (Apache-2.0), " +
                "ícones Material Symbols (Google, Apache-2.0), CPython (PSF " +
                "License), yt-dlp (Unlicense), ytmusicapi (MIT) e requests " +
                "(Apache-2.0). Detalhes em THIRD_PARTY_NOTICES.md.",
        )
        LegalSection(
            "Marcas e serviços",
            "LomaTunes é um projeto independente e não oficial, sem afiliação " +
                "com Google, YouTube, Spotify, Apple, SoundCloud ou SimpMusic. " +
                "Todos os nomes de produtos são marcas de seus respectivos donos.",
        )
        Spacer(Modifier.height(24.dp))
    }
}

@Composable
private fun LegalSection(title: String, body: String) {
    Text(
        title,
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
    )
    Spacer(Modifier.height(6.dp))
    Text(
        body,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    Spacer(Modifier.height(20.dp))
}
