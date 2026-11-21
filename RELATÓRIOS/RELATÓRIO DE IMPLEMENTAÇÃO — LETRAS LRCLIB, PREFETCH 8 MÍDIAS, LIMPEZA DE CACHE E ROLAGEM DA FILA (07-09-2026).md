# Relatório de Implementação — Letras LRCLIB, Prefetch Áudio+Vídeo, Limpeza de Cache e Rolagem da Fila

**Data:** 07/09/2026
**Escopo:** (1) sincronização/busca das letras do LRCLIB, (2) pré-carregamento definitivo de ÁUDIO + VÍDEO da música atual e das próximas 3, (3) limpeza automática de arquivos/cache (economia de armazenamento) e (4) correção do foco/rolagem da fila no Player (modo áudio e vídeo).
**Regra seguida:** nenhuma funcionalidade existente foi removida ou regredida — mudanças aditivas e cirúrgicas; áudio, vídeo, fila, autoplay, playlists, MusicBrainz, controles, foco e cache continuam funcionando.

---

## 1. Letras do LRCLIB — sincronização pela posição REAL + busca em múltiplas etapas

### Sincronização (Problema 1 — clipe com cena/edição diferente da faixa)
- **A letra nunca tem relógio próprio.** A linha ativa é derivada da **posição real da mídia** (`positionMs` do Player): `última linha cujo timestamp <= posição atual`. Pausa congela (a posição para), play continua da posição real, seek/volta trocam de linha imediatamente (componente `LyricsView.js` — mantido e auditado).
- **Nenhum deslocamento artificial** é aplicado para "encaixar" versões diferentes; nenhuma detecção de voz/canto foi adicionada (conforme o pedido).
- **Detecção de diferença de versão por duração** (novo em `lyricsService.js`):
  - A duração informada pelo LRCLIB é comparada com a duração da mídia reproduzida (`tolerância = máx(12s, 12%)`).
  - Registros com duração muito diferente têm a confiança reduzida e só são aceitos se nenhuma correspondência melhor existir.
  - Quando o registro aceito ainda diverge, o resultado carrega `durationMismatch: true` e `confidence` — o Player exibe a letra normalmente, mas nunca tenta forçar a sincronia de uma versão diferente.
- **Troca de música:** letra anterior descartada imediatamente; token por requisição (`lyricsReqIdRef`) impede que resposta atrasada da música A substitua a letra da B (mecanismo já existente, preservado).

### Busca (Problema 2 — LRCLIB "não encontra" letras que existem)
`queryLrclib` foi reescrito para **até 4 etapas controladas** (sem spam na API):
1. `/api/get` com artista + título identificados (MusicBrainz/parse — nunca o canal).
2. `/api/search` com a consulta principal (apenas esta etapa envia `duration`).
3. `/api/search` com variações normalizadas: artista sem `feat./ft.`, título limpo.
4. `/api/search` derradeiro (artista principal + título enxuto).

- **Normalização:** diferenças `feat./ft./featuring`, `Official Video/MV/Music Video`, espaços/pontuação — preservando marcadores que distinguem versão (`Live`, `Remix`, `Acoustic`, idioma, `Instrumental`).
- **Validação por confiança** (nova): similaridade de tokens entre o que foi pesquisado e o que retornou — `confiança = artista 45% + título 55%`, com penalidade por duração divergente. Abaixo de **62** o registro é rejeitado (nunca exibe a letra de outra música parecida). Entre candidatos, o de **duração mais próxima** da mídia (mesma versão) vence, preferindo letra sincronizada.
- **`duration` só restringe a primeira busca** — nas seguintes é omitida para o banco não esconder letras cuja versão tem duração diferente da mídia (a validação final compara as durações dos candidatos).
- **Cache mantido** (30 dias para acerto, 24 h para ausência) e dedupe de chamadas simultâneas; a busca continua **nunca lançando** e **nunca bloqueando a reprodução**.

---

## 2. Pré-carregamento definitivo — ÁUDIO + VÍDEO (música atual + próximas 3)

### Diagnóstico
A janela do prefetch **não podia depender do `lastMode`** e precisava provar (via logs) que as 8 mídias são tratadas. O executor nativo (Chaquopy/yt-dlp) continua aceitando **1 requisição por vez**, então o "paralelismo" seguro é uma **fila serializada em segundo plano com prioridade**, que nunca disputa com a mídia atual.

### O que foi feito (`src/services/prefetchService.js`)
- **A música ATUAL agora recebe as DUAS versões** na janela (antes só a oposta):
  - a versão em reprodução costuma já existir no cache do yt-dlp → a tarefa conclui como **CACHE HIT instantâneo** (nenhum download duplicado);
  - a versão oposta fica pronta para a troca imediata de modo.
- **Cada uma das próximas 3 músicas recebe áudio + vídeo** (a do modo em reprodução primeiro, para o autoplay; a oposta em seguida).
- Total: até **8 mídias preparadas** (7 tarefas do prefetch + a mídia que o Player já carregou/reproduz).
- **`lastMode` nunca decide o que é baixado** — apenas qual versão o autoplay inicia. O parâmetro `mediaType` continua sendo passado, mas apenas para ordenar a fila e iniciar a reprodução automática.
- **Logs que provam o comportamento** (formato pedido):
  - `[PREFETCH] ATUAL AUDIO → START`, `ATUAL VIDEO → START`, `FILA#1 AUDIO → START` … `FILA#3 VIDEO → START`;
  - `CACHE HIT`, `já pronto/sendo preparado`, `pronto`, `erro`, `cancelado`;
  - `[PREFETCH] Janela: N tarefa(s) — …` listando papéis e tipos.
- Regras preservadas: chave por `tipo:videoId` (estados independentes de áudio/vídeo), sem downloads duplicados, teto de armazenamento, qualidade de vídeo 720p–1440p, parada total da janela quando uma tarefa é substituída (correção de regressão anterior) e pausa anti-bloqueio após erros consecutivos do provedor.

---

## 3. Limpeza automática de arquivos e economia de armazenamento

### Serviço novo — `src/services/cacheMaintenanceService.js`
- **Registro por arquivo** (AsyncStorage): `{ key: "audio|video:<id>", videoId, type, filePath, fileSize, dateDownload, ultimoUso, usado, emReproducao }`.
- **Expiração de 3 dias:** arquivo que foi **utilizado** e fica **3 dias sem novo uso** → removido.
- **Versão pré-carregada e nunca usada:** vira candidata quando a faixa **sai da janela** (faixa atual + próximas 3 + 2 anteriores para o botão Anterior), com 1 h de segurança para não deletar/re-baixar durante navegação rápida; sem janela conhecida (abertura do app), a remoção só ocorre após 24 h.
- **Nunca remove:** arquivo em reprodução (`emReproducao`), arquivo em uso pelo player (caminho ativo), arquivo `ready`/`downloading` do prefetch e arquivo dentro da janela atual.
- **Logs** no formato pedido: `[CACHE] Verificando arquivos antigos...`, `[CACHE] Arquivo expirado (audio): …`, `[CACHE] Versão não utilizada (video): …`, `[CACHE] Limpeza concluída: N arquivo(s) removidos, X MB liberados.`
- A limpeza atinge **somente** `audio_cache`/`video_cache` (arquivos temporários de download/pré-carregamento) — nada de biblioteca/playlists/histórico.

### Exclusão física sem interromper a reprodução
- **Python (`python/ytdlp/cache.py` — novo):** `cleanup_cache()` remove somente arquivos cujo diretório-pai é `audio_cache`/`video_cache` e com extensões de mídia conhecidas — nunca caminhos arbitrários. Dispatch adicionado em `python/ytdlp/main.py` (`action == "cache_cleanup"`).
- **Kotlin (`YtDlpModule.kt`):** novo método `cleanupCache()` usando **`runQueuedPython`** — executa na MESMA fila do executor único, **sem cancelar** a requisição em andamento (diferente de `runPython`, que substitui). Um download de vídeo em andamento nunca é interrompido pela limpeza.
- **Bridge (`YtDlpBridge.js`):** novo `cleanupCacheFiles(files)`.

### Registro de uso e integração
- `mediaService.js`: `getAudioFile`/`getVideoFile` **registram** cada arquivo preparado; `playAudio` marca o arquivo como **utilizado/em reprodução** ao iniciar o som; o descarregamento libera a proteção. Exposição de `getActiveMediaFilePath()`.
- `Player.js`: o vídeo carregado é marcado como usado/protegido (`markMediaUsed`); ao trocar de música/sair do Player a proteção é liberada. A **verificação de cache roda em segundo plano** após cada carregamento, em intervalo periódico (10 min) enquanto o Player está aberto, e **ao abrir o aplicativo** (`App.js`, 15 s após iniciar, sem bloquear a abertura).
- Python: a rede de segurança das pastas subiu de 24 h para **7 dias** — a política fina (3 dias sem uso / versão não usada fora da janela) agora é do serviço JS, que conhece a janela de reprodução e o uso real.

---

## 4. Foco e rolagem da fila no Player (áudio e vídeo)

### Problema
No modo áudio (e em telas baixas no vídeo), itens da fila abaixo dos controles recebiam foco mesmo **fora da área visível**, obrigando o usuário a navegar por músicas invisíveis.

### O que foi feito (`src/screens/Player.js` + `FocusManager` existente)
- **Reutilização do sistema existente** (nenhum segundo sistema de foco): o FocusManager já executa `ensureVisible()` a cada mudança de foco (scroll dinâmico calculado pela posição real do elemento vs. viewport — nunca valor fixo) e já trata a regra de "foco chega ao primeiro elemento da página → conteúdo volta ao topo".
- **Reforço nas linhas da fila:** cada `queue-item-N` agora re-executa `ensureVisible()` ~60 ms após receber o foco (via `onFocus`), cobrindo o caso de o layout ainda não ter sido medido no instante exato do foco. Só age quando a linha **continua focada** e o scroll é realmente necessário — sem tremores, sem saltos e sem rolar ao focar qualquer elemento intermediário.
- Vale para **áudio** (ScrollView da página) e **vídeo** (ScrollView interna do HUD), nos dois sentidos do D-pad (↓ e ↑).
- Nenhum item é removido do foco (`display:none`/`opacity:0`/`pointerEvents`), e a fila continua com muitas músicas navegáveis.

---

## 5. Arquivos alterados/criados

| Arquivo | Tipo |
|---|---|
| `src/services/lyricsService.js` | alterado — busca em até 4 etapas + confiança + duração/versão |
| `src/services/prefetchService.js` | alterado — ATUAL + próximas 3 com ÁUDIO+VÍDEO, logs da janela |
| `src/services/cacheMaintenanceService.js` | **criado** — registro/expiração/limpeza do cache |
| `src/services/mediaService.js` | alterado — registro de arquivos, marcação de uso, arquivo ativo |
| `src/native/YtDlpBridge.js` | alterado — `cleanupCacheFiles()` |
| `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` | alterado — `cleanupCache()` sem cancelar download em andamento |
| `python/ytdlp/cache.py` | **criado** — exclusão segura de arquivos do cache |
| `python/ytdlp/main.py` | alterado — dispatch `cache_cleanup` |
| `python/ytdlp/stream.py` | alterado — rede de segurança das pastas 24 h → 7 dias |
| `src/screens/Player.js` | alterado — marcação/proteção de vídeo, limpeza periódica, rolagem das linhas da fila |
| `App.js` | alterado — verificação de cache ao iniciar o app |

Não foram tocados: fila/recomendações (`recommendationService`), playlists, MusicBrainz (`artistService`), busca, Telas Home/Search/Library/Profile e o sistema de áudio/vídeo em si.

---

## 6. Validação

- **Sintaxe:** Babel (preset do React Native) em **todos os 33 arquivos** de `src/` + `App.js` — **0 falhas**; `py_compile` em todos os módulos Python — **OK** (inclui o novo `cache.py`).
- **Lógica de similaridade/LRC:** testes unitários (cópia fiel das funções novas) — `6/6 PASS`: similaridade exata, `ILLIT` vs `ILLIT (아일릿)`, rejeição de artista errado (`HYBE LABELS`), artefatos de título, timestamps LRC com milissegundos e dedupe de timestamps.
- **Revisão de concorrência:** a limpeza entra na fila do executor nativo **sem cancelar** a requisição atual (novo `runQueuedPython`); prefetch e reprodução atuais continuam com prioridade absoluta.

### Testes manuais recomendados no aparelho (Android TV / celular)
1. **Letras:** música com clipe/editado — a letra acompanha a posição real (nunca adianta sozinha); seek/pausa/play corretos; troca rápida A→B→C sem letra errada; música difícil de achar agora encontrada pelas buscas alternativas; títulos parecidos não aceitos sem confiança.
2. **Prefetch:** com fila A–E, nos logs devem aparecer `ATUAL AUDIO/VIDEO → START` e `FILA#1..3 AUDIO/VIDEO → START` (8 mídias) tanto iniciando em ÁUDIO quanto em VÍDEO; autoplay e troca de modo usam a versão já pronta.
3. **Limpeza:** tocar só o áudio de algumas músicas → após saírem da janela, o vídeo não utilizado é removido (log `[CACHE] Versão não utilizada`); arquivos usados ficam até 3 dias sem novo uso; nada em reprodução/na janela é apagado.
4. **Fila/rolagem:** fila com 10+ músicas no modo áudio — navegar ↓/↑ e confirmar que a música focada está sempre visível, sem pulos; repetir no HUD do vídeo.

---

## 7. Observações finais

- O "paralelismo" do prefetch respeita o executor nativo único (1 requisição yt-dlp por vez): as 8 mídias são tratadas como **fila em segundo plano com prioridade** — a mesma estratégia que eliminou os cancelamentos em cascata das versões anteriores. Letras (LRCLIB, HTTP puro) rodam fora desse executor e sim em paralelo.
- A limpeza de arquivos depende do módulo nativo (Chaquopy), que é quem conhece e gerencia `audio_cache`/`video_cache`; a única alteração no Kotlin é **aditiva** (um método novo que não altera o fluxo de nenhuma operação existente).
- Os testes de comportamento (letra sincronizada em clipe com cena, prefetch de 8 mídias, limpeza e D-pad sobre a fila) precisam de validação física no aparelho com o novo APK — este ambiente não possui Android TV/device.
