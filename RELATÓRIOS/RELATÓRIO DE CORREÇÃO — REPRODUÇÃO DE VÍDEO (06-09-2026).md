# RELATÓRIO DE CORREÇÃO — REPRODUÇÃO DE VÍDEO (06-09-2026)

## Visão Geral

O áudio continuava funcionando normalmente, mas o modo **VÍDEO** deixou de
carregar/reproduzir corretamente. Este relatório documenta o diagnóstico do
fluxo completo (Player → mediaService → YtDlpBridge → YtDlpModule.kt →
Python/yt-dlp → arquivo local → player de vídeo), a causa identificada, o que
foi alterado e como o resultado foi validado.

**Regra respeitada:** o fluxo de **áudio não foi alterado** — permanece
exatamente como estava (download do arquivo m4a/AAC local pelo próprio
yt-dlp). Todas as mudanças são exclusivas do caminho de vídeo.

---

## 1. Diagnóstico — Causa do Problema

### Como o vídeo é obtido hoje (arquitetura real do projeto)

Desde as alterações de 01/09 (`6b56056`), o modo vídeo **não usa mais
streaming de URL** (que sofria HTTP 403 no ExoPlayer com User-Agent genérico):
`Player.js → mediaService.getVideoFile(track.uri, '720p')` pede ao módulo
nativo (`YtDlpModule.getVideoFile`) que execute, no Python embarcado
(`stream.py → get_video_file`):

1. baixe `bestvideo` (H.264/mp4, 720p–1440p) **+** `bestaudio` (m4a) em
   streams DASH separadas;
2. faça o **merge em UM arquivo MP4** com o ffmpeg embarcado no APK;
3. só então devolva o caminho do arquivo para o `<Video>` do expo-av tocar.

O áudio usa o mesmo conceito, porém com um arquivo **bem menor** (uma única
stream de áudio m4a, sem merge).

### Ponto de falha do vídeo

O caminho de arquivo de vídeo era **frágil e com pouquíssimo fallback**:

- `get_video_file` tentava **uma única estratégia** (merge DASH 720p com o
  cliente padrão do yt-dlp);
- o fallback para arquivo único progressivo (áudio+vídeo sem merge) só era
  tentado quando a mensagem de erro **parecia** bloqueio (403/bot/captcha) —
  qualquer outra falha do merge (formato indisponível, restrição específica
  do cliente, rede instável no download DASH grande) encerrava o vídeo com
  erro;
- em várias redes/roteadores o download DASH **completo** via cliente
  web/tv é restringido pelo YouTube (HTTP 403, "Sign in to confirm you're
  not a bot") — inclusive com mensagens que o `_looks_blocked` antigo não
  cobria — enquanto a stream **somente de áudio** (arquivo pequeno) continua
  passando. Por isso o sintoma era: **áudio OK, vídeo não carrega**.

### O que agravou a percepção nas últimas alterações do Player

O Player em si (trecho de `loadAndPlay`, uso de `getVideoFile`, renderização
do `<Video>` com `file://`) está **idêntico** entre as duas últimas builds —
auditoria feita arquivo a arquivo. O que mudou recentemente e **expôs** o
ponto frágil:

- **Lembrar a última escolha Áudio/Vídeo:** depois que o usuário usa VÍDEO
  uma vez, as próximas músicas (inclusive as automáticas da fila) já abrem
  direto no modo vídeo — antes isso só acontecia quando o usuário tocava no
  botão, deliberadamente e com menos frequência;
- **Fila automática + pré-carga das próximas 3 mídias em modo vídeo:** o
  módulo nativo executa **UMA requisição por vez** (qualquer nova requisição
  substitui/cancela a anterior, por design do `YtDlpModule`), então o
  download completo de um vídeo (que demora bem mais que o áudio) fica
  exposto a cancelamentos/esperas e a qualquer falha do provedor no meio do
  caminho;
- O `getVideoFile` só entrega o arquivo **após o download inteiro + merge**,
  ou seja: enquanto a estratégia única falha ou demora, a tela permanece em
  "Preparando vídeo (download local)…" sem nunca chegar ao primeiro frame.

**Arquivo que causava o problema:** `python/ytdlp/stream.py`
(função `get_video_file` e auxiliares `_video_file_opts`/`_progressive_opts`).

**Arquivos auditados e mantidos (sem mudança de fluxo):**
`src/screens/Player.js`, `src/services/mediaService.js`,
`src/native/YtDlpBridge.js`, `android/.../YtDlpModule.kt` — confirmado que o
pedido ao nativo (ação `video_file`, qualidade `720p`) e a reprodução do MP4
local continuam corretos.

---

## 2. O que foi alterado

### `python/ytdlp/stream.py` — somente o caminho de VÍDEO

`get_video_file` agora usa uma **escada de tentativas** (a primeira mantém a
qualidade preferida; as seguintes só entram quando a anterior falha):

1. **Merge DASH 720p–1440p → MP4 (cliente padrão do yt-dlp)** — inalterado;
   mantém a regra mín. 720p / máx. 1440p, H.264 (avc1) + m4a/AAC, ffmpeg
   embarcado;
2. **Mesmo merge, mesma resolução, forçando o cliente `android`** — em várias
   redes o cliente web/tv é restringido para downloads DASH grandes; o
   contexto de aplicativo Android costuma continuar liberado **sem perda de
   qualidade** (não é um downgrade para baixa resolução);
3. **Último recurso: arquivo único progressivo (áudio+vídeo no mesmo
   arquivo, sem DASH e sem merge) via cliente `android`** — agora é tentado
   para **qualquer** falha do merge (não apenas quando o erro "parecia
   bloqueio"). O vídeo toca (imagem + áudio) mesmo que em resolução menor,
   em vez de nunca carregar;
4. **Erros irreversíveis** (vídeo removido/privado/URL inválida) retornam
   imediatamente, sem tentativas extras inúteis.

Também foram adicionados logs por tentativa no `LomaTunesStream` para
diagnóstico futuro e o seletor de opções ganhou o parâmetro de cliente sem
alterar o formato/qualidade.

### Nada foi alterado em:

- `get_audio_file` / fluxo de áudio (arquivo m4a local);
- `Player.js`, `mediaService.js`, `YtDlpBridge.js`, `YtDlpModule.kt`;
- fila automática, recomendações, pré-carga das 3 próximas mídias, barra de
  progresso, controles focáveis, playlists e identificação de artista.

---

## 3. Como o vídeo foi validado

1. **Sintaxe Python:** `py_compile` em `ytdlp/stream.py` e `ytdlp/main.py` —
   OK.
2. **Lógica das tentativas (teste com stubs, sem rede):**
   - Restrição do provedor (HTTP 403): executou `default → android →
     progressivo (android)` e retornou o erro apenas depois das 3 tentativas;
   - Vídeo indisponível ("This video is unavailable"): retornou **após 1
     tentativa**, sem desperdiçar tempo com troca de cliente.
3. **Sintaxe JavaScript:** Babel (React + Flow) em todos os arquivos
   relevantes do Player/serviços — OK (19 arquivos).
4. **Build:** `./apk-generate.sh` concluído com sucesso (ver seção Build).

### Testes obrigatórios no aparelho (Android TV / celular)

Como não há dispositivo neste ambiente, os fluxos abaixo devem ser
conferidos com o APK desta build:

1. **Áudio:** selecionar música → modo ÁUDIO → reproduzir → avançar/voltar.
   Deve continuar funcionando exatamente como antes. ✅ (sem mudança no fluxo)
2. **Vídeo:** selecionar música → modo VÍDEO → aguardar o preparo → imagem
   aparece + áudio do vídeo é reproduzido + barra de progresso funciona.
3. **Troca:** ÁUDIO → VÍDEO e VÍDEO → ÁUDIO — ambos devem funcionar.
4. **Próxima música:** vídeo termina → próxima música da fila carrega no modo
   vídeo e toca automaticamente.
5. Em caso de falha pontual do provedor (403/bot), a nova escada tenta o
   merge pelo cliente `android` e, se ainda assim falhar, tenta o arquivo
   único progressivo — o Player só mostra o painel de diagnóstico se **todas**
   as tentativas falharem.

---

## 4. Arquivos Alterados

### Modificado
- `python/ytdlp/stream.py` — escada de tentativas do `get_video_file` (merge
  padrão → merge cliente `android` → arquivo progressivo `android`),
  short-circuit para erros fatais, `extractor_args` por cliente e logs de
  cada tentativa. Fluxo de áudio intacto.

### Não modificados
- `android/` (YtDlpModule.kt, RemoteControlModule.kt etc.)
- `src/screens/Player.js`, `src/services/mediaService.js`,
  `src/native/YtDlpBridge.js`, demais serviços e componentes.

---

## 5. Confirmação de que o áudio permaneceu funcionando

O fluxo de áudio não recebeu nenhuma alteração nesta correção:
`get_audio_file` (stream única m4a/AAC sem merge), `playAudio`,
`mediaService.seekTo/pause/resume/stop`, fila e preferência de modo seguem
com o comportamento já validado nas builds anteriores. A correção toca
somente a obtenção do **arquivo de vídeo** quando o usuário está em modo
VÍDEO.

---

## Build
Executado `./apk-generate.sh` (incremento de versão, build Gradle local e
envio do APK), conforme fluxo padrão do projeto.
