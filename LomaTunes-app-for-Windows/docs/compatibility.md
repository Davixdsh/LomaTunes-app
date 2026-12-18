# Compatibility matrix — LomaTunes Windows (Phase 2, Stage 1)

Verified on 2026-12-14 against the npm registry and the official
React Native Windows notes.

## Choice

| Piece | Pinned version | Why |
|---|---|---|
| react-native-windows | **0.85.4** | Latest stable; New Architecture/Fabric only (Paper removed since 0.82), Hermes |
| react-native | **0.85.3** | RNW 0.85 is built on RN 0.85.3; peer `^0.85.0`. RN 0.89 exists, but **without** a corresponding RNW — do not use |
| react | **19.2.3** | Exact peer of RN 0.85.3/RNW 0.85.4 (`^19.2.3`) |
| @react-native-community/cli | 20.2.0 | RN 0.85-era line (`init-windows`/`run-windows`/`autolink-windows`) |
| @react-native/metro-config, babel-preset, typescript-config, eslint-config | 0.85.3 | Follow RN |
| Hermes | embedded in RNW 0.85 | `cpp-app` template = C++/Win32/Hermes/Fabric |
| TurboModules + Codegen | RN 0.85 | Spec in `src/specs/NativeLomaTunesPython.ts`, `codegenConfig` in package.json |
| @react-native-async-storage/async-storage | **3.1.1 exact** + patch-package | 2.2.0 required SDK 22621/toolset v143 UWP; 3.1.1 patched for Fabric/v145/SDK 26100 (see `patches/`) |
| @react-navigation/native + native-stack | ^7 | Peer react >=18.2; Android stays on v6, with no forced upgrade |
| react-native-screens / safe-area-context | ^4.11 / ^5.4 | Navigation v7 dependencies |
| firebase (JS SDK) | ^10.12.2 | Same major as Android; real compatibility on Windows to be proven in Stage 4 |
| CPython | **official 3.12.x x64 embeddable** | Android uses 3.10 only because of Chaquopy's limit on armeabi-v7a; on Windows x64, 3.12 has win_amd64 wheels for yt-dlp/ytmusicapi/pykakasi/pypinyin/hangul-romanize/Unidecode/wrapt |

## Build requirements (Windows)

- **Visual Studio 2026** (mandatory on RNW 0.85)
- **.NET 10**
- **Windows App SDK 1.8** (`Microsoft.WindowsAppSDK` 1.8.260508005)
- Windows SDK **10.0.26100.0** (the only one on the VS2026 runner; projects pinned to it), Developer Mode, long paths
- Node >= 20

Source: RNW 0.85 release notes (Microsoft, 2026-10-21).

## Known limitations

- Building the Windows app **only on Windows** (MSBuild/VS2026). In this
  Linux environment we proved: dependency installation, `init-windows` generating the
  C++ Fabric project, Metro bundle `--platform windows` with shared
  code, and the embedded CPython C++ core compiled and running
  against the real shared Python package.
- `expo-av` has no Windows build: Metro maps it to
  `src/adapters/expo-av.windows.js` (Stage 3 = MediaPlayer/WinRT or libmpv).
- AsyncStorage/screens/safe-area have native Windows code via autolinking;
  only the VS2026 build proves the linking.
- The C++ `LomaTunesPython` module still needs to be included in the generated
  `.vcxproj` and registered in the package provider (manual step in VS, documented
  in the README) — it was not faked as compiled.
