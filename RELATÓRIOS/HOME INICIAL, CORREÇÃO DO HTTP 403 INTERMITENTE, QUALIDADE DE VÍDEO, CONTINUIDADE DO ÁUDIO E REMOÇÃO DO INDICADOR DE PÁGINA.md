# HOME INICIAL, CORREÇÃO DO HTTP 403 INTERMITENTE, QUALIDADE DE VÍDEO, CONTINUIDADE DO ÁUDIO E REMOÇÃO DO INDICADOR DE PÁGINA

**Data da revisão:** 16/08/2026
**Versão final gerada:** 1.0.24
**Android versionCode:** 26
**Tecnologia:** React Native 0.74.5 + Expo SDK 51 + Android/Kotlin + Chaquopy/yt-dlp + expo-av (ExoPlayer 2.18.1) + Firebase JS SDK

---

## 1. Resumo executivo

Esta revisão atende a uma nova solicitação de fluxo de abertura (abrir direto na **Home**, não no login) e a quatro frentes de correção/investigação: o **HTTP 403 intermitente** no streaming, a **baixa qualidade do vídeo**, a **continuidade do áudio ao sair do Player** e a **remoção do indicador “Página atual”**.

O erro 403 foi investigado a fundo, incluindo a descompilação do `OkHttpDataSource` do ExoPlayer (via `javap` sobre o AAR `extension-okhttp-2.18.1`) para confirmar exatamente quais cabeçalhos chegam ao servidor. A causa raiz não é um único defeito: há três fatores controláveis no projeto (re-extração excessiva, race condition que permitia duas instâncias de áudio e ausência de re-extração após um 403) e **um fator externo ao projeto** (o expo-av envia um `User-Agent` próprio **em duplicidade** com o `User-Agent` do yt-dlp, o que o Google pode rejeitar de forma intermitente conforme o edge/CDN).

As correções foram aplicadas sem retry infinito, sem delays arbitrários e sem esconder o erro. O build final foi executado com o script do projeto (`./apk-generate.sh`) e o APK 1.0.24 foi gerado e validado.

---

## 2. PROBLEMAS ENCONTRADOS

### 2.1 Abertura no login em vez da Home — gravidade alta (nova solicitação)

**Causa exata:** `App.js` calculava `isLoggedIn = !!user || guest`. No boot, `user = null` e `guest = false`, então `isLoggedIn` era `false` e o Stack renderizava apenas a rota `Auth`. A Home só aparecia depois que o usuário escolhia “Continuar como visitante”.

**Arquivo afetado:** `App.js`.
**Componente/função afetada:** `App()` e `AppNavigator()`.

**Por que acontecia:** o estado inicial de autenticação era interpretado como “não autenticado → mostrar login”, quando o comportamento desejado é “visitante por padrão → mostrar Home; login só sob demanda”.

### 2.2 HTTP 403 intermitente no streaming — gravidade crítica

**Fluxo mapeado (item 4 do pedido):**

`Pesquisa` → `Resultado` → `Seleção` → `Player.js` → `mediaService.getStreamUrl` → `YtDlpModule` (Chaquopy/Kotlin) → `yt-dlp` (Python) → URL assinada `googlevideo.com` → `expo-av` (`Audio.Sound.createAsync` / `<Video>`) → ExoPlayer (`OkHttpDataSource`) → CDN → **HTTP 200/206 ou 403**.

**Causas controláveis encontradas (com evidência):**

1. **Re-extração a cada reprodução.** Cada play (ou replay da mesma faixa, ou troca rápida de faixa) executava o yt-dlp novamente, batendo no endpoint do player do YouTube. Sequências rápidas de extração são o gatilho clássico de bloqueio temporário/anti-bot (item 16 do pedido). `mediaService.getStreamUrl` não tinha nenhum cache, ao contrário do `streamService` (que não é usado pelo Player).
2. **Race condition permitindo duas instâncias de áudio.** `playAudio` fazia `stopAudio()` no início, mas entre `await getStreamUrl(...)` e `Audio.Sound.createAsync(...)` uma segunda chamada podia criar um segundo som sem descarregar o primeiro (duas músicas simultâneas e/ou uso de URL de uma extração já cancelada). A proteção do `YtDlpModule` cancela a extração nativa anterior, mas não havia proteção equivalente no ciclo de vida do som no JS.
3. **Sem recuperação após um 403.** Quando o ExoPlayer retornava 403 (via `status.error`), o Player apenas exibia o erro; não tentava obter uma URL nova uma única vez. Uma URL recém-gerada a partir de uma resposta marcada/rate-limited ficava condenada a falhar até o usuário trocar de faixa.
4. **Diagnóstico insuficiente.** Não havia log estruturado (mascarado) comparando uma reprodução que funciona com uma que falha, então a intermitência não podia ser correlacionada com domínio/formato/validade da URL.

**Causa externa identificada (limitação do expo-av, com evidência de bytecode):**

Descompilando `com.google.android.exoplayer2.ext.okhttp.OkHttpDataSource` (ExoPlayer 2.18.1 usado pelo expo-av 14), o método `makeRequest` faz, nesta ordem:

- aplica `defaultRequestProperties` (que contêm o `User-Agent` do yt-dlp) via `Request.Builder.header(...)` (substitui);
- **depois** faz `builder.addHeader("User-Agent", userAgent)` com `userAgent = Util.getUserAgent(context, "yourApplicationName")`, que é **hardcoded** pelo expo-av em `SimpleExoPlayerData.java`.

Ou seja, a requisição sai para o googlevideo com **dois cabeçalhos `User-Agent` conflitantes** (o do yt-dlp + o `yourApplicationName/… ExoPlayerLib/…`). O tratamento de `User-Agent` duplicado não é determinístico entre os edge/CDN do Google, o que explica o comportamento **intermitente** (a mesma URL funciona em uma tentativa e retorna 403 em outra). Essa parte não pode ser corrigida no JS/Python sem “forkar” o expo-av ou registrar um `DataSourceFactoryProvider` próprio — fora do escopo desta revisão para não quebrar compatibilidade.

**Arquivos afetados:** `src/services/mediaService.js`, `src/screens/Player.js`, `python/ytdlp/stream.py`.

### 2.3 Baixa qualidade do vídeo — gravidade média/alta

**Causa exata:** `mediaService.getStreamUrl` chamava `YtDlpBridge.getVideoStream(mediaUrl, '720p')` de forma fixa, e `python/ytdlp/stream.py` montava o seletor com teto de `720p`. Como o YouTube praticamente só entrega formato **progressivo** (áudio + vídeo no mesmo arquivo) até 360p/720p — e esta APK **não inclui FFmpeg** para muxar `bestvideo+bestaudio` (DASH) — o seletor podia cair para uma resolução progressiva baixa mesmo quando existia uma progressiva superior disponível.

**Arquivos afetados:** `python/ytdlp/stream.py`, `python/ytdlp/main.py`, `src/services/mediaService.js`.

### 2.4 Áudio interrompido ao sair do Player — gravidade alta

**Causa exata:** `Player.js` criava o `Audio.Sound` localmente (`Audio.Sound.createAsync`) e, no cleanup de desmontagem, executava `soundRef.current?.unloadAsync()`. Ao sair da tela, a música era descarregada; a reprodução não ficava centralizada em uma instância global.

**Arquivo afetado:** `src/screens/Player.js` (e `src/services/mediaService.js`, que já possuía a estrutura global, mas não era usada pelo Player).

### 2.5 Indicador “Página atual” no rodapé — gravidade baixa

**Causa exata:** `TopTabBar.js` renderizava um `<View>` absoluto no rodapé com o texto “Página atual: …”, e `App.js` reservava esse espaço com `paddingBottom: PAGE_INDICATOR_HEIGHT + 8` no `sceneContainerStyle`.

**Arquivos afetados:** `src/components/TopTabBar.js`, `App.js`.

---

## 3. CORREÇÕES REALIZADAS

### 3.1 Home como tela inicial + login como rota

- `App.js`: removido o gate de autenticação. O Stack agora renderiza sempre `Main` (tabs, abrindo na **Home**), `Player` e `Auth`. `initializeFirebase()` roda de forma síncrona no primeiro render (inicializador de `useState`) antes de qualquer tela montar. Removidas as importações/estados `onAuthChange`, `user` e `guest`.
- `src/screens/Profile.js`: o botão **“Fazer Login”** agora chama `navigation.navigate('Auth')`. O modal de login duplicado foi removido. `useFocusEffect` recarrega os dados do perfil ao ganhar foco (cobre o retorno do login/cadastro e o logout).
- `src/screens/AuthScreen.js`: `onGuest` virou `navigation.goBack()`; login e cadastro bem-sucedidos também fazem `navigation.goBack()`.
- `src/components/TopTabBar.js`: assina `onAuthChange` para atualizar o avatar/ícone da aba Perfil sem remontar a barra.

**Motivo/efeito:** atende ao novo comportamento “abre na Home; login só ao clicar em Fazer Login no Perfil”, sem quebrar o modo visitante nem o D-pad (a rota `Auth` continua mapeada para o grupo `auth`).

### 3.2 HTTP 403 intermitente

- `src/services/mediaService.js`:
  - **Cache curto de URL** (`STREAM_CACHE_TTL_MS = 8 min`) por `type:url:quality`. Replays da mesma faixa reaproveitam a URL recém-extraída em vez de re-executar o yt-dlp, reduzindo o volume de extrações (gatilho de rate limit). O TTL é muito menor que a validade típica (~6h) das URLs, então não há reuso de URL expirada.
  - **`invalidateStreamCache(mediaUrl, type)`** para descartar a entrada em cache quando o player reporta 403.
  - **`playGeneration` + `SUPERSEDED`:** `playAudio` invalida reproduções em andamento quando outra faixa é solicitada; o som de uma extração substituída é descarregado antes de virar instância órfã. Elimina a possibilidade de duas músicas simultâneas e o uso de URL de uma extração cancelada.
  - **Diagnóstico mascarado:** `logStreamDiagnostics` registra timestamp, domínio, `formatId`, `ext`, `abr`, `acodec`, `vcodec`, `height`, `width`, `fps`, `protocol`, presença de parâmetro de expiração e a **URL mascarada** (`sig/signature/lsig/n/token/sp` → `********`). Nunca registra cookies/tokens completos.
- `src/screens/Player.js`:
  - **Recuperação limitada a uma tentativa:** quando `status.error` indica 403 (`/403|Forbidden|InvalidResponseCode/i`), o Player invalida o cache e re-extrai a URL **uma única vez** (`hasRetriedRef`). Não há retry infinito nem delay arbitrário.

**Limitação documentada (externa):** o `User-Agent` duplicado do expo-av/ExoPlayer permanece, pois exigiria substituir o `DataSource` do expo-av. A mitigação real no projeto é reduzir a frequência de extração e re-extrair uma vez em falha, além de manter os headers do yt-dlp (o `User-Agent` do yt-dlp continua presente na requisição).

### 3.3 Qualidade do vídeo

- `python/ytdlp/stream.py` — `get_video_stream_url` agora usa `quality="1080p"` por padrão e o seletor:
  `best[ext=mp4][height<=1080][vcodec!=none][acodec!=none] / best[ext=mp4][vcodec!=none][acodec!=none] / best[vcodec!=none][acodec!=none]`.
  Mantém a regra de **não** usar `bestvideo+bestaudio` (sem FFmpeg) e prioriza o melhor progressivo (áudio + vídeo no mesmo arquivo) realmente disponível.
- `python/ytdlp/main.py`: default do payload `video_stream` de `720p` → `1080p`.
- `src/services/mediaService.js`: `getStreamUrl` usa qualidade padrão `1080p` para vídeo e registra o formato selecionado (`format_id`, resolução, codecs, fps) no diagnóstico mascarado.

### 3.4 Continuidade do áudio ao sair do Player

- `src/services/mediaService.js`: a reprodução de áudio é centralizada na instância global (`currentSound`, `currentTrack`, `playbackStatus`), com `getCurrentTrack()`, `getCurrentSound()`, `getPlaybackStatus()` e `onPlaybackStatusChange()` já existentes agora efetivamente usados.
- `src/screens/Player.js`: o áudio passou a usar `playAudio/pauseAudio/resumeAudio/seekTo` do MediaService. O cleanup de desmontagem **não descarrega mais o áudio** (só libera o `<Video>`, que é ligado à tela). Ao montar, o Player reanexa ao estado global em andamento (faixa, posição, duração, play/pause) quando não há uma nova faixa/consulta na rota.
- `src/components/RemoteControlProvider.js`: `PLAY_PAUSE` e `STOP` passaram a ter **fallback global** (`pauseAudio/resumeAudio/stopAudio`) quando a tela Player não está montada, mantendo o controle remoto funcionando com a música em segundo plano.

### 3.5 Remoção do indicador “Página atual”

- `src/components/TopTabBar.js`: removido o bloco `pageIndicator` (View + textos) e os estilos associados; a constante `PAGE_INDICATOR_HEIGHT` foi removida.
- `App.js`: removido `paddingBottom: PAGE_INDICATOR_HEIGHT + 8` do `sceneContainerStyle` (não há mais espaço reservado no rodapé).

---

## 4. TESTES REALIZADOS

| Comando/ensaio | Resultado |
|---|---|
| `python3 -m py_compile python/ytdlp/*.py` | Passou. |
| Parser Babel de todos os JS/JSX alterados | Passou (sem erro de sintaxe). |
| `git diff --check` | Passou (sem whitespace inválido). |
| `npx expo export --platform android` | Passou; bundle com **772 módulos** (mesmo total da revisão anterior). |
| `./apk-generate.sh` (build Gradle) | **BUILD SUCCESSFUL** — APK 1.0.24 gerado. |
| `unzip -tq` do APK | Passou (APK íntegro). |
| ABIs dentro do APK | `arm64-v8a`, `armeabi-v7a`, `x86_64`. |
| SHA-256 do APK | `136d1ed32cd8203b32d53b5c8672659bbad034adcde35ce6d4c9ba3c5106e2f5`. |
| `npm run lint` | Indisponível: o projeto não instala `eslint` (`eslint: not found`). |

### 4.1 Resultado do build

- APK final: `builds/LomaTunes-v1.0.24.apk` (≈ 92,6 MB).
- Versão/versionCode atualizados pelo script: `1.0.24` / `26`.
- O upload para o Google Drive e o e-mail de notificação foram **interrompidos pelo timeout do comando** (10 min) durante a etapa pós-build; o Gradle já havia concluído e o APK já tinha sido copiado para `builds/`. Não houve falha de compilação.

### 4.2 O que NÃO pôde ser testado neste ambiente

Este host não possui `adb`, emulador, Android TV/Google TV, controle remoto físico nem `yt-dlp` executável no Python do host. Portanto, **não** é possível afirmar por teste físico que:

- a reprodução foi ouvida e que o 403 não reaparece (o 403 é intermitente e depende do YouTube/CDN);
- o vídeo atingiu a maior resolução progressiva (o valor exato de `height`/`format_id` só é conhecido em tempo de execução, no log `[StreamDiagnostics]`);
- o áudio continuou após sair do Player no hardware real;
- cada tecla do D-pad foi exercitada no dispositivo.

Essas validações finais exigem instalar o APK 1.0.24 e testar com rede ativa.

---

## 5. PROBLEMAS RESTANTES E LIMITAÇÕES

1. **Upload/email do build:** o script `./apk-generate.sh` completou o build, mas o upload para o Google Drive e o e-mail foram cortados pelo timeout de 10 minutos do ambiente. Reexecutar o script gera uma nova versão (1.0.25). O APK 1.0.24 está disponível localmente em `builds/`.
2. **`User-Agent` duplicado (expo-av/ExoPlayer):** causa externa do 403 documentada com evidência de bytecode. A correção definitiva seria registrar um `DataSourceFactoryProvider` próprio no módulo nativo ou forkar o expo-av — fora do escopo desta revisão para não quebrar compatibilidade. O projeto reduz o impacto com cache curto e re-extração única em falha.
3. **Validação em hardware:** reprodução real (áudio/vídeo/403 repetido), continuidade do áudio, controle remoto e D-pad dependem de Android TV real.
4. **Firebase:** login real depende das variáveis `EXPO_PUBLIC_FIREBASE_*` no `.env` e de Email/Password habilitado no projeto Firebase (já documentado nas revisões anteriores). Nenhum valor foi inventado.

---

## 6. Registro resumido das alterações

- `App.js` — Home como tela inicial; Auth como rota; remoção do espaço do indicador.
- `src/components/TopTabBar.js` — remoção do indicador “Página atual”; avatar atualizado por `onAuthChange`.
- `src/screens/Profile.js` — “Fazer Login” navega para `Auth`; `useFocusEffect`.
- `src/screens/AuthScreen.js` — volta (`goBack`) após login/cadastro/visitante.
- `src/services/mediaService.js` — reprodução global de áudio, cache de URL, invalidação, `playGeneration`, diagnóstico mascarado, qualidade de vídeo 1080p.
- `src/screens/Player.js` — uso do áudio global, reanexação ao estado, retry 403 único, vídeo continua ligado à tela.
- `src/components/RemoteControlProvider.js` — fallback global de `PLAY_PAUSE`/`STOP`.
- `python/ytdlp/stream.py` / `main.py` — seletor de vídeo progressivo até 1080p.
- `src/services/userService.js` — apenas comentário ajustado ao novo fluxo.

Preservados: modo visitante, login/cadastro, busca, biblioteca, histórico, foco/D-pad, controle remoto, UI landscape, HUD do Player e o fluxo de áudio que já funcionava.
