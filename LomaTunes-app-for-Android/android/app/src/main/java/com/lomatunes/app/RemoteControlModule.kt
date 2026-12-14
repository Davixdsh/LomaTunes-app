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
 * RemoteControlModule - Módulo nativo Android para capturar KeyEvents
 * de controles remotos Bluetooth e enviar para React Native.
 *
 * Mapeamento de KeyCodes Android:
 * - KEYCODE_DPAD_UP/DOWN/LEFT/RIGHT: Navegação direcional
 * - KEYCODE_DPAD_CENTER / KEYCODE_ENTER: Seleção/OK
 * - KEYCODE_BACK: Voltar
 * - KEYCODE_MEDIA_PLAY_PAUSE: Play/Pause
 * - KEYCODE_MEDIA_NEXT: Próxima faixa
 * - KEYCODE_MEDIA_PREVIOUS: Faixa anterior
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

        // Auto-repeat do Android pode produzir vários DOWN enquanto a tecla
        // permanece pressionada. A primeira pressão é controlada pelo par
        // DOWN/UP; somente os repeats recebem um intervalo mínimo.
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
     * Processa um KeyEvent recebido do Activity/View
     * Chamado externamente quando o Activity intercepta KeyEvents.
     */
    fun handleKeyEvent(event: KeyEvent): Boolean {
        val keyCode = event.keyCode
        val action = event.action
        val currentTime = System.currentTimeMillis()

        // Teclas de volume: NÃO consumir - permitir que o Android
        // gerencie o volume do sistema nativamente
        if (keyCode == KEYCODE_VOLUME_UP || keyCode == KEYCODE_VOLUME_DOWN) {
            return false
        }

        // Normalizar a chave
        val normalizedKey = normalizeKeyCode(keyCode) ?: return false

        if (action != KeyEvent.ACTION_DOWN && action != KeyEvent.ACTION_UP) {
            return true
        }

        if (action == KeyEvent.ACTION_DOWN) {
            val alreadyPressed = pressedKeys.contains(keyCode)
            val isAndroidRepeat = event.repeatCount > 0 || alreadyPressed

            // Um segundo DOWN sem UP é duplicação do mesmo toque. Um DOWN com
            // repeatCount > 0 é auto-repeat legítimo enquanto a tecla está presa.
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

        // Criar mapa de dados do evento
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

        // Enviar evento para JavaScript
        val eventName = if (action == KeyEvent.ACTION_DOWN) {
            EVENT_KEY_PRESSED
        } else {
            EVENT_KEY_RELEASED
        }

        sendEvent(eventName, params)
        return true
    }

    /**
     * Normaliza o keyCode Android para um nome de chave legível.
     * Retorna null se a chave não for reconhecida (eventos ignorados).
     */
    private fun normalizeKeyCode(keyCode: Int): String? {
        return when (keyCode) {
            // D-pad / Navegação
            KEYCODE_DPAD_UP -> "UP"
            KEYCODE_DPAD_DOWN -> "DOWN"
            KEYCODE_DPAD_LEFT -> "LEFT"
            KEYCODE_DPAD_RIGHT -> "RIGHT"
            KEYCODE_DPAD_CENTER -> "OK"
            KEYCODE_ENTER -> "OK"
            
            // Botão Voltar
            KEYCODE_BACK -> "BACK"
            
            // Controles de Mídia
            KEYCODE_MEDIA_PLAY_PAUSE, KEYCODE_TV_MEDIA -> "PLAY_PAUSE"
            KEYCODE_MEDIA_PLAY -> "PLAY"
            KEYCODE_MEDIA_PAUSE -> "PAUSE"
            KEYCODE_MEDIA_NEXT -> "NEXT"
            KEYCODE_MEDIA_PREVIOUS -> "PREVIOUS"
            KEYCODE_MEDIA_STOP -> "STOP"
            
            // Volume
            KEYCODE_VOLUME_UP -> "VOLUME_UP"
            KEYCODE_VOLUME_DOWN -> "VOLUME_DOWN"
            
            // Extras do Controle
            KEYCODE_MENU -> "MENU"
            KEYCODE_GUIDE -> "GUIDE"
            KEYCODE_INFO -> "INFO"
            
            // Teclas numéricas
            in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> "KEY_${keyCode - KeyEvent.KEYCODE_0}"
            
            // Outros códigos comuns de controles remotos
            171 -> "MENU" // KEYCODE_TV_NETWORK on some remotes
            173 -> "BACK" // KEYCODE_BACK on some remotes
            176 -> "PLAY_PAUSE" // KEYCODE_TV_POWER on some remotes
            187 -> null // KEYCODE_APP_SWITCH - ignorar
            
            else -> {
                // Log para desenvolvimento - identificar códigos desconhecidos
                if (BuildConfig.DEBUG) {
                    android.util.Log.d("RemoteControl", "Key code desconhecido: $keyCode")
                }
                null // Ignorar códigos não mapeados
            }
        }
    }

    /**
     * Envia um evento para JavaScript.
     */
   
private fun sendEvent(eventName: String, params: WritableMap) {
    try {
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(eventName, params)
    } catch (e: Exception) {
        // Silenciar erros quando o bridge não está disponível
    }
}
    /**
     * Método exposto ao JavaScript para verificar se o módulo está ativo.
     */
    @ReactMethod
    fun addListener(eventName: String) {
        // Requerido pelo React Native para Event Emitter
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Requerido pelo React Native para Event Emitter
    }
}
