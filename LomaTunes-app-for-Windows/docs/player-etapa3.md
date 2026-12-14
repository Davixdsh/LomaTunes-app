# Etapa 3 — Player nativo Windows

## Mecanismo escolhido: Windows.Media.Playback.MediaPlayer

| Requisito | MediaPlayer (WinRT) | libmpv |
|---|---|---|
| URL direta áudio/vídeo | Sim, `MediaSource` | Sim |
| Headers HTTP (yt-dlp) | HLS/DASH: `AdaptiveMediaSource` + `HttpClient`. Progressivo: sem API de headers — resolvido com `HttpRangeStream` (ranged GET via `Windows.Web.Http`) | Sim, opção nativa |
| HLS/DASH | Nativo (`AdaptiveMediaSource`) | Nativo (ffmpeg) |
| Seek/buffering | `MediaPlaybackSession`, eventos de buffering | Sim |
| Codecs | Sistema (H.264/AAC/MP4/M4A; VP9/AV1/HEVC dependem de extensões) | Embutidos, quase tudo |
| Superfície na árvore RN | `GetSurface` só aceita `Windows.UI.Composition`; Fabric usa `Microsoft.UI.Composition` — interop pendente, brush atual é stub vazio | Render próprio (D3D/GL), integração manual |
| SMTC/teclas de mídia | Nativo | Manual |
| Tamanho/licença | Zero bytes extras, parte do Windows | Dezenas de MB, LGPL/GPL conforme build |
| Manutenção | API estável do SO | Binário próprio para atualizar |

Decisão: o seletor de formatos atual já prefere H.264/AAC em MP4/M4A e HLS
muxado, exatamente o que o MediaPlayer toca sem extensões. libmpv fica como
alternativa documentada se a validação real mostrar falha sistemática de
codec/header — a interface JS (`expo-av.windows.js`) e o TurboModule não
mudariam, só o motor C++ atrás deles.

## Arquitetura

- `native/LomaTunesPlayer/PlayerEngine.{h,cpp}` — um único `MediaPlayer`
  para áudio e vídeo. Trocar de modo troca só a fonte, na posição alinhada
  que o JS compartilhado calculou (`utils/playbackAlignment`); fila e faixa
  não reiniciam. Eventos: opened/ended/failed, estado, posição (250 ms),
  duração, seek. SMTC próprio (play/pause/stop locais; next/previous vão
  para a fila JS via `onMediaButton`), metadados e capa no DisplayUpdater.
- `native/LomaTunesPlayer/HttpRangeStream.{h,cpp}` — `IRandomAccessStream`
  com ranged GETs e os headers do yt-dlp para progressivo MP4/M4A; retry
  único em falha transitória; 403/410 viram `STREAM_URL_EXPIRED` para o JS
  re-extrair (o fluxo de renovação que o `mediaService` já tem). URL e
  headers nunca são logados.
- HLS/DASH: `AdaptiveMediaSource::CreateFromUriAsync(uri, httpClient)` com
  os headers no `HttpClient` (manifesto e segmentos).
- `native/LomaTunesPlayer/LomaTunesPlayerModule.h` — TurboModule
  (spec `src/specs/NativeLomaTunesPlayer.ts`): load/play/pause/stop/unload/
  seek/volume/mute/rate/metadata/status, eventos de status e botão SMTC.
- `native/LomaTunesPlayer/LomaTunesVideoView.{h,cpp}` — componente Fabric
  (spec `src/specs/LomaTunesVideoViewNativeComponent.ts`): `SpriteVisual`
  com brush (stub até o interop de superfície), `resizeMode` via
  `CompositionStretch` (contain/cover/stretch), tamanho pelo layout.
- `src/adapters/expo-av.windows.js` — mesma superfície que o código
  compartilhado usa no Android: `Audio.Sound.createAsync`, métodos
  `*Async`, `Video` com `source/shouldPlay/resizeMode/onLoad/onError/
  onPlaybackStatusUpdate` e ref imperativa. Lógica pura testável em
  `src/adapters/playerLogic.cjs`.
- Fluxo: JS compartilhado pede a faixa → bridge Python incorporado
  (yt-dlp) retorna URL+headers+metadados → adaptador monta a requisição →
  motor nativo reproduz. Nenhum subprocesso/servidor; cancelamento e
  shutdown do Python intactos.

## Limitações conhecidas (a validar no Windows)

- VP9/Opus/WebM e AV1/HEVC dependem de extensões de codec do sistema; o
  fallback `bestaudio`/`best` do yt-dlp pode cair neles quando não há
  MP4/M4A. Se isso aparecer na prática, restringir o seletor no Windows ou
  adotar libmpv atrás da mesma interface.
- Servidor que ignora `Range` em progressivo com headers é recusado (bytes
  do offset errado corromperiam a reprodução); CDNs do yt-dlp honram Range.
- `playableDurationMillis` reporta a duração natural (sem buffer detalhado).
- Build MSBuild/VS2026 não roda no ambiente Linux de desenvolvimento:
  janela, superfície, SMTC e streams reais só se provam no Windows.

## Validação no Windows (prova técnica)

```powershell
cd LomaTunes-app-for-Windows
npm install
.\scripts\prepare-python-runtime.ps1
npx react-native codegen-windows
npx react-native autolink-windows
npx react-native run-windows --arch x64
```

Checklist com streams reais do yt-dlp (não URLs de exemplo):
1. Áudio progressivo com headers toca, pausa, retoma, seek, volume, mute.
2. Videoclipe HLS e progressivo MP4 renderizam na superfície, resize
   mantém proporção (contain/cover/stretch).
3. Troca áudio→videoclipe→áudio preserva posição e fila.
4. URL expirada (403) gera `STREAM_URL_EXPIRED` e a renovação do
   `mediaService` recupera.
5. SMTC: play/pause/next/previous pelo sistema, título/artista/capa.
6. Erro de rede no meio, fim da faixa (`didJustFinish`), próxima da fila.
7. Fechar o app sem travar (Python + player liberados).
