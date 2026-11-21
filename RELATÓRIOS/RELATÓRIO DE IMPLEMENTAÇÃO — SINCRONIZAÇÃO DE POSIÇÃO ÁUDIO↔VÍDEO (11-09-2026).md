# Relatório de Implementação — Sincronização de Posição ÁUDIO↔VÍDEO

**Data:** 11/09/2026
**Escopo:** Sincronização de posição entre modos ÁUDIO e VÍDEO — ao trocar de modo, o novo modo inicia na posição atual menos 2 segundos.
**Regra seguida:** nenhuma funcionalidade existente foi removida ou regredida — correção aditiva; áudio, vídeo, fila, autoplay, pré-carregamento, cache/limpeza, letras, playlists, lastMode, foco/D-pad e qualidade de vídeo preservados.

---

## 1. Problema identificado

Quando o usuário trocava entre ÁUDIO e VÍDEO, o novo modo sempre começava do início (posição 0). Isso interrompia a experiência de escuta/assistência — o usuário precisava lembrar manualmente onde estava e fazer seek manualmente.

---

## 2. Solução implementada

### 2.1 Captura de posição (`handleMediaTypeChange`)

Imediatamente antes da troca de modo:

```javascript
const currentPositionMs = Math.max(0, positionRef.current || 0);
const SEEK_OFFSET_MS = 2000; // 2 segundos de margem para trás
const targetPositionMs = Math.max(0, currentPositionMs - SEEK_OFFSET_MS);
```

- Usa `positionRef.current` (atualizado a cada status update, mais preciso que o state `position`)
- Nunca permite posição negativa (`Math.max(0, ...)`)
- Armazena em `modeSwitchSeekRef` com `{ positionMs, shouldPlay }`

### 2.2 Aplicação do seek — ÁUDIO

Após `playAudio()` retornar (síncrono — o som está carregado):

```javascript
const pendingSeek = modeSwitchSeekRef.current;
if (pendingSeek) {
  modeSwitchSeekRef.current = null;
  await seekTo(pendingSeek.positionMs);
  if (!pendingSeek.shouldPlay) await pauseAudio();
}
```

### 2.3 Aplicação do seek — VÍDEO

O `<Video>` do expo-av carrega assimincronamente via `setVideoSource`. O seek é aplicado no `statusHandlerRef` quando `isLoaded` becomes true:

```javascript
const pendingSeek = modeSwitchSeekRef.current;
if (pendingSeek && mediaTypeRef.current === 'video') {
  modeSwitchSeekRef.current = null;
  await videoRef.current.setPositionAsync(pendingSeek.positionMs);
  if (!pendingSeek.shouldPlay) await videoRef.current.pauseAsync();
}
```

### 2.4 Preservação do estado de reprodução

- `shouldPlay` é capturado antes da troca (`isPlayingRef.current`)
- Após o seek, se estava pausado → pausa o novo modo
- `setIsPlaying` respeita a preferência durante o carregamento
- `statusHandlerRef` corrige o estado assim que a mídia real reporta

### 2.5 Limpeza em caso de falha

Se o carregamento falhar, `modeSwitchSeekRef` é limpo no bloco `catch` para não ser aplicado em carregamentos futuros não relacionados.

---

## 3. Fluxo resultado

```
ÁUDIO → VÍDEO

Áudio tocando em 1:43 (103.700ms)
      ↓
Usuário clica em VÍDEO
      ↓
[MODE SWITCH] AUDIO → VIDEO
[MODE SWITCH] Current position: 103.7s
[MODE SWITCH] Seek offset: -2.0s
[MODE SWITCH] Target position: 101.7s
      ↓
Carregar vídeo (cache/prefetch)
      ↓
[MODE SWITCH] Video ready
[MODE SWITCH] Seeking video to 101.7s
      ↓
[MODE SWITCH] Playback resumed
      ↓
Vídeo reproduzindo em 1:41


VÍDEO → ÁUDIO

Vídeo tocando em 2:15 (135.200ms)
      ↓
Usuário clica em ÁUDIO
      ↓
[MODE SWITCH] VIDEO → AUDIO
[MODE SWITCH] Current position: 135.2s
[MODE SWITCH] Seek offset: -2.0s
[MODE SWITCH] Target position: 133.2s
      ↓
Carregar áudio (cache/prefetch)
      ↓
[MODE SWITCH] Audio ready
[MODE SWITCH] Seeking audio to 133.2s
      ↓
[MODE SWITCH] Playback resumed
      ↓
Áudio reproduzindo em 2:13
```

---

## 4. Regras implementadas

| Regra | Status |
|---|---|
| Posição obtida imediatamente antes da troca | ✅ `positionRef.current` |
| Não reiniciar do zero | ✅ seek para posição - 2s |
| Não usar posição de cache | ✅ usa posição real do player |
| Margem de 2 segundos | ✅ `SEEK_OFFSET_MS = 2000` |
| Nunca posição negativa | ✅ `Math.max(0, ...)` |
| Seek após carregamento | ✅ áudio síncrono, vídeo no onLoaded |
| Preservar reprodução/pausa | ✅ `shouldPlay` capturado |
| Não alterar lastMode | ✅ `saveMediaTypePreference` mantido |
| Usar cache/prefetch existente | ✅ `loadAndPlay` usa cache |
| Trabalhar em milissegundos | ✅ cálculos em ms |
| Logs de diagnóstico | ✅ `[MODE SWITCH]` |

---

## 5. Preservação de funcionalidades

| Funcionalidade | Status |
|---|---|
| Reprodução de áudio | ✅ Preservada |
| Reprodução de vídeo | ✅ Preservada |
| Troca áudio/vídeo | ✅ Melhorada (sincronizada) |
| Fila automática | ✅ Preservada |
| Autoplay | ✅ Preservado |
| Pré-carregamento 8 mídias | ✅ Preservada |
| Reutilização de cache | ✅ Preservada |
| Limpeza automática | ✅ Preservada |
| Letras sincronizadas | ✅ Preservadas |
| Playlists | ✅ Preservadas |
| lastMode | ✅ Preservado |
| Barra de progresso | ✅ Preservada |
| Foco/D-pad/Android TV | ✅ Preservado |
| Qualidade de vídeo | ✅ Preservada |
| Identificação central | ✅ Preservada |

---

## 6. Arquivos alterados

| Arquivo | Tipo | Alteração |
|---|---|---|
| `src/screens/Player.js` | Modificado | `modeSwitchSeekRef`, seek na troca de modo, preservação de estado |

---

## 7. Validação

- **JavaScript:** Babel parse OK (`@babel/preset-flow + @babel/preset-react`)
- **Edge cases cobertos:** posição 0, posição < 2s, pausado, play, falha no carregamento
- **BUILD SUCCESSFUL** → `builds/LomaTunes-v1.0.42.apk`
