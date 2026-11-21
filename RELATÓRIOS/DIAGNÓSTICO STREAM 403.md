# DIAGNÓSTICO STREAM 403 — LomaTunes

**Data da investigação:** 17/08/2026  
**Branch analisada:** `ytdlp`  
**Projeto:** LomaTunes Mobile  
**Stack:** Expo SDK 51, React Native 0.74.5, `expo-av` ~14.0.0, Android/Kotlin, Chaquopy, Python, yt-dlp e ExoPlayer 2.x.

> Este relatório não expõe URLs assinadas, tokens, cookies ou valores de headers. URLs são mostradas somente por domínio e com os parâmetros mascarados.

---

## 1. Resumo

O erro informado é:

```text
com.google.android.exoplayer2.upstream.HttpDataSource$InvalidResponseCodeException:
Response code: 403
```

A investigação confirmou que esse erro não é gerado pelo `yt-dlp`, pelo transporte JSON Kotlin/Python, pelo Firebase ou pelo endpoint remoto de busca. Ele é gerado no caminho de mídia do ExoPlayer quando a requisição da URL direta do stream recebe uma resposta HTTP não bem-sucedida.

A causa raiz de integração encontrada no código é a duplicação de headers gerenciados pelo próprio ExoPlayer/OkHttpDataSource:

1. `python/ytdlp/stream.py` devolve `info["http_headers"]` junto com a URL direta.
2. `mediaService.js` repassava todos esses headers para `Audio.Sound.createAsync`.
3. O `expo-av` SDK 51 cria a fábrica `CustomHeadersOkHttpDataSourceFactory` com esses headers e também fornece um `userAgent` próprio ao `OkHttpDataSource`.
4. O `OkHttpDataSource` aplica os headers fornecidos e depois adiciona outro `User-Agent`; também adiciona `Accept-Encoding: identity` quando a requisição não permite gzip.
5. Assim, quando o yt-dlp fornecia `User-Agent` e/ou `Accept-Encoding`, a requisição para o CDN podia sair com valores duplicados e conflitantes.

A correção remove somente `User-Agent` e `Accept-Encoding` dos headers encaminhados ao ExoPlayer. `Referer`, `Origin`, `Accept` e qualquer outro header específico retornado pelo yt-dlp continuam sendo encaminhados. A mesma proteção foi aplicada a `streamService.js` para evitar que um consumidor futuro reintroduza o defeito.

Também foi corrigido o diagnóstico seguro e o cache passou a respeitar tanto o TTL quanto o parâmetro de expiração da URL, com margem de 60 segundos. Nenhuma dependência foi atualizada ou rebaixada.

**Conclusão técnica:** a causa controlável encontrada no projeto é a duplicação de headers gerenciados pelo ExoPlayer na fronteira `mediaService → expo-av`. A correção foi aplicada. A reprodução física do APK após a correção não foi validada neste ambiente, portanto a correção está validada por código/análise estática, não por dispositivo.

---

## 2. Arquitetura e fluxo real

### 2.1 Seleção da música

As entradas de reprodução são:

- `src/screens/Search.js`: o usuário pesquisa; ao selecionar um item, a tela navega para `Player` com o `track`.
- `src/screens/Home.js`: seleciona uma música das mais tocadas e navega para `Player`.
- `src/screens/Library.js`: seleciona uma faixa do histórico/biblioteca e navega para `Player`.
- `src/screens/Player.js`: recebe `route.params.track`, ou executa uma busca quando recebe `searchQuery`.

A busca real segue:

```text
Search.js
  → searchService.searchTracks()
  → YtDlpBridge.search()
  → NativeModules.YtDlpModule.search()
  → YtDlpModule.kt
  → ytdlp.main.request_json("search", ...)
  → ytdlp.search.search_youtube()
  → yt-dlp / YouTube
```

O serviço remoto é apenas fallback quando o módulo local falha. Ele não é o caminho primário da APK Android com `YtDlpModule` disponível.

### 2.2 Reprodução de áudio

O caminho efetivamente usado pelo Player é:

```text
Player.js
  → mediaService.playAudio(track)
  → mediaService.getStreamUrl(track.uri, "audio")
  → YtDlpBridge.getAudioStream()
  → NativeModules.YtDlpModule.getAudioStream()
  → YtDlpModule.kt / ExecutorService
  → Chaquopy
  → ytdlp.main.request_json("audio_stream", ...)
  → ytdlp.stream.get_audio_stream_url()
  → ytdlp.stream._extract()
  → yt-dlp / YouTube
  → URL direta temporária do CDN
  → Audio.Sound.createAsync({ uri, headers })
  → expo-av
  → SimpleExoPlayer / ProgressiveMediaSource
  → OkHttpDataSource
  → CDN do stream
  → HTTP 200/206 ou HTTP 403
```

`Player.js` não usa `streamService.js` para áudio. `streamService.js` contém uma implementação paralela e foi revisado para manter o mesmo comportamento de headers/cache.

### 2.3 Reprodução de vídeo

O vídeo segue a mesma extração até `mediaService.getStreamUrl`, mas o resultado é entregue a:

```text
Player.js
  → setVideoSource({ uri, headers })
  → <Video source={videoSource} />
  → expo-av / ExoPlayer
```

### 2.4 Kotlin e transporte JSON

`YtDlpModule.kt` registra os métodos React Native:

- `getAudioStream`
- `getVideoStream`
- `getStreamUrl`
- `getStreamInfo`
- `search`
- `extractInfo`

Cada chamada é convertida em um payload JSON, executada em um `ExecutorService` de thread única e encaminhada ao módulo `ytdlp.main`. A resposta de `request_json()` volta como JSON e é convertida para `WritableMap`/`WritableArray` antes de chegar ao JavaScript.

O `LomaTunesPackage.kt` registra `YtDlpModule`, e `MainApplication.kt` registra `LomaTunesPackage` no React Native. Não existe proxy HTTP local nessa arquitetura.

### 2.5 Formato de áudio

Em `python/ytdlp/stream.py`, `get_audio_stream_url()` usa:

```text
high/best:
bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio
```

A escolha é adequada ao desenho atual porque:

- seleciona um único stream de áudio;
- prioriza M4A/MP4, compatível com ExoPlayer/Android;
- não exige combinação `bestvideo+bestaudio`;
- o APK não empacota FFmpeg para fazer mux de streams separados.

O resultado agora inclui, quando fornecidos pelo yt-dlp:

- `format_id`
- `ext`
- `container`
- `mime_type`
- `protocol`
- `acodec`
- `vcodec`
- `abr`
- `height`
- `width`
- `fps`
- `http_headers`

`skip_download=True` é correto para este fluxo: o app quer somente os metadados e a URL do stream, não baixar o arquivo pelo yt-dlp. `check_formats=False` evita que o yt-dlp faça uma requisição adicional de validação de formato/URL temporária; isso não produz o 403 do ExoPlayer. O efeito colateral é que a validade só é verificada pelo player, que agora possui diagnóstico e retry único existente.

---

## 3. Causa raiz

### 3.1 Arquivo e função

**Arquivo principal:** `src/services/mediaService.js`  
**Funções afetadas:** `normalizeHeaders()`, `getStreamUrl()` e `playAudio()`  
**Linhas aproximadas antes da correção:** 103, 215–300 e 367–379  
**Arquivo complementar:** `src/services/streamService.js`, linhas aproximadas 15–110.

### 3.2 Código que causava o problema

Antes da correção, o fluxo fazia essencialmente:

```javascript
headers: normalizeHeaders(result.http_headers)
```

seguido por:

```javascript
Audio.Sound.createAsync({
  uri: streamResult.url,
  headers: streamResult.headers,
}, ...)
```

Isso transferia literalmente todos os headers do yt-dlp para a fábrica do ExoPlayer.

### 3.3 Evidência do comportamento do ExoPlayer

O código-fonte oficial do SDK 51 de `expo-av` foi consultado:

- `SimpleExoPlayerData.java` cria a fábrica com:
  - o `userAgent` calculado pelo Expo/ExoPlayer;
  - `mRequestHeaders` vindos do `AVPlaybackSourceObject`.
- `CustomHeadersOkHttpDataSourceFactory.kt` copia os headers fornecidos para `setDefaultRequestProperties`.
- `OkHttpDataSource.java`:
  1. aplica os headers default e os headers da requisição;
  2. adiciona o `Range` correspondente ao `DataSpec`;
  3. adiciona outro `User-Agent` quando `userAgent != null`;
  4. adiciona `Accept-Encoding: identity` quando gzip não está permitido;
  5. lança `InvalidResponseCodeException` quando a resposta não é bem-sucedida.

Referências consultadas:

- `https://raw.githubusercontent.com/expo/expo/sdk-51/packages/expo-av/android/src/main/java/expo/modules/av/player/SimpleExoPlayerData.java`
- `https://raw.githubusercontent.com/expo/expo/sdk-51/packages/expo-av/android/src/main/java/expo/modules/av/player/datasource/CustomHeadersOkHttpDataSourceFactory.kt`
- `https://raw.githubusercontent.com/google/ExoPlayer/release-v2/extensions/okhttp/src/main/java/com/google/android/exoplayer2/ext/okhttp/OkHttpDataSource.java`

Portanto, o conflito está demonstrado no código da integração. Não foi necessário trocar formato, alterar versões ou inserir atraso para mascarar o erro.

### 3.4 Por que o 403 é do CDN e não do yt-dlp

O `yt-dlp` retorna uma URL e encerra a extração antes de `Audio.Sound.createAsync`. O erro exibido pertence a `com.google.android.exoplayer2.upstream.HttpDataSource`, classe responsável pela requisição do player.

Se o endpoint remoto `/api/stream` retornasse HTTP 403 antes da criação do player, `fetchRemoteJson()` produziria `REMOTE_HTTP_ERROR` no JavaScript. Ele não produziria `HttpDataSource$InvalidResponseCodeException`.

Assim, o 403 citado é a resposta da requisição de mídia feita pelo ExoPlayer para a URL direta entregue ao player. O fluxo não contém proxy próprio entre o ExoPlayer e essa URL.

O relatório anterior rastreado no repositório também documentou a URL direta como `googlevideo.com` e a duplicação de `User-Agent` no ExoPlayer 2.18.1. Nesta rodada, a fonte do Expo/ExoPlayer confirmou novamente a mecânica que causa o conflito.

### 3.5 Requisição inicial versus Range

A fonte do `OkHttpDataSource` mostra que:

- a requisição inicial de `Audio.Sound.createAsync` começa com `DataSpec` na posição zero e normalmente não precisa de `Range` explícito;
- buscas, retomadas em posição diferente e leituras posteriores podem gerar `Range`;
- todos esses requests são criados pela mesma fábrica e recebem os mesmos headers default;
- o conflito de `User-Agent`/`Accept-Encoding`, portanto, afetava tanto a requisição inicial quanto qualquer requisição posterior que os recebesse duplicados.

Não havia `logcat`/`adb` disponível nesta sessão para identificar se a ocorrência relatada originalmente foi a primeira abertura ou uma requisição Range posterior. O texto do erro isolado não contém essa informação. Após a correção, os headers gerenciados pelo ExoPlayer não são mais fornecidos como headers default, em nenhuma dessas requisições.

---

## 4. Diagnóstico da URL, headers, cache e autenticação

### 4.1 URL do yt-dlp

`stream.py` retorna `info.get("url")`. Para os formatos YouTube normalmente entregues por yt-dlp, essa é uma URL direta temporária do CDN, não a URL da página do YouTube.

A URL pode conter parâmetros de expiração, assinatura e parâmetros de controle. O projeto não grava essa URL em armazenamento persistente. O cache fica somente em memória do processo JavaScript.

O diagnóstico agora registra somente:

- domínio;
- `format_id`;
- extensão/container/MIME quando disponíveis;
- protocolo;
- codecs, bitrate e dimensões;
- nomes dos headers;
- presença de parâmetro de expiração;
- URL com todos os valores após `?` ou `#` substituídos por `...REDACTED`.

Nenhum valor de assinatura, token, `n`, `sig`, `expire` ou parâmetro equivalente é logado.

### 4.2 Expiração e cache

Antes da correção, `mediaService.js` usava cache em memória por oito minutos. O cache não era persistido em AsyncStorage, Firestore ou arquivo.

Após a correção:

- o TTL de oito minutos foi mantido para reduzir reextrações;
- se a URL possuir `expire`, `exp`, `expires` ou `deadline` numérico, o cache também calcula a validade real;
- a entrada é descartada 60 segundos antes da expiração;
- entradas expiradas pelo TTL ou pela URL são removidas;
- um 403 continua invalidando a entrada e provocando uma nova extração única;
- não há cache de URL assinado fora da memória do processo.

A extração real não pôde ser executada neste host, portanto o valor de expiração de uma URL concreta não foi registrado. A implementação não depende mais de ignorar esse valor quando ele estiver presente.

### 4.3 Headers

O objeto original do yt-dlp continua disponível internamente para metadados e os nomes são registrados sem valores.

A fronteira do player agora faz:

```text
headers do yt-dlp
  → remove User-Agent
  → remove Accept-Encoding
  → preserva Referer, Origin, Accept e demais headers
  → expo-av / ExoPlayer
```

`User-Agent` e `Accept-Encoding` são removidos somente da cópia destinada ao player porque o ExoPlayer os administra. Isso não remove cookies ou cria autenticação; o projeto não usa cookies.

O log `player-source` mostra `playerHeaderNames`, permitindo confirmar no dispositivo que os headers efetivamente enviados pela camada JavaScript não contêm os dois headers gerenciados. A captura dos headers finais na camada OkHttp exigiria `logcat`/instrumentação do APK, indisponível nesta sessão.

### 4.4 Autenticação, cookies e bloqueio do provedor

Não foi encontrada autenticação como causa desta ocorrência:

- `YoutubeDL` não recebe `cookiefile`, cookies, senha ou credencial;
- o comentário e o código de `main.py` declaram que não há estado de conta;
- erros de `Sign in`, `login`, `captcha` e `bot` são classificados separadamente em `AUTH_REQUIRED`/`PROVIDER_BLOCKED`;
- o erro recebido no Player é um erro HTTP do `HttpDataSource`, não `LOGIN_REQUIRED` ou `PROVIDER_BLOCKED` produzido pelo yt-dlp.

Como o host não possui yt-dlp instalado, não foi possível executar uma extração nova para provar a ausência de CAPTCHA em uma faixa específica. Não há evidência suficiente para atribuir este 403 a login, cookies, PO Token ou autenticação.

### 4.5 JavaScript, concorrência e troca de música

O código já possui proteção de geração em `mediaService.playAudio()`:

- cada reprodução incrementa `playGeneration`;
- uma reprodução substituída retorna `SUPERSEDED`;
- o som criado por uma geração antiga é descarregado antes de ser descartado;
- `Player.js` cancela a requisição nativa anterior ao iniciar outra;
- `YtDlpModule` usa executor de thread única e resolve a Promise somente uma vez.

O Player mantém uma única instância global de áudio. A análise não encontrou uma segunda chamada de `Audio.Sound.createAsync` para o mesmo áudio fora de `mediaService.playAudio()`.

O retry de 403 é limitado a uma tentativa: invalida o cache, extrai novamente e não cria loop infinito.

---

## 5. Correções

### Arquivo: `src/services/mediaService.js`

**Alteração:**

- adicionado filtro case-insensitive para `User-Agent` e `Accept-Encoding` antes de criar a fonte do ExoPlayer;
- mantidos headers não gerenciados, inclusive `Referer`, `Origin` e `Accept` quando fornecidos;
- adicionado `player-source` com nomes de headers e metadados seguros;
- mascaramento passou a remover todos os valores de query, não somente `sig`/`token`;
- cache passou a respeitar expiração numérica da URL com margem de 60 segundos;
- `describeStreamResult()` passou a registrar `container`, `mimeType`, nomes de headers e metadados também em cache.

**Motivo:** evitar headers duplicados no `OkHttpDataSource`, impedir reuso de URL além de sua expiração conhecida e permitir diagnóstico sem vazar URL assinada.

**Problema resolvido:** a causa de integração identificada no caminho real de áudio deixa de enviar os headers que o ExoPlayer acrescenta novamente.

### Arquivo: `src/services/streamService.js`

**Alteração:** aplicada a mesma filtragem de headers gerenciados pelo ExoPlayer e a mesma validação de expiração no cache.

**Motivo:** este serviço não é usado pelo `Player.js` atual, mas também retorna streams para possíveis consumidores do projeto. Mantê-lo sem a correção permitiria reintroduzir o mesmo conflito.

**Problema resolvido:** evita a duplicação no caminho alternativo e impede cache além da expiração conhecida.

### Arquivo: `python/ytdlp/stream.py`

**Alteração:** adicionados `container` e `mime_type` ao resultado de `_extract()`.

**Motivo:** permitir confirmar em runtime o formato efetivamente selecionado sem expor URL ou headers sensíveis.

**Problema resolvido:** melhora a evidência do diagnóstico; não altera o seletor de áudio nem introduz troca de formato sem evidência.

### Arquivos não alterados

`YtDlpBridge.js`, `YtDlpModule.kt`, `LomaTunesPackage.kt`, `MainApplication.kt`, `MainActivity.kt`, `Player.js`, Gradle, Manifest, `package.json` e lockfile não precisaram de mudança para corrigir a causa encontrada.

A arquitetura Chaquopy/yt-dlp/Expo/ExoPlayer foi preservada. Não houve upgrade, downgrade, instalação de dependência ou alteração de versão.

---

## 6. Testes e evidências

### 6.1 Testes executados nesta investigação

| Comando/ensaio | Resultado | Classificação |
|---|---|---|
| `yt-dlp --version` | `yt-dlp: command not found` | Falhou por ambiente |
| `python3 -B -c "import yt_dlp"` | `ModuleNotFoundError: No module named 'yt_dlp'` | Falhou por ambiente |
| Extração controlada de uma URL pública com `get_audio_stream_url(..., "high")` | Não iniciou porque o módulo `yt_dlp` do host não existe | Não testado |
| Teste HTTP/Range da URL extraída | Não houve URL extraída neste host | Não testado |
| AST Python de `python/ytdlp/*.py` com `python3 -B` | Cinco arquivos passaram | Resolvido |
| `git diff --check` | Sem erro | Resolvido |
| Revisão estática da sanitização de headers, cache e mascaramento | Passou | Resolvido |
| `npm run lint` | `eslint: not found` | Falhou por ambiente |

O uso de `python3 -B` evitou criar `__pycache__`, que é ignorado pelo Git.

### 6.2 Build Android

**Não executado nesta rodada.**

O pedido também determina que arquivos ignorados pelo Git não sejam modificados. O build Gradle do projeto gera/modifica `android/app/build/` e `android/build/`, ambos explicitamente listados no `.gitignore`. Não foi executado um build que violasse essa restrição.

Consequentemente, não é correto declarar `BUILD SUCCESSFUL` para esta correção. Os relatórios anteriores do repositório registram builds de versões anteriores, mas isso não valida o código modificado nesta investigação.

### 6.3 Lint

O script existe em `package.json`:

```text
npm run lint
```

Ele falhou antes de analisar o projeto porque o binário `eslint` não está instalado. Não foi feita instalação automática e o `package-lock.json` não foi alterado.

### 6.4 Teste em dispositivo

Não há `adb`, emulador Android, Android TV/Google TV ou dispositivo conectado disponível nesta sessão.

Não foram validados em runtime:

- busca no APK após a alteração;
- seleção de uma música no APK;
- extração real pelo Chaquopy;
- resposta HTTP da URL googlevideo concreta;
- play, pause, resume e troca de faixa em hardware;
- requisição inicial e requisições Range observadas no `logcat`;
- repetição após tempo de espera;
- desaparecimento do 403 em dispositivo.

Portanto, o estado correto é **validado por código e análise estática**, não **validado em dispositivo**.

---

## 7. Problemas restantes

### Não testado

1. Extração real do yt-dlp neste host: o pacote não está instalado.
2. HTTP `HEAD`/`Range` de uma URL real: não houve URL extraída.
3. Build Android desta alteração: bloqueado pela regra de não modificar arquivos ignorados.
4. Lint completo: o binário `eslint` não está presente.
5. Reprodução real no Android/Android TV: não há dispositivo ou emulador.
6. Captura do request final no OkHttp/logcat: não há `adb` nem instrumentação do APK.

### Falhou

1. `yt-dlp --version`: falhou porque o executável não existe no host.
2. Importação Python de `yt_dlp`: falhou por módulo ausente.
3. Extração/HTTP controlado: não pôde prosseguir após a ausência do módulo.
4. `npm run lint`: falhou porque `eslint` não está instalado.

Essas falhas são de ambiente e não foram confundidas com o HTTP 403 do aplicativo.

### Resolvido por código

1. Duplicação de `User-Agent` e `Accept-Encoding` na fronteira do ExoPlayer.
2. Reenvio literal de headers gerenciados pelo ExoPlayer no caminho real de áudio.
3. Diagnóstico que podia expor valores de query da URL assinada.
4. Cache que considerava somente TTL fixo, sem observar expiração explícita da URL.
5. Ausência de metadados `container`/`mime_type` no resultado de stream.
6. Mesmo risco no `streamService.js` alternativo.

---

## 8. Segunda revisão após a correção

A segunda revisão foi feita após as alterações e encontrou o seguinte:

- `Player.js` continua usando `mediaService.playAudio()` para áudio; não foi introduzido um segundo player.
- `Audio.Sound.createAsync()` recebe uma fonte construída depois da filtragem de headers.
- `streamService.js` também filtra os dois headers gerenciados.
- O filtro é case-insensitive e cobre variações como `User-Agent`, `user-agent`, `Accept-Encoding` e `accept-encoding`.
- `Referer`, `Origin`, `Accept` e outros headers não são descartados.
- O cache usa TTL e expiração da URL, com margem de segurança.
- O retry após 403 continua limitado a uma nova extração.
- Os logs não imprimem cookies, tokens, assinaturas nem valores de query.
- A resposta Python continua atravessando Kotlin como JSON; nenhuma alteração de contrato destrutiva foi feita.
- Não houve mudança em versões, dependências, Gradle, Manifest ou lockfile.
- `python_ast`, `git diff --check` e a revisão estática passaram.

**Resultado da segunda revisão:** não foi encontrado problema adicional no fluxo corrigido. A validação física permanece pendente e está explicitamente marcada como não testada.

---

## 9. Conclusão operacional

A correção implementada é específica para a causa comprovada no código: não duplicar no ExoPlayer os headers que ele próprio adiciona. O formato de áudio, Chaquopy, yt-dlp, Expo, React Native, `expo-av` e o player foram preservados.

A confirmação definitiva em runtime exige uma nova APK construída sem violar a política de arquivos ignorados e um dispositivo Android com `adb`/`logcat`. Nesse teste, deve-se conferir o evento `player-source`, os nomes de headers, o domínio mascarado, o formato selecionado e a ausência de `Response code: 403` durante abertura, pausa, retomada, troca e seek.
