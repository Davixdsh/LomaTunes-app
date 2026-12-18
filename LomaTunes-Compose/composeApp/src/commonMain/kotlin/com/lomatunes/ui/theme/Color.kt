/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * Adapted from SimpMusic (https://github.com/maxrave-dev/SimpMusic),
 * commit 04b39c5f1021d53e4486c074317e1cb0448a207b, file
 * composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/ui/theme/Color.kt
 * under the GNU General Public License v3.0 (see LICENSE/NOTICE.md).
 * Changes: package renamed; brand seed is the LomaTunes green instead of
 * SimpMusic's blue; active-lyric color is the same green (LomaTunes
 * karaoke), not SimpMusic's yellow; desktop panel color no longer reads
 * a composition local.
 */
package com.lomatunes.ui.theme

import androidx.compose.ui.graphics.Color

// ===== Brand =====

/**
 * The old LomaTunes green, solid #1DB954 everywhere it appears: no
 * gradient and no lighter tonal variant of it anywhere in the UI.
 * [LomaTheme] pins every primary-family role to exactly this color
 * instead of letting the generated tonal palette lighten it.
 */
val lomaGreen = Color(0xFF1DB954)

/** Brand seed color (the same solid green). SimpMusic seeds from blue. */
val seed = lomaGreen

/** SimpMusic's original seed, kept as a selectable theme color. */
val simpMusicSeed = Color(0xFF8ECAE6)

// ===== Semantic colors (not derivable from the color scheme) =====

/** Liked/favorite state (heart buttons, favorite tiles). */
val favoriteColor = Color(0xFFFF4081)

/** Currently playing lyric line / karaoke fill. */
val lyricActiveColor = lomaGreen

val shimmerBackground = Color(0x7E383737)
val shimmerLine = Color(0xFF4D4848)

// Light-theme counterparts of the shimmer tokens.
val shimmerBackgroundLight = Color(0x7EDCD8D8)
val shimmerLineLight = Color(0xFFCFC8C8)

val overlay = Color(0x32242424)
val blackMoreOverlay = Color(0x8F242424)

// ===== Desktop shell =====
// Spotify-style layering for the desktop window: the window itself takes
// the extreme, panels step one shade back towards the middle so they
// read as raised.

val desktopWindowDark = Color(0xFF000000)
val desktopWindowLight = Color(0xFFFFFFFF)
val desktopPanelDark = Color(0xFF121212)
