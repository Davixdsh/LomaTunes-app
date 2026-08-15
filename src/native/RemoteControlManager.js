/**
 * RemoteControlManager.js - Gerenciador de Controle Remoto Bluetooth
 *
 * Fornece uma camada JavaScript para receber e normalizar eventos
 * de controles remotos Bluetooth enviados pelo módulo nativo Android.
 *
 * Funcionalidades:
 * - Mapeamento de KeyCodes para nomes legíveis
 * - Normalização de eventos de diferentes fabricantes
 * - Sistema de eventos (EventEmitter pattern)
 * - Debounce automático
 * - Fallback para HardwareKeyboard API do React Native
 *
 * Eventos suportados:
 * - UP, DOWN, LEFT, RIGHT: Navegação direcional
 * - OK: Seleção/Enter
 * - BACK: Voltar
 * - PLAY_PAUSE: Play/Pause toggle
 * - NEXT: Próxima faixa
 * - PREVIOUS: Faixa anterior
 * - STOP, PLAY, PAUSE: Controles de mídia
 * - VOLUME_UP, VOLUME_DOWN: Volume
 * - MENU, GUIDE, INFO: Extras do controle
 */

import { NativeModules, DeviceEventEmitter, Platform } from 'react-native';

const { RemoteControlModule } = NativeModules;

// Event emitter do módulo nativo
let nativeEmitter = null;
if (RemoteControlModule && Platform.OS === 'android') {
  // O módulo Kotlin emite por RCTDeviceEventEmitter. Escutar diretamente
  // neste emitter evita depender do lifecycle do NativeEventEmitter quando a
  // Activity é recriada pela rotação da TV.
  nativeEmitter = DeviceEventEmitter;
}

/**
 * Classe principal do RemoteControlManager
 * Implementa o padrão EventEmitter para escutar eventos do controle remoto.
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

  // ==================== INICIALIZAÇÃO ====================

  /**
   * Inicializa o RemoteControlManager.
   * Registra listeners nativos e fallbacks.
   */
  init() {
    if (this._isInitialized) return;

    // Limpar subscriptions anteriores se existirem (prevenir duplicatas)
    this._cleanupSubscriptions();

    // Registrar listener nativo (Android Bluetooth Remote)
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

    // Fallback: Hardware Keyboard API (funciona com muitos controles Bluetooth
    // que são reconhecidos como teclados pelo Android)
    if (Platform.OS === 'android') {
      this._setupHardwareKeyboardFallback();
    }

    this._isInitialized = true;

    if (this._debug) {
      console.log('[RemoteControl] ✅ Initialized');
    }
  }

  /**
   * Limpa subscriptions nativas para evitar duplicatas.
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
   * Configura o fallback via HardwareKeyboard API do React Native.
   * Alguns controles Bluetooth enviam eventos de teclado.
   */
  _setupHardwareKeyboardFallback() {
    // Nota: A API Keyboard do React Native não captura KeyEvents de DPAD diretamente.
    // O módulo nativo (RemoteControlModule.kt) é o método principal para capturar
    // eventos de controles remotos Bluetooth. Este fallback é mantido para compatibilidade
    // futura caso seja necessário suportar controles que enviam eventos de teclado.
  }

  // ==================== HANDLER PRINCIPAL ====================

  /**
   * Processa um evento de tecla normalizado e emite para listeners.
   */
  _handleKey(key, keyCode, action = 'DOWN', repeatCount = 0) {
    if (!this._isEnabled) return;

    const normalizedKey = this._normalizeKey(key);
    if (!normalizedKey) return;

    // O DOWN inicial é delimitado pelo par DOWN/UP. Assim, duas pressões
    // físicas rápidas continuam sendo duas ações, mas um DOWN duplicado sem
    // UP não move o foco duas vezes. Repeats do Android são aceitos em ritmo
    // controlado para manter o comportamento de tecla segurada.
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
   * Normaliza nomes de teclas para formato padrão.
   * @param {string} key - Nome da tecla do evento nativo
   * @returns {string|null} - Nome normalizado ou null se não reconhecido
   */
  _normalizeKey(key) {
    if (!key) return null;
    
    // Mapeamento de variações para nomes padrão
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

  // ==================== SISTEMA DE EVENTOS ====================

  /**
   * Registra um listener para um evento.
   * @param {string} event - Nome do evento (UP, DOWN, OK, BACK, etc.)
   * @param {function} callback - Função chamada quando o evento ocorre
   * @returns {function} Função para remover o listener
   */
  on(event, callback) {
    if (!this._listeners[event]) {
      this._listeners[event] = [];
    }
    this._listeners[event].push(callback);

    // Auto-init se ainda não foi inicializado
    if (!this._isInitialized) {
      this.init();
    }

    return () => this.off(event, callback);
  }

  /**
   * Registra um listener que é chamado apenas uma vez.
   * @param {string} event - Nome do evento
   * @param {function} callback - Função chamada uma única vez
   * @returns {function} Função para remover o listener
   */
  once(event, callback) {
    const wrapper = (data) => {
      this.off(event, wrapper);
      callback(data);
    };
    return this.on(event, wrapper);
  }

  /**
   * Remove um listener específico.
   * @param {string} event - Nome do evento
   * @param {function} callback - Listener para remover
   */
  off(event, callback) {
    if (this._listeners[event]) {
      this._listeners[event] = this._listeners[event].filter(cb => cb !== callback);
    }
  }

  /**
   * Remove todos os listeners de um evento.
   * @param {string} event - Nome do evento
   */
  removeAllListeners(event) {
    if (event) {
      this._listeners[event] = [];
    } else {
      this._listeners = {};
    }
  }

  /**
   * Emite um evento para todos os listeners registrados.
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

  // ==================== CONTROLE ====================

  /**
   * Habilita/desabilita o processamento de eventos.
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    this._isEnabled = enabled;
  }

  /**
   * Retorna se o gerenciador está habilitado.
   * @returns {boolean}
   */
  isEnabled() {
    return this._isEnabled;
  }

  /**
   * Ativa/desativa modo debug (logs no console).
   * @param {boolean} debug
   */
  setDebug(debug) {
    this._debug = debug;
  }

  /**
   * Verifica se o módulo nativo está disponível.
   * @returns {boolean}
   */
  isNativeAvailable() {
    return Platform.OS === 'android' && RemoteControlModule != null;
  }

  /**
   * Limpa todos os listeners e subscriptions.
   * Chamar ao desmontar componentes principais.
   */
  destroy() {
    this._cleanupSubscriptions();
    this._listeners = {};
    this._isInitialized = false;
    this._pressedKeys.clear();
    this._lastRepeatTime.clear();
  }

  /**
   * Re-inicializa o manager (útil após navegação entre telas).
   */
  reinit() {
    // Compatibilidade para chamadas antigas: reinicializa apenas a ponte
    // nativa. Listeners JS pertencem aos componentes e não são duplicados.
    this._cleanupSubscriptions();
    this._isInitialized = false;
    this.init();
  }
}

// Instância singleton
const RemoteControlManager = new RemoteControlManagerClass();

export default RemoteControlManager;

/**
 * Mapeamento de nomes de teclas para helpers legíveis.
 * Útil para testes e logging.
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
 * Lista de todas as teclas suportadas.
 */
export const SUPPORTED_KEYS = Object.keys(KEY_NAMES);
