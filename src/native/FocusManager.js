/**
 * FocusManager.js - Sistema de Navegação por Foco (D-pad/Remote Control)
 *
 * Gerencia a navegação por foco na interface do LomaTunes.
 * Permite ao usuário navegar entre elementos interativos usando apenas
 * setas direcionais do controle remoto.
 *
 * Funcionalidades:
 * - Registro de elementos focáveis
 * - Navegação por grid (UP/DOWN/LEFT/RIGHT)
 * - Seleção de elemento focado (OK/Enter)
 * - Cálculo de distância entre elementos para navegação inteligente
 * - Fallback para primeiro elemento quando não há foco
 * - Suporte a diferentes layouts (grid, lista horizontal, lista vertical)
 */

import { Animated } from 'react-native';

// Eventos emitidos pelo FocusManager
export const FOCUS_EVENTS = {
  FOCUS_CHANGE: 'focusChange',
  FOCUS_REGISTER: 'focusRegister',
  FOCUS_UNREGISTER: 'focusUnregister',
};

class FocusManagerClass {
  constructor() {
    // Mapa de todos os elementos focáveis: id -> { element, layout, group }
    this._registeredElements = new Map();

    // ID do elemento atualmente focado
    this._currentFocusId = null;

    // Grupo de foco atual (para navegação entre telas)
    this._currentGroup = 'default';

    // Histórico de focos (para navegação Back)
    this._focusHistory = [];

    // Lista de listeners
    this._listeners = {};

    // Layout da tela (dimensões)
    this._screenLayout = { width: 0, height: 0 };

    // Habilitado/desabilitado
    this._isEnabled = true;

    // Debounce entre movimentos de foco
    this._lastMoveTime = 0;
    this._moveDebounceMs = 80;
  }

  // ==================== REGISTRO ====================

  /**
   * Registra um elemento como focável.
   * @param {string} id - Identificador único do elemento
   * @param {object} options - Opções do elemento
   * @param {string} options.group - Grupo de foco
   * @param {number} options.order - Ordem de tabulação (menor = primeiro)
   * @param {function} options.onPress - Callback ao pressionar OK/Enter
   * @param {function} options.onFocus - Callback ao receber foco
   * @param {function} options.onBlur - Callback ao perder foco
   */
  register(id, options = {}) {
    this._registeredElements.set(id, {
      id,
      group: options.group || this._currentGroup,
      order: options.order || 0,
      onPress: options.onPress || null,
      onFocus: options.onFocus || null,
      onBlur: options.onBlur || null,
      viewRef: options.viewRef || null,
      layout: null,
      animatedValue: new Animated.Value(0),
    });

    this._emit(FOCUS_EVENTS.FOCUS_REGISTER, { id });

    // Se não há foco atual, focar neste elemento
    if (this._currentFocusId === null) {
      this.focus(id);
    }
  }

  /**
   * Atualiza o callback onPress de um elemento registrado.
   * Resolve o problema de stale closure.
   * @param {string} id - Identificador do elemento
   * @param {function} onPress - Novo callback
   */
  updateOnPress(id, onPress) {
    const element = this._registeredElements.get(id);
    if (element) {
      element.onPress = onPress;
    }
  }

  /**
   * Remove um elemento do registro de focáveis.
   * @param {string} id - Identificador do elemento
   */
  unregister(id) {
    const element = this._registeredElements.get(id);
    if (element) {
      if (element.animatedValue) {
        element.animatedValue.setValue(0);
      }
      this._registeredElements.delete(id);

      if (this._currentFocusId === id) {
        this._currentFocusId = null;
        this._autoFocus();
      }

      this._emit(FOCUS_EVENTS.FOCUS_UNREGISTER, { id });
    }
  }

  /**
   * Atualiza o layout (posição/Dimensões) de um elemento focável.
   * Chamado pelo componente Focusable quando seu layout é medido.
   * @param {string} id - Identificador do elemento
   * @param {object} layout - { x, y, width, height, pageX, pageY }
   */
  updateLayout(id, layout) {
    const element = this._registeredElements.get(id);
    if (element) {
      element.layout = layout;
    }
  }

  // ==================== FOCO ====================

  /**
   * Define o foco em um elemento específico.
   * @param {string} id - Identificador do elemento
   * @returns {boolean} True se o foco foi alterado
   */
  focus(id) {
    if (!this._isEnabled) return false;

    const element = this._registeredElements.get(id);
    if (!element) return false;

    // Remover foco do elemento anterior
    if (this._currentFocusId && this._currentFocusId !== id) {
      const prevElement = this._registeredElements.get(this._currentFocusId);
      if (prevElement && prevElement.onBlur) {
        prevElement.onBlur();
      }
      if (prevElement && prevElement.animatedValue) {
        Animated.timing(prevElement.animatedValue, {
          toValue: 0,
          duration: 150,
          useNativeDriver: true,
        }).start();
      }
    }

    const previousId = this._currentFocusId;
    this._currentFocusId = id;

    // Salvar no histórico
    if (previousId) {
      this._focusHistory.push(previousId);
      if (this._focusHistory.length > 20) {
        this._focusHistory.shift();
      }
    }

    // Chamar callback de foco
    if (element.onFocus) {
      element.onFocus();
    }

    // Animar elemento focado
    if (element.animatedValue) {
      Animated.timing(element.animatedValue, {
        toValue: 1,
        duration: 150,
        useNativeDriver: true,
      }).start();
    }

    // Emitir evento de mudança de foco
    this._emit(FOCUS_EVENTS.FOCUS_CHANGE, {
      focusedId: id,
      previousId,
    });

    return true;
  }

  /**
   * Remove o foco de todos os elementos.
   */
  blurAll() {
    if (this._currentFocusId) {
      const element = this._registeredElements.get(this._currentFocusId);
      if (element && element.onBlur) {
        element.onBlur();
      }
      if (element && element.animatedValue) {
        Animated.timing(element.animatedValue, {
          toValue: 0,
          duration: 150,
          useNativeDriver: true,
        }).start();
      }
    }
    this._currentFocusId = null;
  }

  /**
   * Obtém o ID do elemento atualmente focado.
   * @returns {string|null}
   */
  getFocusedId() {
    return this._currentFocusId;
  }

  /**
   * Obtém os dados do elemento focado.
   * @returns {object|null}
   */
  getFocusedElement() {
    if (!this._currentFocusId) return null;
    return this._registeredElements.get(this._currentFocusId);
  }

  // ==================== NAVEGAÇÃO ====================

  /**
   * Move o foco na direção especificada.
   * @param {string} direction - 'UP' | 'DOWN' | 'LEFT' | 'RIGHT'
   * @returns {boolean} True se o foco foi movido
   */
  moveFocus(direction) {
    if (!this._isEnabled) return false;

    // Debounce entre movimentos
    const now = Date.now();
    if (now - this._lastMoveTime < this._moveDebounceMs) {
      return false;
    }
    this._lastMoveTime = now;

    const currentElement = this._currentFocusId
      ? this._registeredElements.get(this._currentFocusId)
      : null;

    // Se não há foco atual, focar no primeiro elemento
    if (!currentElement) {
      return this._autoFocus();
    }

    // Re-medir o elemento focado antes de calcular (pode ter scrollado)
    this._remeasureElement(this._currentFocusId);

    // Encontrar melhor próximo elemento na direção dada
    const candidates = this._getFocusableCandidates(currentElement.group);
    if (candidates.length === 0) return false;

    const currentLayout = currentElement.layout;
    if (!currentLayout) return false;

    const currentCenterX = currentLayout.pageX + currentLayout.width / 2;
    const currentCenterY = currentLayout.pageY + currentLayout.height / 2;

    let bestCandidate = null;
    let bestScore = Infinity;

    for (const candidate of candidates) {
      if (candidate.id === this._currentFocusId) continue;
      if (!candidate.layout) continue;

      // Re-medir candidato também
      this._remeasureElement(candidate.id);

      const candidateCenterX = candidate.layout.pageX + candidate.layout.width / 2;
      const candidateCenterY = candidate.layout.pageY + candidate.layout.height / 2;

      const dx = candidateCenterX - currentCenterX;
      const dy = candidateCenterY - currentCenterY;

      // Margem mínima para considerar que o candidato está na direção correta
      const minThreshold = 5;

      // Verificar se o candidato está na direção correta
      let isValidDirection = false;
      switch (direction) {
        case 'UP':
          // O candidato deve estar acima (dy negativo)
          isValidDirection = dy < -minThreshold && Math.abs(dx) < Math.abs(dy) * 3;
          break;
        case 'DOWN':
          // O candidato deve estar abaixo (dy positivo)
          isValidDirection = dy > minThreshold && Math.abs(dx) < Math.abs(dy) * 3;
          break;
        case 'LEFT':
          // O candidato deve estar à esquerda (dx negativo)
          isValidDirection = dx < -minThreshold && Math.abs(dy) < Math.abs(dx) * 3;
          break;
        case 'RIGHT':
          // O candidato deve estar à direita (dx positivo)
          isValidDirection = dx > minThreshold && Math.abs(dy) < Math.abs(dx) * 3;
          break;
      }

      if (!isValidDirection) continue;

      // Calcular pontuação: prioriza a direção principal, depois distância
      const distance = Math.sqrt(dx * dx + dy * dy);
      let score;

      switch (direction) {
        case 'UP':
          // Preferir candidatos mais acima e alinhados horizontalmente
          score = Math.abs(dx) * 1.5 + Math.abs(dy);
          break;
        case 'DOWN':
          // Preferir candidatos mais abaixo e alinhados horizontalmente
          score = Math.abs(dx) * 1.5 + Math.abs(dy);
          break;
        case 'LEFT':
          // Preferir candidatos mais à esquerda e alinhados verticalmente
          score = Math.abs(dy) * 1.5 + Math.abs(dx);
          break;
        case 'RIGHT':
          // Preferir candidatos mais à direita e alinhados verticalmente
          score = Math.abs(dy) * 1.5 + Math.abs(dx);
          break;
      }

      // Bônus para candidatos mais próximos
      score += distance * 0.1;

      if (score < bestScore) {
        bestScore = score;
        bestCandidate = candidate;
      }
    }

    if (bestCandidate) {
      return this.focus(bestCandidate.id);
    }

    return false;
  }

  /**
   * Re-medir um elemento específico usando sua referência de view.
   * @param {string} id - ID do elemento
   */
  _remeasureElement(id) {
    const element = this._registeredElements.get(id);
    if (element && element.viewRef) {
      try {
        element.viewRef.measure((x, y, width, height, pageX, pageY) => {
          if (width > 0 && height > 0) {
            element.layout = { x, y, width, height, pageX, pageY };
          }
        });
      } catch (e) {
        // Ignorar erros de medição
      }
    }
  }

  /**
   * Seleciona (ativa) o elemento atualmente focado.
   * @returns {boolean} True se a ação foi executada
   */
  selectFocused() {
    if (!this._isEnabled) return false;

    const element = this._currentFocusId
      ? this._registeredElements.get(this._currentFocusId)
      : null;

    if (element && element.onPress) {
      element.onPress();
      return true;
    }

    return false;
  }

  /**
   * Volta para o elemento focado anteriormente (histórico).
   * @returns {boolean} True se voltou para um elemento anterior
   */
  goBack() {
    // Tentar voltar no histórico de focos (com limite de segurança)
    let maxAttempts = 20;
    while (this._focusHistory.length > 0 && maxAttempts > 0) {
      maxAttempts--;
      const previousId = this._focusHistory.pop();
      if (previousId && this._registeredElements.has(previousId)) {
        return this.focus(previousId);
      }
    }

    return false;
  }

  /**
   * Foca automaticamente no primeiro elemento disponível.
   */
  _autoFocus() {
    const candidates = this._getFocusableCandidates(this._currentGroup);
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.order - b.order);
      return this.focus(candidates[0].id);
    }
    return false;
  }

  /**
   * Obtém todos os elementos focáveis em um grupo.
   * @param {string} group - Nome do grupo
   * @returns {Array} Lista de elementos
   */
  _getFocusableCandidates(group) {
    const candidates = [];
    this._registeredElements.forEach((element) => {
      // Filtrar por grupo exato
      const elementGroup = element.group || 'default';
      if (elementGroup === group) {
        candidates.push(element);
      }
    });
    return candidates;
  }

  // ==================== GRUPOS ====================

  /**
   * Define o grupo de foco atual.
   * @param {string} group - Nome do grupo
   */
  setGroup(group) {
    this._currentGroup = group;
    this._focusHistory = [];
    this._autoFocus();
  }

  /**
   * Obtém o grupo de foco atual.
   * @returns {string}
   */
  getGroup() {
    return this._currentGroup;
  }

  // ==================== LAYOUT ====================

  /**
   * Atualiza as dimensões da tela.
   * @param {number} width - Largura da tela
   * @param {number} height - Altura da tela
   */
  setScreenLayout(width, height) {
    this._screenLayout = { width, height };
  }

  // ==================== CONTROLE ====================

  /**
   * Habilita/desabilita o gerenciamento de foco.
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    this._isEnabled = enabled;
    if (!enabled) {
      this.blurAll();
    }
  }

  /**
   * Verifica se o gerenciamento de foco está habilitado.
   * @returns {boolean}
   */
  isEnabled() {
    return this._isEnabled;
  }

  // ==================== EVENTOS ====================

  on(event, callback) {
    if (!this._listeners[event]) {
      this._listeners[event] = [];
    }
    this._listeners[event].push(callback);
    return () => this.off(event, callback);
  }

  off(event, callback) {
    if (this._listeners[event]) {
      this._listeners[event] = this._listeners[event].filter(cb => cb !== callback);
    }
  }

  _emit(event, data) {
    if (this._listeners[event]) {
      this._listeners[event].forEach(callback => {
        try {
          callback(data);
        } catch (error) {
          console.error(`[FocusManager] Error in listener for '${event}':`, error);
        }
      });
    }
  }

  /**
   * Limpa todos os registros e listeners.
   */
  destroy() {
    this._registeredElements.clear();
    this._currentFocusId = null;
    this._focusHistory = [];
    this._listeners = {};
    this._lastMoveTime = 0;
  }
}

// Instância singleton
const FocusManager = new FocusManagerClass();

export default FocusManager;
