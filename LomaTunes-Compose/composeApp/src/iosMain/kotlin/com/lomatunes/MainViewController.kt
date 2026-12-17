/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
package com.lomatunes

import androidx.compose.ui.window.ComposeUIViewController
import platform.UIKit.UIViewController

/**
 * iOS entry point, exported through the ComposeApp framework and hosted
 * by iosApp/LomaTunes. Real backend/player wiring is passed to App(...)
 * here once the iOS platform layers exist.
 */
fun MainViewController(): UIViewController = ComposeUIViewController { App() }
