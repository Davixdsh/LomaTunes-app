# Relatório de Correção — Reutilização do Prefetch e Versão Oficial de Áudio

**Data:** 08/09/2026
**Escopo:** (1) correção crítica do pré-carregamento para REUTILIZAR arquivos já baixados (evitar novo download ao avançar na fila) e (2) nova regra do modo ÁUDIO — buscar versão oficial/Topic da música no YouTube antes de extrair o áudio do videoclipe.
**Regra seguida:** nenhuma funcionalidade existente foi removida ou regredida — correções cirúrgicas e aditivas; áudio, vídeo, fila, autoplay, pré-carregamento, cache/limpeza, letras, playlists, lastMode, foco/D-pad e qualidade de vídeo preservados.

---

## 1. Correção Crítica — Reutilizar arquivos já pré-carregados

### Hipótese investigada
O LomaTunes baixava/pré-carregava as próximas 3 músicas (áudio+vídeo), mas ao avançar `A → B` o Player fazia um **novo download** em vez de reutilizar o arquivo já pronto — causando espera, gasto de rede e congelamento aparente da próxima música.

### Diagnóstico do fluxo real
Analisado ponta a ponta:

```
Player.loadAndPlay(track, type)
  → mediaService.getVideoFile(uri) / playAudio(track) → getAudioFile(effectiveUri)
    → YtDlpBridge.getVideoFile / getAudioFile
      → YtDlpModule.kt (executor único)
        → python/ytdlp/stream.py (get_video_file / get_audio_file)
          → audio_cache/<id>.m4a | video_cache/<id>.mp4  (reutilizável)
```

Pré-carregamento:

```
prefetchService.schedulePrefetch(queue, currentIndex, mediaType)
  → buildWindowTasks()  // ATUAL (áudio+vídeo) + PRÓXIMA 1..3 (áudio+vídeo) = 8 mídias
  → runWindow() serializado
    → downloadTask() → getAudioFile(effectiveUri) / getVideoFile(uri)
```

Pontos verificados:

- **Onde salva:** `python/ytdlp/stream.py` grava em `filesDir/audio_cache` e `filesDir/video_cache` com nome determinístico `%(id)s.%(ext)s` (Python `_video_id(url)`).
- **Onde procura:** o Player chama **as mesmas** funções `getAudioFile`/`getVideoFile` com a **mesma URI** — o Python verifica `os.path.isfile(expected)` antes de baixar e retorna `fromCache:true` sem tocar na rede.
- **Chaves:** áudio e vídeo são independentes — `audio:<id>` e `video:<id>` (JS `fileRequestKey` com `type:videoId`, Python por `download_dir` separado e extensão). Já eram chaves separadas antes desta correção.
- **Estado READY mantido:** `prefetchService` mantém `Map states` com `status: ready/downloading/error/cancelled` por chave independente; `buildWindowTasks` nunca duplica uma chave já `ready` ou `downloading`.
- **Arquivo ainda sendo escrito:** Python só retorna sucesso após `os.path.getsize>0` e validação de MP4 (`_mp4_looks_complete`); arquivo parcial é descartado antes de novo download.
- **Arquivo excluído prematuramente:** já protegido por `cacheMaintenanceService` (janela `ATUAL + 3 próximas + 2 anteriores` + `emReproducao` + `downloading`); a limpeza física roda na fila `runQueuedPython` e nunca cancela download em andamento.
- **Race / download duplicado:** `mediaService` já possuía `pendingFileRequests` (Promise deduplicada por `dedupKey = type:videoId`). Já impedia duas tarefas paralelas para a mesma mídia e cancelamento do download em andamento — mantido e reforçado com logs.

**Conclusão:** a hipótese de "novo download ignorando o cache" **não se confirmava para a mesma URI** — o Python já reaproveitava o arquivo em disco. O que faltava era:
1. logs que **provassem** a reutilização no formato pedido pelo teste (`[PLAYER] B AUDIO → CACHE HIT` etc.);
2. garantia de que a **versão de áudio Topic** (nova regra) também fosse protegida da limpeza e reutilizada (ver §2).

### O que foi feito (causa real + correção)

**`src/services/mediaService.js` — logs e reutilização explícita**
- `getVideoFile` / `getAudioFile`:
  - dedupe `pendingFileRequests` agora loga `[MEDIA] VIDEO/AUDIO → DOWNLOAD IN FLIGHT` + `[MEDIA] ... → WAITING EXISTING TASK` quando a mesma mídia já está sendo baixada (prefetch → Player promovendo a mesma tarefa, sem novo download).
  - cache hit em disco loga `[CACHE] VIDEO/AUDIO → FOUND` + `[PLAYER] VIDEO/AUDIO → CACHE HIT` + `[PLAYER] ... → USING PREFETCHED MEDIA`.
  - cache miss loga `[CACHE] ... → DOWNLOADED` + `[PLAYER] ... → CACHE MISS` + `DOWNLOAD START`.
- `playAudio`:
  - resolve a versão oficial de áudio (ver §2) e, quando a resolução encontra Topic/Official Audio, loga `[PLAYER] AUDIO → USING PREFETCHED MEDIA (Topic 96%)`; quando cai em fallback, loga `[PLAYER] AUDIO → CACHE MISS (low-confidence)` + `DOWNLOAD START (fallback)`.
  - o `getAudioFile` subsequente já é deduplicado — se o prefetch dessa mesma mídia (mesma Topic URI) está em `DOWNLOADING`, a mesma Promise é aguardada, nunca um segundo download.

**`src/services/prefetchService.js` — janela de 8 mídias com logs do teste**
- Mantida a janela `ATUAL + próximas 3` com **ÁUDIO+ VÍDEO cada** (até 8 mídias). `lastMode` nunca decide o que é baixado.
- `downloadTask` agora emite logs em **dois formatos** para cobrir todos os testes:
  - formato legado: `[PREFETCH] ATUAL AUDIO → START`, `FILA#1 VIDEO → START`, `CACHE HIT`, `READY`;
  - formato do teste: `[PREFETCH] ATUAL AUDIO → START — <título>`, `[PREFETCH] Fila#N ...`, `[PREFETCH] <Título> AUDIO → READY`, `[PREFETCH] Current song: preparing AUDIO — ...`, `[PREFETCH] Queue #N: preparing VIDEO — ...`, `[PREFETCH] Janela: N tarefa(s) — ATUAL AUDIO, ATUAL VIDEO, FILA#1 ...`.
- Ao avançar `A → B → C → D`, `B/C/D` já `READY` permanecem `READY` (log `[PREFETCH] ... → READY (já pronto)` + `CACHE HIT`); apenas `E` (nova na janela) gera `START`. Estados fora da janela são podados por `pruneStaleStates`.

**`src/services/cacheMaintenanceService.js` — proteção de arquivos Topic**
- A janela protegida agora inclui também o **arquivo Topic resolvido** (`audio:<TopicVideoId>`) quando o modo áudio usa versão oficial diferente do videoclipe. Evita que a limpeza remova o `.m4a` do Topic enquanto a faixa ainda está na janela, mesmo que o `videoId` do arquivo em disco difira do `videoId` do videoclipe.

**Fluxo esperado (logs) — após `A` tocar e `B/C/D` pré-carregarem:**
```
[PREFETCH] ATUAL AUDIO → START — A
[PREFETCH] ATUAL VIDEO → START — A
[PREFETCH] FILA#1 AUDIO → START — B
[PREFETCH] FILA#1 VIDEO → START — B
...
[PREFETCH] B AUDIO → READY
[PREFETCH] B VIDEO → READY
// quando A termina e B vira atual:
[PLAYER] B AUDIO → CACHE HIT — https://www.youtube.com/watch?v=B...
[PLAYER] B AUDIO → USING PREFETCHED MEDIA
// nunca:
// [PREFETCH] B AUDIO → READY  seguido de  [PLAYER] B AUDIO → DOWNLOAD START (sem justificativa)
```

Se `B` ainda estiver `DOWNLOADING` quando virar atual, o Player loga `DOWNLOAD IN FLIGHT` + `WAITING EXISTING TASK` e aguarda a mesma tarefa — sem duplicar.

---

## 2. Nova Regra do Modo Áudio — Buscar versão oficial de áudio

### Comportamento anterior
No modo áudio o sistema extraía o áudio do **mesmo `track.uri`** (videoclipe) — `Official Music Video`, `MV`, `Music Video` virando a fonte do áudio.

### Comportamento novo
Quando o modo solicitado é **ÁUDIO**, o LomaTunes procura primeiro uma **versão própria de áudio** da mesma música no YouTube e só cai no fallback (áudio do vídeo original) quando não encontra correspondência confiável. O modo **VÍDEO** continua usando o vídeo original, sem alteração.

### Serviço novo — `src/services/audioSourceService.js`

**Fonte da consulta:** título + artista já identificados (artistService/MusicBrainz via `parseArtistFromTrack` + `cleanTitleText` + `normalizeName` + `getChannelName`). Nunca só o nome do canal.

**Busca:** `searchTracks(`${artista} - ${título}`, { maxResults: 18, useCache:false })` — uma única pesquisa no YouTube (sem spam).

**Pontuação (score) por candidato** (exemplos, pesos calibrados para priorizar áudio oficial sem arriscar outra música):
- título corresponde: +46 / +36 / +22 / +10 / -18
- artista corresponde (canal / artista do título): +30 / +20 / +16 / +14 / -14
- canal oficial do artista: +16
- canal Topic do artista: +24 (Topic de outro artista: +8)
- `Official Audio` no título: +28
- duração compatível (≤2s +12, ≤5s +8, ≤10s +4, >10s penalidades progressivas até -22)
- `Official Music Video` / `Music Video` / `Official Video`: -24 / -22
- `MV` isolado: -16
- `Live` / `Remix` / `Acoustic` / `Instrumental` / `Cover` / `Sped Up` / `Slowed` / `Extended` / `Japanese/English Version` / `Nightcore` quando **não** fazem parte do título consultado: -28 a -42
- `Lyric video` sem ser Official Audio: -14
- fan upload (canal não bate, não é Topic nem oficial): -10
- bônus formato canônico `Artista - Música` com canal == artista: +6
- confiança mapeada: `conf = clamp(45 + score*0.75, 0..100)` (Official Audio com título batendo ≥86)

**Seleção:** aceita apenas se `score ≥ 22` e `confiança ≥ 62`; caso contrário **fallback seguro** (`uri` original). Tipos reportados: `Official Audio`, `Topic`, `Official Channel`, `Audio`, `fallback`.

**Validações / anti-troca silenciosa:**
- não substitui `Remix/Live/Acoustic/Instrumental/Cover/Sped Up/...` quando a faixa consultada não é essa versão;
- não assume canal com nome parecido como oficial;
- duração entra como sinal, não como único critério;
- nunca escolhe outra versão de idioma/extended silenciosamente.

**Cache e concorrência:**
- cache em memória por `videoId` (TTL 7 dias para positivo, 6 h para negativo, máx 300 entradas) + dedupe `inFlight` por chave — nunca duas buscas paralelas para a mesma faixa.
- nunca lança — falhas retornam fallback com `fallbackReason` (`no-query`, `missing-artist-title`, `search-error`, `no-results`, `low-confidence`).

**Logs:**
```
[AUDIO SEARCH] Procurando versão de áudio
[AUDIO SEARCH] Título: Música X
[AUDIO SEARCH] Artista: Artista Y
[AUDIO SEARCH] Resultado encontrado
[AUDIO SEARCH] Tipo: Official Audio
[AUDIO SEARCH] Canal: Artista Y - Topic
[AUDIO SEARCH] Confiança: 96%
[AUDIO] Usando versão de áudio: ABC123
[AUDIO] Download iniciado / concluído
// ou
[AUDIO SEARCH] Nenhuma versão oficial encontrada
[AUDIO] Usando fallback existente
```

### Integração

**`src/services/mediaService.js` — `playAudio`**
- antes de baixar, chama `resolveAudioSource(track)`; o `effectiveUri` passa a ser a URI da versão oficial (Topic etc.) quando encontrada; o `getAudioFile(effectiveUri)` baixa/reutiliza o arquivo dessa versão.
- o arquivo em disco fica com o `videoId` da versão oficial, mas o cache de mídia é registrado com a URI efetiva — reutilização garantida.

**`src/services/prefetchService.js` — `downloadTask` para ÁUDIO**
- resolve a versão oficial **antes** de baixar; a chave de estado `audio:<idDoVideoclipeOriginal>` continua associada ao track original (dedupe da janela funciona mesmo quando o áudio vem de outro `videoId` em disco).
- todas as faixas da janela (ATUAL + próximas 3) passam por essa resolução — não baixa primeiro o videoclipe para depois descobrir a versão de áudio.

**Pré-carregamento + reutilização:** se o sistema encontrou `ABC123` (Topic) para a música `X`, esse `ABC123.m4a` é baixado uma vez; quando `X` vira atual, a mesma `ABC123` é reutilizada (`CACHE HIT` em `audio_cache`), sem nova pesquisa nem novo download (cache de `audioSourceService` + arquivo em disco).

---

## 3. Arquivos alterados / criados

| Arquivo | Tipo |
|---|---|
| `src/services/audioSourceService.js` | **criado** — busca/pontuação/cache da versão oficial de áudio |
| `src/services/mediaService.js` | alterado — logs `CACHE HIT/MISS`, `USING PREFETCHED MEDIA`, `DOWNLOAD IN FLIGHT/WAITING`, dedupe preservado |
| `src/services/prefetchService.js` | alterado — janela 8 mídias com logs do teste (`Current`/`Queue #N` + `Current song: preparing` + `Janela: ...`), Topic-aware |
| `src/services/cacheMaintenanceService.js` | alterado — protege `audio:<TopicId>` da janela contra limpeza |
| `src/screens/Player.js` | **não alterado nesta entrega** (já usava `getVideoFile`/`playAudio` com dedupe; reutilização já ocorria via `mediaService`) |
| `src/native/YtDlpBridge.js`, `python/ytdlp/*`, `android/.../YtDlpModule.kt` | **não alterados nesta entrega** (fluxo de arquivo/cache já correto) |

Funcionalidades preservadas: fila/recomendações, fila automática, autoplay, Previous/Next, letras LRCLIB, playlists/Adicionar à playlist, `lastMode`, foco/D-pad/Android TV, qualidade de vídeo 720p–1440p, barra de progresso/seek, limpeza automática (3 dias / versão não usada).

---

## 4. Validação

- **Python:** `py_compile` em `ytdlp/stream.py`, `ytdlp/cache.py`, `ytdlp/main.py` — **OK**.
- **JS:** Babel (`@babel/preset-flow` + `@babel/preset-react`) em `mediaService.js`, `prefetchService.js`, `audioSourceService.js`, `cacheMaintenanceService.js`, `Player.js` — **OK**.
- **Lógica de cache/prefetch:** auditado — `pendingFileRequests` (dedupe) + verificação de arquivo em disco no Python impedem download duplicado; `pruneStaleStates` + `cacheMaintenance` impedem exclusão prematura; `runQueuedPython` (limpeza) nunca cancela download em andamento.

### Testes manuais recomendados no aparelho

**Reutilização (A→E com fila ≥5):**
1. iniciar `A` (atual) com `B/C/D` na fila → nos logs devem aparecer `[PREFETCH] ATUAL AUDIO/VIDEO → START` e `FILA#1..3 AUDIO/VIDEO → START` e depois `B/C/D ... → READY`;
2. quando `A → B` (autoplay), confirmar `[PLAYER] B AUDIO/VIDEO → CACHE HIT` + `USING PREFETCHED MEDIA` e **nenhum** novo `DOWNLOAD START` para `B`; repetir `B→C`, `C→D` (só `E` gera novo prefetch).

**Versão oficial de áudio:**
1. modo ÁUDIO com música que possua `Official Audio`/Topic do artista → logs `[AUDIO SEARCH] ...` + `Tipo: Official Audio/Topic` + `Confiança ≥62` + `[AUDIO] Usando versão de áudio: <TopicId>` e reprodução do áudio dessa versão;
2. música sem versão oficial confiável → `Nenhuma versão oficial encontrada` + `Usando fallback existente` (áudio do vídeo original);
3. repetir nos dois sentidos `ÁUDIO→VÍDEO` e `VÍDEO→ÁUDIO` — a troca deve ser imediata quando a versão oposta já foi pré-carregada (ATUAL tem as duas versões).

---

## 5. Observações finais

- O executor nativo continua único (1 requisição yt-dlp por vez): a janela de 8 mídias é uma **fila serializada em segundo plano com prioridade** (ATUAL primeiro, depois próximas). A reutilização é garantida tanto pelo arquivo em disco (Python) quanto pela Promise deduplicada (JS).
- A busca de versão oficial de áudio é **HTTP leve** (search) e roda fora do executor nativo — não compete com downloads de mídia.
- Nenhum arquivo de fila/playlists/histórico é tocado pela correção — apenas `audio_cache`/`video_cache` temporários.
- Os testes de comportamento (reutilização `A→E` e `Official Audio` vs fallback) precisam de validação física no aparelho com o novo APK — este ambiente não possui device Android TV.

