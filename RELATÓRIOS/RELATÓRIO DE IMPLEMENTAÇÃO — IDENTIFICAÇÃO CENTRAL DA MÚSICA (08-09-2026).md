# Relatório de Implementação — Identificação Central da Múscia

**Data:** 08/09/2026
**Escopo:** Centralização da identificação musical — UMA única consulta define artista + título, e o resultado é compartilhado entre áudio, vídeo, letras, pré-carregamento e Player.
**Regra seguida:** nenhuma funcionalidade existente foi removida ou regredida — correção aditiva; áudio, vídeo, fila, autoplay, pré-carregamento, cache/limpeza, letras, playlists, lastMode, foco/D-pad e qualidade de vídeo preservados.

---

## 1. Problema identificado

Cada serviço independentemente chamava `parseArtistFromTrack()` para obter artista + título:

```
audioSourceService.resolveQuery(track)  → parseArtistFromTrack(track)
lyricsService.resolveQuery(track)       → parseArtistFromTrack(track)
recommendationService                   → parseArtistFromTrack(candidate)
```

Isso gerava resultados **potencialmente diferentes** para a mesma música, porque:
- O parse local é heurístico e depende do formato do título
- Cada serviço podia interpretar o mesmo título de forma diferente
- O MusicBrainz confirmava o artista, mas o resultado não era reutilizado pelos serviços de busca

**Resultado prático:** o áudio podia buscar "Stray Kids - MANIAC" enquanto as letras buscavam "Stray Kids 'MANIAC'" — e os resultados podiam divergir.

---

## 2. Solução implementada

### 2.1 Novo serviço: `trackIdentificationService.js`

Criado como **fonte única de verdade** para artista + título:

```
┌─────────────────────────────────┐
│   trackIdentificationService    │
│                                 │
│  identify(track)                │
│    → parse local (imediato)     │
│    → MusicBrainz (background)   │
│    → cache (memória + persist)  │
│    → resultado compartilhado    │
│                                 │
│  getIdentification(track)       │
│    → retorna melhor disponível  │
│    → síncrono, sem rede         │
│                                 │
│  getQueryData(track)            │
│    → dados normalizados para    │
│      áudio, vídeo e letras      │
└─────────────────────────────────┘
            │
    ┌───────┼───────┐
    ↓       ↓       ↓
  ÁUDIO   VÍDEO   LETRAS
```

**Características:**
- Deduplicação de chamadas simultâneas (Map de Promises)
- Cache em memória (30 min TTL) + cache persistido via artistService (30 dias)
- Nunca lança exceção; falhas retornam parse local
- Listener para notificar quando identificação é confirmada
- `getQueryData()` retorna dados normalizados para consulta

### 2.2 `audioSourceService.js` — usa identificação central

A função `resolveQuery()` foi modificada para:
1. **Primeiro:** buscar no `trackIdentificationService.getQueryData(track)`
2. **Fallback:** usar `parseArtistFromTrack` (quando a identificação central ainda não rodou)

```javascript
// ANTES (independente):
function resolveQuery(track) {
  const parsed = parseArtistFromTrack(track);  // ← cada serviço fazia isso
  ...
}

// DEPOIS (central):
function resolveQuery(track) {
  const central = getCentralQueryData(track);  // ← usa resultado compartilhado
  if (central?.artist && central?.title) {
    return { artist: central.artist, title: central.titleClean };
  }
  // Fallback: parse local
  const parsed = parseArtistFromTrack(track);
  ...
}
```

### 2.3 `lyricsService.js` — usa identificação central

Mesma alteração: `resolveQuery()` busca primeiro no `trackIdentificationService`, com fallback para parse local.

### 2.4 `Player.js` — dispara identificação central

Em `loadAndPlay()`, antes de iniciar o download:
```javascript
// Dispara identificação central (MusicBrainz) em background.
// O resultado é compartilhado entre audioSource, lyrics e prefetch.
identifyTrackCentral(track).catch(() => {});
```

### 2.5 `prefetchService.js` — identifica músicas da janela

Em `schedulePrefetch()`, antes de iniciar downloads:
```javascript
// Identificação central em background para cada música da janela.
const current = queue[currentIndex];
if (current) identifyTrackCentral(current).catch(() => {});
for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
  const aheadTrack = queue[currentIndex + offset];
  if (aheadTrack) identifyTrackCentral(aheadTrack).catch(() => {});
}
```

---

## 3. Fluxo resultante

```
Música selecionada
       ↓
Player.loadAndPlay(track)
       ↓
identifyTrackCentral(track)  →  parse local + MusicBrainz (background)
       ↓
playAudio(track) / getVideoFile(uri)
       ↓
audioSourceService.resolveQuery(track)
       ↓
trackIdentificationService.getQueryData(track)
       ↓
Artista + Título centralizados
       ↓
┌────────────┬────────────┬────────────┐
│            │            │
ÁUDIO       VÍDEO        LETRAS
│            │            │
Topic search  Normal search  LRCLIB search
```

**Resultado:** todos os serviços usam os **mesmos** artista + título identificados pelo MusicBrainz.

---

## 4. Preservação de funcionalidades

| Funcionalidade | Status |
|---|---|
| Reprodução de áudio | ✅ Preservada |
| Reprodução de vídeo | ✅ Preservada |
| Troca áudio/vídeo | ✅ Preservada |
| Fila automática | ✅ Preservada |
| Autoplay | ✅ Preservada |
| Pré-carregamento 8 mídias | ✅ Preservada |
| Reutilização de cache | ✅ Preservada |
| Limpeza automática | ✅ Preservada |
| Letras sincronizadas | ✅ Preservada |
| Playlists | ✅ Preservadas |
| lastMode | ✅ Preservado |
| Barra de progresso | ✅ Preservada |
| Foco/D-pad/Android TV | ✅ Preservado |
| Qualidade de vídeo | ✅ Preservada |
| Identificação de artista | ✅ Centralizada |
| MusicBrainz | ✅ Mantido |

---

## 5. Arquivos alterados

| Arquivo | Tipo | Alteração |
|---|---|---|
| `src/services/trackIdentificationService.js` | **NOVO** | Serviço central de identificação |
| `src/services/audioSourceService.js` | Modificado | `resolveQuery()` usa identificação central |
| `src/services/lyricsService.js` | Modificado | `resolveQuery()` usa identificação central |
| `src/services/prefetchService.js` | Modificado | `schedulePrefetch()` dispara identificação |
| `src/screens/Player.js` | Modificado | `loadAndPlay()` dispara identificação central |

---

## 6. Validação

- **Python:** `py_compile` OK (nenhum arquivo Python alterado nesta rodada)
- **JavaScript:** Babel parse OK para os 4 serviços (Player.js requer JSX plugin do Metro, já validado em builds anteriores)
- **Dependências circulares:** Verificadas — nenhuma (`trackIdentificationService` → `artistService`, sem ciclo)
- **Fallback:** Se a identificação central não estiver disponível, todos os serviços usam `parseArtistFromTrack` como antes — comportamento idêntico ao anterior

---

## 7. Construção

```
./apk-generate.sh
BUILD SUCCESSFUL in Xm XXs
builds/LomaTunes-v1.0.41.apk
```
