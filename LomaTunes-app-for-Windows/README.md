# LomaTunes for Windows

React Native for Windows (Fabric/New Architecture, Hermes) + CPython
oficial incorporado ao processo via módulo C++ (TurboModule).
Sem Electron, sem Tauri, sem C#/WinUI, sem sidecar/subprocesso Python.

## Estado (Fase 2)

- **Etapa 1 — base**: projeto RNW 0.85.4 / RN 0.85.3 / React 19.2.3 gerado
  com `init-windows --template cpp-app` (C++/Win32/Hermes/Fabric em
  `windows/`), janela inicial em `src/App.js`, Metro importando o código
  compartilhado de `../LomaTunes-app-for-Android/src` via `watchFolders`
  (React único fixado no resolver; `expo-av` mapeado para o adaptador
  Windows). Matriz completa em `docs/compatibilidade.md`.
- **Etapa 2 — Python incorporado (PoC)**: núcleo C++ em
  `native/LomaTunesPython/` (init uma vez, worker thread, GIL por chamada,
  fila assíncrona, cancelamento, shutdown só na saída) + spec Codegen
  `src/specs/NativeLomaTunesPython.ts` + adaptador JS com os mesmos exports
  do `YtDlpBridge.js` do Android. Contrato Python preservado:
  `ytdlp.main.request_json(action, payloadJson)`.
- **Etapa 3 — player nativo**: `MediaPlayer` WinRT atrás de TurboModule
  (`native/LomaTunesPlayer/`) + componente Fabric de vídeo com superfície
  de Composition; adaptador `expo-av.windows.js` com a mesma superfície do
  Android. Headers do yt-dlp: HLS/DASH via `AdaptiveMediaSource`+`HttpClient`,
  progressivo via stream HTTP com Range. SMTC com next/previous para a fila
  JS. Comparação com libmpv, limitações e checklist em
  `docs/player-etapa3.md`. Build/validação real dependem do Windows.
- **Etapa 4 — integração**: busca desktop abrindo o `PlayerScreen`
  compartilhado (fila/letras/troca áudio-vídeo reaproveitados), Metro
  redirecionando `native/YtDlpBridge` para o adaptador CPython, estado
  central com geração anti-evento-atrasado em `src/player/`. Detalhes,
  testes e checklist em `docs/etapa4-integracao.md`.
- **Fase 5 — build**: pipeline Windows no GitHub Actions
  (`.github/workflows/lomatunes-windows.yml`, dispatch manual por alvo
  debug/release/installer no runner `windows-2025-vs2026`). Recuperação
  dos builds e evidências em `docs/recuperacao-builds.md`.
- **Interface completa do Android**: `src/App.js` espelha a estrutura do
  `App.js` Android — Home/Search/Library/Profile com a `TopTabBar`
  original e Player/Auth como modais — importando telas, componentes,
  estilos e hooks direto de `../LomaTunes-app-for-Android/src` pelo
  Metro (fonte única, sem cópia física). A navegação é JS própria
  (`src/navigation/WindowsNavigators.js`, Tab/Stack routers do núcleo
  do React Navigation) porque o `native-stack` depende do
  `react-native-screens`, incompatível com RNW 0.85 New
  Architecture/Win32; contratos `navigate/goBack/params/useFocusEffect`
  preservados. BoxCompanion/KioskWifi são integrações nativas Android
  e não são registrados no Windows. Teclado/mouse alimentam o
  `FocusManager` compartilhado.
- **Distribuição atual — instalador EXE**: aplicativo Win32 unpackaged
  (sem identidade de pacote), framework-dependent do Windows App SDK
  1.8 inicializado explicitamente via Bootstrapper no `WinMain`.
  `LomaTunes-Setup.exe` (Inno Setup, `installer/LomaTunes.iss`) instala
  por usuário em `%LOCALAPPDATA%\Programs\LomaTunes`, cria atalho no
  Menu Iniciar (Área de Trabalho opcional, desmarcado), instala
  silenciosamente os pré-requisitos oficiais embutidos quando ausentes
  (Windows App SDK Runtime 1.8 x64 e Visual C++ Redistributable x64;
  elevação só nessa etapa) e traz desinstalador próprio. Dados do
  usuário ficam em `%LOCALAPPDATA%\LomaTunes` e sobrevivem a
  atualização/reinstalação e, por padrão, à desinstalação. O instalador
  não tem assinatura comercial. A Release histórica do formato
  anterior (`windows-build-f314730`) fica como registro.

## Rodar (Windows)

Pré-requisitos: Visual Studio 2026 (MSVC v145), .NET 10, Windows App SDK 1.8,
Windows SDK 10.0.26100.0, Node >= 20, Developer Mode.

```powershell
npm ci
.\scripts\prepare-python-runtime.ps1   # CPython 3.12.10 embeddable + headers/lib oficiais + deps + python-app
npx react-native codegen-windows
npx react-native autolink-windows
npx react-native run-windows --arch x64
```

O código Python do Windows é próprio e independente, em `python/`
(`requirements.txt` + pacote `ytdlp/`); o script de preparação instala as
dependências dele e copia essa pasta para `runtime/python-app`, sem ler a
pasta Python do Android.

Os módulos nativos (Python e player) já estão incluídos no
`windows/LomaTunesWindows/LomaTunesWindows.vcxproj`, com link de
`python312.lib` e cópia do runtime para a saída após o build.

## Gerar o instalador (Windows)

```powershell
npm ci
.\scripts\prepare-python-runtime.ps1
npx react-native codegen-windows
npx react-native autolink-windows
npm test
npm run bundle:windows
msbuild /restore windows\LomaTunesWindows.sln /p:Configuration=Release /p:Platform=x64 /m
.\scripts\prepare-distribution.ps1   # dist\LomaTunes validada
.\scripts\download-prereqs.ps1       # pré-requisitos oficiais Microsoft
ISCC.exe /DAppVersion=1.0.0 installer\LomaTunes.iss
# -> installer\Output\LomaTunes-Setup.exe
```

O workflow faz o mesmo no alvo `installer`, testa instalação,
inicialização e desinstalação no runner e disponibiliza
`LomaTunes-Setup.exe` como artefato (sem publicar Release).

## Provas neste ambiente (Linux)

- `npm install` das dependências Windows: OK (1021 pacotes).
- Bundle Metro `--platform windows`: OK, incluindo código compartilhado.
- `node --test tests/*.test.cjs`: contrato do adaptador + Metro.
- PoC C++ compilada com CPython do sistema contra o pacote compartilhado
  real: `status` (yt-dlp presente), busca inválida e romanização via JSON,
  shutdown limpo. O build MSBuild/VS2026 em si só roda no Windows.
