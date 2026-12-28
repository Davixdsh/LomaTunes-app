// Adapter contract + EXECUTED Metro resolution. The resolver is
// required and run with fake Metro contexts: a broken redirect
// fails here, where the old regex pins over metro.config.js text
// stayed green. No node_modules needed (metro-resolver.cjs is
// dependency-free), so this also runs outside CI.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const windowsRoot = path.join(__dirname, '..');
const androidRoot = path.join(__dirname, '..', '..', 'LomaTunes-app-for-Android');
const {ADAPTERS, createResolveRequest} = require('../metro-resolver.cjs');

function exportsOf(file) {
  const src = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/export (?:async function|function|const) (\w+)/g)) names.add(m[1]);
  if (src.includes('export default')) names.add('default');
  return names;
}

test('every metro-redirected windows adapter covers shared exports', () => {
  for (const [sharedRel, adapterRel] of Object.entries(ADAPTERS)) {
    const shared = exportsOf(path.join(androidRoot, sharedRel));
    const adapter = exportsOf(path.join(windowsRoot, adapterRel));
    const missing = [...shared].filter(n => !adapter.has(n));
    assert.deepStrictEqual(missing, [], `${adapterRel} missing: ${missing}`);
  }
});

function resolve(moduleName, originRel, platform = 'windows') {
  const delegated = [];
  const context = {
    originModulePath: originRel
      ? path.join(androidRoot, originRel) : undefined,
    resolveRequest: (ctx, name, plat) => {
      delegated.push(name);
      return {type: 'delegated', moduleName: name, platform: plat};
    },
  };
  const result = createResolveRequest(windowsRoot)(
    context, moduleName, platform);
  return {result, delegated};
}

test('metro resolver redirects shared imports to windows adapters', () => {
  const cases = [
    // [import as written, importing file in Android tree, adapter]
    ['../native/YtDlpBridge', 'src/screens/Home.js',
      'src/adapters/YtDlpBridge.windows.js'],
    ['../../native/YtDlpBridge', 'src/screens/player/usePlayerPlayback.js',
      'src/adapters/YtDlpBridge.windows.js'],
    ['../utils/streamMetadata', 'src/services/mediaService.js',
      'src/adapters/streamMetadata.windows.js'],
    ['./player/usePlayerControls', 'src/screens/Player.js',
      'src/adapters/usePlayerControls.windows.js'],
    ['./player/PlayerAudioView', 'src/screens/Player.js',
      'src/adapters/PlayerAudioView.windows.js'],
    ['./player/PlayerVideoView', 'src/screens/Player.js',
      'src/adapters/PlayerVideoView.windows.js'],
    ['../utils/homeScroll', 'src/screens/Home.js',
      'src/adapters/homeScroll.windows.js'],
    ['../../services/hotUpdateService', 'src/screens/profile/ProfileActions.js',
      'src/adapters/hotUpdate.windows.js'],
    ['./audioEngineService', 'src/services/mediaService.js',
      'src/adapters/audioEngine.windows.js'],
    ['./profile/useProfileData', 'src/screens/Profile.js',
      'src/adapters/useProfileData.windows.js'],
  ];
  for (const [moduleName, origin, adapterRel] of cases) {
    const {result, delegated} = resolve(moduleName, origin);
    assert.equal(result.type, 'sourceFile', moduleName);
    assert.equal(result.filePath, path.join(windowsRoot, adapterRel),
      `${moduleName} from ${origin}`);
    assert.deepStrictEqual(delegated, [], moduleName);
  }
});

test('metro resolver: expo-av subpaths and react-native rewrite', () => {
  for (const name of ['expo-av', 'expo-av/build/Video', 'expo-av/src/Audio']) {
    const {result} = resolve(name, 'src/services/mediaService.js');
    assert.equal(result.filePath,
      path.join(windowsRoot, 'src/adapters/expo-av.windows.js'), name);
  }
  assert.equal(
    resolve('react-native', 'src/screens/Home.js').result.moduleName,
    'react-native-windows');
  assert.equal(
    resolve('react-native/Libraries/Platform/Platform',
      'src/screens/Home.js').result.moduleName,
    'react-native-windows/Libraries/Platform/Platform');
});

test('metro resolver: anchored, no false redirects', () => {
  // A package containing the same tail must not redirect.
  assert.equal(resolve('some-lib/utils/streamMetadata',
    'src/screens/Home.js').result.type, 'delegated');
  assert.equal(resolve('@scope/native/YtDlpBridge',
    'src/screens/Home.js').result.type, 'delegated');
  // A relative import of a DIFFERENT file with a similar tail.
  assert.equal(resolve('./player/PlayerVideoViewExtra',
    'src/screens/Player.js').result.type, 'delegated');
  assert.equal(resolve('../utils/streamMetadataHelper',
    'src/services/mediaService.js').result.type, 'delegated');
  // Non-windows platforms never get Windows adapters.
  assert.equal(resolve('../native/YtDlpBridge',
    'src/screens/Home.js', 'android').result.type, 'delegated');
  assert.equal(resolve('expo-av',
    'src/services/mediaService.js', 'android').result.type, 'delegated');
});

test('metro config: android before native, no ios, single react pin', () => {
  // Config text is only checked for the platform order and pins
  // that cannot execute without node_modules; resolution itself
  // is executed above.
  const cfg = fs.readFileSync(path.join(windowsRoot, 'metro.config.js'), 'utf8');
  assert.match(cfg, /platforms: \['windows', 'android', 'native'\]/);
  assert.doesNotMatch(cfg, /'ios'/);
  assert.match(cfg, /extraNodeModules: \{[\s\S]*?react: path\.resolve/);
  assert.match(cfg, /createResolveRequest\(projectRoot\)/);
});
