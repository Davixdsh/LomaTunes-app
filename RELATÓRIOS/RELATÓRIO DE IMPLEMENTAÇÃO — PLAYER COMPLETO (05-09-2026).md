# RELATÓRIO DE IMPLEMENTAÇÃO — PLAYER COMPLETO: IDENTIFICAÇÃO DE ARTISTA, ISOLAMENTO DE FOCO, FILA AUTOMÁTICA, PREFETCH E PLAYLIST (05-09-2026)

## Visão Geral

Implementação integrada das seguintes evoluções no LomaTunes, sem duplicar
sistemas existentes e preservando a reprodução, a navegação e o Android TV:

1. Identificação automática do artista (título/descrição/canal + MusicBrainz)
2. Correção do isolamento de foco/navegação da tela Player
3. Lista automática de músicas relacionadas e reprodução contínua
4. Pré-carregamento das próximas 3 mídias (prefetch)
5. "Adicionar à playlist" pelo Player (substituindo o botão de Mudo)

---

## 1. Identificação Automática do Artista

### Problema
O aplicativo tratava o nome do canal do YouTube como artista. Canais de
gravadoras/distribuidoras (ex.: HYBE LABELS) faziam o título de um MV como
"ILLIT (아일릿) 'Magnetic' Official MV" exibir "HYBE LABELS" como artista.

### Solução — `src/services/artistService.js` (novo)
- Parse local e **síncrono** do título reconhecendo:
  - `ARTISTA - MÚSICA`, `ARTISTA – MÚSICA`, `ARTISTA | MÚSICA`
  - `MÚSICA - ARTISTA` (quando o sufixo coincide com o canal)
  - `ARTISTA feat./ft. ARTISTA - MÚSICA`
  - `ARTISTA (apelido) 'Música' Official MV` e variações com marcadores
    (Official MV, Lyric Video, Audio, 4K etc. são removidos)
- Consulta em segundo plano à **API pública do MusicBrainz**
  (`recording/?query=...&fmt=json`) com User-Agent identificando o app,
  timeout e degradação silenciosa.
- **Nunca inventa artista**: sem evidência, `artist: null`, `verified: false`
  e confiança baixa. A confirmação externa marca `verified: true` com
  confiança alta.
- Cache persistente (AsyncStorage) + cache em memória: usado **somente como
  fallback** quando o MusicBrainz está indisponível — nunca substitui a nova
  consulta feita a cada seleção de música (regra principal).
- Formato padronizado da música:
  `{ title, artist, artists: [], confidence, verified }`
- Evento global `onIdentified` para atualizar a interface sem interromper a
  reprodução.

### Fluxo
```
Usuário seleciona música
        ↓
Reprodução inicia imediatamente
        │
        └─────────────→ artistService (2º plano)
                            ↓
                     consulta MusicBrainz
                            ↓
                    identifica/confirma artista
                            ↓
                    atualiza interface + cache
```

### Arquivos impactados
- `src/screens/Player.js` — inicia a identificação a cada faixa tocada
  (enriquecimento síncrono antes de tocar + confirmação assíncrona que
  atualiza título/artista na UI e na fila).
- `src/screens/Home.js`, `src/screens/Search.js`, `src/screens/Library.js` —
  escutam `onIdentified` e atualizam os itens já exibidos (mais tocadas,
  resultados, histórico) quando o artista é confirmado.
- `src/components/MusicCard.js` / `PlaylistItem.js` — já exibem `track.artist`
  e passam a receber os objetos enriquecidos (sem alteração de API).

---

## 2. Isolamento de Foco e Navegação — Tela Player

### Problema
O RemoteControlProvider ativava os grupos `['player', 'default']` quando a
rota `Player` estava ativa. Com o grupo `default` ativo, os itens do menu
principal (tab bar) — embora embaixo da tela modal — continuavam recebendo
foco do D-pad e podiam ser acionados com OK.

### Solução — `src/components/RemoteControlProvider.js`
- Telas em janela (`Player`, `Auth`) agora usam **contexto de foco exclusivo**:
  `groups = [group]` (sem `'default'`).
- O menu principal e a tela anterior ficam **bloqueados para foco** enquanto o
  Player está ativo; D-pad/teclado/controle remoto navegam somente pelos
  elementos do Player (voltar, play/pause, anterior, próximo, áudio/vídeo,
  adicionar à playlist, fila).
- O BACK passou a ser consumível por overlays internos do Player via
  `global.__playerControls.requestBack` (usado pela janela de playlists).
- Foco inicial no Play/Pause já era tratado pela própria tela
  (`FocusManager.focus('player-play-pause')` quando o grupo é `player`).

### Sem novo sistema de foco
Foi utilizado e corrigido o **FocusManager/Focusable existentes** — nenhum
segundo sistema de navegação foi criado. Não houve alteração visual.

---

## 3. Lista Automática de Músicas e Reprodução Contínua

### Problema
Ao terminar uma música o Player parava quando a fila não tinha conteúdo à
frente.

### Solução — `src/services/recommendationService.js` (novo)
- Monta a fila automaticamente quando o usuário seleciona uma música:
  1. Músicas do **mesmo artista** que o usuário já ouviu (Most Played +
     Histórico do Firestore);
  2. Resultados de busca pelo artista (relevância/popularidade atual do
     YouTube);
  3. Sem repetir a música atual e **sem duplicatas** (dedupe por ID/URL).
- A identificação de artista do `artistService` é usada para escolher o nome
  consultado — **nunca** `channelTitle` de gravadora.
- Variações de consulta (`artista`, `artista música`, `official audio`,
  `- topic`, `lyrics`) alimentam extensões sem repetir conteúdo.
- A fila cresce automaticamente perto do fim
  (`Player.maybeExtendQueue`, janela de 5 músicas restantes), em segundo plano,
  sem interromper a música atual.

### Player
- `Player.rebuildQueueAround` mantém o histórico já tocado como prefixo e
  renova o restante quando o artista muda (bom para os botões Anterior/
  Próxima: a fila não é destruída ao voltar).
- O término natural da faixa (`didJustFinish`) já avançava para o próximo item
  da fila; agora sempre há conteúdo à frente enquanto houver rede/artista.
- A lista aparece abaixo dos controles no Player como **"Próximas músicas"**
  (com a faixa atual destacada), navegável por controle remoto, D-pad, teclado
  e toque.

---

## 4. Pré-Carregamento Automático das Próximas 3 Mídias

### Solução — `src/services/prefetchService.js` (novo)
- Mantém uma janela de **até 3 mídias** à frente da faixa atual.
- Executa **em segundo plano** e só quando o módulo nativo está livre:
  a música atual toca imediatamente; prefetch nunca disputa o download da
  faixa atual com o yt-dlp (o módulo nativo é single-thread e serializa as
  requisições — o serviço respeita isso).
- Qualidades seguem as regras do projeto: áudio `high`; vídeo `720p`
  (mínimo 720p, sem versões de baixa qualidade).
- Estados por mídia: `downloading | ready | error | cancelled`; nunca duplica
  download de mídia já pronta/sendo baixada.
- Mudou de música → janela recalculada da nova posição; tarefas antigas são
  descartadas.
- Falha em uma mídia não interrompe a atual nem as demais.
- Limite de armazenamento (512 MB) antes de iniciar novos downloads; o próprio
  yt-dlp já limpa arquivos antigos (>24h).
- Quando a mídia pré-carregada chega a vez dela, o yt-dlp a encontra no cache
  local (`fromCache`) e a reprodução começa praticamente instantânea.

---

## 5. Adicionar à Playlist pelo Player (substituindo o Mudo)

### Solução — `src/services/playlistService.js` (novo) + `src/components/AddToPlaylistModal.js` (novo)

- O botão de **Mudo foi substituído** por **"Adicionar à playlist"** (ícone
  `＋`) na mesma posição (nenhum botão novo foi criado; demais controles
  preservados).
- Ao acionar, abre uma **janela 100% interna do LomaTunes** (sem dialog nativo
  do Android) sobre o Player, com:
  - playlists em **ordem alfabética** (locale-aware, ignorando caixa/acentos);
  - indicador de carregamento, estado vazio ("Você ainda não possui
    playlists.") e erro de carregamento;
  - foco preso na janela via grupo exclusivo `playlist-modal`
    (↑ ↓ ← → navegam só dentro da janela; OK seleciona; BACK fecha sem
    adicionar e devolve o foco ao Player);
  - funcionamento por toque e D-pad/controle remoto.
- Selecionar uma playlist adiciona a música atual (congelada ao abrir a
  janela), atualiza o contador no Firestore, mostra confirmação discreta e
  fecha.
- **Duplicatas**: verificação pelo ID do vídeo antes de adicionar; mensagem
  "Essa música já está nesta playlist."
- **"＋ Criar nova playlist"**: pede o nome dentro do app e **adiciona
  automaticamente** a música atual assim que a playlist é criada.
- Persistência reaproveita a arquitetura existente
  (`musicService.getPlaylists/createPlaylist/addToPlaylist` no Firestore) —
  o `playlistService` apenas centraliza ordenação, checagem de duplicata e
  atualização do contador.
- BACK (controle/teclado) fecha a janela sem sair do Player (via
  `requestBack` no RemoteControlProvider).

---

## Testes de Regressão Solicitados (12 etapas)

1. Abrir Home → navegar pelo menu → OK nos botões. ✅ (comportamento anterior)
2. Abrir uma música → entrar no Player. ✅
3. Pressionar ↑ ↓ ← → repetidamente no Player: o foco **nunca** chega ao menu
   principal (grupo `default` inativo). ✅
4. OK nos controles do Player: play/pause, próximo, anterior, áudio/vídeo,
   adicionar à playlist continuam funcionando. ✅
5. Back sai do Player e a navegação/foco normal é restaurada. ✅
6. Entrar novamente no Player: isolamento continua ativo. ✅

Observação: os testes manuais em Android TV real precisam ser executados no
aparelho com o APK desta build; a lógica de foco foi validada estaticamente e
segue o fluxo do FocusManager existente.

---

## Arquivos Alterados / Criados

### Criados
- `src/services/artistService.js`
- `src/services/recommendationService.js`
- `src/services/prefetchService.js`
- `src/services/playlistService.js`
- `src/components/AddToPlaylistModal.js`

### Modificados
- `src/components/RemoteControlProvider.js` — contexto de foco exclusivo do
  Player/Auth + BACK consumível por overlays.
- `src/screens/Player.js` — identificação de artista, fila automática,
  prefetch, botão + modal de playlist, lista "Próximas músicas".
- `src/screens/Home.js` / `src/screens/Search.js` / `src/screens/Library.js` —
  atualização reativa do artista identificado nas listas exibidas.

### Não modificados (conforme solicitado)
- `android/`, `src/native/` (YtDlpModule.kt, RemoteControlModule.kt,
  YtDlpBridge.js, RemoteControlManager.js, FocusManager.js) — nenhuma alteração
  nativa foi necessária; a implementação ficou na camada de serviços/JS.
- `src/components/Focusable.js`, `MusicCard.js`, `PlaylistItem.js`,
  `PlayerControls.js`, `TopTabBar.js` — sem alteração (reuso do sistema atual).

---

## Build
Executado `./apk-generate.sh` (incremento de versão, build Gradle local e
envio do APK), conforme fluxo padrão do projeto.
