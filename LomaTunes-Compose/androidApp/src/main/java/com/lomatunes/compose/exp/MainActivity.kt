/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes.compose.exp

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.lomatunes.App

/**
 * Experimental entry point. Wiring the real Chaquopy transport
 * (YtDlpBackend), Media3 PlaybackController and the offline-first
 * repositories happens here once those platform layers land; until then
 * App(...) renders on the demo stubs. Distinct applicationId
 * (com.lomatunes.compose.exp) so it installs beside production LomaTunes.
 */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContent { App() }
    }
}
