package com.lomatunes.app

import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.math.abs

/**
 * Android floating miniplayer (Davi 2026-12-26): a draggable overlay
 * window that stays on top of other apps after leaving LomaTunes,
 * like the Windows always-on-top miniplayer. Playback itself keeps
 * running through LomaAudioEngineService (foreground service); this
 * window is only cover/title/transport, and its buttons drive the
 * same JS Player session through DeviceEventEmitter.
 *
 * Requires the special "draw over other apps" access
 * (SYSTEM_ALERT_WINDOW, already declared in the manifest): show()
 * opens the system settings screen and resolves "permission-needed"
 * until the user grants it, then the next tap shows the window.
 * On Android TV the permission screen may not exist; show() then
 * resolves "hidden" honestly instead of pretending.
 */
class LomaFloatingMiniPlayerModule(
    private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext), LifecycleEventListener {

    override fun getName(): String = "LomaFloatingMiniPlayer"

    private var windowManager: WindowManager? = null
    private var rootView: LinearLayout? = null
    private var layoutParams: WindowManager.LayoutParams? = null
    private var coverView: ImageView? = null
    private var titleView: TextView? = null
    private var artistView: TextView? = null
    private var playButton: TextView? = null
    private var progressView: ProgressBar? = null
    private var currentCoverUrl: String = ""
    private var playing: Boolean = false
    // State waiting for the overlay permission: shown automatically
    // when the user returns from settings with access granted, so
    // the first tap is enough.
    private var pendingStateJson: String? = null
    private var pendingSinceMs: Long = 0

    init {
        reactContext.addLifecycleEventListener(this)
    }

    override fun onHostResume() {
        // Re-clamp after rotation so the window never ends off-screen.
        val view = rootView
        val params = layoutParams
        if (view != null && params != null) {
            val metrics = reactContext.resources.displayMetrics
            params.x = params.x.coerceIn(
                0, maxOf(0, metrics.widthPixels - view.width))
            params.y = params.y.coerceIn(
                0, maxOf(0, metrics.heightPixels - view.height))
            try {
                windowManager?.updateViewLayout(view, params)
            } catch (_: Exception) {
            }
        }
        val pending = pendingStateJson ?: return
        // Expire a stale request: granting access long afterwards
        // must not pop the overlay up unprompted.
        if (System.currentTimeMillis() - pendingSinceMs > 5 * 60 * 1000) {
            pendingStateJson = null
            return
        }
        if (!canDrawOverlays()) return
        pendingStateJson = null
        UiThreadUtil.runOnUiThread {
            if (showInternal(pending) == "visible") {
                try {
                    reactContext
                        .getJSModule(
                            DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                        .emit("lomaFloatingMiniPlayerVisibility", "visible")
                } catch (_: Exception) {
                }
            }
        }
    }

    override fun onHostPause() {}

    override fun onHostDestroy() {}

    private fun dp(value: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP, value.toFloat(),
        reactContext.resources.displayMetrics,
    ).toInt()

    private fun canDrawOverlays(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
            Settings.canDrawOverlays(reactContext)

    @ReactMethod
    fun canDrawOverlays(promise: Promise) {
        promise.resolve(canDrawOverlays())
    }

    @ReactMethod
    fun requestOverlayPermission(promise: Promise) {
        promise.resolve(openOverlaySettings())
    }

    private fun openOverlaySettings(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        return try {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${reactContext.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            reactContext.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun emitAction(action: String) {
        try {
            reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("lomaFloatingMiniPlayerAction", JSONObject()
                    .put("action", action).toString())
        } catch (_: Exception) {
            // JS instance gone: the media notification still controls
            // playback; the overlay simply has nobody to talk to.
        }
    }

    private fun transportButton(label: String, action: String): TextView =
        TextView(reactContext).apply {
            text = label
            setTextColor(Color.WHITE)
            textSize = 20f
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(52))
            isClickable = true
            setOnClickListener { emitAction(action) }
        }

    private fun buildView(): LinearLayout {
        val background = GradientDrawable().apply {
            setColor(Color.argb(242, 24, 24, 24))
            cornerRadius = dp(16).toFloat()
        }
        val row = LinearLayout(reactContext).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        coverView = ImageView(reactContext).apply {
            layoutParams = LinearLayout.LayoutParams(dp(48), dp(48))
            scaleType = ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(Color.DKGRAY)
        }
        val screenDp = reactContext.resources.displayMetrics.let {
            (it.widthPixels / it.density).toInt()
        }
        val texts = LinearLayout(reactContext).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                dp(minOf(110, maxOf(56, screenDp - 252))), dp(52)).apply {
                marginStart = dp(10)
                marginEnd = dp(4)
            }
            gravity = Gravity.CENTER_VERTICAL
        }
        titleView = TextView(reactContext).apply {
            setTextColor(Color.WHITE)
            textSize = 15f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        artistView = TextView(reactContext).apply {
            setTextColor(Color.LTGRAY)
            textSize = 13f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        texts.addView(titleView)
        texts.addView(artistView)
        playButton = transportButton("▶", "toggle")
        row.addView(coverView)
        row.addView(texts)
        row.addView(transportButton("◀◀", "previous"))
        row.addView(playButton)
        row.addView(transportButton("▶▶", "next"))
        row.addView(transportButton("✕", "close").apply {
            setOnClickListener {
                hideInternal()
                emitAction("close")
            }
        })
        progressView = ProgressBar(
            reactContext, null, android.R.attr.progressBarStyleHorizontal,
        ).apply {
            max = 1000
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(4),
            ).apply { topMargin = dp(6) }
        }
        return LinearLayout(reactContext).apply {
            orientation = LinearLayout.VERTICAL
            this.background = background
            setPadding(dp(8), dp(8), dp(6), dp(8))
            addView(row)
            addView(progressView)
            setOnTouchListener(DragTouchListener())
        }
    }

    /** Drag to move; a short tap (no drag) reopens the app. */
    private inner class DragTouchListener : View.OnTouchListener {
        private var downRawX = 0f
        private var downRawY = 0f
        private var startX = 0
        private var startY = 0
        private var downAt = 0L
        private var dragged = false

        override fun onTouch(view: View, event: MotionEvent): Boolean {
            val params = layoutParams ?: return false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = event.rawX
                    downRawY = event.rawY
                    startX = params.x
                    startY = params.y
                    downAt = System.currentTimeMillis()
                    dragged = false
                    return true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - downRawX
                    val dy = event.rawY - downRawY
                    if (abs(dx) > dp(8) || abs(dy) > dp(8)) dragged = true
                    if (dragged) {
                        val metrics = reactContext.resources.displayMetrics
                        params.x = (startX + dx.toInt()).coerceIn(
                            0, maxOf(0, metrics.widthPixels - view.width))
                        params.y = (startY + dy.toInt()).coerceIn(
                            0, maxOf(0, metrics.heightPixels - view.height))
                        try {
                            windowManager?.updateViewLayout(view, params)
                        } catch (_: Exception) {
                        }
                    }
                    return true
                }
                MotionEvent.ACTION_UP -> {
                    if (!dragged &&
                        System.currentTimeMillis() - downAt < 300
                    ) {
                        openApp()
                    }
                    return true
                }
            }
            return false
        }
    }

    private fun openApp() {
        try {
            val intent = reactContext.packageManager
                .getLaunchIntentForPackage(reactContext.packageName)
                ?.addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT,
                )
            if (intent != null) reactContext.startActivity(intent)
            emitAction("open")
        } catch (_: Exception) {
        }
    }

    private fun loadCover(url: String, fallbackUrl: String) {
        val chosen = url.ifEmpty { fallbackUrl }
        if (chosen.isEmpty() || chosen == currentCoverUrl) return
        currentCoverUrl = chosen
        Thread {
            val bitmap = decodeCover(chosen)
                ?: if (fallbackUrl.isNotEmpty() && fallbackUrl != chosen) {
                    decodeCover(fallbackUrl)
                } else {
                    null
                }
            UiThreadUtil.runOnUiThread {
                if (currentCoverUrl != chosen) return@runOnUiThread
                if (bitmap != null) {
                    coverView?.setImageBitmap(bitmap)
                } else {
                    // Failed download must not stick: next update retries.
                    currentCoverUrl = ""
                }
            }
        }.start()
    }

    /** Cover download with timeouts, downsampled for the 48dp view. */
    private fun decodeCover(url: String): android.graphics.Bitmap? {
        fun open(): java.io.InputStream {
            val connection = URL(url).openConnection() as HttpURLConnection
            connection.connectTimeout = 5000
            connection.readTimeout = 5000
            return connection.inputStream
        }
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            open().use { BitmapFactory.decodeStream(it, null, bounds) }
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= dp(96) &&
                bounds.outHeight / (sample * 2) >= dp(96)
            ) {
                sample *= 2
            }
            val options = BitmapFactory.Options().apply { inSampleSize = sample }
            open().use { BitmapFactory.decodeStream(it, null, options) }
        } catch (_: Exception) {
            null
        }
    }

    private fun applyState(stateJson: String) {
        val state = try {
            JSONObject(stateJson)
        } catch (_: Exception) {
            JSONObject()
        }
        titleView?.text = state.optString("title", "—")
        artistView?.text = state.optString("artist", "")
        playing = state.optBoolean("isPlaying", false)
        playButton?.text = if (playing) "❚❚" else "▶"
        updateProgress(
            state.optLong("positionMs", 0),
            state.optLong("durationMs", 0),
        )
        loadCover(
            state.optString("coverUrl", ""),
            state.optString("coverFallbackUrl", ""),
        )
    }

    private fun updateProgress(positionMs: Long, durationMs: Long) {
        progressView?.progress = if (durationMs > 0) {
            ((positionMs.coerceIn(0, durationMs) * 1000) / durationMs).toInt()
        } else {
            0
        }
    }

    private fun showInternal(stateJson: String): String {
        if (!canDrawOverlays()) {
            pendingStateJson = stateJson
            pendingSinceMs = System.currentTimeMillis()
            return if (openOverlaySettings()) "permission-needed" else "hidden"
        }
        pendingStateJson = null
        val manager = reactContext.getSystemService(Context.WINDOW_SERVICE)
            as WindowManager
        windowManager = manager
        if (rootView == null) {
            val view = buildView()
            val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            } else {
                @Suppress("DEPRECATION")
                WindowManager.LayoutParams.TYPE_PHONE
            }
            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.TOP or Gravity.START
                x = dp(8)
                y = dp(120)
            }
            try {
                manager.addView(view, params)
            } catch (_: Exception) {
                return "hidden"
            }
            rootView = view
            layoutParams = params
        }
        applyState(stateJson)
        return "visible"
    }

    private fun hideInternal() {
        pendingStateJson = null
        val view = rootView ?: return
        try {
            windowManager?.removeView(view)
        } catch (_: Exception) {
        }
        rootView = null
        layoutParams = null
        coverView = null
        titleView = null
        artistView = null
        playButton = null
        progressView = null
        currentCoverUrl = ""
    }

    @ReactMethod
    fun show(stateJson: String, promise: Promise) {
        UiThreadUtil.runOnUiThread {
            promise.resolve(showInternal(stateJson))
        }
    }

    @ReactMethod
    fun update(stateJson: String, promise: Promise) {
        UiThreadUtil.runOnUiThread {
            if (rootView == null) {
                promise.resolve("hidden")
            } else {
                applyState(stateJson)
                promise.resolve("visible")
            }
        }
    }

    @ReactMethod
    fun updatePosition(
        positionMs: Double,
        durationMs: Double,
        isPlaying: Boolean,
        promise: Promise,
    ) {
        UiThreadUtil.runOnUiThread {
            if (rootView == null) {
                promise.resolve("hidden")
            } else {
                if (playing != isPlaying) {
                    playing = isPlaying
                    playButton?.text = if (playing) "❚❚" else "▶"
                }
                updateProgress(positionMs.toLong(), durationMs.toLong())
                promise.resolve("visible")
            }
        }
    }

    @ReactMethod
    fun hide(promise: Promise) {
        UiThreadUtil.runOnUiThread {
            hideInternal()
            promise.resolve("hidden")
        }
    }

    override fun onCatalystInstanceDestroy() {
        reactContext.removeLifecycleEventListener(this)
        UiThreadUtil.runOnUiThread { hideInternal() }
        super.onCatalystInstanceDestroy()
    }
}
