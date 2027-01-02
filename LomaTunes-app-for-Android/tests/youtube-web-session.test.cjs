const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');

const read = (relative) =>
  fs.readFileSync(path.join(__dirname, '..', relative), 'utf8').replace(/\r\n/g, '\n');
const readWindows = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'LomaTunes-app-for-Windows', relative),
  'utf8').replace(/\r\n/g, '\n');
const readRoot = (relative) =>
  fs.readFileSync(path.join(__dirname, '..', '..', relative), 'utf8').replace(/\r\n/g, '\n');

test('transparency text: data stays on the device, nowhere else', () => {
  const service = read('src/services/youtubeWebSessionService.js');
  assert.match(service,
    /Todos os dados da sessão ficam no próprio dispositivo e não vão para nenhum outro lugar/);
  assert.match(service, /sem servidor do LomaTunes, sem nuvem/);
  assert.match(service, /sessão web completa/);
  assert.match(service, /só nessa página do Google/);
  assert.match(service, /não revoga a sessão no Google/);
  assert.match(service, /opcional e desligado por padrão/);
  assert.match(service, /Não prometemos proteção absoluta/);
  // Scope: Home, queue AND music search; never extraction/download/
  // history. Consent version bumped for the wider notice.
  assert.match(service, /tela inicial, a fila de próximas músicas e os resultados da busca de músicas/);
  assert.match(service, /personalizar a busca de músicas/);
  assert.match(service, /não é usada para baixar, extrair nem tocar/);
  assert.match(service, /busca de músicas funciona sem conta/);
  assert.match(service, /WEB_SESSION_CONSENT_VERSION = 2/);
  // Native gates must accept the current notice version, not only v1:
  // rejecting v2 made "Entendi" loop back to "confirm transparency".
  const winNative = fs.readFileSync(path.join(__dirname,
    '../../LomaTunes-app-for-Windows/native/LomaTunesWebSession/WebSessionWindow.cpp'), 'utf8');
  assert.match(winNative, /consentVersion < 1/);
  assert.doesNotMatch(winNative, /consentVersion != 1/);
  const androidNative = fs.readFileSync(path.join(__dirname,
    '../android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt'), 'utf8');
  assert.match(androidNative, /consentVersion < 1/);
  assert.doesNotMatch(androidNative, /consentVersion != 1/);
  assert.doesNotMatch(service, /serve só para a tela inicial personalizada e para a fila/);
  const auth = read('src/screens/AuthScreen.js');
  assert.match(auth, /WEB_SESSION_TRANSPARENCY/);
  assert.match(auth, /transparência total/);
  assert.match(auth, /Entendi — abrir página oficial do Google/);
  assert.match(auth, /Todos os dados da sessão ficam no próprio dispositivo/);
  // Consent is recorded only from the explicit confirmation handler,
  // and the native window opens only after it.
  const handler = auth.slice(auth.indexOf('connectWebSession'));
  assert.ok(handler.indexOf('setWebSessionConsent') <
    handler.indexOf('youtubeWebSessionConnect'));
  assert.doesNotMatch(auth, /Alert,/);
  assert.match(auth, /Tela inicial, fila e busca de músicas do seu YouTube Music ativas/);
  assert.match(auth, /usada na tela inicial, na fila de próximas músicas, na busca de músicas/);
  assert.match(auth, /tela inicial, a fila e a busca de músicas da sua conta/);
  assert.match(auth, /auth-web-confirm/);
  assert.match(auth, /Focusable id="auth-web-open"/);
  const readme = readRoot('README.md');
  assert.match(readme, /personalized Home, next-song queue\s+and music-search ranking/);
  assert.match(readme, /never for extraction, downloads or history/);
  assert.match(readme, /music search is\s+the same anonymous YouTube Music search/);
  // Only the user-facing Músicas search opts in; clips and the
  // internal matching searches never send personalized.
  const search = read('src/screens/Search.js');
  assert.match(search, /personalized: true/);
  assert.match(search, /Resultados da sua conta do YouTube Music/);
  assert.match(search, /mostrando resultados sem a sua conta/);
  for (const file of ['src/services/audioSourceService.js',
                      'src/services/boxCompanion.js',
                      'src/services/recommendationService.js']) {
    assert.doesNotMatch(read(file), /personalized/, file);
  }
  const bridge = read('src/native/YtDlpBridge.js');
  assert.match(bridge, /searchScoped/);
  assert.match(bridge, /sanitizeAccountSearch/);
  const windowsBridge = readWindows('src/adapters/YtDlpBridge.windows.js');
  assert.match(windowsBridge, /personalized: personalized === true && type !== 'video'/);
  assert.match(windowsBridge, /sanitizeAccountSearch/);
  assert.match(read(
    'android/app/src/main/java/com/lomatunes/app/WebSessionActivity.kt'),
    /para a tela inicial, a fila e a busca de músicas/);
  assert.match(readWindows(
    'native/LomaTunesWebSession/WebSessionWindow.cpp'),
    /para a tela inicial, a fila e a busca de/);
  const kotlin = read(
    'android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt');
  assert.match(kotlin, /fun searchScoped/);
  assert.match(kotlin, /personalized && type != "video"/);
});

test('JS never sees cookie values or a set-cookie action', () => {
  const jsFiles = [
    'src/native/YtDlpBridge.js',
    'src/screens/AuthScreen.js',
    'src/screens/Home.js',
    'src/services/recommendationService.js',
    'src/services/youtubeWebSessionService.js',
    'src/services/searchService.js',
    'src/screens/Search.js',
  ];
  for (const file of jsFiles) {
    const source = read(file);
    assert.doesNotMatch(source, /set_cookie|setCookie/, file);
    assert.doesNotMatch(source, /SAPISID/, file);
  }
  const windowsBridge = readWindows('src/adapters/YtDlpBridge.windows.js');
  assert.doesNotMatch(windowsBridge, /set_cookie|SAPISID/);
  // Allowlist sanitizers on both bridges.
  for (const source of [read('src/native/YtDlpBridge.js'), windowsBridge]) {
    assert.match(source, /sanitizeYouTubeAccountStatus/);
    assert.match(source, /sanitizeDiagnostics/);
    assert.match(source, /youtubeWebSessionConnect/);
    assert.match(source, /youtubeWebSessionDisconnect/);
    assert.match(source, /youtubeRadio/);
    assert.match(source, /youtubeAuthClearAll/);
  }
});

test('home always has music: account, local taste, or starter', () => {
  const home = read('src/screens/Home.js');
  assert.match(home, /Para começar/);
  assert.match(home, /sem pesquisar e sem conta/);
  assert.match(home, /localRecommendationSeed/);
  assert.match(home, /youtubeRadio/);
  assert.match(home, /sessão web expirou/);
  assert.match(home, /recGenerationRef/);
  assert.doesNotMatch(home, /accountRecs\.length > 0 &&/);
});

test('queue radio preserves account order and hard-filters', () => {
  const service = read('src/services/recommendationService.js');
  assert.match(service, /preserveOrder: isAccountQueueSource\(source\)/);
  assert.match(service, /Fila da conta indisponível; usando reserva rotulada/);
  assert.match(service, /radioAccountState/);
  assert.match(service, /isAccountQueueSource\(radio\.source\) && radio\.tracks\.length > 0/);
  const auth = read('src/screens/AuthScreen.js');
  assert.match(auth, /clearPlayerQueueSession\(getActiveProfileId\(\)\)/);
  assert.match(service, /filterRadioTracks/);
  assert.match(read('src/services/recommendationRanking.js'), /RADIO_HARD_REJECT/);
  assert.match(service, /localRecommendationSeed/);
  assert.match(service, /currentTrack/);
  const queue = read('src/screens/player/usePlayerQueue.js');
  assert.match(queue, /replaces the future/);
  assert.match(queue, /playlistQueueRef\.current\) return/);
  // Temporary (Davi): local queue disabled behind one named flag,
  // algorithm preserved; only the account queue may appear and the
  // log says so (localQueue=disabled) with the real source.
  assert.match(service, /export const LOCAL_QUEUE_ENABLED = true/);
  assert.match(service, /localQueue: localQueueEnabled \? 'enabled' : 'disabled'/);
  assert.match(service, /Fila local desativada; sem fila da conta, próximas vazias/);
  assert.match(service, /isAccountQueueSource\(radio\.source\) \? radio\.tracks : \[\]/);
  assert.match(service, /seedIdHash/);
  assert.match(service, /seedVideoType/);
  // Bridges keep the safe queue proof through sanitization.
  const bridge = read('src/native/YtDlpBridge.js');
  const windowsBridge = readWindows('src/adapters/YtDlpBridge.windows.js');
  for (const source of [bridge, windowsBridge]) {
    assert.match(source, /seedIdHash/);
    assert.match(source, /paramsKind/);
    assert.match(source, /authProof/);
    assert.match(source, /feedbackTokenCount/);
    assert.match(source, /seedSelected/);
  }
});

test('windows native window: WebView2, allowlist, no UA disguise', () => {
  const cpp = readWindows(
    'native/LomaTunesWebSession/WebSessionWindow.cpp');
  assert.match(cpp, /CoreWebView2Environment::CreateWithOptionsAsync/);
  assert.match(cpp, /GetCookiesAsync/);
  assert.match(cpp, /accounts\.google\.com/);
  assert.match(cpp, /music\.youtube\.com/);
  assert.match(cpp, /IsWebMessageEnabled\(false\)/);
  assert.match(cpp, /AreDevToolsEnabled\(false\)/);
  assert.doesNotMatch(cpp, /UserAgent\(/);
  assert.match(cpp, /nativeRequest\("youtube_web_session_validate"/);
  assert.match(cpp, /nativeRequest\("youtube_web_session_commit"/);
  assert.match(cpp, /DeleteFolderWithRetries/);
  assert.match(cpp, /Conta detectada/);
  const embedded = readWindows('native/LomaTunesPython/EmbeddedPython.cpp');
  assert.match(embedded, /native_request_json/);
  assert.match(embedded, /Unique key with NO payload/);
});

test('android native: WebView, Keystore, backup exclusion', () => {
  const activity = read(
    'android/app/src/main/java/com/lomatunes/app/WebSessionActivity.kt');
  assert.match(activity, /manager\.getCookie/);
  assert.match(activity, /ALLOWED_HOSTS/);
  assert.doesNotMatch(activity, /addJavascriptInterface/);
  assert.doesNotMatch(activity, /userAgentString\s*=/);
  assert.match(activity, /clearWebStorage/);
  const crypto = read(
    'android/app/src/main/java/com/lomatunes/app/WebSessionCrypto.kt');
  assert.match(crypto, /AndroidKeyStore/);
  assert.match(crypto, /AES\/GCM\/NoPadding/);
  assert.match(crypto, /setRandomizedEncryptionRequired\(true\)/);
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /WebSessionActivity/);
  assert.match(manifest, /dataExtractionRules/);
  assert.match(read('android/app/src/main/res/xml/backup_rules.xml'),
    /\.lomatunes/);
  assert.match(read('android/app/src/main/res/xml/data_extraction_rules.xml'),
    /device-transfer/);
});

test('single shared python source and session scoped to home/queue', () => {
  for (const file of ['auth.py', 'innertube.py', 'main.py']) {
    assert.ok(readRoot(`shared/python/ytdlp/${file}`).length > 0,
      `shared/python/ytdlp/${file} must exist`);
  }
  assert.ok(read('android/app/build.gradle').includes('"../../../shared/python"'));
  assert.ok(readWindows('scripts/prepare-python-runtime.ps1')
    .includes('shared\\python'));
  const auth = readRoot('shared/python/ytdlp/auth.py');
  assert.match(auth, /DPAPI CurrentUser|CurrentUser/);
  assert.match(auth, /Flags 0: current-user scope, never LocalMachine/);
  const readme = readRoot('README.md');
  assert.match(readme, /stays on the user's own device and goes nowhere/);
  assert.match(readme, /No absolute/);
});

test('windows login window never creates a WinUI Xaml Window (0.4.2 crash)', () => {
  const cpp = readWindows(
    'native/LomaTunesWebSession/WebSessionWindow.cpp');
  // This app is ReactNativeWin32App with no Xaml Application:
  // constructing Microsoft.UI.Xaml.Window fail-fasted the process
  // when Davi tapped "Entendi". The login window is Win32 +
  // CoreWebView2 controller on its own STA thread instead.
  assert.doesNotMatch(cpp, /Microsoft::UI::Xaml/);
  assert.doesNotMatch(cpp, /EnsureCoreWebView2Async/);
  assert.match(cpp, /CreateWindowExW/);
  assert.match(cpp, /CreateCoreWebView2ControllerAsync/);
  assert.match(cpp, /CreateFromWindowHandle/);
  assert.match(cpp, /std::thread\(WindowThread, state\)/);
  assert.match(cpp, /GetMessageW/);
  assert.match(cpp, /FailOpen/);
  const module = readWindows(
    'native/LomaTunesPython/LomaTunesPythonModule.h');
  assert.doesNotMatch(module, /UIDispatcher\(\)\.Post/);
  assert.match(module, /WEB_SESSION_ERROR/);
});

test('windows login window parses Python json.dumps spacing (0.4.3 flash-close)', () => {
  const cpp = readWindows(
    'native/LomaTunesWebSession/WebSessionWindow.cpp');
  // Embedded Python answers {"success": true, ...} (space after the
  // colon). Exact-match readers for "success":true never saw success,
  // so capture preparation always read as failure and the window
  // flashed open and closed. Readers must skip whitespace, and a
  // real prepare failure must surface Python's code/error.
  assert.match(cpp, /JsonValueStart/);
  assert.doesNotMatch(cpp, /"\\\\":true"|"\\\\":\\\\""/);
  assert.match(cpp, /capture prepare failed code=/);
  assert.match(cpp, /JsonStringField\(result, "code"\)/);
  const main = readRoot('shared/python/ytdlp/main.py');
  assert.match(main, /json\.dumps\(result, ensure_ascii=False\)/);
});

test('home fallback is honest when no web session is connected', () => {
  const home = read('src/screens/Home.js');
  // OAuth-only / no web session: never claim the account home was
  // tried and failed, never present the anonymous regional shelf
  // as personal taste.
  assert.match(home, /Only a connected\/expired WEB session counts/);
  assert.match(home, /Músicas populares para entrar direto/);
  assert.doesNotMatch(home,
    /mostrando sugestões deste aparelho/);
  assert.match(home, /accountNotice/);
});

test('windows native sources compile as UTF-8, no mojibake frame (0.4.4)', () => {
  // The login window opened and Google's page loaded, but every
  // accented string in the native frame rendered as mojibake
  // ("pÃ¡gina", "verificaÃ§Ã£o", "sessÃ£o"): the sources are UTF-8
  // without BOM and MSVC read them as the ANSI code page, baking
  // the mojibake into the wide literals. /utf-8 makes source and
  // execution charsets UTF-8 for the whole native project, which
  // also covers the miniplayer's accented labels. The frame text
  // itself stays wide literals through the W APIs.
  const project = readWindows(
    'windows/LomaTunesWindows/LomaTunesWindows.vcxproj');
  assert.match(project, /<AdditionalOptions>[^<]*\/utf-8/);
  const cpp = readWindows(
    'native/LomaTunesWebSession/WebSessionWindow.cpp');
  assert.match(cpp, /L"Entrar no YouTube Music — página oficial do Google"/);
  assert.match(cpp, /L"Página oficial do Google\/YouTube Music/);
  assert.match(cpp, /verificação em duas etapas são digitadas/);
  assert.match(cpp,
    /Todos os dados "\s*L"da sessão ficam no próprio dispositivo/);
  assert.match(cpp, /L"Abrindo a página oficial do Google…"/);
  assert.match(cpp, /Conta detectada: /);
  assert.doesNotMatch(cpp, /Ã|â€/);
  assert.doesNotMatch(cpp,
    /CreateWindowExA|SetWindowTextA|MessageBoxA|DefWindowProcA/);
  const miniplayer = readWindows(
    'native/LomaTunesMiniPlayer/MiniPlayerWindow.cpp');
  assert.match(miniplayer, /L"Letra indisponível"/);
  assert.doesNotMatch(miniplayer, /Ã|â€/);
});

test('android login screen failure is an error, not a crash', () => {
  const activity = read(
    'android/app/src/main/java/com/lomatunes/app/WebSessionActivity.kt');
  assert.match(activity, /WEBVIEW_UNAVAILABLE/);
  assert.match(activity, /::webView\.isInitialized/);
});

test('login window auto-detects end of login, confirms before storing', () => {
  // Davi, 0.4.4: "ele não pode detectar quando a gente terminar de
  // fazer o login?" Leaving Google's sign-in hosts and landing on
  // YouTube Music/YouTube starts the same validation the manual
  // button ran — but storing still requires the person confirming
  // the detected account in the frame. The manual button remains
  // as reserve, attempts are debounced/capped, and a not-yet
  // confirmed login (account/channel choice, 2FA) keeps waiting
  // quietly instead of showing a scary error.
  const cpp = readWindows(
    'native/LomaTunesWebSession/WebSessionWindow.cpp');
  assert.match(cpp, /IsSignInHost/);
  assert.match(cpp, /IsPostLoginHost/);
  assert.match(cpp, /kMaxAutoDetectAttempts = 6/);
  assert.match(cpp, /kAutoDetectDebounceMs = 4000/);
  assert.match(cpp, /kAutoDetectRetryMs = 5000/);
  assert.match(cpp, /Detectei o login, confirmando a conta…/);
  assert.match(cpp, /Ainda não confirmei o login/);
  assert.match(cpp, /Não confirmei o login automaticamente/);
  // Auto-detection validates and concludes by itself (Davi
  // 2026-12-23); the manual button is only a discreet reserve.
  const maybe = cpp.slice(cpp.indexOf('void MaybeAutoDetectLogin(std::shared_ptr<State> state) {'),
    cpp.indexOf('winrt::fire_and_forget CaptureAndValidate(std::shared_ptr<State> state,\n                                          bool automatic) {'));
  assert.match(maybe, /CaptureAndValidate\(state, true\)/);
  assert.doesNotMatch(maybe, /Commit\(/);
  assert.match(maybe, /sawSignInFlow/);
  assert.match(maybe, /IsPostLoginHost\(CurrentHost\(state\)\)/);
  assert.match(cpp, /Conta detectada: /);
  assert.match(cpp, /Guardando a sessão cifrada só neste aparelho/);
  // Manual reserve button: discreet, top-right, "Já fiz login".
  assert.match(cpp, /L"Já fiz login"/);
  assert.doesNotMatch(cpp, /Concluir e confirmar conta/);
  assert.match(cpp, /MoveWindow\(concludeButton, width > 142 \? width - 126/);
  assert.doesNotMatch(cpp, /Ã|â€/);

  const activity = read(
    'android/app/src/main/java/com/lomatunes/app/WebSessionActivity.kt');
  assert.match(activity, /SIGN_IN_HOSTS/);
  assert.match(activity, /POST_LOGIN_HOSTS/);
  assert.match(activity, /MAX_AUTO_DETECT_ATTEMPTS = 6/);
  assert.match(activity, /AUTO_DETECT_DEBOUNCE_MS = 4000L/);
  assert.match(activity, /AUTO_DETECT_RETRY_MS = 5000L/);
  assert.match(activity, /Detectei o login, confirmando a conta…/);
  assert.match(activity, /Ainda não confirmei o login/);
  assert.match(activity, /Não confirmei o login automaticamente/);
  const maybeKt = activity.slice(
    activity.indexOf('private fun maybeAutoDetectLogin()'),
    activity.indexOf('private fun scheduleAutoDetectRetry()'));
  assert.match(maybeKt, /captureAndValidate\(automatic = true\)/);
  assert.doesNotMatch(maybeKt, /commit\(\)/);
  assert.match(maybeKt, /sawSignInFlow/);
  assert.match(maybeKt, /POST_LOGIN_HOSTS/);
  assert.match(activity, /confirming -> commit\(\)/);
  assert.match(activity, /Conta detectada: \$shown/);
  assert.match(activity, /"Concluir e confirmar conta"/);
  assert.match(activity, /removeCallbacks\(autoRetryRunnable\)/);
});
