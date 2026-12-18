/*
 * LomaTunes Compose (experimental UI)
 * Copyright (C) 2026 Davi and contributors
 * Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
 */
// The file lives with the JVM player code, but the expect declaration it
// fulfils is in ui.screen.NowPlayingScreen, so the package must match it.
package com.lomatunes.ui.screen

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.awt.SwingPanel
import androidx.compose.ui.graphics.Color
import com.lomatunes.player.PlayerEngineJni
import java.awt.Canvas
import java.awt.Graphics
import java.awt.event.ComponentAdapter
import java.awt.event.ComponentEvent
import java.awt.event.HierarchyEvent
import javax.swing.SwingUtilities

/**
 * Real videoclip surface for Compose Desktop (Windows).
 *
 * A heavyweight AWT [Canvas] is hosted through [SwingPanel]; the native
 * bridge resolves its HWND via JAWT and parents a child HWND carrying a
 * Windows.UI.Composition DesktopWindowTarget whose brush is the single
 * PlayerEngine MediaPlayer's `GetSurface()` output
 * (backend/native-windows/src/video_surface.cpp). No Windows App SDK /
 * MediaPlayerElement / XamlIsland: this unpackaged JVM process has no
 * WinUI runtime to bootstrap, and the system composition stack renders
 * the same player that plays audio, so flipping audio<->video keeps
 * queue and position.
 *
 * Airspace: heavyweight content paints above the Skia layer inside its
 * bounds. Callers must not overlap Compose controls/sheets on this
 * rectangle and must pass [visible] = false before opening a sheet.
 *
 * Fallback: if attach fails (no peer yet, non-Windows, composition
 * unavailable) the canvas paints black with a short notice and audio
 * keeps playing; attach is retried on hierarchy/resize events.
 */
@Composable
actual fun LomaVideoSurface(visible: Boolean, modifier: Modifier) {
    val canvas = remember { VideoSurfaceCanvas() }
    DisposableEffect(canvas) {
        onDispose { canvas.detach() }
    }
    SwingPanel(
        factory = { canvas },
        modifier = modifier,
        background = Color.Black,
        update = { component ->
            component.surfaceVisible = visible
            component.ensureAttached()
            if (component.attached) {
                PlayerEngineJni.nativeSetVideoSurfaceVisible(visible)
                if (visible) PlayerEngineJni.nativeRefreshVideoSurface()
            }
        },
    )
}

private class VideoSurfaceCanvas : Canvas() {
    var attached: Boolean = false
        private set
    var surfaceVisible: Boolean = true

    init {
        background = java.awt.Color.BLACK
        // The native child HWND paints the pixels; AWT repainting the
        // parent underneath would only flicker.
        ignoreRepaint = true
        addComponentListener(object : ComponentAdapter() {
            override fun componentResized(event: ComponentEvent) {
                if (width <= 0 || height <= 0) return
                if (attached) {
                    PlayerEngineJni.nativeResizeVideoSurface(width, height)
                } else {
                    ensureAttached()
                }
            }

            override fun componentShown(event: ComponentEvent) {
                ensureAttached()
            }
        })
        addHierarchyListener { event ->
            if (event.changeFlags and HierarchyEvent.SHOWING_CHANGED.toLong() != 0L) {
                if (isShowing) ensureAttached() else detach()
            }
        }
    }

    /** Attach once the peer exists; safe to call repeatedly (EDT only). */
    fun ensureAttached() {
        if (attached || !isShowing || width <= 0 || height <= 0) return
        // JAWT needs the component's peer; isShowing implies it exists.
        attached = runCatching {
            PlayerEngineJni.nativeAttachVideoSurface(this, width, height)
        }.getOrDefault(false)
        if (attached) {
            owner = this
            PlayerEngineJni.nativeSetVideoSurfaceVisible(surfaceVisible)
            PlayerEngineJni.nativeRefreshVideoSurface()
        } else {
            repaint()
        }
    }

    fun detach() {
        // Layout/style transitions briefly compose two canvases; the
        // native surface is a singleton and the newer canvas owns it.
        // A stale canvas disposing must not tear down the live surface.
        if (owner !== this) {
            attached = false
            return
        }
        owner = null
        val wasAttached = attached
        attached = false
        if (wasAttached) {
            // Native detach joins the surface thread; keep it off the
            // composition/dispose path's critical section but ordered
            // before any later attach of a new canvas on the EDT queue.
            if (SwingUtilities.isEventDispatchThread()) {
                runCatching { PlayerEngineJni.nativeDetachVideoSurface() }
            } else {
                SwingUtilities.invokeLater {
                    runCatching { PlayerEngineJni.nativeDetachVideoSurface() }
                }
            }
        }
    }

    override fun paint(graphics: Graphics) {
        graphics.color = java.awt.Color.BLACK
        graphics.fillRect(0, 0, width, height)
        if (!attached) {
            graphics.color = java.awt.Color.WHITE
            val text = "Videoclipe indisponível nesta janela — o áudio continua."
            val metrics = graphics.fontMetrics
            graphics.drawString(
                text,
                ((width - metrics.stringWidth(text)) / 2).coerceAtLeast(8),
                height / 2,
            )
        }
    }

    private companion object {
        @Volatile
        var owner: VideoSurfaceCanvas? = null
    }
}
