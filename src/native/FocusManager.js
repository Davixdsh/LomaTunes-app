/**
 * FocusManager - navegação por foco para D-pad/Android TV.
 *
 * O módulo nativo entrega as teclas ao JavaScript; este gerenciador mantém um
 * registro apenas dos elementos visíveis/ativos e escolhe o vizinho geométrico
 * mais próximo. Isso evita depender de APIs de TV que não existem em todas as
 * versões do React Native/Expo usadas pelo projeto.
 */

export const FOCUS_EVENTS = {
  FOCUS_CHANGE: 'focusChange',
  FOCUS_REGISTER: 'focusRegister',
  FOCUS_UNREGISTER: 'focusUnregister',
};

const DIRECTIONS = new Set(['UP', 'DOWN', 'LEFT', 'RIGHT']);

class FocusManagerClass {
  constructor() {
    this._registeredElements = new Map();
    this._currentFocusId = null;
    this._currentGroup = 'default';
    this._activeGroups = new Set(['default']);
    this._focusHistory = [];
    this._listeners = {};
    this._backHandlers = [];
    this._isEnabled = true;
    this._scrollRevision = 0;
    this._scrollTimer = null;
    this._scrollOffsets = new WeakMap();
    this._scrollDestinations = new WeakMap();
    // A deduplicação pertence à ponte KeyEvent (DOWN/UP/repeatCount). O
    // gerenciador de foco não deve descartar duas pressões físicas rápidas.
  }

  register(id, options = {}) {
    if (!id) return;

    const previous = this._registeredElements.get(id);
    const element = {
      id,
      group: options.group || 'default',
      order: options.order ?? 0,
      onPress: options.onPress || null,
      onDirection: options.onDirection || null,
      onFocus: options.onFocus || null,
      onBlur: options.onBlur || null,
      viewRef: options.viewRef || null,
      scrollRef: options.scrollRef || null,
      scrollOffsetRef: options.scrollOffsetRef || null,
      scrollDirection: options.scrollDirection || 'vertical',
      scrollRefs: options.scrollRefs || [],
      layout: previous?.layout || null,
    };

    this._registeredElements.set(id, element);
    this._emit(FOCUS_EVENTS.FOCUS_REGISTER, { id });

    if (this._currentFocusId === null && this._isGroupActive(element.group)) {
      this.focus(id);
    }
  }

  pushBackHandler(handler) {
    this._backHandlers.push(handler);
    return () => { this._backHandlers = this._backHandlers.filter(item => item !== handler); };
  }

  requestBack() {
    for (const handler of [...this._backHandlers].reverse()) {
      if (handler() === true) return true;
    }
    return false;
  }

  updateOnPress(id, onPress) {
    const element = this._registeredElements.get(id);
    if (element) element.onPress = onPress;
  }

  unregister(id) {
    const element = this._registeredElements.get(id);
    if (!element) return;

    const wasFocused = this._currentFocusId === id;
    this._registeredElements.delete(id);

    if (wasFocused) {
      this._currentFocusId = null;
      this._autoFocus();
    }

    this._emit(FOCUS_EVENTS.FOCUS_UNREGISTER, { id });
  }

  updateLayout(id, layout) {
    const element = this._registeredElements.get(id);
    if (!element || !layout) return;

    const width = Number(layout.width) || 0;
    const height = Number(layout.height) || 0;
    if (width <= 0 || height <= 0) return;

    element.layout = {
      x: Number(layout.x) || 0,
      y: Number(layout.y) || 0,
      width,
      height,
      pageX: Number(layout.pageX) || 0,
      pageY: Number(layout.pageY) || 0,
    };
  }

  focus(id) {
    if (!this._isEnabled) return false;
    const element = this._registeredElements.get(id);
    if (!element || !this._isGroupActive(element.group)) return false;
    if (this._currentFocusId === id) return true;

    const previousId = this._currentFocusId;
    const previous = previousId ? this._registeredElements.get(previousId) : null;
    if (previous?.onBlur) previous.onBlur();

    this._currentFocusId = id;
    if (previousId && previousId !== id) {
      this._focusHistory.push(previousId);
      if (this._focusHistory.length > 20) this._focusHistory.shift();
    }

    if (element.onFocus) element.onFocus();
    // A mudança de foco pelo D-pad também deve mover a viewport. O callback
    // usa measureInWindow para funcionar tanto com ScrollView quanto FlatList.
    this.ensureVisible(id);
    this._emit(FOCUS_EVENTS.FOCUS_CHANGE, {
      focusedId: id,
      previousId,
    });
    return true;
  }

  blurAll() {
    this._scrollRevision++;
    clearTimeout(this._scrollTimer);
    const current = this._currentFocusId
      ? this._registeredElements.get(this._currentFocusId)
      : null;
    if (current?.onBlur) current.onBlur();
    this._currentFocusId = null;
  }

  getFocusedId() {
    return this._currentFocusId;
  }

  getFocusedElement() {
    return this._currentFocusId
      ? this._registeredElements.get(this._currentFocusId) || null
      : null;
  }

  moveFocus(direction) {
    if (!this._isEnabled || !DIRECTIONS.has(direction)) return false;

    const current = this.getFocusedElement();
    if (!current) return this._autoFocus();

    // Um componente focado pode consumir a direção para rolar seu próprio
    // conteúdo. Quando ele retorna false (por exemplo, no início/fim), a
    // navegação geométrica normal entre os demais controles continua.
    if (current.onDirection) {
      try {
        if (current.onDirection(direction)) return true;
      } catch (_) {
        // A view pode estar desmontando durante uma troca de tela.
      }
    }

    // Navegação para cima partindo do elemento mais acima da página: antes de
    // entregar o foco ao menu/outro grupo, o conteúdo é alinhado ao topo
    // (scrollY = 0) para o primeiro elemento nunca ficar parcialmente oculto.
    if (direction === 'UP' && this._isGroupTop(current) && this._scrollVerticalToTop(current)) {
      return true;
    }

    const candidates = this._getFocusableCandidates();
    if (!current.layout) {
      this._remeasureElement(current.id);
    }

    const currentLayout = current.layout;
    if (!currentLayout) return this._moveByOrder(direction, candidates);

    const currentCenter = {
      x: currentLayout.pageX + currentLayout.width / 2,
      y: currentLayout.pageY + currentLayout.height / 2,
    };
    let best = null;
    let bestScore = Infinity;

    for (const candidate of candidates) {
      if (candidate.id === current.id || !candidate.layout) continue;

      const candidateCenter = {
        x: candidate.layout.pageX + candidate.layout.width / 2,
        y: candidate.layout.pageY + candidate.layout.height / 2,
      };
      const dx = candidateCenter.x - currentCenter.x;
      const dy = candidateCenter.y - currentCenter.y;
      const primary = direction === 'UP' || direction === 'DOWN' ? dy : dx;
      const perpendicular = direction === 'UP' || direction === 'DOWN' ? dx : dy;
      const isForward = direction === 'UP' || direction === 'LEFT'
        ? primary < -2
        : primary > 2;

      if (!isForward) continue;

      // O vizinho deve estar razoavelmente alinhado; o intervalo de uma
      // coluna/linha ainda pode ser atravessado quando os cards têm tamanhos
      // diferentes, mas um salto diagonal distante não pode vencer.
      const primaryDistance = Math.abs(primary);
      const perpendicularDistance = Math.abs(perpendicular);
      const maxPerpendicular = primaryDistance * 1.75 +
        Math.max(currentLayout.width, currentLayout.height, 1);
      if (perpendicularDistance > maxPerpendicular) continue;

      const score = primaryDistance + perpendicularDistance * 2 +
        this._orderPenalty(current, candidate);
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }

    if (best) {
      // Ao alcançar (vindo de baixo) o elemento mais acima do próprio grupo,
      // alinha o conteúdo ao topo da página — o foco é fixado e o
      // ensureVisible apenas corrige caso o elemento precise ficar visível.
      const arrivedAtTop = direction === 'UP' &&
        best.group === current.group &&
        best.id !== current.id &&
        this._isGroupTop(best);
      if (arrivedAtTop) {
        const focused = this.focus(best.id);
        if (focused) this._scrollVerticalToTop(best);
        return focused;
      }
      return this.focus(best.id);
    }
    return this._moveByOrder(direction, candidates);
  }

  // -------------------------------------------------------------------------
  // Rolagem inteligente: quando o foco chega ao topo do conteúdo, a página
  // acompanha o foco até scrollY = 0 (somente para scroll vertical e quando a
  // página realmente está rolada — nunca em navegação intermediária).
  // -------------------------------------------------------------------------

  _verticalScrollTargets(element) {
    if (!element) return [];
    const targets = [];
    const collect = (config) => {
      if (!config) return;
      const rawScroll = config.ref?.current || config.ref;
      const scroll = rawScroll?.measureInWindow
        ? rawScroll
        : rawScroll?.getScrollRef?.() || rawScroll?.getNativeScrollRef?.() || null;
      if (!scroll || typeof scroll.measureInWindow !== 'function') return;
      const canScroll = typeof rawScroll?.scrollTo === 'function' ||
        typeof rawScroll?.scrollToOffset === 'function' ||
        typeof scroll?.scrollTo === 'function';
      if (!canScroll) return;
      const direction = config.direction || 'vertical';
      if (direction === 'vertical') {
        targets.push({ rawScroll, scroll, offsetRef: config.offsetRef });
      }
    };
    (element.scrollRefs || []).forEach(collect);
    if (element.scrollRef) {
      collect({
        ref: element.scrollRef,
        offsetRef: element.scrollOffsetRef,
        direction: element.scrollDirection,
      });
    }
    return targets;
  }

  _scrollVerticalTargetToTop(target) {
    const offset = Number(target.offsetRef?.current) || 0;
    if (offset <= 2) return false;
    const { rawScroll, scroll } = target;
    const previous = this._scrollDestinations.get(rawScroll);
    if (previous?.offset === 0 && Date.now() < previous.until) return true;
    const scrollTo = (options) => {
      if (typeof rawScroll?.scrollTo === 'function') rawScroll.scrollTo(options);
      else if (typeof rawScroll?.scrollToOffset === 'function') {
        rawScroll.scrollToOffset({ offset: options.y ?? options.x ?? 0, animated: options.animated });
      } else if (typeof scroll?.scrollTo === 'function') scroll.scrollTo(options);
    };
    try {
      scrollTo({ y: 0, animated: true });
    } catch (_) {
      return false;
    }
    this._scrollDestinations.set(rawScroll, { axis: 'y', offset: 0, until: Date.now() + 600 });
    return true;
  }

  /** Rola para o topo (y=0) os scrolls verticais ligados a um elemento. */
  _scrollVerticalToTop(element) {
    const targets = this._verticalScrollTargets(element);
    if (!targets.length) return false;
    this._scrollRevision++;
    clearTimeout(this._scrollTimer);
    let didScroll = false;
    targets.forEach((target) => {
      if (this._scrollVerticalTargetToTop(target)) didScroll = true;
    });
    return didScroll;
  }

  /**
   * Diz se o elemento é o mais acima do seu grupo (navegação do conteúdo).
   * Elementos de menus fixos (grupo 'default') não possuem scroll e nunca
   * entram aqui — _scrollVerticalToTop retorna false para eles.
   */
  _isGroupTop(element) {
    if (!element || !element.layout) return false;
    const group = element.group || 'default';
    let minY = Infinity;
    this._registeredElements.forEach((candidate) => {
      if ((candidate.group || 'default') !== group) return;
      if (candidate.id === element.id) return;
      if (!candidate.layout) return;
      if (candidate.layout.pageY < minY) minY = candidate.layout.pageY;
    });
    if (minY === Infinity) return true;
    // Tolerância para itens da mesma linha/coluna.
    return element.layout.pageY <= minY + 4;
  }

  _moveByOrder(direction, candidates) {
    const ordered = candidates
      .filter((candidate) => candidate.order !== undefined)
      .sort((a, b) => a.order - b.order);
    if (!ordered.length) return false;

    const currentIndex = ordered.findIndex((candidate) => candidate.id === this._currentFocusId);
    if (currentIndex < 0) return this.focus(ordered[0].id);
    const delta = direction === 'UP' || direction === 'LEFT' ? -1 : 1;
    const next = ordered[currentIndex + delta];
    return next ? this.focus(next.id) : false;
  }

  _orderPenalty(current, candidate) {
    // A ordem só desempata candidatos geométricos; nunca faz um elemento
    // distante pular à frente de um vizinho alinhado.
    return Math.abs((candidate.order ?? 0) - (current.order ?? 0)) * 0.01;
  }

  _remeasureElement(id) {
    const element = this._registeredElements.get(id);
    const ref = element?.viewRef?.current || element?.viewRef;
    if (!ref || typeof ref.measure !== 'function') return;

    try {
      ref.measure((x, y, width, height, pageX, pageY) => {
        this.updateLayout(id, { x, y, width, height, pageX, pageY });
      });
    } catch (_) {
      // A view pode estar desmontando durante uma troca de tela.
    }
  }

  ensureVisible(id = this._currentFocusId) {
    const element = id ? this._registeredElements.get(id) : null;
    const target = element?.viewRef?.current || element?.viewRef;
    if (!target || typeof target.measureInWindow !== 'function') return false;
    // The inner list scrolls first; its parent follows only the visible area.
    const configs = [
      ...(element.scrollRef ? [{ ref: element.scrollRef, offsetRef: element.scrollOffsetRef, direction: element.scrollDirection }] : []),
      ...(element.scrollRefs || []),
    ];
    if (!configs.length) return false;
    clearTimeout(this._scrollTimer);
    const revision = ++this._scrollRevision;
    const current = () => revision === this._scrollRevision && this._currentFocusId === id;
    this._scrollTimer = setTimeout(() => {
      if (!current()) return;
      try {
        target.measureInWindow((x, y, width, height) => {
          const rect = { x, y, width, height }, seen = new Set();
          const visit = index => {
            if (!current() || index >= configs.length) return;
            const config = configs[index];
            const raw = config.ref?.current || config.ref;
            const scroll = raw?.measureInWindow ? raw : raw?.getScrollRef?.() || raw?.getNativeScrollRef?.();
            if (!scroll?.measureInWindow || seen.has(raw)) { visit(index + 1); return; }
            seen.add(raw);
            const scrollTo = options => {
              if (raw?.scrollTo) raw.scrollTo(options);
              else if (raw?.scrollToOffset) raw.scrollToOffset({ offset: options.y ?? options.x ?? 0, animated: true });
              else scroll.scrollTo?.(options);
            };
            try {
              scroll.measureInWindow((sx, sy, sw, sh) => {
                if (!current()) return;
                const horizontal = config.direction === 'horizontal';
                const axis = horizontal ? 'x' : 'y', size = horizontal ? 'width' : 'height';
                const start = horizontal ? sx : sy, length = horizontal ? sw : sh;
                if (!length) { visit(index + 1); return; }
                const padding = Math.min(28, length * 0.12);
                const offset = Number(config.offsetRef?.current) || 0;
                // Oversized rows align at their beginning instead of bouncing
                // between two mutually exclusive edge corrections.
                const visibleSize = Math.min(rect[size], length - padding * 2);
                const delta = rect[axis] < start + padding ? rect[axis] - start - padding
                  : Math.max(0, rect[axis] + visibleSize - start - length + padding);
                const destination = Math.max(0, offset + delta);
                const previous = this._scrollDestinations.get(raw);
                if (Math.abs(destination - offset) > 2 &&
                    (!previous || Date.now() >= previous.until || previous.axis !== axis || Math.abs(previous.offset - destination) > 2)) {
                  scrollTo({ [axis]: destination, animated: true });
                  this._scrollDestinations.set(raw, { axis, offset: destination, until: Date.now() + 600 });
                }
                rect[axis] = Math.max(start, Math.min(rect[axis] - (destination - offset), start + length - visibleSize));
                rect[size] = visibleSize;
                visit(index + 1);
              });
            } catch (_) { visit(index + 1); } // The native view may have unmounted.
          };
          visit(0);
        });
      } catch (_) { /* Route unmounted before the native measurement. */ }
    }, 16);
    return true;
  }

  /** Keep cached geometry in sync with native scrolling, without remeasuring
   * every button on each focus change or setting React state per frame. */
  trackScroll(ref, offsetRef, event, direction = 'vertical') {
    const scroll = ref?.current || ref;
    const axis = direction === 'horizontal' ? 'x' : 'y';
    const next = Math.max(0, Number(event?.nativeEvent?.contentOffset?.[axis]) || 0);
    const previous = scroll ? (this._scrollOffsets.get(scroll) ?? (Number(offsetRef?.current) || 0)) : 0;
    if (offsetRef) offsetRef.current = next;
    if (!scroll) return;
    this._scrollOffsets.set(scroll, next);
    const delta = next - previous;
    if (Math.abs(delta) < 0.1) return;
    const destination = this._scrollDestinations.get(scroll);
    if (destination && Math.abs(next - destination.offset) <= 2) this._scrollDestinations.delete(scroll);
    for (const element of this._registeredElements.values()) {
      if (!element.layout) continue;
      const belongs = [element.scrollRef, ...(element.scrollRefs || []).map(item => item.ref)]
        .some(item => (item?.current || item) === scroll);
      if (belongs) element.layout[axis === 'x' ? 'pageX' : 'pageY'] -= delta;
    }
  }

  selectFocused() {
    if (!this._isEnabled) return false;
    const element = this.getFocusedElement();
    if (!element?.onPress) return false;
    element.onPress();
    return true;
  }

  goBack() {
    while (this._focusHistory.length) {
      const previousId = this._focusHistory.pop();
      if (this._registeredElements.has(previousId)) return this.focus(previousId);
    }
    return false;
  }

  _autoFocus() {
    const candidates = this._getFocusableCandidates();
    if (!candidates.length) return false;

    candidates.sort((a, b) => {
      const aPreferred = a.group === this._currentGroup ? 0 : 1;
      const bPreferred = b.group === this._currentGroup ? 0 : 1;
      return aPreferred - bPreferred || (a.order ?? 0) - (b.order ?? 0);
    });
    return this.focus(candidates[0].id);
  }

  _isGroupActive(group) {
    return this._activeGroups.has(group || 'default');
  }

  _getFocusableCandidates() {
    return Array.from(this._registeredElements.values())
      .filter((element) => this._isGroupActive(element.group));
  }

  /**
   * Define a tela atual e mantém a barra superior no mesmo espaço de foco.
   * Ex.: setActiveGroups(['home', 'default'], 'home').
   */
  setActiveGroups(groups, preferredGroup = groups?.[0] || 'default') {
    const nextGroups = Array.isArray(groups) && groups.length ? groups : ['default'];
    const nextPreferredGroup = preferredGroup || nextGroups[0];
    const previousGroup = this._currentGroup;
    this._activeGroups = new Set(nextGroups);
    this._currentGroup = nextPreferredGroup;

    const current = this.getFocusedElement();
    const routeChanged = previousGroup !== nextPreferredGroup;
    if (current && this._isGroupActive(current.group) &&
        (!routeChanged || current.group === preferredGroup)) {
      return true;
    }

    this.blurAll();
    return this._autoFocus();
  }

  setGroup(group) {
    return this.setActiveGroups([group, 'default'], group);
  }

  getGroup() {
    return this._currentGroup;
  }

  setScreenLayout() {
    // Mantido por compatibilidade; a navegação usa pageX/pageY de cada view.
  }

  setEnabled(enabled) {
    this._isEnabled = enabled;
    if (!enabled) this.blurAll();
  }

  isEnabled() {
    return this._isEnabled;
  }

  on(event, callback) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(callback);
    return () => this.off(event, callback);
  }

  off(event, callback) {
    if (this._listeners[event]) {
      this._listeners[event] = this._listeners[event].filter((item) => item !== callback);
    }
  }

  _emit(event, data) {
    (this._listeners[event] || []).slice().forEach((callback) => {
      try {
        callback(data);
      } catch (error) {
        console.error(`[FocusManager] Error in listener for '${event}':`, error);
      }
    });
  }

  destroy() {
    this._registeredElements.clear();
    this._currentFocusId = null;
    this._currentGroup = 'default';
    this._activeGroups = new Set(['default']);
    this._focusHistory = [];
    this._listeners = {};
  }
}

const FocusManager = new FocusManagerClass();
export default FocusManager;
