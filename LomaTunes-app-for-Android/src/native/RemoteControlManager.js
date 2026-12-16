/**
 * RemoteControlManager.js - Bluetooth Remote Control Manager
 *
 * Provides a JavaScript layer to receive and normalize events
 * from Bluetooth remote controls sent by the native Android module.
 *
 * Features:
 * - KeyCode mapping to readable names
 * - Event normalization across manufacturers
 * - Event system (EventEmitter pattern)
 * - Automatic debounce
 * - Fallback to React Native's HardwareKeyboard API
 *
 * Supported events:
 * - UP, DOWN, LEFT, RIGHT: Directional navigation
 * - OK: Select/Enter
 * - BACK: Back
 * - PLAY_PAUSE: Play/Pause toggle
 * - NEXT: Next track
 * - PREVIOUS: Previous track
 * - STOP, PLAY, PAUSE: Media controls
 * - VOLUME_UP, VOLUME_DOWN: Volume
 * - MENU, GUIDE, INFO: Remote extras
 */

import { NativeModules, DeviceEventEmitter, Platform } from 'react-native';

const { RemoteControlModule } = NativeModules;

// Native module event emitter
let nativeEmitter = null;
if (RemoteControlModule && Platform.OS === 'android') {
  // The Kotlin module emits via RCTDeviceEventEmitter. Listening directly
  // on this emitter avoids depending on the NativeEventEmitter lifecycle when
  // the Activity is recreated by TV rotation.
  nativeEmitter = DeviceEventEmitter;
}

/**
 * Main RemoteControlManager class
 * Implements the EventEmitter pattern to listen for remote control events.
 */
class RemoteControlManagerClass {
  constructor() {
    this._listeners = {};
    this._isEnabled = true;
    this._debug = false;
    this._nativeSubscription = null;
    this._nativeSubscriptionUp = null;
    this._hardwareKeyboardSubscription = null;
    this._isInitialized = false;
    this._pressedKeys = new Set();
    this._lastRepeatTime = new Map();
  }

  // ==================== INITIALIZATION ====================

  /**
   * Initialize the RemoteControlManager.
   * Register native listeners and fallbacks.
   */
  init() {
    if (this._isInitialized) return;

    // Clear previous subscriptions if any (prevent duplicates)
    this._cleanupSubscriptions();

    // Register native listener (Android Bluetooth Remote)
    if (nativeEmitter) {
      this._nativeSubscription = nativeEmitter.addListener(
        'remoteKeyPressed',
        (event) => {
          if (this._debug) {
            console.log('[RemoteControl] Native key:', event.key, 'code:', event.keyCode, 'repeat:', event.repeatCount);
          }
          this._handleKey(event.key, event.keyCode, 'DOWN', event.repeatCount || 0);
        }
      );

      this._nativeSubscriptionUp = nativeEmitter.addListener(
        'remoteKeyReleased',
        (event) => {
          if (this._debug) {
            console.log('[RemoteControl] Native key up:', event.key);
          }
          this._handleKey(event.key, event.keyCode, 'UP');
        }
      );

      if (this._debug) {
        console.log('[RemoteControl] ✅ Native module listener registered');
      }
    }

    // Fallback: Hardware Keyboard API (works with many Bluetooth remotes
    // that Android recognizes as keyboards)
    if (Platform.OS === 'android') {
      this._setupHardwareKeyboardFallback();
    }

    this._isInitialized = true;

    if (this._debug) {
      console.log('[RemoteControl] ✅ Initialized');
    }
  }

  /**
   * Clear native subscriptions to avoid duplicates.
   */
  _cleanupSubscriptions() {
    if (this._nativeSubscription) {
      this._nativeSubscription.remove();
      this._nativeSubscription = null;
    }
    if (this._nativeSubscriptionUp) {
      this._nativeSubscriptionUp.remove();
      this._nativeSubscriptionUp = null;
    }
  }

  /**
   * Set up the fallback via React Native's HardwareKeyboard API.
   * Some Bluetooth remotes send keyboard events.
   */
  _setupHardwareKeyboardFallback() {
    // Note: React Native's Keyboard API does not capture DPAD KeyEvents directly.
    // The native module (RemoteControlModule.kt) is the main method for capturing
    // Bluetooth remote events. This fallback is kept for future compatibility
    // in case remotes that send keyboard events need support.
  }

  // ==================== MAIN HANDLER ====================

  /**
   * Process a normalized key event and emit it to listeners.
   */
  _handleKey(key, keyCode, action = 'DOWN', repeatCount = 0) {
    if (!this._isEnabled) return;

    const normalizedKey = this._normalizeKey(key);
    if (!normalizedKey) return;

    // The initial DOWN is bounded by the DOWN/UP pair. That way, two fast
    // physical presses remain two actions, but a duplicate DOWN without
    // UP does not move focus twice. Android repeats are accepted at a controlled
    // rate to keep held-key behavior.
    const now = Date.now();
    if (action === 'DOWN') {
      const alreadyPressed = this._pressedKeys.has(normalizedKey);
      if (alreadyPressed && Number(repeatCount) === 0) return;
      if (!alreadyPressed) this._pressedKeys.add(normalizedKey);

      if (Number(repeatCount) > 0 || alreadyPressed) {
        const previousRepeat = this._lastRepeatTime.get(normalizedKey) || 0;
        if (now - previousRepeat < 90) return;
        this._lastRepeatTime.set(normalizedKey, now);
      }
      this._emit(normalizedKey, { key: normalizedKey, keyCode, action, repeatCount });
    } else if (action === 'UP') {
      this._pressedKeys.delete(normalizedKey);
      this._lastRepeatTime.delete(normalizedKey);
    }

    this._emit('raw', { key: normalizedKey, keyCode, action, repeatCount });
  }

  /**
   * Normalize key names to the standard format.
   * @param {string} key - Key name from the native event
   * @returns {string|null} - Normalized name or null if unrecognized
   */
  _normalizeKey(key) {
    if (!key) return null;
    
    // Mapping of variants to standard names
    const keyMap = {
      'UP': 'UP', 'DPAD_UP': 'UP', 'KEY_UP': 'UP',
      'DOWN': 'DOWN', 'DPAD_DOWN': 'DOWN', 'KEY_DOWN': 'DOWN',
      'LEFT': 'LEFT', 'DPAD_LEFT': 'LEFT', 'KEY_LEFT': 'LEFT',
      'RIGHT': 'RIGHT', 'DPAD_RIGHT': 'RIGHT', 'KEY_RIGHT': 'RIGHT',
      'OK': 'OK', 'CENTER': 'OK', 'DPAD_CENTER': 'OK', 'ENTER': 'OK', 'SELECT': 'OK',
      'BACK': 'BACK', 'BACKSPACE': 'BACK', 'RETURN': 'BACK',
      'PLAY_PAUSE': 'PLAY_PAUSE', 'PLAY': 'PLAY', 'PAUSE': 'PAUSE',
      'MEDIA_PLAY_PAUSE': 'PLAY_PAUSE', 'MEDIA_PLAY': 'PLAY', 'MEDIA_PAUSE': 'PAUSE',
      'NEXT': 'NEXT', 'MEDIA_NEXT': 'NEXT', 'FORWARD': 'NEXT',
      'PREVIOUS': 'PREVIOUS', 'MEDIA_PREVIOUS': 'PREVIOUS', 'REWIND': 'PREVIOUS',
      'STOP': 'STOP', 'MEDIA_STOP': 'STOP',
      'VOLUME_UP': 'VOLUME_UP', 'VOL_UP': 'VOLUME_UP',
      'VOLUME_DOWN': 'VOLUME_DOWN', 'VOL_DOWN': 'VOLUME_DOWN',
      'MENU': 'MENU', 'GUIDE': 'GUIDE', 'INFO': 'INFO', 'SETTINGS': 'MENU',
    };
    
    return keyMap[key.toUpperCase()] || null;
  }

  // ==================== EVENT SYSTEM ====================

  /**
   * Register a listener for an event.
   * @param {string} event - Event name (UP, DOWN, OK, BACK, etc.)
   * @param {function} callback - Function called when the event occurs
   * @returns {function} Function to remove the listener
   */
  on(event, callback) {
    if (!this._listeners[event]) {
      this._listeners[event] = [];
    }
    this._listeners[event].push(callback);

    // Auto-init if not initialized yet
    if (!this._isInitialized) {
      this.init();
    }

    return () => this.off(event, callback);
  }

  /**
   * Register a listener that is called only once.
   * @param {string} event - Event name
   * @param {function} callback - Function called a single time
   * @returns {function} Function to remove the listener
   */
  once(event, callback) {
    const wrapper = (data) => {
      this.off(event, wrapper);
      callback(data);
    };
    return this.on(event, wrapper);
  }

  /**
   * Remove a specific listener.
   * @param {string} event - Event name
   * @param {function} callback - Listener to remove
   */
  off(event, callback) {
    if (this._listeners[event]) {
      this._listeners[event] = this._listeners[event].filter(cb => cb !== callback);
    }
  }

  /**
   * Remove all listeners for an event.
   * @param {string} event - Event name
   */
  removeAllListeners(event) {
    if (event) {
      this._listeners[event] = [];
    } else {
      this._listeners = {};
    }
  }

  /**
   * Emit an event to all registered listeners.
   */
  _emit(event, data) {
    if (this._listeners[event]) {
      this._listeners[event].forEach(callback => {
        try {
          callback(data);
        } catch (error) {
          console.error(`[RemoteControl] Error in listener for '${event}':`, error);
        }
      });
    }
  }

  // ==================== CONTROL ====================

  /**
   * Enable/disable event processing.
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    this._isEnabled = enabled;
  }

  /**
   * Return whether the manager is enabled.
   * @returns {boolean}
   */
  isEnabled() {
    return this._isEnabled;
  }

  /**
   * Enable/disable debug mode (console logs).
   * @param {boolean} debug
   */
  setDebug(debug) {
    this._debug = debug;
  }

  /**
   * Check whether the native module is available.
   * @returns {boolean}
   */
  isNativeAvailable() {
    return Platform.OS === 'android' && RemoteControlModule != null;
  }

  /**
   * Clear all listeners and subscriptions.
   * Call when unmounting main components.
   */
  destroy() {
    this._cleanupSubscriptions();
    this._listeners = {};
    this._isInitialized = false;
    this._pressedKeys.clear();
    this._lastRepeatTime.clear();
  }

  /**
   * Re-initialize the manager (useful after navigating between screens).
   */
  reinit() {
    // Compatibility for old calls: reinitializes only the native
    // bridge. JS listeners belong to the components and are not duplicated.
    this._cleanupSubscriptions();
    this._isInitialized = false;
    this.init();
  }
}

// Singleton instance
const RemoteControlManager = new RemoteControlManagerClass();

export default RemoteControlManager;

/**
 * Mapping of key names to readable helpers.
 * Useful for tests and logging.
 */
export const KEY_NAMES = {
  UP: 'Seta para cima',
  DOWN: 'Seta para baixo',
  LEFT: 'Seta para esquerda',
  RIGHT: 'Seta para direita',
  OK: 'OK / Enter',
  BACK: 'Voltar',
  PLAY_PAUSE: 'Play / Pause',
  NEXT: 'Próxima faixa',
  PREVIOUS: 'Faixa anterior',
  STOP: 'Parar',
  PLAY: 'Play',
  PAUSE: 'Pause',
  VOLUME_UP: 'Volume +',
  VOLUME_DOWN: 'Volume -',
  MENU: 'Menu',
  GUIDE: 'Guia',
  INFO: 'Informações',
};

/**
 * List of all supported keys.
 */
export const SUPPORTED_KEYS = Object.keys(KEY_NAMES);
