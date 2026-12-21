// Static contract tests for the native floating miniplayer: an
// always-on-top Win32 window (Spotify picture-in-picture) with cover,
// hover controls, clickable progress and lyrics in place of the cover.
// Only a real Windows build proves the pixels; these pin the mechanisms.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const cpp = () => read('native/LomaTunesMiniPlayer/MiniPlayerWindow.cpp');

test('miniplayer window floats above every app on its own thread', () => {
  const src = cpp();
  assert.match(src, /WS_EX_TOPMOST \| WS_EX_TOOLWINDOW \| WS_EX_NOACTIVATE/);
  assert.match(src, /HWND_TOPMOST/);
  assert.match(src, /std::thread\(WindowThread\)\.detach\(\)/);
  assert.match(src, /GetMessageW\(&msg, nullptr, 0, 0\)/);
  // Bottom-right of the work area, like the Spotify reference.
  assert.match(src, /SPI_GETWORKAREA/);
  // Draggable anywhere except controls/progress; resizable corner.
  assert.match(src, /return HTCAPTION/);
  assert.match(src, /HTBOTTOMRIGHT/);
});

test('hover reveals controls; progress seeks; lyrics replace the cover', () => {
  const src = cpp();
  assert.match(src, /bool hover = g_visible && PtInRect\(&rect, cursor\)/);
  assert.match(src, /if \(g_hover\) \{/);
  assert.match(src, /\{\\"action\\":\\"toggle\\"\}/);
  assert.match(src, /\{\\"action\\":\\"previous\\"\}/);
  assert.match(src, /\{\\"action\\":\\"next\\"\}/);
  assert.match(src, /\\"action\\":\\"seek\\",\\"positionMs\\":/);
  assert.match(src, /g_showLyrics = !g_showLyrics/);
  assert.match(src, /PaintLyrics\(graphics, \*state, layout, positionMs\)/);
  assert.match(src, /ActiveLyricIndex/);
  // Close hides the window and notifies JS so the button state syncs.
  assert.match(src, /\{\\"action\\":\\"close\\"\}/);
});

test('cover downloads with fallback; position interpolates between ticks', () => {
  const src = cpp();
  assert.match(src, /InternetOpenUrlW/);
  assert.match(src, /for \(std::wstring const &candidate : \{url, fallbackUrl\}\)/);
  assert.match(src, /Gdiplus::Bitmap/);
  assert.match(src, /InterpolatedPosition/);
});

test('TurboModule spec, codegen header and registration agree', () => {
  const spec = read('src/specs/NativeLomaTunesMiniPlayer.ts');
  for (const method of ['show', 'update', 'updatePosition', 'hide', 'isVisible']) {
    assert.match(spec, new RegExp(`${method}\\(`), method);
  }
  assert.match(spec, /onMiniPlayerAction: EventEmitter<string>/);
  const codegen = read('windows/LomaTunesWindows/codegen/NativeLomaTunesMiniPlayerSpec.g.h');
  assert.match(codegen, /struct LomaTunesMiniPlayerSpec/);
  assert.match(codegen, /L"onMiniPlayerAction"/);
  const moduleHeader = read('native/LomaTunesMiniPlayer/LomaTunesMiniPlayerModule.h');
  assert.match(moduleHeader, /REACT_TURBO_MODULE\(LomaTunesMiniPlayerModule, L"LomaTunesMiniPlayer"\)/);
  const app = read('windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.match(app, /LomaTunesMiniPlayer\/LomaTunesMiniPlayerModule\.h/);
  const vcxproj = read('windows/LomaTunesWindows/LomaTunesWindows.vcxproj');
  assert.match(vcxproj, /MiniPlayerWindow\.cpp/);
  assert.match(vcxproj, /NativeLomaTunesMiniPlayerSpec\.g\.h/);
});

test('buttons work without hover; actions queue and drain on position tick', () => {
  const src = cpp();
  // 0.3.0: only the native X responded. Clicks must not be hover-gated
  // (HTCAPTION swallows WM_LBUTTONDOWN as a drag) and JS-dependent actions
  // must survive a dead event bridge via the drained queue.
  assert.doesNotMatch(src, /g_hover && PointIn\(layout\./);
  assert.match(src, /g_pendingActions\.push_back\(json\)/);
  assert.match(src, /for \(auto const &action : g_pendingActions\) result \+= "\|" \+ action/);
  const service = fs.readFileSync(path.join(root, '..',
    'LomaTunes-app-for-Android/src/services/miniPlayerService.js'), 'utf8');
  assert.match(service, /split\('\|'\)/);
  assert.match(service, /dispatchAction\(parseMiniPlayerAction\(raw\)\)/);
  const player = fs.readFileSync(path.join(root, '..',
    'LomaTunes-app-for-Android/src/screens/Player.js'), 'utf8');
  assert.match(player, /setInterval\(\(\) => \{\s+updateMiniPlayerPosition\(/);
});

test('miniplayer keeps its own icons; original Player adopted the shapes', () => {
  // Davi corrected the direction: the miniplayer icons go INTO the
  // original Player (keeping the Player green), not the reverse.
  const src = cpp();
  assert.match(src, /white disc, black glyph/);
  assert.match(src, /FillEllipse\(&white, px - playRadius/);
  assert.match(src, /DrawTriangle\(graphics, black, px/);
  assert.doesNotMatch(src, /FillEllipse\(&green, px - playRadius/);
  const controls = fs.readFileSync(path.join(root, '..',
    'LomaTunes-app-for-Android/src/components/PlayerControls.js'), 'utf8');
  assert.match(controls, /miniplayer's shapes/);
  // 0.3.1: border-trick triangles painted as white rectangles on RNW;
  // the shapes are solid glyph triangles + pause bars now.
  assert.match(controls, /\\u25B6\\uFE0E/);
  assert.match(controls, /\\u25C0\\uFE0E/);
  assert.match(controls, /pauseBar/);
  assert.doesNotMatch(controls, /borderLeftColor|borderRightColor/);
  // Loading overlays the icon instead of replacing it (empty green disc).
  assert.match(controls, /loadingSpinner/);
  assert.doesNotMatch(controls, /isLoading\s*\?\s*<ActivityIndicator/);
  assert.match(controls, /backgroundColor: '#1DB954'/);
  assert.doesNotMatch(controls, /⏭|⏮|⏸/);
});

test('miniplayer paints the karaoke fill and repaints only the cover region', () => {
  const src = cpp();
  assert.match(src, /PaintKaraokeLine/);
  assert.match(src, /struct LyricSegment/);
  assert.match(src, /GetNamedArray\(L"segments"\)/);
  assert.match(src, /0x1D, 0xB9, 0x54/);
  // Frame tick invalidating only the cover/progress region, clipped
  // paint + BitBlt.
  assert.match(src, /SetTimer\(hwnd, kTimerId, kFrameTimerMs, nullptr\)/);
  assert.match(src, /KillTimer\(hwnd, kTimerId\)/);
  assert.match(src, /FrameInvalidateRect/);
  assert.match(src, /paint\.rcPaint\.left/);
  const state = fs.readFileSync(path.join(root, '..',
    'LomaTunes-app-for-Android/src/utils/miniPlayerState.js'), 'utf8');
  assert.match(state, /segments:/);
  assert.match(state, /spaceAfter/);
});

test('miniplayer lyrics use the original Player clock configuration', () => {
  // Davi: miniplayer lyrics were progressive but still choppy. It
  // painted at 33ms and re-anchored on the raw sample from the
  // 400ms JS tick, stepping backwards each tick. Now it replicates
  // playbackClock.js exactly: ~16ms frame, 1000ms extrapolation
  // cap, 750ms no-step-backwards reanchor/smooth display, segment
  // measurements cached so only the active segment fill changes
  // per frame, green #1db954.
  const src = cpp();
  const clock = fs.readFileSync(path.join(root, '..',
    'LomaTunes-app-for-Android/src/utils/playbackClock.js'), 'utf8');
  assert.match(clock, /MAX_EXTRAPOLATION_MS = 1000/);
  assert.match(clock, /MAX_BACKWARD_CORRECTION_MS = 750/);
  assert.match(src, /kFrameTimerMs = 16/);
  assert.match(src, /kMaxExtrapolationMs = 1000\.0/);
  assert.match(src, /kMaxBackwardCorrectionMs = 750\.0/);
  assert.doesNotMatch(src, /std::min\(elapsed, 5000\.0\)/);
  assert.match(src, /void Reanchor\(State &next, State const &previous\)/);
  assert.match(src, /Reanchor\(\*next, \*g_state\)/);
  assert.match(src, /double SmoothDisplayPosition\(State const &state\)/);
  assert.match(src, /SmoothDisplayPosition\(\*state\)/);
  assert.match(src, /timeBeginPeriod\(1\)/);
  assert.match(src, /timeEndPeriod\(1\)/);
  assert.match(src, /KaraokeLayoutCache/);
  assert.match(src, /cacheHit/);
  assert.match(src, /0x1D, 0xB9, 0x54/);
  // JS tick: 100ms, interpolated shared-clock position.
  const player = fs.readFileSync(path.join(root, '..',
    'LomaTunes-app-for-Android/src/screens/Player.js'), 'utf8');
  assert.match(player, /interpolatedPosition\(\s+playbackClockRef\.current,/);
  assert.match(player, /\}, 100\);/);
});
