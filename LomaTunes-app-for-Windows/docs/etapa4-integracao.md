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
