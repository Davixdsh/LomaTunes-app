# Relatório de Implementação — Prefetch Áudio+Vídeo, Controles do Vídeo e Letras LRCLIB

**Data:** 07/09/2026
**Escopo:** Player do LomaTunes (prefetch independente do modo, visibilidade dos controles no modo vídeo e integração de letras sincronizadas via LRCLIB)
**Regra seguida:** nenhuma funcionalidade existente foi removida ou regredida — as mudanças são aditivas e corrigem apenas os pontos solicitados.

---

## 1. Pré-carregamento de ÁUDIO + VÍDEO (música atual + próximas 3)

### Problema diagnosticado
O `prefetchService.js` montava a janela de pré-carga usando **apenas o último modo reproduzido** (`mediaType`): ou áudio ou vídeo, nunca os dois. Além disso, em várias condições (fila pequena, erro consecutivo do yt-dlp, janela reiniciada depois do carregamento) o prefetch acabava preparando somente a música atual — as próximas 3 ficavam sem preparação.

### O que foi feito (`src/services/prefetchService.js`)
- **Prefetch independente do modo.** O parâmetro `mediaType` agora significa *o que está tocando agora*, não *o que será baixado*. A janela montada é:
  - `ATUAL` → a versão **oposta** à que está tocando (troca imediata de modo);
  - `PRÓXIMA 1/2/3` → **áudio + vídeo** de cada uma.
  - Total: até **7 preparações em segundo plano** (a 8ª mídia — a versão da faixa atual que já toca — é carregada pelo próprio Player).
- **Ordem por prioridade** (executor nativo é serial — 1 requisição yt-dlp por vez):
  1. versão oposta da música atual (troca de modo);
  2. para cada próxima faixa: a versão do modo em reprodução primeiro (necessária na reprodução automática), depois a oposta.
- **Qualidade preservada:** áudio `high`; vídeo `720p` (regra mín. 720p / máx. 1440p mantida no backend Python — nada foi reduzido para acelerar o prefetch).
- **Anti-duplicidade:** chave `tipo:videoId`; já pronto/sendo baixado nunca inicia um segundo download.
- **Anti-bloqueio:** após 2 erros consecutivos do yt-dlp a janela pausa; qualquer download concluído reseta.
- **Limpeza da janela:** estados de mídias que saíram da janela (faixa atual + 3 próximas + 2 anteriores para o botão Anterior) são removidos do registro, mantendo o teto de armazenamento (512 MB) fiel ao que ainda é útil. Estados em download/cancelados nunca são apagados.
- **Regressão anterior preservada:** se uma tarefa do prefetch for substituída pelo Player (cancelada), a janela **para por completo** — nunca dispara a tarefa seguinte que cancelaria o download da mídia atual.
- **Logs** `[PREFETCH]` por papel: `ATUAL`, `FILA#1..3`, com tipo, música e resultado (já pronto / preparando / pronto / erro / cancelado).

### Integração com o Player (`src/screens/Player.js`)
- A chamada existente `schedulePrefetch({ queue, currentIndex, mediaType })` foi mantida (mesma assinatura). O Player continua: toca a faixa → **só então** agenda a janela em segundo plano (`isLoading` bloqueia o prefetch; `cancelPrefetch()` antes de qualquer carregamento continua protegendo a mídia atual).

---

## 2. Letras sincronizadas (LRCLIB)

### Serviço novo — `src/services/lyricsService.js`
- Consulta **`https://lrclib.net/api/get`** (`artist_name` + `track_name` + `duration` em segundos quando conhecida) e, se não encontrar letra utilizável, faz fallback para **`/api/search`** (busca difusa), preferindo registro com letra sincronizada (dentro de ±2 s da duração) e depois letra simples. Sempre com `User-Agent` identificando o app (exigência do LRCLIB).
- **Usa o artista/título identificados** pelo sistema atual (MusicBrainz/parse local) — nunca o canal do YouTube. Se o MusicBrainz confirmar outro nome depois, o Player re-consulta com o nome oficial.
- **Normalização:** `{ title, artist, synced, duration, lines: [{ time, text }], plainText }`. `synced: false` + `plainText` quando a API só devolve letra sem timestamps (nunca inventa timestamps).
- **Cache local** (AsyncStorage, 400 entradas): resultados válidos por 30 dias; ausência de letra (cache negativo) por 24 h; chamadas duplicadas simultâneas são deduplicadas em memória.
- **Nunca quebra o Player:** falha de rede/API retorna status seguro (`error`/`unavailable`), sem exceção.
- **Prefetch de letras:** `prefetchLyricsForTrack()` é disparado pelo prefetch para as **próximas 3 músicas** da fila (HTTP leve, fora do executor nativo do yt-dlp).

### Componente novo — `src/components/LyricsView.js`
- Letra **sincronizada**: calcula a linha ativa a partir da **posição real do Player** (milissegundos), nunca por timer independente.
- Linha atual em destaque (maior, clara); passadas e futuras discretas.
- **Rolagem automática suave** apenas quando a linha ativa muda (nunca a cada frame), com retry de medição para a linha centralizar.
- **Seek/volta** atualizam imediatamente a linha (a posição real muda → linha ativa muda → rolagem).
- **Pausa congela** a letra (a posição para; o destaque permanece); retomar continua da posição real.
- Letra simples (`synced:false`) exibida como texto rolável; estados de carregando / indisponível / erro com "Tentar novamente".
- API imperativa (`scrollPage`) para o D-pad rolar a lista.

### Player (`src/screens/Player.js`)
- **Botão `LETRAS`** ao lado de *Adicionar à playlist* (áudio e vídeo), focável por D-pad/OK e toque.
- **Modo Letras**: abre sobre o Player, esconde os controles visualmente (como o auto-hide atual) **sem remover o sistema de foco**; a música/vídeo continua tocando.
- **BACK** fecha as letras (o `requestBack` do Player agora trata: janela de playlist → modo letras → saída da tela). Ao fechar, os controles voltam com o foco restaurado (play/pause).
- **Proteção contra corrida:** cada busca tem um número de requisição; uma resposta atrasada do LRCLIB de uma música anterior **nunca** substitui a letra da música atual. Troca de música limpa a letra anterior e carrega a nova.
- Busca da letra começa junto com o carregamento da música, **sem bloquear o início da reprodução**; se a mídia fica pronta antes da letra, a reprodução começa e a letra chega em segundo plano.

---

## 3. Visibilidade dos controles no modo VÍDEO

### Problema diagnosticado
No modo vídeo, o HUD (painel sobre o vídeo) era ancorado embaixo com **altura livre**: título + barra de progresso + controles + fila (até 5 itens) empilhados. Em telas baixas (celular em paisagem, por exemplo) o conteúdo ficava mais alto que a viewport e os controles do topo ficavam **fora da área visível** — ainda focáveis pelo D-pad, porém invisíveis.

### O que foi feito (`src/screens/Player.js` + `src/components/PlayerControls.js`)
- O HUD do vídeo agora tem **altura máxima = tela − margem** (`maxHeight`), e seu conteúdo é dividido:
  - **Área flexível no topo** (encolhe e rola internamente): "Próximas músicas" (ScrollView própria, com refs de rolagem ligadas ao FocusManager) ou o painel de erro;
  - **Bloco fixo embaixo** (sempre dentro da tela): título/artista, barra de progresso, controles e botões Adicionar à playlist + LETRAS.
- Quando a tela é baixa, a **fila encolhe/rola antes** dos controles saírem; quando é muito baixa, o bloco de título é omitido (`screenHeight < 470`).
- `PlayerControls` ganhou a prop **`compact`** (menos margens/gaps/botões um pouco menores) usada no HUD do vídeo.
- **Foco e visibilidade sincronizados:** os itens da fila do vídeo usam a própria ScrollView como alvo do `ensureVisible`/scroll-to-top do FocusManager — focar um item fora da área visível o traz para dentro.
- **Nenhum controle foi removido do foco** (nada de `display:none`/`opacity:0`): continuam navegáveis e acionáveis por D-pad/OK/toque.

---

## 4. Arquivos alterados/criados

| Arquivo | Tipo |
|---|---|
| `src/services/prefetchService.js` | alterado — janela áudio+vídeo (atual + próximas 3), logs, limpeza |
| `src/services/lyricsService.js` | **criado** — integração LRCLIB + cache + normalização |
| `src/components/LyricsView.js` | **criado** — letras sincronizadas com auto-scroll e D-pad |
| `src/components/PlayerControls.js` | alterado — prop `compact` (HUD do vídeo) |
| `src/screens/Player.js` | alterado — botão/modo LETRAS, HUD do vídeo com altura controlada, integração de letras no ciclo de vida da faixa |

Não foram tocados: `android/`, `src/native/`, arquivos Python do yt-dlp, fila/recomendações, playlists, MusicBrainz, cache de mídia, áudio/vídeo.

---

## 5. Validação

- **Sintaxe:** Babel (preset do React Native) em todos os 31 arquivos de `src/` — **0 falhas**.
- **Parser LRC:** teste unitário do formato `[mm:ss.xx]`, múltiplos timestamps e dedupe — **PASS**.
- **API LRCLIB confirmada ao vivo:** `GET /api/get?artist_name=ILLIT&track_name=Magnetic` retornou `syncedLyrics`/`plainLyrics` no formato esperado (schema usado pelo serviço).
- **Lógica de prioridade/dedupe do prefetch:** revisada contra o executor nativo de 1 requisição por vez e contra a regressão anterior (janela para ao ser substituída).

### Testes manuais recomendados no aparelho (Android TV / celular)
1. **Áudio:** tocar uma música → `[PREFETCH] ATUAL: preparando VIDEO` e `FILA#1..3` com áudio **e** vídeo nos logs.
2. **Vídeo:** repetir — o áudio da atual + áudio/vídeo das próximas 3 são preparados mesmo com o modo em VÍDEO.
3. Trocar ÁUDIO ↔ VÍDEO no meio da música: a outra versão deve estar pronta ou disponível rapidamente (cache).
4. Deixar a música terminar → próxima inicia automaticamente (a versão do modo atual já pré-carregada).
5. Modo vídeo em telas baixas/paisagem: todos os controles visíveis dentro da viewport; D-pad percorre tudo sem "sumir" da tela.
6. `LETRAS`: abrir em áudio e em vídeo; linha acompanha o tempo real; seek/pausa/play sincronizam; BACK fecha e restaura os controles.
7. Fila dinâmica continua sem duplicatas e sem congelar (comportamento anterior preservado).

---

## 6. Observação final

Os pontos 4, 5 e 7 de "pré-carregar em paralelo quando possível" respeitam uma limitação real da arquitetura atual: o módulo nativo yt-dlp (Chaquopy) executa **uma** requisição por vez e **substitui** a requisição anterior. Portanto, o "paralelismo" entre as 8 mídias é feito como **fila serializada em segundo plano com prioridade correta** (nunca disputando com a mídia atual), que é o paralelismo seguro que o executor permite — a mesma abordagem já usada nas correções anteriores para eliminar os cancelamentos em cascata. Letras (LRCLIB, HTTP puro) não passam pelo executor e rodam de fato em paralelo.
