# Matriz de compatibilidade — LomaTunes Windows (Fase 2, Etapa 1)

Verificado em 2026-12-14 contra o registro npm e as notas oficiais do
React Native Windows.

## Escolha

| Peça | Versão fixada | Por quê |
|---|---|---|
| react-native-windows | **0.85.4** | Última estável; New Architecture/Fabric apenas (Paper removido desde 0.82), Hermes |
| react-native | **0.85.3** | RNW 0.85 é construído sobre RN 0.85.3; peer `^0.85.0`. RN 0.89 existe, mas **sem** RNW correspondente — não usar |
| react | **19.2.3** | Peer exato de RN 0.85.3/RNW 0.85.4 (`^19.2.3`) |
| @react-native-community/cli | 20.2.0 | Linha da era RN 0.85 (`init-windows`/`run-windows`/`autolink-windows`) |
| @react-native/metro-config, babel-preset, typescript-config, eslint-config | 0.85.3 | Acompanham o RN |
| Hermes | embutido no RNW 0.85 | Template `cpp-app` = C++/Win32/Hermes/Fabric |
| TurboModules + Codegen | RN 0.85 | Spec em `src/specs/NativeLomaTunesPython.ts`, `codegenConfig` no package.json |
| @react-native-async-storage/async-storage | **3.1.1 exato** + patch-package | 2.2.0 pedia SDK 22621/toolset v143 UWP; 3.1.1 patchado para Fabric/v145/SDK 26100 (ver `patches/`) |
| @react-navigation/native + native-stack | ^7 | Peer react >=18.2; Android segue na v6, sem atualização forçada |
| react-native-screens / safe-area-context | ^4.11 / ^5.4 | Dependências da navegação v7 |
| firebase (JS SDK) | ^10.12.2 | Mesma major do Android; compatibilidade real no Windows a provar na Etapa 4 |
| CPython | **3.12.x x64 embeddable oficial** | Android usa 3.10 só por limite do Chaquopy em armeabi-v7a; no Windows x64, 3.12 tem wheels win_amd64 de yt-dlp/ytmusicapi/pykakasi/pypinyin/hangul-romanize/Unidecode/wrapt |

## Requisitos de build (Windows)

- **Visual Studio 2026** (obrigatório no RNW 0.85)
- **.NET 10**
- **Windows App SDK 1.8** (`Microsoft.WindowsAppSDK` 1.8.260508005)
- Windows SDK **10.0.26100.0** (único no runner VS2026; projetos fixados nele), Developer Mode, long paths
- Node >= 20

Fonte: notas de release do RNW 0.85 (Microsoft, 2026-10-21).

## Limitações conhecidas

- Build do app Windows **só em Windows** (MSBuild/VS2026). Neste ambiente
  Linux provamos: instalação de dependências, `init-windows` gerando o
  projeto C++ Fabric, bundle Metro `--platform windows` com código
  compartilhado, e o núcleo C++ de CPython incorporado compilado e rodando
  contra o pacote Python compartilhado real.
- `expo-av` não tem build Windows: Metro mapeia para
  `src/adapters/expo-av.windows.js` (Etapa 3 = MediaPlayer/WinRT ou libmpv).
- AsyncStorage/screens/safe-area têm código nativo Windows via autolinking;
  só o build no VS2026 prova a linkagem.
- O módulo C++ `LomaTunesPython` ainda precisa ser incluído no `.vcxproj`
  gerado e registrado no package provider (passo manual no VS, documentado
  no README) — não foi fingido como compilado.
