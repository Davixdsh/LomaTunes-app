package com.lomatunes.app

import android.os.Bundle
import android.view.KeyEvent
import com.lomatunes.app.BuildConfig
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * RemoteControlModule - Android native module for capturing KeyEvents
 * from Bluetooth remote controls and sending them to React Native.
 *
 * Android KeyCode mapping:
 * - KEYCODE_DPAD_UP/DOWN/LEFT/RIGHT: Directional navigation
 * - KEYCODE_DPAD_CENTER / KEYCODE_ENTER: Select/OK
 * - KEYCODE_BACK: Back
 * - KEYCODE_MEDIA_PLAY_PAUSE: Play/Pause
 * - KEYCODE_MEDIA_NEXT: Next track
 * - KEYCODE_MEDIA_PREVIOUS: Previous track
 */
class RemoteControlModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val MODULE_NAME = "RemoteControlModule"

        // Android KeyEvent codes
        const val KEYCODE_DPAD_UP = KeyEvent.KEYCODE_DPAD_UP
        const val KEYCODE_DPAD_DOWN = KeyEvent.KEYCODE_DPAD_DOWN
        const val KEYCODE_DPAD_LEFT = KeyEvent.KEYCODE_DPAD_LEFT
        const val KEYCODE_DPAD_RIGHT = KeyEvent.KEYCODE_DPAD_RIGHT
        const val KEYCODE_DPAD_CENTER = KeyEvent.KEYCODE_DPAD_CENTER
        const val KEYCODE_ENTER = KeyEvent.KEYCODE_ENTER
        const val KEYCODE_BACK = KeyEvent.KEYCODE_BACK
        const val KEYCODE_MEDIA_PLAY_PAUSE = KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
        const val KEYCODE_MEDIA_NEXT = KeyEvent.KEYCODE_MEDIA_NEXT
        const val KEYCODE_MEDIA_PREVIOUS = KeyEvent.KEYCODE_MEDIA_PREVIOUS
        const val KEYCODE_MEDIA_STOP = KeyEvent.KEYCODE_MEDIA_STOP
        const val KEYCODE_VOLUME_UP = KeyEvent.KEYCODE_VOLUME_UP
        const val KEYCODE_VOLUME_DOWN = KeyEvent.KEYCODE_VOLUME_DOWN
        const val KEYCODE_MEDIA_PLAY = KeyEvent.KEYCODE_MEDIA_PLAY
        const val KEYCODE_MEDIA_PAUSE = KeyEvent.KEYCODE_MEDIA_PAUSE
        const val KEYCODE_MENU = KeyEvent.KEYCODE_MENU

        // Additional common remote control codes
        const val KEYCODE_TV_MEDIA = 178 // KEYCODE_TV_MEDIA on some remotes
        const val KEYCODE_GUIDE = 172 // KEYCODE_GUIDE on some remotes
        const val KEYCODE_INFO = 165 // KEYCODE_INFO on some remotes

        // Event names
        const val EVENT_KEY_PRESSED = "remoteKeyPressed"
        const val EVENT_KEY_RELEASED = "remoteKeyReleased"

        // Android auto-repeat can produce several DOWN events while the key
        // stays pressed. The first press is controlled by the
        // DOWN/UP pair; only repeats get a minimum interval.
        private const val REPEAT_DEBOUNCE_MS = 90L

        @Volatile
        var instance: RemoteControlModule? = null
            private set
    }

    private val pressedKeys = mutableSetOf<Int>()
    private val lastRepeatDispatchTime = mutableMapOf<Int, Long>()

    override fun getName(): String = MODULE_NAME

    override fun initialize() {
        super.initialize()
        instance = this
    }

    override fun onCatalystInstanceDestroy() {
        super.onCatalystInstanceDestroy()
        instance = null
        pressedKeys.clear()
        lastRepeatDispatchTime.clear()
    }

    /**
     * Process a KeyEvent received from the Activity/View
     * Called externally when the Activity intercepts KeyEvents.
     */
    fun handleKeyEvent(event: KeyEvent): Boolean {
        val keyCode = event.keyCode
        val action = event.action
        val currentTime = System.currentTimeMillis()

        // Volume keys: do NOT consume - let Android
        // manage the system volume natively
        if (keyCode == KEYCODE_VOLUME_UP || keyCode == KEYCODE_VOLUME_DOWN) {
            return false
        }

        // Normalize the key
        val normalizedKey = normalizeKeyCode(keyCode) ?: return false

        if (action != KeyEvent.ACTION_DOWN && action != KeyEvent.ACTION_UP) {
            return true
        }

        if (action == KeyEvent.ACTION_DOWN) {
            val alreadyPressed = pressedKeys.contains(keyCode)
            val isAndroidRepeat = event.repeatCount > 0 || alreadyPressed

            // A second DOWN without UP is a duplicate of the same press. A DOWN with
            // repeatCount > 0 is legitimate auto-repeat while the key is held.
            if (alreadyPressed && event.repeatCount == 0) return true
            if (!alreadyPressed) pressedKeys.add(keyCode)

            if (isAndroidRepeat) {
                val lastRepeat = lastRepeatDispatchTime[keyCode] ?: 0L
                if (currentTime - lastRepeat < REPEAT_DEBOUNCE_MS) return true
                lastRepeatDispatchTime[keyCode] = currentTime
            }
        } else {
            pressedKeys.remove(keyCode)
            lastRepeatDispatchTime.remove(keyCode)
        }

        // Create the event data map
        val params = Arguments.createMap().apply {
            putInt("keyCode", keyCode)
            putString("key", normalizedKey)
            putString(
                "action",
                if (action == KeyEvent.ACTION_DOWN) "DOWN" else "UP"
            )
            putDouble("timestamp", currentTime.toDouble())
            putInt("repeatCount", event.repeatCount)
        }

        // Send event to JavaScript
        val eventName = if (action == KeyEvent.ACTION_DOWN) {
            EVENT_KEY_PRESSED
        } else {
            EVENT_KEY_RELEASED
        }

        sendEvent(eventName, params)
        return true
    }

    /**
     * Normalize the Android keyCode to a readable key name.
     * Return null if the key is not recognized (ignored events).
     */
    private fun normalizeKeyCode(keyCode: Int): String? {
        return when (keyCode) {
            // D-pad / Navigation
            KEYCODE_DPAD_UP -> "UP"
            KEYCODE_DPAD_DOWN -> "DOWN"
            KEYCODE_DPAD_LEFT -> "LEFT"
            KEYCODE_DPAD_RIGHT -> "RIGHT"
            KEYCODE_DPAD_CENTER -> "OK"
            KEYCODE_ENTER -> "OK"
            
            // Back button
            KEYCODE_BACK -> "BACK"
            
            // Media controls
            KEYCODE_MEDIA_PLAY_PAUSE, KEYCODE_TV_MEDIA -> "PLAY_PAUSE"
            KEYCODE_MEDIA_PLAY -> "PLAY"
            KEYCODE_MEDIA_PAUSE -> "PAUSE"
            KEYCODE_MEDIA_NEXT -> "NEXT"
            KEYCODE_MEDIA_PREVIOUS -> "PREVIOUS"
            KEYCODE_MEDIA_STOP -> "STOP"
            
            // Volume
            KEYCODE_VOLUME_UP -> "VOLUME_UP"
            KEYCODE_VOLUME_DOWN -> "VOLUME_DOWN"
            
            // Remote extras
            KEYCODE_MENU -> "MENU"
            KEYCODE_GUIDE -> "GUIDE"
            KEYCODE_INFO -> "INFO"
            
            // Numeric keys
            in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> "KEY_${keyCode - KeyEvent.KEYCODE_0}"
            
            // Other common remote-control codes
            171 -> "MENU" // KEYCODE_TV_NETWORK on some remotes
            173 -> "BACK" // KEYCODE_BACK on some remotes
            176 -> "PLAY_PAUSE" // KEYCODE_TV_POWER on some remotes
            187 -> null // KEYCODE_APP_SWITCH - ignore
            
            else -> {
                // Development log - identify unknown codes
                if (BuildConfig.DEBUG) {
                    android.util.Log.d("RemoteControl", "Key code desconhecido: $keyCode")
                }
                null // Ignore unmapped codes
            }
        }
    }

    /**
     * Send an event to JavaScript.
     */
   
private fun sendEvent(eventName: String, params: WritableMap) {
    try {
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(eventName, params)
    } catch (e: Exception) {
        // Silence errors when the bridge is not available
    }
}
    /**
     * Method exposed to JavaScript to check whether the module is active.
     */
    @ReactMethod
    fun addListener(eventName: String) {
        // Required by React Native for the Event Emitter
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Required by React Native for the Event Emitter
    }
}
