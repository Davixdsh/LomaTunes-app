// Functional stabilization contracts: embedded CPython must initialize
// deterministically and report its real state; search must not pretend
// the module being registered means Python is ready.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('embedded python sets explicit module search paths', () => {
  const cpp = read('native/LomaTunesPython/EmbeddedPython.cpp');
  assert.match(cpp, /module_search_paths_set = 1/);
  assert.match(cpp, /python312\.zip/);
  assert.match(cpp, /Lib\\\\site-packages/);
  assert.match(cpp, /initStage_/);
  assert.match(cpp, /PYTHON_INIT_FAILED/);
  assert.match(cpp, /innertube/);
  assert.doesNotMatch(cpp, /yt_dlp|ytmusicapi/);
  assert.match(cpp, /search_ready/);
});

test('module keeps initialize result and native detailed status', () => {
  const h = read('native/LomaTunesPython/LomaTunesPythonModule.h');
  assert.match(h, /m_pythonReady =\s*\n?\s*lomatunes::EmbeddedPython::instance\(\)\.initialize/);
  assert.match(h, /EmbeddedPython::instance\(\)\.status\(\)/);
  assert.doesNotMatch(h, /request\("status"/);
});

test('adapter separates module, python and search readiness', () => {
  const js = read('src/adapters/YtDlpBridge.windows.js');
  assert.match(js, /isModuleRegistered/);
  assert.match(js, /isPythonReady/);
  assert.match(js, /search_ready/);
  assert.match(js, /source: 'local-python'/);
  // About section contract: normalized availability + Windows version.
  assert.match(js, /available: s\?\.search_ready === true/);
  assert.match(js, /pythonVersion: s\?\.python_version/);
  assert.match(js, /appVersion,/);
  const profile = fs.readFileSync(path.join(__dirname,
    '../../LomaTunes-app-for-Android/src/screens/Profile.js'), 'utf8');
  assert.match(profile, /runtimeInfo\?\.appVersion \|\| '1\.0\.65'/);
});

test('app logs real python state; shared search keeps explicit remote fallback', () => {
  const app = read('src/App.js');
  assert.match(app, /Python status:/);
  assert.doesNotMatch(app, /indisponível neste build/);
  // The full Android interface replaced the Windows-only search shell:
  // search evidence now comes from the shared searchService log line,
  // and its local->remote fallback stays explicit in shared code.
  const search = fs.readFileSync(path.join(__dirname, '../../LomaTunes-app-for-Android/src/services/searchService.js'), 'utf8');
  assert.match(search, /\[SEARCH\] type=/);
  assert.match(search, /searchRemote/);
  assert.match(search, /result\.accountSearch\?\.account \? 'youtube-account'/);
  assert.match(search, /source: type === 'music' \? musicSource/);
  assert.match(search, /'youtube-music-account'/);
});

test('ci drives real search and gates on python status', () => {
  const wf = fs.readFileSync(path.join(__dirname, '../../.github/workflows/lomatunes-windows.yml'), 'utf8');
  assert.match(wf, /SearchQuery/);
  assert.match(wf, /search_ready/);
  const ui = read('scripts/check-ui.ps1');
  assert.match(ui, /Pesquisar/);
  assert.match(ui, /visual gate FAILED/);
});

test('ci playback is diagnostic, anti-bot does not gate publication', () => {
  const wf = fs.readFileSync(path.join(__dirname, '../../.github/workflows/lomatunes-windows.yml'), 'utf8');
  // Python/search stay hard gates; mediaOpened/firstPlaying do not.
  assert.match(wf, /Embedded Python not search-ready/);
  assert.match(wf, /No search evidence/);
  assert.doesNotMatch(wf, /throw 'No mediaOpened/);
  assert.doesNotMatch(wf, /throw 'No firstPlaying/);
  assert.match(wf, /Playback diagnostic: NOT evidenced in CI/);
  const ui = read('scripts/check-ui.ps1');
  assert.match(ui, /YTDLP_AUTH_REQUIRED/);
  assert.match(ui, /anti-bot blocked extraction on the runner/);
  assert.match(ui, /manual playback test required/);
  assert.doesNotMatch(ui, /position did not advance enough'\s*\n\s*exit 1/);
});
