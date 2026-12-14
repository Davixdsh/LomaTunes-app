# RELATÓRIO DE CORREÇÃO — VALIDAÇÃO ESTRICTA DE CANAL Topic E BUSCA PROGRESSIVA DE ÁUDIO (11-09-2026)

## Resumo

Reescrita completa do `audioSourceService.js` com validação estrita de canal Topic, busca progressiva em múltiplas etapas, e rejeição robusta de resultados inválidos (apresentações, covers, fancams, canais não-Topic).

## Problema identificado

O `audioSourceService.js` anterior buscava por `Artista - Música` (sem `"Topic"`) e usava um sistema de pontuação que permitia resultados não-Topic vencerem a seleção. Isso fazia o áudio buscar apresentações, lyric videos ou canais de fãs como "fonte de áudio oficial", gerando erros no yt-dlp e áudio de baixa qualidade.

## Causa raiz

1. **Busca sem "Topic"**: A query original era `Artista - Música` (sem `"Topic"`), o que retornava vídeos genéricos em vez de canais Topic.
2. **Validação fraca do canal**: A função `isTopicChannel()` anterior aceitava qualquer resultado com "topic" no nome, sem validar o padrão `Artista - Topic`.
3. **Scoring permitia não-Topic**: O sistema de pontuação dava pontos para "canal oficial" e "Official Audio" mesmo quando o canal não era Topic, permitindo que apresentações vencessem.
4. **Sem rejeição de inadequados**: Resultados como live, cover, fancam não eram rejeitados explicitamente.

## O que foi corrigido

### 1. Validação estrita de canal Topic (`isStrictTopicChannel`)

Nova função que valida se o canal segue **exatamente** o padrão `Artista - Topic`:

```
✅ Stray Kids - Topic
✅ Enhypen - Topic
✅ ILLIT - Topic
✅ Stray Kids - Topic (1)    (com sufixo numérico)

❌ Stray Kids                (sem "- Topic")
❌ Stray Kids Official       (não é Topic)
❌ JYP Entertainment         (gravadora)
❌ Music Bank                (programa de TV)
❌ fan channel               (não artista)
```

A validação inclui:
- Verificação do padrão regex `^(.+?)\s*-\s*topic(?:\s*\(\d+\))?$`
- Correspondência do artista do canal com o artista esperado (exata ou similaridade >70%)
- Rejeição de canais Topic de outro artista

### 2. Busca progressiva (`progressiveSearch`)

Múltiplas estratégias de busca, em ordem de prioridade:

| # | Query | Descrição |
|---|-------|-----------|
| 1 | `Artista "Título" "Topic"` | Busca principal com aspas |
| 2 | `Artista Título - Topic` | Variação sem aspas no título |
| 3 | `Artista Título Official Audio Topic` | Reforço com marcador |
| 4 | `Artista Título limpo "Topic"` | Título sem "Official Video" etc. |
| 5 | `Artista Título Topic` | Busca mais ampla |

Cada tentativa analisa **TODOS** os resultados (não apenas o primeiro) e valida cada um individualmente.

### 3. Rejeição de resultados inadequados (`isUnsuitableForAudio`)

Rejeita explicitamente:
- Live / performance / concert / show
- Fan cam / fancam
- Cover
- Reaction / compilation / mix
- Canais de programas de TV (Music Bank, Mnet, etc.)

### 4. Logs detalhados para diagnóstico

Cada resultado é logado com:
```
[AUDIO SEARCH] Result #1
[AUDIO SEARCH] Title: ...
[AUDIO SEARCH] Channel: ...
[AUDIO SEARCH] Topic: true/false
[AUDIO SEARCH] ACCEPTED / REJECTED — reason
```

## O que NÃO foi alterado

- `mediaService.js` — fluxo de download/streaming inalterado
- `prefetchService.js` — janela de 8 mídias inalterada
- `lyricsService.js` — busca LRCLIB inalterada
- `trackIdentificationService.js` — identificação central inalterada
- `artistService.js` — parse e MusicBrainz inalterados
- `searchService.js` — busca base inalterada
- `Player.js` — fluxo de reprodução inalterado
- `stream.py` — extração de stream inalterada
- `main.py` — dispatch Python inalterado

## Validação

- **Babel (Flow + React)**: 7 arquivos JS — 0 falhas
- **Python (py_compile)**: 5 arquivos — 0 falhas
- **Nenhuma dependência circular**
- **Fallback seguro**: se nenhum Topic é encontrado, retorna fallback para o áudio do vídeo original (comportamento idêntico ao anterior quando Topic não era obrigatório)

## Fluxo esperado

```
Música selecionada
    ↓
Identificação central: Artista + Título
    ↓
Busca: Artista "Título" "Topic"
    ↓
Analisar TODOS os resultados
    ↓
Canal Topic válido? → SIM → aceitar
    ↓ NÃO
Próximo resultado
    ↓ (todos rejeitados)
Próxima tentativa de busca
    ↓ (todas falharam)
Fallback: áudio do vídeo original
```

## Arquivos modificados

| Arquivo | Alteração |
|---------|-----------|
| `src/services/audioSourceService.js` | **REESCRITO** — validação estrita Topic, busca progressiva, rejeição robusta |

## Data
11 de setembro de 2026
