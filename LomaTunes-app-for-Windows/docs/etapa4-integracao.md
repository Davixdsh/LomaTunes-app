# Etapa 4 — Player, interface, fila e letras integrados (Windows)

## Auditoria (antes de modificar)

Contratos reais encontrados no código compartilhado:

- `screens/Player.js` + `screens/player/*`: tela, fila, controles, painel
  de letras, troca áudio/videoclipe com `playbackAlignment`, geração de
  carga e guarda de letras atrasadas já existiam e são reaproveitados.
- `services/mediaService.js`: instância única de áudio via `expo-av`,
  cache curto de stream, renovação após expiração/403.
- `services/lyricsService.js`: LRCLIB (linha; palavra só se a fonte
  fornecer), cache AsyncStorage com TTL hit/miss, romanização via bridge
  Python. Nenhum provedor sílaba/palavra estava integrado — nenhum foi
  inventado nesta etapa.
- `services/searchService.js`: `searchTracks` (local yt-dlp ou remoto).
- Placeholders encontrados: `App.js` era só tela de status (sem entrada
  para o Player) e o Metro não redirecionava o import relativo
  `../native/YtDlpBridge`, ou seja, serviços compartilhados cairiam no
  bridge Chaquopy do Android.

## O que foi integrado

- `src/App.js`: busca desktop (mouse/teclado, foco visível, labels
  acessíveis, layout responsivo 1–2 colunas) usando `searchTracks`
  compartilhado; selecionar abre o `PlayerScreen` compartilhado com a
  fila de resultados. Nenhum player/fila/letras duplicados.
- `metro.config.js`: `resolveRequest` redireciona qualquer import
  `native/YtDlpBridge` para `src/adapters/YtDlpBridge.windows.js`
  (CPython incorporado). Android intacto; bundle Windows sem
  `YtDlpModule` (Chaquopy).
- `src/player/playerSession.cjs`: estado central único
  (idle/loading/buffering/playing/paused/ended/error), geração
  anti-evento-atrasado, posição só do status nativo, fila next/previous
  com regra de reiniciar, volume/mute, renovação de URL expirada
  limitada (2), de-duplicação SMTC, normalização de letras preservando
  granularidade real (sílaba > palavra > caractere > linha > simples,
  sem inventar timestamps) e índice ativo pela posição real.
- `src/adapters/expo-av.windows.js`: cada `loadAsync` abre uma geração;
  eventos/polling de faixa anterior são descartados; polling para no
  unload; botões SMTC repetidos são de-duplicados. Um único MediaPlayer
  (Etapa 3) segue sendo o motor; troca áudio/vídeo troca só a fonte na
  posição alinhada, preservando fila, faixa e pausa (lógica
  compartilhada). Letras da mesma faixa não são rebuscadas na troca.
- Erros ao usuário são amigáveis; URL/headers/tokens nunca são logados.

## Testes (Linux)

- `npm test`: 20/20 (sessão, fila, letras, troca de modo, eventos
  atrasados/troca rápida, renovação, SMTC, volume/seek, contratos).
- Bundle Metro Windows: OK (~2,0 MB), incluindo Player/fila/letras
  compartilhados e sem o bridge Android.
- Codegen Windows: ver relatório da etapa.

## Não validado (exige Windows real)

Build MSBuild/VS2026, janela, reprodução real de áudio/vídeo com
streams do yt-dlp e headers, superfície de vídeo, SMTC/teclas de mídia,
foco/teclado/mouse na janela, sincronização visual das letras e
encerramento. Comandos:

```powershell
cd LomaTunes-app-for-Windows
npm install
.\scripts\prepare-python-runtime.ps1
npx react-native codegen-windows
npx react-native autolink-windows
npx react-native run-windows --arch x64
```

Checklist manual: buscar → tocar áudio → letras acompanham/pausam/seek →
trocar videoclipe na mesma posição → voltar áudio → next/previous fila →
volume/mute → SMTC → redimensionar → fechar sem processo residual.

## Atualização — player Windows seguindo o Android

O Android é a referência oficial: o Windows importa diretamente
`screens/Player.js`, `PlayerAudioView`, `PlayerVideoView`, fila, letras,
`PlayerControls`, `TrackArtwork`, hooks de reprodução/fila e serviços
compartilhados. Não existe player Windows simplificado. As adaptações ficam
atrás dos contratos: Metro redireciona `expo-av`, `YtDlpBridge`,
`streamMetadata` e `usePlayerControls`; o shell Windows ativa o grupo de
foco exclusivo `player`, traduz teclado/mouse/SMTC para os controles
compartilhados e o motor continua sendo um único `MediaPlayer` nativo.

Controles só somem depois de reprodução real confirmada: estado nativo
`playing`, mesma geração e posição avançando. Loading, buffering, pausa e
erro mantêm capa, progresso e controles visíveis/acessíveis. `loadAsync`
só confirma após `MediaOpened` da fonte pendente exata; eventos de fonte
substituída são descartados nos lados C++ e JS, status idênticos não são
reemitidos e a espera de abertura usa condition variable, sem polling.
O stream progressivo com headers usa posição/fechamento por instância,
leitura limitada ao bloco pedido e validação do `Content-Range`.

Limitação que continua: `MediaPlayer.GetSurface()` só aceita
`Windows.UI.Composition.Compositor`, enquanto o Fabric usa
`Microsoft.UI.Composition`; a imagem do videoclipe ainda depende de
interop validado em build Windows real (XAML island ou swapchain), sem
API inventada. Áudio, estado, fila e controles usam o mesmo motor.
Reprodução real também não é provada no runner por antibot do YouTube;
a prova é o teste manual no PC após build autorizado separadamente.
