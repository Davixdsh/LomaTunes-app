# Relatório de Correção — Reprodução, Pesquisa, Logs e Navegação (05-11-2026)

Branch: `ytdlp` • Projeto: LomaTunes Mobile (Expo Prebuild + Android/Kotlin + Chaquopy/Python + yt-dlp + ExoPlayer)

---

## 1. Causas encontradas

| # | Sintoma | Causa real |
|---|---------|------------|
| 1 | Versão de estúdio inconsistente (ora Topic, ora clipe/cover) | `normalizeName()` remove hífens (`"Artista - Topic"` → `"artista topic"`), mas a validação de canal Topic aplicava o regex `^(.+?)\s*-\s*topic$` **depois** da normalização. Nenhum canal Topic era reconhecido; a busca progressiva caía sempre no fallback do vídeo original (gastando até 5 buscas). |
| 2 | Mesma música resolvia para versões diferentes | `progressiveSearch` aceitava **qualquer** candidato do YouTube Music sem validar canal/artista e retornava o primeiro com score ≥ 80, sem avaliar os demais. Além disso, 5 tentativas com termos entre aspas (`"Topic" "Provided to YouTube by"`) retornavam quase sempre vazio → lentidão. |
| 3 | Videoclipes não funcionavam | `streamService.getVideoStream()` chamava `resolveAudioSource(url, trackMeta)` (string no lugar da faixa) e passava o **objeto** retornado como se fosse URL para `getStream`. Ou seja, o modo vídeo usava a resolução de áudio e quebrava a extração. |
| 4 | VÍDEO mostrava vídeo estático/áudio | O Player extraía o stream de vídeo de `track.uri` — que, vindo do YouTube Music, é o vídeo Topic (capa estática). Nunca pesquisava o clipe oficial no YouTube normal. |
| 5 | Pesquisa sem resultados / só após sair e voltar | `search.py` montava `https://music.youtube.com/search?q={query}` **sem `quote()`**: espaços/`&`/acentos quebravam a busca. Na tela, os resultados eram limpos antes da resposta e a atualização que chegava com a tela congelada em segundo plano (`react-native-screens`) não era reaplicada ao voltar o foco. |
| 6 | Próxima música só era preparada quando a atual terminava | O módulo nativo executa UMA requisição por vez; quando busca/troca de faixa cancelava uma tarefa do prefetch, o `CANCELLED` era contado como erro. Após 2 erros o prefetch ficava **desativado para sempre** e não havia retry. |
| 7 | Fila do Player: foco andava, tela não acompanhava | `queue.slice(0, 50).map(renderQueueItem)` passava o **array** como 3º argumento (`scrollProps`). As linhas de áudio ficavam sem `scrollRef`, então `FocusManager.ensureVisible()` não tinha o que rolar. |
| 8 | Perfil sem conteúdo inferior / sem diagnóstico | Não existia seção de logs nem controles focáveis abaixo do botão de conta, portanto não havia o que rolar com o D-pad. |

---

## 2. Arquivos alterados

### Novos
- `src/services/diagnosticsService.js`

### Modificados
- `src/services/audioSourceService.js` — identificação de estúdio determinística + resolução de videoclipe.
- `src/services/streamService.js` — correção de assinatura/fluxo de áudio e vídeo.
- `src/services/prefetchService.js` — retry, erros, vídeo separado, timings monotônicos.
- `src/services/mediaService.js` — reutilização de URL pré-buscada + logs de yt-dlp/streaming/player.
- `src/services/searchService.js` — instrumentação e timings monotônicos.
- `src/screens/Player.js` — clipe oficial no modo vídeo, prefetch, rolagem da fila, logs.
- `src/screens/Profile.js` — seção "Diagnóstico e Logs" + rolagem/foco.
- `src/screens/Search.js` — resultados reaplicados ao foco, sem limpar a lista, chaves únicas, logs.
- `python/ytdlp/search.py` — query do YouTube Music codificada com `quote()`.

Nenhum arquivo nativo (Kotlin/Gradle) precisou ser alterado: `searchTyped` já existe e o Python já recebe `type`.

---

## 3. O que foi feito

### 3.1 Áudio — versão de estúdio consistente
- Detecção de Topic no **nome original** do canal (`"Artista - Topic"`, `"Artista - Topic (1)"`).
- Classificação de canal: `topic` > `vevo` > `official` > `artist` > `label` > `unknown`, comparando com o **artista identificado** (nunca com o canal do YouTube como fonte). Tolera `"StrayKidsVEVO"`, `"The Weeknd"`, acentos e espaços.
- Rejeita variações não pedidas: live, cover, remix, sped up/slowed/nightcore/8D, karaoke/instrumental, dance practice, reaction etc. Se o usuário buscou a versão (ex.: título com "Live"), ela é permitida.
- Exige confirmação de artista **e** similitude de título **e** duração compatível (diferença máx. 90 s; pontuação maior para ≤ 3 s).
- Seleção **determinística**: avalia todos os candidatos da estratégia e escolhe o maior score (empate → primeiro). Não retorna mais no primeiro ≥ 80.
- Estratégias reduzidas de 5 para 3 (`YouTube Music` → `YouTube Topic` → `YouTube oficial`), com parada antecipada apenas quando já é Topic do artista com título ≥ 90% idêntico.
- Atalho: se a faixa já veio de um canal Topic do artista, reutiliza sem nova busca.
- Fallback: sem candidato confiável, usa o áudio do vídeo original (nunca cover/apresentação).

### 3.2 Vídeo — videoclipe oficial
- Novo `resolveVideoSource(track)` no `audioSourceService` (sem duplicar arquitetura):
  - reutiliza a faixa **somente** se ela já é videoclipe oficial (canal oficial/VEVO + marcador "official video");
  - canal Topic **nunca** é aceito como clipe;
  - pesquisa no YouTube normal (`type: 'video'`), priorizando canal oficial/VEVO e marcadores de clipe;
  - cache próprio (não compartilha com áudio) e fallback para o vídeo da faixa.
- `streamService.getVideoStream` agora resolve o clipe e só então extrai a URL; `getAudioStream` idem para áudio. Ambos aceitam faixa **ou** URL.
- Player: modo vídeo resolve o clipe antes da extração, reutiliza a URL pré-buscada quando válida, invalida o cache pela URL realmente usada e registra logs.
- Qualidade: piso 720p e teto ~2K (1440p) — o seletor do yt-dlp já garantia o piso; o Player/prefetch passaram a pedir `1440p` em vez de `720p` (que limitava o teto).

### 3.3 Diagnóstico e Logs
Novo `diagnosticsService`:
- Categorias: `SEARCH`, `IDENTIFICATION`, `YTDLP`, `STREAMING`, `PLAYER`, `PREFETCH`, `UI`.
- Durações com **relógio monotônico** (`performance.now()`, fallback controlado), nunca `Date.now()`.
- Persistência em AsyncStorage com **rotação** (máx. 500 registros, descarta os mais antigos) e gravação com debounce.
- Sanitização: remove tokens/cookies/credenciais/assinaturas e reduz URLs a origem + caminho (sem query).
- API: `logEvent`, `startOperation().success/fail/warn`, `getLogs(filtro)`, `getLogsText`, `clearLogs`, `reloadLogs`, `onDiagnosticsChange`.
- Instrumentação: busca (fonte, cache, contagem, duração), identificação (candidatos rejeitados, canal aceito, score), yt-dlp (extração local + duração), streaming (URL obtida/falha, cache/prefetch), player (URL entregue, início da reprodução, total, falhas e 403), prefetch (janela, tarefa, retry, URL pronta) e UI (resultados exibidos).

### 3.4 Perfil
- Seção **"Diagnóstico e Logs"** no fim da página: contador, filtros por categoria, `Atualizar`, `Copiar`, `Limpar` (com confirmação) e detalhes expansíveis por registro.
- Todas as linhas e chips são `Focusable` com `scrollRef`/`scrollOffsetRef` da página → o D-pad rola o conteúdo.
- `paddingBottom` maior e barra de rolagem persistente.
- `Copiar` usa o Clipboard do React Native quando disponível e cai para o compartilhamento nativo caso o build não exponha a API (nenhuma dependência nova).

### 3.5 Pesquisa
- `search.py`: query do YouTube Music codificada (`quote`) — corrige buscas com espaço/`&`/acentos.
- Tela: não apaga mais os resultados antes da resposta; a resposta é guardada como "último resultado" e **reaplicada ao recuperar o foco** (cobre o congelamento de tela em segundo plano), sem remontar a tela e sem sobrescrever buscas novas (`requestId`).
- `keyExtractor` único (`id/uri + índice`) evita itens duplicados não renderizados.
- Tempos de busca e exibição registrados em `UI`/`SEARCH`.

### 3.6 Prefetch
- `schedulePrefetch` chamado pelo Player assim que a faixa começa a tocar.
- Cancelamento por outra requisição **não** conta como erro e **reagenda** a janela (4 s, até 3 tentativas).
- Erros reais só pausam a janela até a próxima tentativa — nunca desativam o prefetch para sempre.
- Vídeo pré-carregado com `resolveVideoSource` (clipe oficial), separado do áudio.
- Ordem: áudio da faixa atual (cache hit) → próximas 3 (áudio + vídeo) → vídeo da faixa atual (não atrasa as próximas).
- `mediaService.playAudio` reutiliza a URL pré-buscada quando ainda válida, evitando nova extração.

### 3.7 Fila do Player
- Corrigido o `map` que passava o array como `scrollProps`: as linhas de áudio voltaram a ter `scrollRef`, e o foco rola a página.
- Foco (contorno) e faixa em reprodução continuam estados distintos; nenhuma rolagem é disparada sem foco real (a segunda passada só age se a linha ainda estiver focada).

---

## 4. Testes executados

| Verificação | Resultado |
|-------------|-----------|
| Parse JS/JSX (`@babel/parser`) dos 9 arquivos alterados/novos | OK |
| `python3 -m py_compile search.py main.py stream.py` | OK |
| Harness isolado de `classifyChannel` (16 casos reais: Topic, Topic (1), VEVO colado, gravadora, programa de TV, artista errado) | OK |
| Harness de `evaluateCandidate`/`selectBestCandidate` (10 candidatos de áudio) | Topic exato aceito (110); live/sped up rejeitados; canal aleatório rejeitado; artista errado rejeitado; duração incompatível rejeitada; vídeo original rejeitado; gravadora aceita só com título+artista+duração |
| Determinismo (mesmos candidatos em ordem diferente) | Mesma escolha (Topic, score 110) |
| Modo vídeo | Topic rejeitado (`canal-topic-nao-e-clipe`); VEVO/oficial aceitos; canal aleatório rejeitado |
| `git diff --check` | Sem erros de whitespace |

### Limitações (não validado)
- **Não há dispositivo Android, build Expo nem Chrome neste ambiente.** Não foi possível executar reprodução real, D-pad, cópia para clipboard nem medir tempos no aparelho.
- Os limiares de score foram validados com cenários sintéticos; podem precisar de ajuste fino com o catálogo real.
- Não há suíte de testes automatizados no repositório (0 arquivos de teste detectados).

---

## 5. Pendências e próximos passos
1. Rebuild do APK (a alteração em `python/ytdlp/search.py` exige novo APK; o JS pode ir por Metro/dev build).
2. Validar no aparelho: clipe oficial no modo vídeo, troca áudio↔vídeo preservando ~2 s de posição, rolagem da fila e do Perfil com D-pad, cópia/limpeza dos logs.
3. Ajustar limiares de identificação se aparecerem falsos negativos no catálogo real.
4. Opcional: migrar "Copiar" para `expo-clipboard` (dependência nova não adicionada); hoje usa Clipboard do RN com fallback de compartilhamento.

---

## 6. Compatibilidade
- Preservados Expo Prebuild, Android/Kotlin, Chaquopy, Python, yt-dlp e ExoPlayer.
- Nenhuma funcionalidade removida; nenhum serviço duplicado (a resolução de vídeo reutiliza os helpers de identificação existentes).
- O módulo nativo continua com uma requisição por vez; o prefetch agora se adapta a isso em vez de desistir.
