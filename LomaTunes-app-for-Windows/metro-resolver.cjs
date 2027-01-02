'use strict';
/**
 * Metro adapter resolution for the Windows bundle, extracted from
 * metro.config.js so tests can EXECUTE it (tests/adapter-contract
 * .test.cjs) instead of regex-pinning the config text. Pure: no
 * react-native imports, so it loads without node_modules.
 *
 * Shared JS is imported directly from LomaTunes-app-for-Android/src.
 * A handful of shared modules have Windows adapters; a relative
 * import that resolves to exactly one of those shared files is
 * redirected to its adapter. Resolution is by resolved path, not
 * by name pattern: a package that happens to contain
 * utils/streamMetadata.js, or a relative import of some other
 * native/YtDlpBridge.js, must never be redirected.
 */
const path = require('node:path');

// Shared file (relative to LomaTunes-app-for-Android) -> Windows
// adapter (relative to LomaTunes-app-for-Windows).
const ADAPTERS = Object.freeze({
  'src/native/YtDlpBridge.js': 'src/adapters/YtDlpBridge.windows.js',
  'src/utils/streamMetadata.js': 'src/adapters/streamMetadata.windows.js',
  'src/screens/player/usePlayerControls.js':
    'src/adapters/usePlayerControls.windows.js',
  'src/screens/player/PlayerAudioView.js':
    'src/adapters/PlayerAudioView.windows.js',
  'src/screens/player/PlayerVideoView.js':
    'src/adapters/PlayerVideoView.windows.js',
  'src/utils/homeScroll.js': 'src/adapters/homeScroll.windows.js',
  'src/services/hotUpdateService.js': 'src/adapters/hotUpdate.windows.js',
  'src/services/audioEngineService.js':
    'src/adapters/audioEngine.windows.js',
  'src/screens/profile/useProfileData.js':
    'src/adapters/useProfileData.windows.js',
});

function normalizeSlashes(p) {
  return String(p).replace(/\\/g, '/');
}

function comparable(p) {
  const normalized = normalizeSlashes(path.resolve(p));
  // Windows paths are case-insensitive; Metro origins and the
  // project root can disagree on drive-letter/segment case.
  return process.platform === 'win32'
    ? normalized.toLowerCase() : normalized;
}

function stripJsExtension(p) {
  return p.replace(/\.(?:js|jsx|ts|tsx)$/, '');
}

/**
 * Which adapter (if any) a module request maps to. Returns the
 * adapter path relative to the Windows project root, or null.
 * originModulePath is Metro's context.originModulePath (the file
 * doing the import); without it only an anchored relative tail
 * match is possible, still never a bare/package import.
 */
function adapterForRequest({moduleName, originModulePath, projectRoot}) {
  if (typeof moduleName !== 'string') return null;
  if (!moduleName.startsWith('./') && !moduleName.startsWith('../')) {
    return null;
  }
  const sharedRoot = path.resolve(projectRoot, '..', 'LomaTunes-app-for-Android');
  if (originModulePath) {
    const resolved = comparable(
      path.resolve(path.dirname(originModulePath), moduleName));
    for (const [sharedRel, adapterRel] of Object.entries(ADAPTERS)) {
      const target = comparable(path.join(sharedRoot, sharedRel));
      if (stripJsExtension(resolved) === stripJsExtension(target)) {
        return adapterRel;
      }
    }
    return null;
  }
  // No origin: anchored relative tail, exact directory + file.
  const tail = normalizeSlashes(moduleName).replace(/^(?:\.\.\/|\.\/)+/, '');
  for (const [sharedRel, adapterRel] of Object.entries(ADAPTERS)) {
    const sharedTail = sharedRel.replace(/^src\//, '');
    if (stripJsExtension(tail) === stripJsExtension(sharedTail)
        || stripJsExtension(sharedTail).endsWith(
          '/' + stripJsExtension(tail))) {
      return adapterRel;
    }
  }
  return null;
}

/**
 * Metro resolver.resolveRequest implementation. context is
 * Metro's resolver context (with its own resolveRequest for
 * delegation); projectRoot is LomaTunes-app-for-Windows.
 */
function createResolveRequest(projectRoot) {
  return function resolveRequest(context, moduleName, platform) {
    if (platform === 'windows') {
      // Re-apply the community CLI platform resolver that a custom
      // resolveRequest would otherwise replace: bare
      // 'react-native' (and subpaths) must resolve to
      // 'react-native-windows', whose Libraries/ overrides replace
      // RN core files. Without this, Platform.js self-imports
      // circularly and the installed app crashes at boot.
      if (moduleName === 'react-native') {
        moduleName = 'react-native-windows';
      } else if (moduleName.startsWith('react-native/')) {
        moduleName =
          'react-native-windows/' + moduleName.slice('react-native/'.length);
      }
      // expo-av has no Windows build; the shared player code gets
      // the Windows adapter. extraNodeModules only pins the bare
      // specifier, so subpaths (expo-av/build/...) are caught here.
      if (moduleName === 'expo-av' || moduleName.startsWith('expo-av/')) {
        return {
          type: 'sourceFile',
          filePath: path.resolve(
            projectRoot, 'src/adapters/expo-av.windows.js'),
        };
      }
      const adapterRel = adapterForRequest({
        moduleName,
        originModulePath: context && context.originModulePath,
        projectRoot,
      });
      if (adapterRel) {
        return {
          type: 'sourceFile',
          filePath: path.resolve(projectRoot, adapterRel),
        };
      }
    }
    return context.resolveRequest(context, moduleName, platform);
  };
}

module.exports = {ADAPTERS, adapterForRequest, createResolveRequest};
