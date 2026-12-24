const {getDefaultConfig, mergeConfig} = require('@react-native/metro-config');

const fs = require('fs');
const path = require('node:path');

// On Windows, require.resolve through yarn workspace junctions can return paths
// with a different drive letter case than process.cwd(). Metro's internal file
// system lookup is case-sensitive, so we normalize to match cwd.
function normalizePathDrive(p) {
  if (process.platform === 'win32' && p.length >= 2 && p[1] === ':') {
    return process.cwd()[0] + p.slice(1);
  }
  return p;
}

const rnwPath = normalizePathDrive(fs.realpathSync(
  path.resolve(require.resolve('react-native-windows/package.json'), '..'),
));

//

/**
 * Metro configuration
 * https://facebook.github.io/metro/docs/configuration
 *
 * @type {import('metro-config').MetroConfig}
 */

const projectRoot = __dirname;
const sharedRoot = path.resolve(projectRoot, '..', 'LomaTunes-app-for-Android');

const config = {
  projectRoot,
  // Shared JS imported directly from LomaTunes-app-for-Android/src (no copy).
  watchFolders: [sharedRoot],
  //
  resolver: {
    blockList: [
      // This stops "npx @react-native-community/cli run-windows" from causing the metro server to crash if its already running
      new RegExp(
        `${path.resolve(__dirname, 'windows').replace(/[/\\]/g, '/')}.*`,
      ),
      // This prevents "npx @react-native-community/cli run-windows" from hitting: EBUSY: resource busy or locked, open msbuild.ProjectImports.zip or other files produced by msbuild
      new RegExp(`${rnwPath}/build/.*`),
      new RegExp(`${rnwPath}/target/.*`),
      /.*\.ProjectImports\.zip/,
    ],
    nodeModulesPaths: [path.resolve(projectRoot, 'node_modules')],
    // Pin shared-code imports to THIS project's copies: never a second React.
    extraNodeModules: {
      react: path.resolve(projectRoot, 'node_modules/react'),
      // NOTE: do NOT pin 'react-native' here. The community CLI platform
      // resolver rewrites react-native -> react-native-windows for the
      // windows platform; pinning it to RN core bypassed that rewrite,
      // so Platform.js self-imported circularly (undefined) and the
      // installed app crashed at boot with a white screen.
      'react-native-windows': path.resolve(projectRoot, 'node_modules/react-native-windows'),
      '@react-native-async-storage/async-storage': path.resolve(projectRoot, 'node_modules/@react-native-async-storage/async-storage'),
      '@react-navigation/native': path.resolve(projectRoot, 'node_modules/@react-navigation/native'),
      // Shared TopTabBar/App use safe-area insets; the Windows build of
      // the package is a JS compat provider (zero insets on desktop).
      'react-native-safe-area-context': path.resolve(projectRoot, 'node_modules/react-native-safe-area-context'),
      firebase: path.resolve(projectRoot, 'node_modules/firebase'),
      // expo-av has no Windows build; shared player code gets the Windows adapter.
      'expo-av': path.resolve(projectRoot, 'src/adapters/expo-av.windows.js'),
    },
    platforms: ['windows', 'native', 'ios', 'android'],
    // Shared services import ../native/YtDlpBridge (Chaquopy on Android).
    // On Windows that relative import must land on the embedded-CPython
    // adapter, preserving every shared contract without editing Android.
    resolveRequest: (context, moduleName, platform) => {
      // Re-apply the community CLI platform resolver that this custom
      // resolveRequest would otherwise replace: for windows, bare
      // 'react-native' (and subpaths) must resolve to
      // 'react-native-windows', whose Libraries/ overrides (e.g.
      // Platform.windows.js) replace RN core files. Without this,
      // Platform.js self-imports circularly, is undefined, and the
      // installed app crashes at boot (white screen).
      if (platform === 'windows') {
        if (moduleName === 'react-native') {
          moduleName = 'react-native-windows';
        } else if (moduleName.startsWith('react-native/')) {
          moduleName = 'react-native-windows/' + moduleName.slice('react-native/'.length);
        }
      }
      if (/(^|\/)native\/YtDlpBridge(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/YtDlpBridge.windows.js')};
      }
      // Shared streamMetadata strips User-Agent for the Android player and
      // drops mime/protocol/ext. Windows must keep the yt-dlp headers and
      // metadata for its native HTTP reader, without editing Android.
      if (/(^|\/)utils\/streamMetadata(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/streamMetadata.windows.js')};
      }
      // Same Android HUD/lyrics/modal logic, with a Windows guard: controls
      // auto-hide only after native MediaPlayer is really playing and the
      // position advanced (never during loading/buffering/pause/error).
      if (/(^|\/)player\/usePlayerControls(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/usePlayerControls.windows.js')};
      }
      // Same Android audio player view, with explicit RNW layering: the
      // absolute blurred backdrop + dark tint painted over the scrollable
      // content on Windows (dark-gray screen, controls in the UIA tree
      // but invisible). Sibling order alone is enough on Android.
      if (/(^|\/)player\/PlayerAudioView(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/PlayerAudioView.windows.js')};
      }
      // Same Android video player view, with explicit RNW layering: the
      // absolute native video surface must stay behind the HUD/modals,
      // mirroring the PlayerAudioView backdrop fix above.
      if (/(^|\/)player\/PlayerVideoView(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/PlayerVideoView.windows.js')};
      }
      // Shared Home wheel contract is a no-op on Android; Windows
      // routes native wheel ticks to the page/shelves.
      if (/(^|\/)utils\/homeScroll(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/homeScroll.windows.js')};
      }
      // Hot update: Testing-only Windows adapter behind the shared
      // stub contract (Android/main stay unavailable).
      if (/(^|\/)services\/hotUpdateService(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/hotUpdate.windows.js')};
      }
      // LomaAudioEngine: Windows flag-in-load-request adapter
      // behind the shared Android bridge contract.
      if (/(^|\/)services\/audioEngineService(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/audioEngine.windows.js')};
      }
      if (/(^|\/)profile\/useProfileData(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/useProfileData.windows.js')};
      }
      return context.resolveRequest(context, moduleName, platform);
    },
  },
  transformer: {
    getTransformOptions: async () => ({
      transform: {
        experimentalImportSupport: false,
        inlineRequires: true,
      },
    }),
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
