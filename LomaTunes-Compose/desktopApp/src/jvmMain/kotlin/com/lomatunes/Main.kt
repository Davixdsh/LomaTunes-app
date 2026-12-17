/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes

import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Window
import androidx.compose.ui.window.application
import androidx.compose.ui.window.rememberWindowState

/**
 * Desktop entry point. Real wiring (embedded-CPython YtDlpBackend,
 * platform PlaybackController, repositories) is passed to App(...)
 * here once those layers land; defaults render the demo shell.
 */
fun main() = application {
    val windowState = rememberWindowState(width = 1280.dp, height = 800.dp)
    Window(
        onCloseRequest = ::exitApplication,
        title = "LomaTunes Compose (experimental)",
        state = windowState,
    ) {
        App()
    }
}
