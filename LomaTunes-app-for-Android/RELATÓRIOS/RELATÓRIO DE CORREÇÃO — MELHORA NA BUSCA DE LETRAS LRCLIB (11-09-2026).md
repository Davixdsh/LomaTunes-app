# RELATÓRIO DE CORREÇÃO — MELHORA NA BUSCA DE LETRAS LRCLIB (11-09-2026)

## Resumo

Reescrita do `lyricsService.js` com melhorias na normalização de texto, busca progressiva expandida (até 7 tentativas), validação mais robusta, e suporte melhorado a caracteres CJK (coreano/japonês/chinês).

## Problema identificado

Algumas músicas possuem letras disponíveis no LRCLIB, mas o LomaTunes não as encontrava. As causas:

1. **Similaridade de texto falhava para CJK**: O algoritmo original usava Jaccard em tokens (palavras separadas por espaço), que não funciona para coreano/japonês onde não há espaços entre palavras.
2. **Threshold de confiança alto demais**: 62 pontos com penalidade de duração de -25 fazia rejeitar correspondências válidas quando a duração do clipe diferia da faixa musical.
3. **Poucas tentativas de busca**: Apenas 4 variações da query, sem normalização de marcadores do YouTube.
4. **Fallback rejeitava tudo**: O fallback no final retornava confiança 40, sempre rejeitada pelo threshold 62.

## O que foi corrigido

### 1. Similaridade de texto com suporte a CJK (`textSimilarity`)

| Antes | Depois |
|---|---|
| Jaccard em tokens (palavras) | Jaccard em tokens (Latin) + bigramas de caracteres (CJK) |
| "마니악" → 0 tokens (sem espaço) | "마니악" → bigramas {"마","아","니","악","마니","니악","악마"} |

A detecção de CJK usa o range Unicode `[\uAC00-\uD7AF\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]` para identificar coreano, japonês e chinês.

### 2. Threshold de confiança ajustado

| Antes | Depois |
|---|---|
| Aceita se `confidence >= 62` | Aceita se `confidence >= 55` |
| Pena de duração: -25 se diff > tolerância | Pena de duração: -5/-10/-20 (suave) |
| Match exato normalizado: sem bônus | Match exato normalizado: 98% confiança |
| Artista bateu exatamente: sem bônus | Artista bateu exatamente: mínimo 70 + título_sim * 28 |

### 3. Busca progressiva expandida (até 7 tentativas)

| # | Tentativa | Descrição |
|---|-----------|-----------|
| 1 | `artist + title` | Consulta principal |
| 2 | `artistBase + title` | Sem feat./ft. |
| 3 | `artist + cleanTitle` | Sem "Official Video" etc. |
| 4 | `artistBase + cleanTitle` | Combinação |
| 5 | `artist + slimTitle` | Sem parênteses/colchetes |
| 6 | `artistBase + slimTitle` | Combinação |
| 7 | `artist + noPunctTitle` | Sem pontuação especial |

### 4. Normalização de marcadores YouTube (`stripYouTubeArtifacts`)

Remove: `(Official Video)`, `[Official MV]`, `Official Audio`, `Music Video`, `4K`, `HD`, etc.

NÃO remove: `Live`, `Remix`, `Acoustic`, `Instrumental`, versões de idioma.

### 5. Fallback mais inteligente

Se o `/api/get` retornou algum dado com confiança ≥ 40 (artista parcialmente correspondente), aceita como fallback em vez de retornar NOT FOUND.

### 6. Logs detalhados

```
[LYRICS] Artist: Stray Kids
[LYRICS] Title: Maniac
[LYRICS] Attempt 1 (/api/get)
[LYRICS] Result artist: Stray Kids
[LYRICS] Result title: MANIAC
[LYRICS] Confidence: 98
[LYRICS] Synced: true
[LYRICS] Result found via /api/get
```

## O que NÃO foi alterado

- Player.js — fluxo de exibição/sincronização de letras inalterado
- mediaService.js — download/streaming inalterado
- prefetchService.js — janela de prefetch inalterada
- audioSourceService.js — busca de áudio Topic inalterada
- trackIdentificationService.js — identificação central inalterada
- artistService.js — parse e MusicBrainz inalterados
- searchService.js — busca base inalterada
- stream.py — extração de stream inalterada

## Validação

- **Babel (Flow + React)**: lyricsService.js — 0 falhas
- **Python**: nenhum arquivo Python modificado
- **Nenhuma dependência circular**
- **Fallback seguro**: se nenhuma letra é encontrada, retorna "Letras não disponíveis" (comportamento idêntico ao anterior)

## Data
11 de setembro de 2026
