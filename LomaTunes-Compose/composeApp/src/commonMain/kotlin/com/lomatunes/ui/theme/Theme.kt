/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 *
 * Adapted from SimpMusic (https://github.com/maxrave-dev/SimpMusic),
 * commit 04b39c5f1021d53e4486c074317e1cb0448a207b, files
 * composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/ui/theme/Theme.kt
 * and Typo.kt, under the GNU General Public License v3.0
 * (see LICENSE/NOTICE.md).
 * Changes: package renamed; settings/DataStore, wallpaper dynamic color,
 * system-bar effects and the bundled Poppins font removed (plain
 * parameters + FontFamily.Default for now — re-adding Poppins needs its
 * OFL license file alongside); typography sizes kept from SimpMusic.
 */
package com.lomatunes.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.materialkolor.PaletteStyle
import com.materialkolor.rememberDynamicColorScheme

enum class ThemeMode { SYSTEM, LIGHT, DARK, AMOLED }

/**
 * Semantic colors that sit outside the Material 3 ColorScheme.
 * Read them via [LocalAppColors] inside composables.
 */
@Immutable
data class AppColors(
    val favorite: Color,
    val lyricActive: Color,
    val shimmerBackground: Color,
    val shimmerLine: Color,
    val overlay: Color,
    val overlayHeavy: Color,
)

private val DarkAppColors = AppColors(
    favorite = favoriteColor,
    lyricActive = lyricActiveColor,
    shimmerBackground = shimmerBackground,
    shimmerLine = shimmerLine,
    overlay = overlay,
    overlayHeavy = blackMoreOverlay,
)

// Overlays stay dark in both themes: they cover artwork, where content
// is always light.
private val LightAppColors = DarkAppColors.copy(
    shimmerBackground = shimmerBackgroundLight,
    shimmerLine = shimmerLineLight,
)

val LocalAppColors = staticCompositionLocalOf { DarkAppColors }

/** The one corner every rounded artwork takes — covers, thumbnails. */
val ArtworkShape = RoundedCornerShape(4.dp)

/** True in dark theme, for glass/blur surfaces that must adapt. */
val LocalIsDarkTheme = staticCompositionLocalOf { true }

/** Whether the AMOLED theme is on: pure black pages and panels. */
val LocalIsAmoled = staticCompositionLocalOf { false }

/**
 * Neutral surfaces for the light theme, on a pure neutral-grey ramp
 * (R=G=B, no seed tint); primary/secondary/tertiary stay seed-derived.
 * Page background #FAFAFA rather than pure white, which glares on a
 * large desktop window; pure white stays for the brightest tier.
 */
private fun ColorScheme.withNeutralLightSurfaces(): ColorScheme = copy(
    background = Color(0xFFFAFAFA),
    onBackground = Color(0xFF1B1B1B),
    surface = Color(0xFFFAFAFA),
    onSurface = Color(0xFF1B1B1B),
    surfaceVariant = Color(0xFFE2E2E2),
    onSurfaceVariant = Color(0xFF474747),
    // No tint overlay: it would wash surfaces with a lighter green.
    surfaceTint = Color.Transparent,
    surfaceBright = Color(0xFFFFFFFF),
    surfaceDim = Color(0xFFDADADA),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF7F7F7),
    surfaceContainer = Color(0xFFF1F1F1),
    surfaceContainerHigh = Color(0xFFECECEC),
    surfaceContainerHighest = Color(0xFFE6E6E6),
    outline = Color(0xFF777777),
    outlineVariant = Color(0xFFC7C7C7),
    inverseSurface = Color(0xFF303030),
    inverseOnSurface = Color(0xFFF1F1F1),
)


/**
 * Solid #1DB954 (never a lighter tonal green, never a gradient) for
 * every accent role, over neutral grey surfaces with no green tint.
 * Containers that Material would fill with light green become the
 * solid green itself (primary) or a neutral grey (secondary/tertiary),
 * with black content on the green, as in the old LomaTunes.
 */
private fun ColorScheme.withSolidLomaGreen(isDark: Boolean, isAmoled: Boolean): ColorScheme {
    val neutralContainer = if (isDark) Color(0xFF282828) else Color(0xFFE6E6E6)
    val onNeutralContainer = if (isDark) Color.White else Color(0xFF1B1B1B)
    val base = if (isDark) {
        copy(
            background = if (isAmoled) Color.Black else Color(0xFF121212),
            onBackground = Color.White,
            surface = if (isAmoled) Color.Black else Color(0xFF121212),
            onSurface = Color.White,
            surfaceVariant = Color(0xFF2A2A2A),
            onSurfaceVariant = Color(0xFFB3B3B3),
            surfaceTint = Color.Transparent,
            surfaceBright = Color(0xFF3A3A3A),
            surfaceDim = Color(0xFF121212),
            surfaceContainerLowest = Color(0xFF0D0D0D),
            surfaceContainerLow = Color(0xFF1A1A1A),
            surfaceContainer = Color(0xFF242424),
            surfaceContainerHigh = Color(0xFF2A2A2A),
            surfaceContainerHighest = Color(0xFF333333),
            outline = Color(0xFF727272),
            outlineVariant = Color(0xFF3A3A3A),
            inverseSurface = Color(0xFFF5F5F5),
            inverseOnSurface = Color(0xFF121212),
        )
    } else {
        withNeutralLightSurfaces()
    }
    return base.copy(
        primary = lomaGreen,
        onPrimary = Color.Black,
        primaryContainer = lomaGreen,
        onPrimaryContainer = Color.Black,
        secondary = lomaGreen,
        onSecondary = Color.Black,
        secondaryContainer = neutralContainer,
        onSecondaryContainer = onNeutralContainer,
        tertiary = lomaGreen,
        onTertiary = Color.Black,
        tertiaryContainer = neutralContainer,
        onTertiaryContainer = onNeutralContainer,
        inversePrimary = lomaGreen,
    )
}

/** Parses "RRGGBB" or "AARRGGBB" (optionally "#"-prefixed); null if malformed. */
fun parseThemeColorHex(hex: String): Color? {
    val clean = hex.trim().removePrefix("#")
    val argb = when (clean.length) {
        6 -> "FF$clean"
        8 -> clean
        else -> return null
    }
    return argb.toLongOrNull(16)?.let { Color(it) }
}

@Composable
fun LomaTheme(
    themeMode: ThemeMode = ThemeMode.DARK,
    seedColor: Color = seed,
    content: @Composable () -> Unit,
) {
    val isDark = when (themeMode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK, ThemeMode.AMOLED -> true
    }
    val isAmoled = themeMode == ThemeMode.AMOLED
    // The generated tonal palette lightens the seed and tints the
    // neutrals green; Davi's rule is the old green solid #1DB954 with
    // no gradient and no light green anywhere, so every primary-family
    // role is pinned to lomaGreen and surfaces to a neutral grey ramp
    // in both themes (see withSolidLomaGreen).
    val colorScheme = rememberDynamicColorScheme(
        seedColor = seedColor,
        isDark = isDark,
        isAmoled = isAmoled,
        style = PaletteStyle.TonalSpot,
        modifyColorScheme = { cs -> cs.withSolidLomaGreen(isDark, isAmoled) },
    )
    CompositionLocalProvider(
        LocalAppColors provides if (isDark) DarkAppColors else LightAppColors,
        LocalIsDarkTheme provides isDark,
        LocalIsAmoled provides isAmoled,
    ) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = lomaTypography(colorScheme),
            content = content,
        )
    }
}

/**
 * Typography adapted from SimpMusic's Typo.kt: same roles/sizes, titles
 * in onBackground, body in onSurfaceVariant (the old dark-only palette
 * was pure white titles over #A8A8A8 body).
 */
@Composable
fun lomaTypography(colorScheme: ColorScheme = MaterialTheme.colorScheme): Typography {
    val family = FontFamily.Default
    val title = colorScheme.onBackground
    val body = colorScheme.onSurfaceVariant
    fun style(size: Int, weight: FontWeight, color: Color, lineHeight: Int = size + 6) =
        TextStyle(fontFamily = family, fontSize = size.sp, lineHeight = lineHeight.sp, fontWeight = weight, color = color)
    return Typography(
        displayLarge = style(40, FontWeight.Bold, title, 48),
        displayMedium = style(34, FontWeight.Bold, title, 42),
        displaySmall = style(28, FontWeight.Bold, title, 36),
        headlineLarge = style(26, FontWeight.Bold, title, 34),
        headlineMedium = style(22, FontWeight.SemiBold, title, 30),
        headlineSmall = style(20, FontWeight.SemiBold, title, 28),
        titleLarge = style(18, FontWeight.SemiBold, title, 26),
        titleMedium = style(16, FontWeight.SemiBold, title, 24),
        titleSmall = style(14, FontWeight.SemiBold, title, 20),
        bodyLarge = style(16, FontWeight.Normal, body, 24),
        bodyMedium = style(14, FontWeight.Normal, body, 20),
        bodySmall = style(12, FontWeight.Normal, body, 16),
        labelLarge = style(14, FontWeight.SemiBold, title, 20),
        labelMedium = style(12, FontWeight.SemiBold, body, 16),
        labelSmall = style(11, FontWeight.SemiBold, body, 14),
    )
}
