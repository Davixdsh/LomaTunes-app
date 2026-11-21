# RELATÓRIO DE IMPLEMENTAÇÃO — SCROLL INTELIGENTE, FILA INTELIGENTE, CONTROLES DURANTE CARREGAMENTO, BARRA DE PROGRESSO E CAPAS (06-09-2026)

## Visão Geral

Evolução do LomaTunes sobre os sistemas já existentes (sem criar sistemas
duplicados), cobrindo:

1. Rolagem inteligente ao navegar pelo topo da página (Android TV / D-pad)
2. Fila dinâmica e inteligente — nunca repetir músicas na fila atual
3. Controles focáveis durante o carregamento + lembrar a última escolha
   Áudio/Vídeo
4. Barra de progresso interativa (seek por D-pad e toque)
5. Correção do carregamento das capas (qualquer formato preenche o espaço)

Todas as alterações foram feitas na camada JavaScript/React Native. Nenhum
arquivo de `android/` ou módulo nativo Kotlin foi alterado.

---

## 1. Rolagem Inteligente ao Navegar pelo Topo

### Problema
Ao navegar com ↑ pelo conteúdo rolado, o foco chegava ao primeiro elemento da
página sem que a tela acompanhasse até `scrollY = 0`: o primeiro botão podia
ficar parcialmente escondido e a navegação seguinte saltava para outro grupo
com a página desalinhada.

### Solução — `src/native/FocusManager.js`
A lógica foi implementada **dentro do sistema de foco existente** (nenhum
segundo sistema de navegação/scroll foi criado) e vale para qualquer tela que
use `ScrollView`/`FlatList` com `Focusable` + `scrollRef`/`scrollOffsetRef`
(Home, Library, Profile, Search, Player, fila e janela de playlists):

- **Borda superior (consume):** ao pressionar ↑ partindo do elemento mais
  acima do grupo atual com a página rolada (`offset > 0`), a página é rolada
  ao topo (`y = 0`) e a tecla é consumida — o foco só sai para o menu na
  próxima pressão, com a página já alinhada.
- **Chegada ao primeiro elemento:** quando a navegação ↑ escolhe um elemento
  que é o **mais acima do próprio grupo** (menor posição vertical entre os
  elementos registrados do mesmo grupo), o conteúdo é alinhado ao topo antes
  de fixar o foco; o `ensureVisible` continua responsável por garantir que o
  elemento fique totalmente visível.
- **Só quando faz sentido:** a rolagem ao topo acontece apenas em scroll
  **vertical**, somente quando o offset real é maior que zero e apenas quando
  o foco alcança a borda superior real — navegação entre elementos
  intermediários mantém o comportamento normal (sem saltos nem tremor).

Critérios de detecção usados (grupo, layout `pageY` com tolerância de linha,
alvo vertical compartilhado) fazem com que o movimento seja natural e sem
conflito com `scrollTo`/`scrollToOffset`.

---

## 2. Fila Dinâmica e Inteligente (sem repetição)

### Problema
Uma mesma música podia aparecer várias vezes nas recomendações da fila e, ao
fim da fila, o Player não tinha como continuar sozinho.

### Solução — `src/services/recommendationService.js`
- **Dedupe em DOIS níveis** (regra rígida da fila atual):
  - vídeo: `videoId`/URI (`vid:...`, `uri:...`, `title:...`);
  - música: `artista + título` normalizados (`musicIdentityKey`) — impede que
    a mesma música entre na fila em várias versões (Official, audio, lyric).
- **Nunca reutilizar IDs da sessão:** o Player mantém `playedKeysRef` (IDs já
  reproduzidos na sessão) e passa `blockedKeys` para as construções/extensões.
  Uma música que já tocou ou já está na fila atual é rejeitada antes de entrar
  (fila atual ≠ histórico: o histórico pode repetir, a fila não).
- **Fila dinâmica:** perto do fim, o Player estende a fila em segundo plano
  (janela de 5 restantes) e também após cada carregamento concluído
  (`isLoading` em falso), para sempre haver conteúdo à frente enquanto houver
  fonte.
- **Expansão gradual quando o artista tem poucas músicas:**
  1. mesmo artista do histórico do usuário;
  2. variações de busca do artista (relevância/popularidade);
  3. outros artistas do gosto do usuário (histórico/most played fora do
     artista atual);
  4. buscas ampliadas/músicas semelhantes.
  Cada nível respeita a dedupe da fila atual.
- **Fim da fila ≠ Player congelado:** o botão Próxima e o término natural da
  faixa (`didJustFinish`) agora, quando a fila acabou, **geram novas
  recomendações antes de continuar** (duas tentativas de extensão; apenas com
  a fonte realmente esgotada mostra aviso). A busca acontece em segundo plano
  e a interface continua responsiva.

### Player (integração)
- `markTrackPlayed` registra cada faixa efetivamente iniciada.
- `computeBlockedKeys` transforma "reproduzidas e fora da fila atual" em
  bloqueadas para recomendações.
- `maybeExtendQueue` foi serializado (promessa única) e aceita `force`,
  retornando a quantidade adicionada — usado pelo `next()` sem congelamento.
- Áudio e vídeo usam **a mesma fila** (nenhuma fila separada por modo).

---

## 3. Controles Focáveis Durante o Carregamento + Último Modo Áudio/Vídeo

### `src/components/PlayerControls.js`
- O estado de **carregamento não remove mais os controles da árvore de foco**:
  `focusable` e os `TouchableOpacity` agora dependem apenas de `disabled`
  (modal/janela aberta), nunca de `isLoading`.
- Durante o carregamento o usuário pode navegar até qualquer controle
  (voltar, anterior, play/pause, próximo, áudio/vídeo) com D-pad/controle
  remoto; cada ação trata internamente a mídia ainda não pronta:
  - play/pause ignora com segurança enquanto `isLoading`;
  - próximo/anterior/áudio-vídeo funcionam normalmente (a troca cancela a
    requisição em andamento e prepara a nova mídia).

### `src/services/mediaService.js`
- Persistência da última escolha entre **ÁUDIO e VÍDEO** no AsyncStorage:
  `getLastMediaTypePreference()` / `saveMediaTypePreference()`.
- O Player consulta a preferência ao abrir uma música/busca (não pergunta de
  novo) e salva a cada mudança manual do modo.
- A preferência vale também para as músicas automáticas da fila (a próxima
  mídia carrega no mesmo modo da atual — o modo não muda sozinho).

---

## 4. Barra de Progresso Interativa (áudio e vídeo)

### `src/screens/Player.js`
- A barra virou um elemento **focável** do grupo `player`
  (`id="player-seek-bar"`), navegável pelo D-pad e por toque, funcionando
  igual em áudio e vídeo:
  - `←` / `→` na barra focada: **ajustam a posição** (pré-visualização com
    passo proporcional à duração, mínimo 5 s);
  - `OK`: **confirma** o seek na posição pré-visualizada;
  - toque em qualquer ponto da barra: converte a coordenada X em tempo e
    aplica o seek na hora;
  - o tempo exibido e o preenchimento acompanham a pré-visualização sem
    perder o foco nem voltar para outro controle;
  - enquanto a duração não é conhecida a barra permanece em estado neutro
    (carregando) e fica utilizável assim que a duração chega.
- O seek é aplicado ao player correto: vídeo local
  (`videoRef.setPositionAsync`) ou áudio global (`mediaService.seekTo`).

---

## 5. Correção do Carregamento das Capas

### `src/components/TrackArtwork.js` (novo componente compartilhado)
- **Qualquer formato original** (16:9, 4:3, 1:1, vertical, horizontal, muito
  larga/alta) é exibido **completamente dentro do espaço reservado**, sem
  cortes (`cover`) nem overflow: usa comportamento equivalente a
  `resizeMode: "stretch"`, comprimindo/esticando quando necessário.
- **Fallback robusto de URLs:** se a capa falhar, tenta outras candidatas
  (thumbnail normalizado do YouTube a partir do `videoId` etc.) e, se nenhuma
  carregar, mostra o placeholder — o componente nunca quebra nem desaparece.
- Aplicado nos pontos que exibem capas: `Player.js` (arte grande),
  `MusicCard.js`, `PlaylistItem.js`, `Search.js` (resultados) e `Home.js`
  (Meu Mix). Não foram criados sistemas paralelos de imagem.

---

## Testes / Verificação

- Sintaxe de todos os arquivos alterados validada com Babel (preset React +
  Flow): 30 arquivos OK.
- Fluxos revisados estaticamente:
  1. Home → navegar pelo menu → ↑ várias vezes até o topo → página alinhada
     em `scrollY = 0` e primeiro elemento totalmente visível. ✅ (lógica)
  2. Fila: música termina → próximo item toca; fim da fila → novas
     recomendações são geradas automaticamente antes de continuar. ✅ (lógica)
  3. Nenhuma música repetida na mesma fila (dedupe por vídeo e por música). ✅
  4. Controles focáveis com mídia carregando; escolha áudio/vídeo lembrada. ✅
  5. Barra de progresso focável: ← → ajusta, OK confirma, toque aplica. ✅
  6. Capas de qualquer formato preenchem o espaço; falha cai para fallback. ✅

Observação: os fluxos de D-pad/controle remoto devem ser conferidos no
aparelho Android TV com o APK desta build (foco + scroll + fila contínua).

---

## Arquivos Alterados / Criados

### Criados
- `src/components/TrackArtwork.js`

### Modificados
- `src/native/FocusManager.js` — rolagem inteligente ao topo (borda superior
  + chegada ao primeiro elemento do grupo), usando o sistema de foco atual.
- `src/services/recommendationService.js` — dedupe por vídeo E por música,
  `blockedKeys`, expansão gradual em 4 níveis.
- `src/services/mediaService.js` — persistência da última escolha
  áudio/vídeo (AsyncStorage).
- `src/screens/Player.js` — fila dinâmica sem congelar no fim, marcação de
  reproduzidas, prefetch após o carregamento, barra de progresso interativa
  (D-pad + toque), preferência de mídia, capa com TrackArtwork.
- `src/components/PlayerControls.js` — controles permanecem focáveis durante
  o carregamento (ações seguras).
- `src/components/MusicCard.js` / `src/components/PlaylistItem.js` /
  `src/screens/Search.js` / `src/screens/Home.js` — capas com TrackArtwork
  (stretch + fallback).
- `src/components/RemoteControlProvider.js` — chamadas assíncronas de
  next/previous protegidas (sem rejeição não tratada).

### Não modificados
- `android/` (YtDlpModule.kt, RemoteControlModule.kt etc.) — nenhuma mudança
  nativa.
- Sistemas de fila/pré-carga existentes foram **melhorados**, não duplicados
  (`prefetchService.js` continua gerenciando as próximas 3 mídias; a fila pode
  ser maior que a janela de pré-carga).

---

## Build
Executado `./apk-generate.sh` (incremento de versão, build Gradle local e
envio do APK), conforme fluxo padrão do projeto.
