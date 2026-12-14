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
      'react-native': path.resolve(projectRoot, 'node_modules/react-native'),
      'react-native-windows': path.resolve(projectRoot, 'node_modules/react-native-windows'),
      '@react-native-async-storage/async-storage': path.resolve(projectRoot, 'node_modules/@react-native-async-storage/async-storage'),
      '@react-navigation/native': path.resolve(projectRoot, 'node_modules/@react-navigation/native'),
      firebase: path.resolve(projectRoot, 'node_modules/firebase'),
      // expo-av has no Windows build; shared player code gets the Windows adapter.
      'expo-av': path.resolve(projectRoot, 'src/adapters/expo-av.windows.js'),
    },
    platforms: ['windows', 'native', 'ios', 'android'],
    // Shared services import ../native/YtDlpBridge (Chaquopy on Android).
    // On Windows that relative import must land on the embedded-CPython
    // adapter, preserving every shared contract without editing Android.
    resolveRequest: (context, moduleName, platform) => {
      if (/(^|\/)native\/YtDlpBridge(\.js)?$/.test(moduleName)) {
        return {type: 'sourceFile',
          filePath: path.resolve(projectRoot, 'src/adapters/YtDlpBridge.windows.js')};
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
