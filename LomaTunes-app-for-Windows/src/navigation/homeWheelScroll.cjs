// Pure Home wheel/keyboard routing for Windows. The native window
// subclass forwards raw wheel ticks only while the Home route is
// active; this module decides, from cached layout geometry, whether
// a tick scrolls the page, one horizontal shelf, or nothing. No
// state lives here: callers keep offsets in refs, so a tick never
// causes a React render.

function clampOffset(offset, contentSize, viewportSize) {
  // Unknown content size (layout callback not fired yet) must not
  // clamp every tick to 0; ScrollView clamps the real offset.
  if (!contentSize || contentSize <= (viewportSize || 0)) {
    return Math.max(0, offset || 0);
  }
  const max = contentSize - (viewportSize || 0);
  return Math.min(max, Math.max(0, offset || 0));
}

// One Windows wheel notch is delta 120 and scrolls ~120 DIP, the
// usual three-lines convention at this UI's line height. Fractional
// deltas from precision wheels accumulate in the caller's ref.
function wheelPixels(delta) {
  return (Number(delta) || 0);
}

function resolveHomeWheel(event, geometry) {
  const none = {type: 'none'};
  if (!event || !geometry?.page || event.ctrl) return none;
  const page = geometry.page;
  const x = Number(event.x);
  const y = Number(event.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return none;
  // Outside the Home page area (top tab bar, now-playing bar):
  // nothing scrolls.
  if (x < page.x || x > page.x + page.width ||
      y < page.y || y > page.y + page.height) {
    return none;
  }
  const horizontal = event.horizontal === true || event.shift === true;
  if (!horizontal) {
    // Vertical wheel anywhere on the page — card, title, shelf or
    // empty space — scrolls the page. Positive delta is wheel-up.
    return {
      type: 'page',
      offset: clampOffset(
        page.offset - wheelPixels(event.delta),
        page.contentHeight, page.height),
    };
  }
  // Horizontal wheel (or Shift+vertical) scrolls only the shelf
  // under the pointer; over page space it scrolls nothing.
  const shelf = (geometry.shelves || []).find(candidate => {
    const top = page.y + (candidate.y - page.offset);
    return y >= top && y <= top + candidate.height;
  });
  if (!shelf) return none;
  // WM_MOUSEHWHEEL positive delta is tilt-right (scroll right);
  // Shift+vertical keeps the vertical sign, so wheel-up (positive)
  // scrolls left, matching browser convention.
  const movement = event.horizontal === true
    ? wheelPixels(event.delta)
    : -wheelPixels(event.delta);
  return {
    type: 'shelf',
    shelfId: shelf.id,
    offset: clampOffset(
      shelf.offset + movement, shelf.contentWidth, shelf.viewportWidth),
  };
}

function resolveHomeKey(key, geometry) {
  const page = geometry?.page;
  if (!page) return {type: 'none'};
  const pageStep = Math.max(0, page.height * 0.9);
  const offsets = {
    PageDown: page.offset + pageStep,
    PageUp: page.offset - pageStep,
    ArrowDown: page.offset + 80,
    ArrowUp: page.offset - 80,
    Home: 0,
    End: Number.MAX_SAFE_INTEGER,
  };
  if (!(key in offsets)) return {type: 'none'};
  return {
    type: 'page',
    offset: clampOffset(offsets[key], page.contentHeight, page.height),
  };
}

module.exports = {clampOffset, resolveHomeWheel, resolveHomeKey};
