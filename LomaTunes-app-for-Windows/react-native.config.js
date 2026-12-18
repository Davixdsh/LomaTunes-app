// React Native Windows is an out-of-tree platform provided by the
// react-native-windows package; autolinking discovers native modules
// from node_modules on Windows.
//
// react-native-screens' Windows project is old-architecture/UWP
// (Microsoft.ReactNative.Uwp) and fails with RnwNewArch=true on
// RNW 0.85, so it is excluded from Windows autolinking. The JS package
// stays installed for shared code; the Windows app does not use
// native-stack yet (Stage 6 will pick a Windows-compatible navigator).
module.exports = {
  dependencies: {
    'react-native-screens': { platforms: { windows: null } },
  },
};
