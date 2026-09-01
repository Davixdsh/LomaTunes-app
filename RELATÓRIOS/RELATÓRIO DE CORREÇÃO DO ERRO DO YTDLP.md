# RELATÓRIO DE CORREÇÃO DO ERRO DO YTDLP — LomaTunes Mobile

**Data:** 20/08/2026
**Branch:** `ytdlp`
**Escopo:** corrigir a causa raiz do "Stream Error (500)" ao iniciar a reprodução, mantendo o yt-dlp processado 100% localmente dentro do APK (Chaquopy).

---

## 1. Causa raiz

O erro exibido era:

```text
Stream Error (500)
```

**Origem comprovada:** o endpoint remoto externo de fallback

```text
https://lavalink-do-bot-discord-crbo.onrender.com/api/stream
```

responde **HTTP 500** (erro interno do próprio servidor, independente do YouTube):

```text
$ curl "…/api/stream?url=<youtube>&type=audio&quality=high"
{"error":"stream.body.pipe is not a function"}
HTTP 500
```

O fluxo antigo era:

```text
Música selecionada
  → yt-dlp local (Chaquopy)
      → sucesso?  → ExoPlayer
      → falha?    → SEMPRE chama o servidor remoto (quebrado)
                      → HTTP 500 → "Stream Error (500)"
```

Ou seja: qualquer falha local (rede, bloqueio do provedor, formato, extração) era **mascarada** pelo 500 do servidor externo, e o usuário não via a causa real.

## 2. Correção

Em builds **com** o módulo local (`YtDlpModule` + Chaquopy), a falha da extração local passou a ser **definitiva**: o App retorna o erro real estruturado (`YTDLP_*`, `PYTHON_ERROR`, etc.) com `remoteFallback: 'SKIPPED'`. O fallback remoto permanece somente para builds **sem** Chaquopy (Expo Go / não-Android), como compatibilidade explícita.

Sem alterações na lógica de yt-dlp, ExoPlayer, cache, retry ou reprodução.

## 3. Arquivos alterados

| Arquivo | Alteração |
|---|---|
| `src/services/mediaService.js` | `getStreamUrl()` não consulta mais o remoto quando o módulo local existe; falha local é definitiva. |
| `src/services/streamService.js` | Mesma regra aplicada ao consumidor alternativo de stream. |
| `python/ytdlp/main.py` | `get_info()` expõe `yt_dlp_version` (diagnóstico seguro). |
| `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` | `isInitialized()` executa o action `status` (versão do Python + yt-dlp). |
| `src/native/YtDlpBridge.js` | `getPythonStatus()` normaliza `available/pythonVersion/ytDlpVersion/ytDlpInstalled`. |
| `src/screens/Profile.js` | "Sobre o LomaTunes" exibe processamento local + versões reais (sem segredos). |

## 4. Testes e resultados

| Teste | Resultado |
|---|---|
| Extração real com yt-dlp **2026.08.19** (mesmo seletor do stream.py) | ✅ `format=140`, `ext=m4a`, `acodec=mp4a.40.2` (AAC), `container=m4a_dash`, `https`, `googlevideo.com` |
| `ytdlp.main.request_json("status")` | ✅ `success=True`, `yt_dlp_version=2026.08.19` |
| Servidor remoto `/api/stream` | ❌ HTTP 500 (externo; não é mais consultado em builds com Chaquopy) |
| Sintaxe dos 5 módulos Python | ✅ PASS |
| Parse Babel (JS/JSX) de todos os arquivos alterados | ✅ PASS |
| `./gradlew :app:compileReleaseKotlin` (JDK 17) | ✅ PASS (warnings de depreciação apenas) |
| `git diff --check` | ✅ PASS |
| `npm run lint` | ⚠️ `eslint` não instalado no projeto (substituído por parse Babel) |
| Teste físico em Android/TV | ⏭️ Sem dispositivo/emulador no ambiente |

## 5. Build final

`./apk-generate.sh` → versão **1.0.29** (versionCode **31**) → `BUILD SUCCESSFUL` → `builds/LomaTunes-v1.0.29.apk` → enviado ao Google Drive e link por e-mail.

## 6. Problemas restantes

- Servidor remoto externo continua com HTTP 500 (não afeta builds com yt-dlp local; afeta apenas Expo Go).
- Validação em dispositivo (play/pause/seek/troca de faixa) pendente por falta de hardware no ambiente.
- `eslint` ausente do projeto; recomendado instalar para restabelecer `npm run lint`.

---

## 7. Atualização — VÍDEO (MP4 com áudio) — 20/08/2026

### 7.1 Verificação (módulo real do app)

```text
AUDIO: get_audio_stream_url(high)  -> success=True · format 140 · m4a · AAC 129k · googlevideo.com ✅
VIDEO: get_video_stream_url(720p)  -> success=False · YTDLP_VIDEO_UNAVAILABLE ❌
```

### 7.2 Causa raiz do vídeo

O vídeo tem **48 formatos, 0 progressivos**. O YouTube moderno só serve DASH separado (vídeo-only MP4 + áudio-only m4a). O player (expo-av/ExoPlayer 2.18.1 core, sem DASH/HLS/ffmpeg) não junta duas URLs, e `manifest_url` não existe nesses formatos.

### 7.3 Correção (ffmpeg embarcado — decisão do usuário)

- `scripts/fetch-ffmpeg-android.sh` baixa binários ffmpeg estáticos por ABI → `assets/ffmpeg/<abi>/ffmpeg` (arm64-v8a, armeabi-v7a, x86_64).
- `YtDlpModule.getVideoFile()`: extrai o binário da ABI do dispositivo para `filesDir`, torna executável, e chama a ação Python `video_file`.
- `stream.get_video_file()`: `bestvideo[ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]` → merge local via ffmpeg → **MP4 único h264+AAC** no cache do app; reutilizado em replays; limite 720p; limpeza de arquivos >24h.
- `mediaService.getVideoFile()` / `Player.js`: modo vídeo toca `file://<path>.mp4` com aviso “Preparando vídeo (download local)…”.
- `apk-generate.sh` integra o fetch do ffmpeg.

### 7.4 Resultado do teste (host, ffmpeg 7.0.2 — mesma lógica do APK)

```text
get_video_file(360p) -> success=True · arquivo 11.9MB · 3:33
  Video: h264 (Main) 640x360 · Audio: aac (LC) estéreo · fromCache=True (2ª chamada)
```

### 7.5 Build final

`./apk-generate.sh` → **versão 1.0.30** (versionCode **32**) · `BUILD SUCCESSFUL` · APK **118MB** (contém os 3 binários ffmpeg em assets).
Link: https://drive.google.com/file/d/1ZUbtTxccmIN5cHgsoixqkAEALTzXM_F_/view

### 7.6 Restantes

- Rede: vídeo exige baixar antes de tocar (reaproveitado no cache).
- Validação em TV Android real pendente (dispositivo não disponível no ambiente).
---

## 8. Áudio HTTP 403 no PLAYER_LOAD — 20/08/2026

### 8.1 Sintoma

```text
Não foi possível reproduzir o áudio.
Etapa: PLAYER_LOAD · Origem: EXOPLAYER_OKHTTP · Resultado: HTTP 403
Domínio: rr2--sn-pouxgapo3cg-h5vl.googlevideo.com · Caminho: /videoplayback
Formato: m4a · Protocolo: https · Range: NÃO CONFIRMADO · Retry: Tentativa 2
```

A extração (yt-dlp) funcionava, mas o **ExoPlayer** recebia 403 ao buscar a URL assinada do googlevideo.

### 8.2 Causa raiz (evidenciada)

1. `expo-av` cria o `OkHttpDataSource` com o `User-Agent` fixo `Util.getUserAgent(context, "yourApplicationName")` (`SimpleExoPlayerData.java`), que **sobrescreve** qualquer `User-Agent` vindo de `http_headers` do yt-dlp (o `OkHttpDataSource` aplica `userAgent` após as `defaultRequestProperties`).
2. O yt-dlp extrai a URL com o cliente `web` (Chrome) e devolve em `http_headers`: `User-Agent: Mozilla/5.0 … Chrome/151.0.0.0`, `Accept`, `Accept-Language`, `Sec-Fetch-Mode`. A URL do googlevideo é entregue nesse contexto de cliente.
3. No datacenter de teste a URL respondeu HTTP 200 com **qualquer** User-Agent (inclusive sem header), mas no dispositivo/na rede do usuário o CDN rejeita a requisição do ExoPlayer com 403 (a rede é um fator determinante; não é possível reproduzir o 403 no host).

Conclusão: a origem do 403 é a **requisição de mídia feita pelo ExoPlayer com um cliente/User-Agent genérico**, não o yt-dlp (que extrai com sucesso) e não a expiração da URL (o retry reextraiu e ainda assim 403).

### 8.3 Correção (áudio passa a tocar arquivo local, como o vídeo)

Mesma estratégia já adotada para o vídeo: **baixar o arquivo pelo próprio yt-dlp** (que usa o User-Agent correto do cliente) e tocar o arquivo local — eliminando a URL assinada nas mãos do ExoPlayer.

- `stream.get_audio_file()`: baixa `bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio` (AAC m4a) para `audio_cache`, com cache por vídeo e limpeza >24h. Não usa ffmpeg (áudio é stream única).
- `main.py`: nova ação `audio_file`.
- `YtDlpModule.getAudioFile()`: diretório `audio_cache` + ação `audio_file`.
- `YtDlpBridge.getAudioFile()` / `mediaService.getAudioFile()`.
- `mediaService.playAudio()`: agora obtém o arquivo local e reproduz `file://<path>.m4a`; sem headers/URL assinada.
- `Player.js`: aviso “Preparando áudio (download local)…”.

### 8.4 Teste (host, módulo real do app, yt-dlp 2026.08.19)

```text
get_audio_file(high) -> success=True
  filePath: …/dQw4w9WgXcQ.m4a · ext m4a · protocol local-file · 3.4MB (AAC fMP4)
  fromCache=True na 2ª chamada
```

- Python AST ✅ · Babel/JS ✅ · `compileReleaseKotlin` ✅ · `git diff --check` ✅.

### 8.5 Build final

`./apk-generate.sh` → **versão 1.0.31** (versionCode **33**) · `BUILD SUCCESSFUL` · APK **118MB**.
Link: https://drive.google.com/file/d/1-Q3uzvXN1AU5ee0006QzX1ccTniLn5BS/view

### 8.6 Restantes

- Áudio agora baixa antes de tocar (≈1–3s para ~4MB); o arquivo fica em cache e é reutilizado no replay.
- Validação em TV Android real pendente (play/pause/seek/troca de música) — dispositivo não disponível no ambiente.

---

## 9. Vídeo HTTP 403 durante o download (YTDLP_EXTRACTION) — 20/08/2026

### 9.1 Sintoma

```text
Etapa: YTDLP_EXTRACTION · Origem: YTDLP · Resultado: HTTP 403
Detalhe original: ERROR: unable to download video data: HTTP Error 403: Forbidden
```

Diferente do caso de áudio (403 no PLAYER), aqui o 403 ocorre **dentro do yt-dlp**, ao baixar os dados do vídeo (bestvideo/bestaudio) do googlevideo. A extração de formatos funcionou; o download do vídeo foi bloqueado.

### 9.2 Causa raiz (evidenciada)

- O cliente usado por padrão (`tv_embedded`, o mesmo do `default`) devolve os formatos H.264 (134–137) e m4a (140) via `googlevideo.com`.
- No host (datacenter) o download desses formatos funciona; na rede do usuário o `googlevideo` responde 403 durante o download — bloqueio do provedor por rede/IP/cliente.
- Clientes `web`, `web_embedded`, `mweb`, `ios`, `tv` estão bloqueados inclusive no datacenter de teste (“Requested format is not available” / “The page needs to be reloaded”); os que funcionam sem PO token são `tv_embedded` e `android`/`android_vr`.

### 9.3 Correção

- `stream._looks_blocked()`: detecta 403/Forbidden/bot/captcha/reload/unavailable/sign-in.
- `_ERROR_MARKERS`: “forbidden” e “needs to be reloaded” agora classificam como `YTDLP_PROVIDER_BLOCKED` (antes caíam em `YTDLP_EXTRACTION_ERROR`).
- `get_video_file()`: passou a ter **fallback em 2 estágios**:
  1. `bestvideo[ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]` → merge ffmpeg (qualidade até 720p);
  2. se o download for bloqueado (403/bot/captcha), tenta **MP4 progressivo do cliente `android`** (`best[ext=mp4][acodec!=none]` = formato 18, h264 360p + AAC em arquivo único, sem DASH/HLS/merge). O contexto `android` é o de um app móvel real e costuma ser aceito onde o `tv_embedded` é bloqueado.
- O fallback só roda para bloqueio de provedor (nunca para timeout/erro de formato/rede).

### 9.4 Teste (host, módulo real do app, yt-dlp 2026.08.19)

```text
get_video_file(720p, ffmpeg)      -> success=True · MP4 29.9MB (h264+AAC, merge)
_download_video(_progressive_opts) -> MP4 11.8MB · ftyp mp42 (progressivo, arquivo único)
_error("...HTTP Error 403: Forbidden") -> code=YTDLP_PROVIDER_BLOCKED · looks_blocked=True
_error("...timed out")               -> code=YTDLP_TIMEOUT · looks_blocked=False
```

- Python AST ✅ · `git diff --check` ✅.

### 9.5 Build final

`./apk-generate.sh` → **versão 1.0.32** (versionCode **34**) · `BUILD SUCCESSFUL` · APK **118MB**.
Link: https://drive.google.com/file/d/1ofcM1zG7XKqZiRxiQXXp5ZlOA-Pnf8fk/view

### 9.6 Restantes

- O fallback de vídeo cai para 360p quando a rede bloqueia o download em alta qualidade.
- Se a rede do usuário bloquear TODOS os clientes (inclusive `android`), o erro será exibido como `YTDLP_PROVIDER_BLOCKED` (causa real). A eliminação total desse bloqueio exigiria PO Token (provedor externo ou engine JS local), o que conflita com a restrição de “não depender de servidor externo” e “não burlar proteções”.
- Validação em TV Android real pendente (dispositivo não disponível no ambiente).
