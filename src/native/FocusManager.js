/**
 * FocusManager - navegação determinística para D-pad/Android TV.
 *
 * O app usa um pipeline próprio porque o Activity intercepta os KeyEvents antes
 * que eles cheguem ao foco nativo do React Native. Os layouts registrados aqui
 * são usados para escolher o item visualmente mais próximo.
 */

export const FOCUS_EVENTS = {
  FOCUS_CHANGE: 'focusChange',
  FOCUS_REGISTER: 'focusRegister',
  FOCUS_UNREGISTER: 'focusUnregister',
};

const GLOBAL_GROUP = 'default';

class FocusManagerClass {
  constructor() {
    this._registeredElements = new Map();
    this._currentFocusId = null;
    this._currentGroup = GLOBAL_GROUP;
    this._focusHistory = [];
    this._listeners = {};
    this._screenLayout = { width: 0, height: 0 };
    this._isEnabled = true;
    this._lastMoveTime = 0;
    // This is only a safety net for duplicate JS dispatches. Hold-repeat is
    // handled natively and is intentionally not blocked here.
    this._moveDebounceMs = 45;
  }

  register(id, options = {}) {
    if (!id) return;

    const existing = this._registeredElements.get(id);
    const element = {
      id,
      group: options.group || this._currentGroup,
      order: options.order ?? 0,
      onPress: options.onPress || null,
      onFocus: options.onFocus || null,
      onBlur: options.onBlur || null,
      viewRef: options.viewRef || null,
      layout: existing?.layout || null,
    };

    this._registeredElements.set(id, element);
    this._emit(FOCUS_EVENTS.FOCUS_REGISTER, { id });

    // Tabs are global controls. When the first control of a mounted screen
    // appears, switch the custom graph to that screen instead of trapping
    // navigation in the tab bar.
    const focused = this.getFocusedElement();
    if (element.group !== GLOBAL_GROUP && (!focused || focused.group === GLOBAL_GROUP)) {
      this.setGroup(element.group);
      return;
    }

    if (this._currentFocusId === null) this._autoFocus();
  }

  updateOnPress(id, onPress) {
    const element = this._registeredElements.get(id);
    if (element) element.onPress = onPress || null;
  }

  unregister(id) {
    if (!this._registeredElements.has(id)) return;
    this._registeredElements.delete(id);
    this._focusHistory = this._focusHistory.filter(previousId => previousId !== id);

    if (this._currentFocusId === id) {
      this._clearCurrentFocus();
      this._autoFocus();
    }
    this._emit(FOCUS_EVENTS.FOCUS_UNREGISTER, { id });
  }

  updateLayout(id, layout) {
    const element = this._registeredElements.get(id);
    if (!element || !layout) return;
    if (layout.width <= 0 || layout.height <= 0) return;
    element.layout = {
      x: Number(layout.x) || 0,
      y: Number(layout.y) || 0,
      width: Number(layout.width) || 0,
      height: Number(layout.height) || 0,
      pageX: Number.isFinite(layout.pageX) ? layout.pageX : Number(layout.x) || 0,
      pageY: Number.isFinite(layout.pageY) ? layout.pageY : Number(layout.y) || 0,
    };
  }

  focus(id, { recordHistory = true } = {}) {
    if (!this._isEnabled || !this._registeredElements.has(id)) return false;
    if (this._currentFocusId === id) return true;

    const previousId = this._currentFocusId;
    if (previousId) {
      const previous = this._registeredElements.get(previousId);
      previous?.onBlur?.();
      if (recordHistory) {
        this._focusHistory.push(previousId);
        if (this._focusHistory.length > 30) this._focusHistory.shift();
      }
    }

    this._currentFocusId = id;
    const element = this._registeredElements.get(id);
    element?.onFocus?.();
    this._emit(FOCUS_EVENTS.FOCUS_CHANGE, { focusedId: id, previousId });
    return true;
  }

  _clearCurrentFocus() {
    if (!this._currentFocusId) return;
    const current = this._registeredElements.get(this._currentFocusId);
    current?.onBlur?.();
    const previousId = this._currentFocusId;
    this._currentFocusId = null;
    this._emit(FOCUS_EVENTS.FOCUS_CHANGE, { focusedId: null, previousId });
  }

  blurAll() {
    this._clearCurrentFocus();
    this._focusHistory = [];
  }

  getFocusedId() {
    return this._currentFocusId;
  }

  getFocusedElement() {
    return this._currentFocusId
      ? this._registeredElements.get(this._currentFocusId) || null
      : null;
  }

  _remeasureElement(id) {
    const element = this._registeredElements.get(id);
    if (!element?.viewRef?.measure) return;
    try {
      element.viewRef.measure((x, y, width, height, pageX, pageY) => {
        this.updateLayout(id, { x, y, width, height, pageX, pageY });
      });
    } catch (_) {
      // A view can be detached while a screen transition is running.
    }
  }

  _getCandidates(group, includeGlobal = true) {
    const candidates = [];
    this._registeredElements.forEach(element => {
      if (element.group === group || (includeGlobal && group !== GLOBAL_GROUP && element.group === GLOBAL_GROUP)) {
        candidates.push(element);
      }
    });
    return candidates;
  }

  _center(layout) {
    return {
      x: layout.pageX + layout.width / 2,
      y: layout.pageY + layout.height / 2,
    };
  }

  _isInDirection(dx, dy, direction) {
    switch (direction) {
      case 'UP': return dy < -1;
      case 'DOWN': return dy > 1;
      case 'LEFT': return dx < -1;
      case 'RIGHT': return dx > 1;
      default: return false;
    }
  }

  moveFocus(direction) {
    if (!this._isEnabled) return false;
    const now = Date.now();
    if (now - this._lastMoveTime < this._moveDebounceMs) return false;
    this._lastMoveTime = now;

    const current = this.getFocusedElement();
    if (!current) return this._autoFocus();

    this._remeasureElement(current.id);
    const currentLayout = current.layout;
    if (!currentLayout) return this._moveByOrder(direction, current);

    const currentCenter = this._center(currentLayout);
    let candidates = this._getCandidates(current.group, true)
      .filter(candidate => candidate.id !== current.id && candidate.layout);

    // If a screen group has no item in the requested direction, allow the
    // visible global tabs and other mounted screen groups as a last resort.
    let directional = candidates.filter(candidate => {
      this._remeasureElement(candidate.id);
      if (!candidate.layout) return false;
      const center = this._center(candidate.layout);
      return this._isInDirection(center.x - currentCenter.x, center.y - currentCenter.y, direction);
    });

    if (directional.length === 0) {
      directional = Array.from(this._registeredElements.values())
        .filter(candidate => candidate.id !== current.id && candidate.layout)
        .filter(candidate => {
          const center = this._center(candidate.layout);
          return this._isInDirection(center.x - currentCenter.x, center.y - currentCenter.y, direction);
        });
    }

    if (directional.length === 0) return false;

    const best = directional.reduce((winner, candidate) => {
      const center = this._center(candidate.layout);
      const dx = center.x - currentCenter.x;
      const dy = center.y - currentCenter.y;
      const primary = direction === 'UP' || direction === 'DOWN' ? Math.abs(dy) : Math.abs(dx);
      const cross = direction === 'UP' || direction === 'DOWN' ? Math.abs(dx) : Math.abs(dy);
      const score = primary + cross * 1.35 + Math.hypot(dx, dy) * 0.05;
      if (!winner || score < winner.score || (score === winner.score && candidate.order < winner.candidate.order)) {
        return { candidate, score };
      }
      return winner;
    }, null);

    return best ? this.focus(best.candidate.id) : false;
  }

  _moveByOrder(direction, current) {
    const candidates = Array.from(this._registeredElements.values())
      .filter(element => element.group === current.group)
      .sort((a, b) => a.order - b.order);
    const index = candidates.findIndex(element => element.id === current.id);
    const nextIndex = direction === 'UP' || direction === 'LEFT' ? index - 1 : index + 1;
    return nextIndex >= 0 && nextIndex < candidates.length
      ? this.focus(candidates[nextIndex].id)
      : false;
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
      if (this._registeredElements.has(previousId)) {
        return this.focus(previousId, { recordHistory: false });
      }
    }
    return false;
  }

  _autoFocus() {
    // Prefer the active screen group. Global tabs are only a fallback while a
    // screen is mounting or after the active screen has been removed.
    let candidates = this._getCandidates(this._currentGroup, false);
    if (!candidates.length) candidates = this._getCandidates(this._currentGroup, true);
    if (!candidates.length) candidates = Array.from(this._registeredElements.values());
    candidates.sort((a, b) => a.order - b.order);
    return candidates.length ? this.focus(candidates[0].id) : false;
  }

  setGroup(group) {
    this._currentGroup = group || GLOBAL_GROUP;
    this._focusHistory = [];
    const current = this.getFocusedElement();
    if (current && current.group !== this._currentGroup && current.group !== GLOBAL_GROUP) {
      this._clearCurrentFocus();
    }
    this._autoFocus();
  }

  getGroup() {
    return this._currentGroup;
  }

  setScreenLayout(width, height) {
    this._screenLayout = { width, height };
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
      this._listeners[event] = this._listeners[event].filter(listener => listener !== callback);
    }
  }

  _emit(event, data) {
    (this._listeners[event] || []).slice().forEach(callback => {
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
    this._focusHistory = [];
    this._listeners = {};
    this._lastMoveTime = 0;
  }
}

const FocusManager = new FocusManagerClass();
export default FocusManager;
