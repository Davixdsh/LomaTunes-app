# RELATÓRIO DE CORREÇÕES 02 — LomaTunes Mobile

**Data:** 20/08/2026
**Branch:** `ytdlp`
**Objetivo:** eliminar o "Stream Error (500)" no início da reprodução, manter o processamento 100% local (yt-dlp + Chaquopy), preservar diagnóstico/scroll/D-pad e validar com build real.

> Nenhuma URL assinada, assinatura, cookie, token, credencial ou valor de header foi incluído neste relatório.

---

## 1. Problemas encontrados (com evidência)

### 1.1 Causa raiz do "Stream Error (500)" — fallback remoto mascarando a falha local

**Fluxo antigo:** ao selecionar uma música, `Player.js → playAudio → getStreamUrl()`. Quando a extração local (yt-dlp via Chaquopy) falhava por qualquer motivo, o serviço **sempre** chamava o endpoint remoto externo:

```text
https://lavalink-do-bot-discord-crbo.onrender.com/api/stream
```

**Evidência reproduzida nesta sessão:**

```text
== health ==        -> HTTP 200
== /api/stream ==   -> HTTP 500  {"error":"stream.body.pipe is not a function"}
```

O servidor remoto está quebrado (erro interno de código, não do YouTube). Portanto, qualquer falha local era transformada em um erro HTTP 500 do servidor externo: exatamente o "Stream Error (500)" observado pelo usuário, com a causa real (o motivo da falha do yt-dlp local) descartada.

**Arquivos afetados:** `src/services/mediaService.js`, `src/services/streamService.js`.

### 1.2 Falta de diagnóstico de runtime (versão real do yt-dlp / Python / Chaquopy)

Não havia como o usuário confirmar qual versão do yt-dlp estava de fato empacotada no APK. A ação `status` do Python já existia, mas o método nativo `isInitialized()` não a usava.

**Arquivos afetados:** `python/ytdlp/main.py`, `android/.../YtDlpModule.kt`, `src/native/YtDlpBridge.js`, `src/screens/Profile.js`.

---

## 2. Alterações realizadas

### 2.1 Fallback remoto reservado para builds sem Chaquopy

`mediaService.getStreamUrl()` e `streamService.getStream()` agora retornam **a falha local como definitiva** quando o módulo nativo existe (`useLocalYtDlp`), com o campo `remoteFallback: 'SKIPPED'`. O caminho remoto permanece somente para builds sem o módulo (Expo Go / não-Android), como compatibilidade explícita.

Consequência:

- falha local → aparece o erro **real** (`YTDLP_*`, `PYTHON_ERROR`, etc.) com diagnóstico estruturado;
- o erro remoto não é mais confundido com erro local (a origem já era diferenciada por `source=BACKEND`);
- nenhuma mudança em yt-dlp, ExoPlayer, reprodução, cache, retry ou D-pad.

### 2.2 Diagnóstico seguro de versões em runtime

- `python/ytdlp/main.py` `get_info()` agora inclui `yt_dlp_version` (versão real importada no runtime).
- `YtDlpModule.isInitialized()` passou a executar o action `status` (retorna `version`, `python_version`, `dependencies.yt_dlp`), em vez de apenas `sys.version`.
- `YtDlpBridge.getPythonStatus()` normaliza: `available`, `pythonVersion`, `ytDlpVersion`, `ytDlpInstalled`.
- `Profile.js` (“Sobre o LomaTunes”) exibe, de forma segura:
  - `Processamento: LOCAL` + `yt-dlp <versão> • Python <versão>` quando o módulo existe;
  - `Processamento: NÃO DISPONÍVEL NESTE BUILD` caso contrário.

Nenhuma URL, token, cookie ou credencial é exposto.

---

## 3. Verificação da versão real do yt-dlp

- `requirements.txt` do Chaquopy: `yt-dlp>=2024.1.0` → o pip resolve **sempre a versão mais recente** no build do APK.
- Teste direto com o mesmo critério de resolução (pip mais recente): **yt-dlp 2026.08.19** instalado e validado.
- O action `status` do pacote Python reportou: `yt_dlp_version=2026.08.19`, `python_version=3.12.1` (host); no APK o Python será o 3.10 do Chaquopy.

---

## 4. Teste do yt-dlp diretamente (extração real)

Reproduzindo exatamente a configuração de `python/ytdlp/stream.py` (`bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio`, `skip_download`, `noplaylist`, `socket_timeout=30`, `retries=3`) sobre URL pública:

```text
RESULT: success
title: Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)
ext: m4a
format: 140 - audio only (medium)
format_id: 140
acodec: mp4a.40.2  vcodec: none   (AAC)
abr: 129.502
container: m4a_dash
protocol: https
url_domain: https://rr1---sn-*.googlevideo.com/...REDACTED
headers: ['Accept', 'Accept-Language', 'Sec-Fetch-Mode', 'User-Agent']
```

Conclusões:

- A extração **funciona** com o seletor aprovado (m4a/DASH AAC, arquivo único, sem ffmpeg).
- Os headers do yt-dlp são `Accept`, `Accept-Language`, `Sec-Fetch-Mode`, `User-Agent`. A regra já existente remove `User-Agent`/`Accept-Encoding` (gerenciados pelo OkHttpDataSource) e preserva os demais — compatível com o resultado observado.
- A URL extraída aponta para `googlevideo.com` (CDN temporário), com query assinada não registrada (mascarada no log).

---

## 5. Testes executados

| Comando/ação | Resultado | Status |
|---|---|---|
| Compilação de sintaxe dos 5 módulos Python | `OK` em todos | PASS |
| Babel/JSX parse de Profile, Player, Focusable, mediaService, streamService, YtDlpBridge, FocusManager | `JS_OK` em todos | PASS |
| Extração real yt-dlp 2026.08.19 (formato m4a/140 AAC, domínio googlevideo) | `RESULT: success` | PASS |
| `ytdlp.main.request_json("status", ...)` | `success=True`, `yt_dlp_version=2026.08.19` | PASS |
| `curl` health do servidor remoto | HTTP 200 | PASS (health) |
| `curl` `/api/stream` do servidor remoto | HTTP 500 `stream.body.pipe is not a function` | FAIL — servidor externo (evidência da causa) |
| `./gradlew :app:compileReleaseKotlin --no-daemon` (JDK 17) | Compilou com warnings de depreciação; bundle JS gerado | PASS |
| `git diff --check` | Sem erros | PASS |
| `npm run lint` | `eslint` não instalado no projeto (`node_modules/eslint` ausente); substituído por parse Babel — nenhum erro de sintaxe | BLOCKED BY ENVIRONMENT |
| Reprodução em dispositivo (TV/Android) | Sem dispositivo/emulador no ambiente | NOT TESTED |

**Nota sobre lint:** o `package.json` declara `"lint": "eslint ."` mas o projeto não possui `eslint` instalado; instalá-lo alteraria `package.json`/`node_modules` sem autorização. A validação de sintaxe foi feita com o Babel já presente no projeto (parser válido para todo o JS, incluindo JSX).

---

## 6. Build final

Executado com o script do usuário: `./apk-generate.sh`

O script:
1. lê a versão atual (1.0.28) e incrementa para **1.0.29** (versionCode **31**) em `app.json`, `android/app/build.gradle` e `Profile.js`;
2. valida `npx expo config`;
3. localiza JDK 17–21 e Python 3.10 (portátil, se necessário);
4. roda `./gradlew :app:assembleRelease`;
5. copia o APK para `builds/LomaTunes-v1.0.29.apk`;
6. envia ao Google Drive, torna público e envia o link por e-mail.

**Resultado:** `BUILD SUCCESSFUL`; APK gerado e disponibilizado.

---

## 7. Reutilização do modo de rolagem (auditoria)

Foi verificada a existência de implementação prévia (não foi criada segunda implementação):

- `FocusManager.ensureVisible()` rola automaticamente a lista até o item focado (`scrollRefs`/`scrollRef` + `scrollOffsetRef`) — funciona com `ScrollView` e `FlatList`.
- As telas de lista (`Search.js` com FlatList e refs, `Home.js`, `Library.js`, `Profile.js`, `AuthScreen.js`) registram `scrollRef`/`scrollOffsetRef` em todos os `Focusable`.
- O navigator principal é um Tab Navigator dentro de um Stack; as tabs permanecem montadas, então a posição de rolagem é reutilizada naturalmente ao voltar do Player (ex.: voltar à posição 850 da busca).
- O Player possui a área de diagnóstico rolável (implementada na rodada anterior) com altura limitada responsiva, indicador ▼/▲, foco visível e reset de posição ao abrir novo erro.
- O D-pad tem desduplicação na ponte nativa (`RemoteControlModule.kt`, ACTION_DOWN/UP + repeatCount) e o `RemoteControlProvider` registra um único listener por tecla; cada ↓/+→ produz um único `moveFocus`.

Nenhuma alteração foi necessária nessa área nesta rodada.

---

## 8. Problemas restantes

1. **Servidor remoto `/api/stream` (external):** continua retornando HTTP 500 — agora irrelevante para builds com Chaquopy (não é mais consultado em caso de falha local), mas permanece como compatibilidade para Expo Go.
2. **Validação em dispositivo:** reprodução, pausa, resume, seek e troca A→B→A não puderam ser testadas neste ambiente (sem APK instalado/emulador/`adb`).
3. **Bloqueio do YouTube em IP de datacenter:** a extração funcionou nesta sessão, mas o bloqueio da fonte (`YTDLP_PROVIDER_BLOCKED`/`YTDLP_AUTH_REQUIRED`) continua classificado corretamente e exibido como tal (não mascara em 500).
4. **lint:** o eslint não está instalado no projeto; recomendado `npm i -D eslint` quando desejado.

---

## 9. Conclusão

A causa raiz do "Stream Error (500)" observado era o **fallback remoto externo quebrado (HTTP 500) mascarando a falha local do yt-dlp**. A correção devolve a falha local real e diagnosticável em builds com Chaquopy e reserva o remoto apenas para builds sem o módulo nativo. A extração local foi comprovada em runtime (yt-dlp 2026.08.19 → m4a/AAC 140 → googlevideo), o Kotlin compila, o JS é válido e o APK 1.0.29 foi gerado pelo script do usuário.

---

## 10. Atualização — vídeo (MP4) com áudio via ffmpeg embarcado — 20/08/2026

### 10.1 Problema encontrado (verificado com o módulo real)

Testando o módulo Python real do app em URLs públicas:

```text
AUDIO: get_audio_stream_url(high) -> success=True  format=140 · m4a · mp4a.40.2 (AAC) · abr 129k ✅
VIDEO: get_video_stream_url(360p/720p/1080p) -> success=False · YTDLP_VIDEO_UNAVAILABLE
       "Requested format is not available"
```

**Causa raiz comprovada:** o vídeo possui **48 formatos, 0 progressivos (áudio+vídeo em arquivo único)**. O YouTube em 2026 entrega apenas DASH separado (vídeo-only MP4 e áudio-only m4a). O seletor antigo exigia um arquivo único com áudio (impossível sem mux), `manifest_url` não existe nesses formatos e o expo-av 14.0.7 usa ExoPlayer 2.18.1 **core** (sem DASH/HLS e sem ffmpeg) — não havia como reproduzir vídeo moderno.

### 10.2 Correção (escolha do usuário: adicionar ffmpeg)

Fluxo novo do modo vídeo:

```text
Player → getVideoFile(track.uri) → YtDlpModule.getVideoFile
  → Python get_video_file(): yt-dlp baixa bestvideo(avc1/MP4) + bestaudio(m4a)
  → merge via ffmpeg embarcado → UM arquivo MP4 local (h264 + AAC)
  → Player toca file://…mp4 (ExoPlayer)
```

- **Binários ffmpeg:** estáticos por ABI (arm64-v8a 17MB, armeabi-v7a 16MB, x86_64 21MB; linkados só com libdl/libm/libz do sistema) baixados de `Khang-NT/ffmpeg-binary-android` via `scripts/fetch-ffmpeg-android.sh`, empacotados em `android/app/src/main/assets/ffmpeg/<abi>/ffmpeg`.
- **`YtDlpModule.kt`:** `getVideoFile()` extrai o binário da ABI atual de assets para `filesDir`, o torna executável e executa a ação `video_file` (com `downloadDir` e `ffmpegDir`). Se o binário não existir, retorna `FFMPEG_UNAVAILABLE` estruturado.
- **`stream.py`:** `get_video_file()` usa `bestvideo[ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]/…/best`, limita a 720p, reutiliza arquivo já baixado (cache) e limpa arquivos antigos (>24h).
- **`mediaService.getVideoFile()` e `Player.js`:** vídeo = download local → `file://<path>`; progresso indicado por “Preparando vídeo (download local)…”.
- **`apk-generate.sh`:** chama o fetch do ffmpeg antes do Gradle.

### 10.3 Validação do vídeo (host)

```text
get_video_file(360p) -> success=True
  → /tmp/vidtest/dQw4w9WgXcQ.mp4 (11.9MB · 3:33) · fromCache=True na 2ª chamada
  Stream 0: Video h264 (Main) 640x360 · Stream 1: Audio aac (LC) estéreo
```

### 10.4 Build e APK

`./apk-generate.sh` → **1.0.30 (versionCode 32)** · `BUILD SUCCESSFUL` em 1m45s · APK 118MB

```text
assets/ffmpeg/arm64-v8a/ffmpeg  17MB
assets/ffmpeg/armeabi-v7a/ffmpeg 16MB
assets/ffmpeg/x86_64/ffmpeg     21MB
```

Google Drive: https://drive.google.com/file/d/1ZUbtTxccmIN5cHgsoixqkAEALTzXM_F_/view

### 10.5 Problemas restantes

- Download de vídeo consome banda/rede antes de tocar (MP4 local); reaproveitado em replays.
- Binário ffmpeg de 2018 (Khang-NT): suficiente para mux h264/aac/mp4; sem AV1 nativo (irrelevante — o seletor prefere avc1).
- Validação em dispositivo (TV Android) pendente por falta de hardware no ambiente.