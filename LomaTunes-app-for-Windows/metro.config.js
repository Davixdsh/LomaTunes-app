const {getDefaultConfig, mergeConfig} = require('@react-native/metro-config');

const fs = require('fs');
const path = require('node:path');
const {createResolveRequest} = require('./metro-resolver.cjs');

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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
      // Anchored + escaped: an unanchored pattern built from a
      // raw path also blocks sibling folders sharing the prefix
      // (windows-backup) and breaks on regex chars in the path.
      // This stops "npx @react-native-community/cli run-windows" from causing the metro server to crash if its already running
      new RegExp(
        `^${escapeRegExp(path.resolve(__dirname, 'windows').replace(/[/\\]/g, '/'))}(?:/.*)?$`,
      ),
      // This prevents "npx @react-native-community/cli run-windows" from hitting: EBUSY: resource busy or locked, open msbuild.ProjectImports.zip or other files produced by msbuild
      new RegExp(`^${escapeRegExp(rnwPath.replace(/[/\\]/g, '/'))}/build(?:/.*)?$`),
      new RegExp(`^${escapeRegExp(rnwPath.replace(/[/\\]/g, '/'))}/target(?:/.*)?$`),
      /(?:^|\/)msbuild\.ProjectImports\.zip$/,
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
      // expo-av has no Windows build; shared player code gets the Windows adapter.
      'expo-av': path.resolve(projectRoot, 'src/adapters/expo-av.windows.js'),
    },
    // Shared code is the Android app: .android must win over
    // .native, and .ios must never win over either (it did when
    // ios preceded android in this list).
    platforms: ['windows', 'android', 'native'],
    // Adapter redirection (shared Android module -> Windows
    // adapter), react-native -> react-native-windows rewrite and
    // the expo-av pin live in metro-resolver.cjs so tests execute
    // the real resolution instead of regex-pinning this file.
    resolveRequest: createResolveRequest(projectRoot),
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
