# DIAGNÓSTICO DEFINITIVO STREAM 403 — LomaTunes

**Data:** 17/08/2026  
**Branch:** `ytdlp`  
**Projeto:** LomaTunes Mobile  
**Stack:** Expo SDK 51, React Native 0.74.5, `expo-av` 14.0.7 resolvido no build, Android/Kotlin, Chaquopy, Python e yt-dlp.

> Nenhuma URL assinada, assinatura, cookie, token, credencial ou valor de header foi incluído neste relatório.

---

## 1. Resposta curta

A exceção:

```text
com.google.android.exoplayer2.upstream.HttpDataSource$InvalidResponseCodeException:
Response code: 403
```

é lançada pela camada HTTP do ExoPlayer quando a requisição da mídia recebe uma resposta HTTP 403. O Python, o Chaquopy, o Kotlin e o React Native não transformam uma resposta em `HttpDataSource$InvalidResponseCodeException`.

A cadeia atual confirma a origem do erro na requisição de mídia feita pelo `OkHttpDataSource`, mas **não permite identificar honestamente, sem URL real e sem logcat, se o CDN rejeitou por expiração, Range, header, IP, bloqueio do provedor ou outro atributo da URL**.

A hipótese anterior de `User-Agent`/`Accept-Encoding` duplicados foi reavaliada:

- a duplicação era um defeito real possível na integração antiga;
- o código-fonte do `expo-av`/ExoPlayer demonstra que esses headers poderiam ser adicionados duas vezes;
- a correção atual remove esses dois headers da cópia entregue ao ExoPlayer e preserva os demais;
- contudo, não foi possível fazer um teste A/B contra uma URL real do YouTube nesta sessão, portanto não é correto declarar que a duplicação foi o gatilho exclusivo do 403 observado.

Foram encontradas e corrigidas duas falhas atuais de recuperação:

1. quando `Audio.Sound.createAsync()` rejeita a Promise por falha de carregamento inicial, `Player.js` não fazia retry;
2. quando `playAsync()` falha depois de uma pausa longa, `resumeAudio()` apenas registrava o erro e não devolvia resultado ao Player.

Ambos os caminhos agora invalidam o cache e fazem **uma única** nova extração quando o erro é 403. Não foi criado retry infinito nem sucesso falso.

---

## 2. Relatório anterior e reavaliação

O relatório anterior foi lido:

```text
RELATÓRIOS/DIAGNÓSTICO STREAM 403.md
```

Ele atribuía o problema principalmente à duplicação de `User-Agent` e `Accept-Encoding` entre os headers do yt-dlp e o ExoPlayer.

A reavaliação no código atual produziu três conclusões diferentes:

1. **Confirmado:** `expo-av` 14 usa ExoPlayer e aceita headers no objeto de fonte.
2. **Confirmado:** a implementação do `OkHttpDataSource` aplica headers default, adiciona `User-Agent`, adiciona `Range` quando o `DataSpec` exige e adiciona `Accept-Encoding: identity` quando gzip não está permitido.
3. **Não confirmado:** o CDN ter rejeitado a requisição específica do usuário por causa da duplicação. Não existe URL real, logcat ou teste A/B disponível nesta sessão.

A conclusão definitiva precisa separar “defeito de integração comprovado” de “motivo do 403 no servidor”. O primeiro foi corrigido; o segundo continua dependente de um teste runtime que o ambiente não permite realizar.

---

## 3. Trace completo do stream

### 3.1 Seleção da música

Entradas possíveis:

- `src/screens/Search.js`: seleciona um resultado normalizado por `searchService` e navega para `Player`.
- `src/screens/Home.js`: seleciona uma faixa de músicas mais tocadas.
- `src/screens/Library.js`: seleciona uma faixa do histórico/biblioteca.
- `src/screens/Player.js`: recebe `route.params.track` ou pesquisa uma fila a partir de `searchQuery`.

No resultado local, `searchService.js` chama:

```text
searchService.searchTracks
→ YtDlpBridge.search
→ NativeModules.YtDlpModule.search
→ YtDlpModule.kt
→ ytdlp.main.request_json("search", payload)
→ ytdlp.search.search_youtube
→ yt-dlp
```

O item normalizado possui `uri`, que normalmente é uma URL de página do YouTube. A busca não entrega a URL direta do CDN ao Player.

### 3.2 Player

Para áudio, `Player.js` chama:

```javascript
playAudio(track)
```

Para vídeo, chama:

```javascript
getStreamUrl(track.uri, 'video')
```

O áudio usa a instância global de `Audio.Sound` em `mediaService.js`. O vídeo usa o componente `<Video>` ligado à tela.

### 3.3 `mediaService.js`

`getStreamUrl(mediaUrl, type, options)`:

1. valida que a entrada começa com `http://` ou `https://`;
2. seleciona `high` para áudio e `1080p` para vídeo por padrão;
3. monta a chave de cache com `type`, URL original e qualidade;
4. reutiliza apenas uma entrada de cache dentro do TTL e da expiração explícita conhecida;
5. chama `YtDlpBridge.getAudioStream()` ou `getVideoStream()`;
6. se o módulo local falhar, tenta uma vez o endpoint remoto `/api/stream`;
7. retorna `url`, headers normalizados, metadados e origem.

`playAudio(track)`:

1. incrementa `playGeneration`;
2. descarrega o som anterior;
3. configura o modo de áudio;
4. obtém a URL de stream;
5. remove novamente headers gerenciados pelo ExoPlayer;
6. chama `Audio.Sound.createAsync(source, initialStatus, callback)`;
7. registra status de carregamento, posição, duração, reprodução e erro;
8. descarta o som se uma geração posterior substituiu a atual.

A URL não é armazenada em AsyncStorage, Firestore ou arquivo. O cache é somente um `Map` em memória.

### 3.4 `YtDlpBridge.js`

O bridge verifica:

```javascript
Platform.OS === 'android' && NativeModules.YtDlpModule != null
```

Depois encaminha os argumentos diretamente aos métodos nativos:

```text
getAudioStream(url, quality)
→ YtDlpModule.getAudioStream(url, quality)
```

Erros rejeitados pelo módulo são normalizados em `{ success: false, code, error }`. O bridge não constrói URLs, não acrescenta headers e não executa HTTP.

### 3.5 `YtDlpModule.kt`

O módulo registra métodos React Native e transforma os argumentos em JSON:

```text
React Native
→ Promise Kotlin
→ JSONObject
→ executor de thread única
→ Chaquopy Python
```

`request()` chama:

```kotlin
ytdlp.main.request_json(action, payload)
```

A resposta JSON retorna como `WritableMap`/`WritableArray`.

O Kotlin não altera `url`, `http_headers`, formato ou Range. Ele também não é um proxy HTTP.

A concorrência é limitada por `ExecutorService.newSingleThreadExecutor()`. Uma nova solicitação cancela a anterior e resolve a Promise antiga com `CANCELLED`; a resposta é protegida por `AtomicBoolean` para não resolver a Promise duas vezes.

### 3.6 Chaquopy e Python

`android/app/build.gradle` aponta o source set para `../../python` e configura Chaquopy com Python 3.10. `YtDlpModule.kt` carrega `ytdlp.main` por Chaquopy.

`python/ytdlp/main.py` despacha:

```text
"audio_stream" → stream.get_audio_stream_url()
"video_stream" → stream.get_video_stream_url()
"stream_url" → stream.get_stream_url()
```

Falhas são classificadas em códigos como `AUTH_REQUIRED`, `PROVIDER_BLOCKED`, `VIDEO_UNAVAILABLE`, `TIMEOUT`, `FORMAT_NOT_FOUND` e `NETWORK_ERROR`.

### 3.7 `stream.py` e yt-dlp

Áudio usa:

```text
bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio
```

As opções usadas são:

```text
skip_download=True
check_formats=False
noplaylist=True
retries=3
fragment_retries=3
socket_timeout=30
```

`_extract()` chama:

```python
ydl.extract_info(url, download=False)
```

Depois retorna:

```python
info.get("url")
info.get("http_headers")
info.get("format_id")
info.get("ext")
info.get("container")
info.get("mime_type")
info.get("protocol")
info.get("acodec")
info.get("vcodec")
info.get("abr")
```

O código atual não fixa `googlevideo.com`; ele devolve o domínio que o yt-dlp fornecer. Para YouTube, a URL esperada normalmente é uma URL direta temporária do CDN, mas essa sessão não conseguiu obter uma URL real.

`stream.py` não usa cookies, senha, token pessoal, `cookiefile`, PO Token ou conta autenticada.

### 3.8 Expo-av, ExoPlayer e OkHttp

`Audio.Sound.createAsync()` recebe um objeto com:

```text
uri
headers opcionais
```

O `expo-av` 14.0.7 usa `SimpleExoPlayerData` e cria uma `DataSource.Factory`. A implementação de `CustomHeadersOkHttpDataSourceFactory` transforma os headers recebidos em propriedades default do `OkHttpDataSource`.

O `OkHttpDataSource`:

1. cria uma requisição GET;
2. aplica headers default e headers específicos da requisição;
3. acrescenta `Range` conforme o `DataSpec`;
4. acrescenta seu `User-Agent` configurado pelo Expo;
5. acrescenta `Accept-Encoding: identity` quando gzip não está permitido;
6. executa a chamada via OkHttp;
7. para qualquer resposta não bem-sucedida, lança `InvalidResponseCodeException`.

Esse último ponto identifica a camada que lança a exceção observada.

---

## 4. Origem exata do HTTP 403

### 4.1 O que foi comprovado

| Camada | Produz o 403 observado? | Evidência |
|---|---:|---|
| Busca Python/yt-dlp | Não comprovado como origem do erro observado | O erro do Player é uma exceção `HttpDataSource`, não erro de extração yt-dlp. |
| `stream.py` | Não | Retorna metadados/URL e captura exceções do yt-dlp em códigos Python. |
| Chaquopy | Não | Apenas executa Python e transporta JSON. |
| Kotlin | Não | Não executa a requisição da mídia. |
| React Native | Não | Encaminha resultado ao Player. |
| `expo-av` | Não é o servidor que responde | Ele cria o player e propaga a exceção. |
| ExoPlayer | Sim, como camada que lança a exceção | `OkHttpDataSource` lança `InvalidResponseCodeException` para resposta não 2xx. |
| OkHttp | Executa a requisição | É o cliente HTTP usado pela fábrica do ExoPlayer. |
| CDN/servidor da URL direta | Sim, é quem devolve o status HTTP | O `InvalidResponseCodeException` carrega o response code recebido pelo DataSource. |
| Fallback remoto | Não nesta ocorrência de ExoPlayer | Quando testado, respondeu HTTP 500 JSON e não forneceu URL. |

### 4.2 O que não foi possível provar

Não foi possível identificar, nesta sessão:

- o domínio da URL real retornada para uma música atual;
- o status do primeiro request do ExoPlayer;
- o status de um request Range posterior;
- o corpo da resposta 403;
- se a URL estava expirada;
- se o CDN rejeitou especificamente header, IP, assinatura, Range ou política do provedor.

A exceção sozinha não carrega esses dados. Seria necessário `adb logcat` com a APK executando ou um DataSource instrumentado.

---

## 5. URL do stream

### 5.1 O que o código garante

O código devolve exatamente `info.get("url")` depois do `extract_info`. Não há reescrita, truncamento ou proxy local.

O domínio é registrado no log seguro por `urlDomain()`. O valor completo não é registrado.

A função `maskUrl()` agora substitui toda a query e todo fragmento por:

```text
?...REDACTED
```

Isso cobre assinatura, `n`, `sig`, `s`, `expire`, tokens e parâmetros de controle sem depender de uma lista parcial.

### 5.2 Validade, assinatura, IP e cookies

Para URLs diretas de YouTube fornecidas pelo yt-dlp, a URL normalmente é temporária e pode conter expiração/assinatura. Porém, sem executar o yt-dlp desta sessão, não é possível afirmar os parâmetros concretos da música testada.

O código não adiciona cookies ou credenciais. A validade pode depender de características do CDN, incluindo assinatura, tempo e contexto de rede; essa dependência não pode ser medida sem a URL real.

### 5.3 Range

O JavaScript/Python não envia `Range` manualmente. O ExoPlayer gera esse header conforme a posição do `DataSpec`.

- A abertura inicial tende a começar na posição zero.
- Seek, retomada em posição e buffering podem gerar `Range: bytes=...`.
- A mesma fábrica reaplica os headers default em todas as requisições.

Não há resultado real de `GET` Range nesta sessão porque não houve URL local extraída.

---

## 6. Headers

### 6.1 Headers do yt-dlp

`stream.py` retorna `info.get("http_headers")`. Os valores não são impressos. O diagnóstico registra apenas nomes.

Se o yt-dlp não fornecer headers, o código Python usa um fallback com `User-Agent`. Em uma execução real, os nomes exatos precisam ser observados pelo evento `ytdlp-result`.

### 6.2 Headers no ExoPlayer

A correção atual usa a seguinte regra antes de chamar `Audio.Sound.createAsync()` ou retornar dados ao player:

```text
remove case-insensitive:
- User-Agent
- Accept-Encoding

preserve:
- Referer
- Origin
- Accept
- outros headers específicos
```

A razão é objetiva: o `OkHttpDataSource` já acrescenta `User-Agent` e `Accept-Encoding: identity`.

### 6.3 Situação por header

| Header | Origem atual | Situação |
|---|---|---|
| `User-Agent` | yt-dlp + ExoPlayer | O valor do yt-dlp é removido antes do player; fica o do ExoPlayer. |
| `Accept-Encoding` | yt-dlp + ExoPlayer | O valor externo é removido; ExoPlayer controla `identity`. |
| `Accept` | yt-dlp, se fornecido | Preservado. |
| `Referer` | yt-dlp, se fornecido | Preservado. |
| `Origin` | yt-dlp, se fornecido | Preservado. |
| `Range` | ExoPlayer/OkHttp via `DataSpec` | Não é enviado pelo Python; varia conforme posição/leitura. |
| `Content-Type` | Resposta do CDN | Não é um header de requisição configurado pelo app. |
| `Host` | OkHttp | Gerenciado pela URL/conexão; não é criado pelo Python no caminho atual. |
| `Connection` | OkHttp/HTTP stack | Não é criado pelo app. |

A ausência de runtime impede confirmar os nomes que o yt-dlp forneceu para uma faixa concreta e os headers finais serializados na rede.

---

## 7. Cache, expiração, troca e concorrência

### 7.1 Cache

`mediaService.js` usa a chave:

```text
<type>:<URL original>:<quality>
```

A entrada contém o resultado e o timestamp. O cache:

- dura no máximo oito minutos no `mediaService`;
- é removido antes do `expire`/`exp`/`expires`/`deadline` conhecido, com margem de 60 segundos;
- não é persistente;
- é invalidado por `invalidateStreamCache()` após 403;
- não armazena a URL fora da memória do processo.

`streamService.js` aplica a mesma regra com TTL de cinco minutos.

### 7.2 Sequência A → B → A

A chave inclui a URL original:

```text
A → chave audio:A:high → URL A
B → chave audio:B:high → URL B
A novamente → chave audio:A:high
```

A segunda reprodução de A pode reutilizar URL A somente se a entrada ainda estiver dentro do TTL e da expiração explícita. Se estiver expirada, uma nova extração ocorre. Se o CDN responder 403, o cache de A é invalidado e o retry extrai novamente.

### 7.3 Pause/resume

Pausa não extrai uma nova URL. Retomada usa `playAsync()` na instância atual. Se `playAsync()` rejeitar com 403, o Player agora:

1. invalida o cache;
2. marca a tentativa como usada;
3. obtém uma nova URL;
4. cria novamente o player.

### 7.4 Retry

Existem três pontos de recuperação, todos limitados a uma tentativa:

1. erro de status do Player;
2. rejeição de `Audio.Sound.createAsync()`/`loadAsync()`;
3. erro de `resumeAudio()`/`playAsync()`.

A ref `hasRetriedRef` impede loop infinito. Uma nova faixa normaliza a ref para permitir uma tentativa independente.

### 7.5 Concorrência

`playGeneration` no `mediaService`, `loadGenerationRef` no Player, cancelamento nativo e executor Kotlin de thread única protegem trocas rápidas.

A revisão não encontrou outra chamada de `Audio.Sound.createAsync()` para áudio. A reprodução de áudio é centralizada no `mediaService`.

---

## 8. Autenticação e bloqueio do provedor

O projeto não inclui:

- senha;
- cookie pessoal;
- token pessoal;
- credencial de conta;
- `cookiefile`;
- PO Token.

O Python classifica mensagens de login/CAPTCHA/bot separadamente. Não há log atual com `LOGIN_REQUIRED`, `Sign in to confirm you're not a bot`, `cookies required` ou PO Token nesta sessão.

A ausência desses logs não prova que o YouTube nunca bloqueará uma URL, porque a extração local não pôde ser executada. Prova apenas que a hipótese de autenticação não pode ser atribuída ao erro observado sem evidência adicional.

---

## 9. Formato

O formato de áudio selecionado é controlado pelo seletor:

```text
bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio
```

A ordem significa:

1. primeiro áudio cujo container/extensão é M4A;
2. depois áudio MP4;
3. por último qualquer melhor áudio disponível.

O formato real de uma faixa não foi observado porque o yt-dlp não está instalado no host e Chaquopy não completou a instalação de Python 3.10 durante o build.

O resultado Python agora carrega `format_id`, `ext`, `container`, `mime_type`, `protocol`, codecs e `abr` para que o dispositivo possa registrar esses dados sem expor a URL.

A seleção é de um único stream, sem mux. M4A/AAC é suportado pelo ExoPlayer. Um fallback do yt-dlp para outro container precisa ser confirmado no runtime antes de afirmar compatibilidade daquela faixa específica.

`skip_download=True` evita baixar o arquivo inteiro. `check_formats=False` evita uma requisição de validação adicional de URL temporária; não é a origem do `InvalidResponseCodeException` do ExoPlayer.

---

## 10. Hipótese → evidência → teste → conclusão

### Hipótese A: `User-Agent`/`Accept-Encoding` duplicados

**Evidência:** o código antigo repassava `http_headers`; a implementação do ExoPlayer aplica esses headers e adiciona seus próprios valores.  
**Teste real contra CDN:** não realizado; não houve URL local/yt-dlp.  
**Conclusão:** defeito de integração comprovado e corrigido; causa exclusiva do 403 não comprovada.

### Hipótese B: URL expirada no cache

**Evidência:** URLs diretas podem ser temporárias; havia cache em memória.  
**Teste real:** não realizado; não houve URL com timestamp de expiração observável.  
**Conclusão:** risco de reutilização foi reduzido por TTL + expiração explícita + invalidação 403; não comprovado como causa da ocorrência original.

### Hipótese C: Range rejeitado

**Evidência:** OkHttpDataSource cria Range conforme o `DataSpec`.  
**Teste real:** não realizado; sem URL, CDN, `adb` ou logcat.  
**Conclusão:** Range é um ponto pendente; não há base para desativá-lo ou atribuir-lhe o 403.

### Hipótese D: autenticação/CAPTCHA/PO Token

**Evidência:** o código não usa credenciais e possui códigos separados para bloqueio/login.  
**Teste real:** extração local não disponível.  
**Conclusão:** não há evidência para atribuir o erro à autenticação.

### Hipótese E: fallback remoto

**Evidência:** `fetchRemoteJson()` produz erro próprio antes do ExoPlayer quando o endpoint falha.  
**Teste:** `curl` para health retornou HTTP 200; `curl` para `/api/stream` com URL pública e parâmetros corretos retornou HTTP 500, JSON com `error`, sem URL.  
**Conclusão:** o fallback remoto está com falha 500 separada; ele não é a origem do `HttpDataSource 403` observado quando uma URL chega ao ExoPlayer.

### Hipótese F: rejeição inicial não recuperada

**Evidência:** a API do `expo-av` rejeita `loadAsync`/`createAsync` quando o carregamento falha; o código anterior só tentava retry no callback de status.  
**Teste de código:** revisão do caminho de Promise e bundle Metro após correção.  
**Conclusão:** falha de tratamento confirmada e corrigida para permitir uma nova extração quando a falha inicial contiver 403.

---

## 11. Correções aplicadas

### `src/services/mediaService.js`

- mantém a filtragem case-insensitive de `User-Agent` e `Accept-Encoding` antes do ExoPlayer;
- preserva headers não gerenciados;
- respeita expiração explícita da URL no cache;
- retorna resultado estruturado em `resumeAudio()` para que o Player possa reagir a falha de `playAsync()`;
- mantém retry limitado e invalidação de cache.

### `src/services/streamService.js`

- mantém a mesma sanitização de headers;
- mantém expiração explícita no cache alternativo.

### `src/screens/Player.js`

- adicionada detecção segura de erro 403;
- rejeição inicial de `Audio.Sound.createAsync()` agora invalida cache e faz uma única reextração;
- falha de `resumeAudio()`/`playAsync()` agora segue o mesmo caminho;
- callback de status continua com retry único para falhas que chegam como `status.error`.

### `python/ytdlp/stream.py`

- mantém a seleção original de áudio;
- expõe `container` e `mime_type` para diagnóstico seguro.

Não foram alterados formatos, versões de dependência, Kotlin, Chaquopy, Manifest, D-pad, login ou arquitetura do player.

---

## 12. Testes executados

| Comando/ação | Resultado | Status |
|---|---|---|
| Leitura de `.gitignore` e arquivos relevantes | Concluída | PASS |
| Auditoria do fluxo JS/Kotlin/Python/Gradle | Concluída | PASS |
| `yt-dlp --version` | Executável ausente | BLOCKED BY ENVIRONMENT |
| `python3 -B -c "import yt_dlp"` | `ModuleNotFoundError` | BLOCKED BY ENVIRONMENT |
| Extração local de URL pública | Não executada sem yt-dlp | NOT TESTED |
| `curl` health remoto | HTTP 200; JSON válido | PASS |
| `curl` `/api/stream` com parâmetros corretos | HTTP 500; JSON com erro; nenhuma URL retornada | FAIL — serviço remoto |
| `GET` direto da URL do CDN | Sem URL real local | NOT TESTED |
| `GET Range` direto da URL do CDN | Sem URL real local | NOT TESTED |
| AST Python dos cinco módulos | PASS | PASS |
| `git diff --check` | Sem erros | PASS |
| `npm run lint` | `eslint: not found` | BLOCKED BY ENVIRONMENT |
| `./gradlew :app:assembleRelease` com JDK 25 | Falhou resolvendo `com.facebook.react.settings` com `25.0.2` | FAIL — ambiente |
| `JAVA_HOME=JDK17 ./gradlew :app:assembleRelease` | Avançou até `installReleasePythonRequirements`; falhou: `Couldn't find Python 3.10` | FAIL — ambiente |
| `JAVA_HOME=JDK17 ./gradlew :app:createBundleReleaseJsAndAssets` | Metro bundle Android com 772 módulos | PASS |
| `adb devices` | `adb` ausente | BLOCKED BY ENVIRONMENT |
| `adb logcat` | Não executado | NOT TESTED |
| Teste físico de música, pausa, resume, seek e troca | Sem dispositivo/emulador | NOT TESTED |

O bundle Metro comprova que o JavaScript atual foi processado sem erro de sintaxe. Não houve `BUILD SUCCESSFUL` do APK porque Chaquopy não encontrou Python 3.10.

---

## 13. Segunda revisão

Depois das alterações, o fluxo foi revisado novamente:

- `Player.js` continua usando `mediaService` para áudio;
- não foi criada segunda instância global de áudio;
- falha de criação inicial agora pode reextrair uma vez;
- falha de retomada após pausa agora pode reextrair uma vez;
- callback de status mantém retry único;
- `User-Agent` e `Accept-Encoding` não são repassados pelo JavaScript ao ExoPlayer;
- `Referer`, `Origin`, `Accept` e demais headers não gerenciados continuam preservados;
- `Range` continua sob controle do ExoPlayer;
- cache considera TTL e expiração explícita;
- A → B → A usa chaves distintas por URL original;
- 403 invalida cache sem loop infinito;
- erros do fallback remoto continuam distintos de erros do ExoPlayer;
- nenhuma dependência foi alterada;
- bundle Android passou;
- build final ficou bloqueado exclusivamente pelo ambiente Python 3.10.

**Resultado:** não foi encontrado novo defeito estático no fluxo após a correção. A origem fina do bloqueio do CDN continua não determinável sem execução local do yt-dlp e observação em Android.

---

## 14. Problemas restantes

### Resolvido por código

- duplicação de headers gerenciados pelo ExoPlayer na fonte enviada pelo app;
- ausência de retry quando `createAsync/loadAsync` rejeita por 403;
- ausência de retorno estruturado para falha de `resumeAudio()`;
- cache sem leitura de expiração explícita;
- logs que poderiam deixar valores de query da URL expostos.

### Falhou

- fallback remoto `/api/stream`: HTTP 500, sem URL de stream.
- build com JDK 25: incompatibilidade do ambiente.
- build com JDK 17: Python 3.10 ausente.
- lint: `eslint` ausente.

### Não testado

- URL real do `info.get("url")`;
- nomes reais de `info.get("http_headers")` para uma faixa;
- resposta HTTP inicial do CDN;
- resposta Range do CDN;
- expiração real da URL;
- comparação A/B com e sem headers filtrados;
- login/CAPTCHA/PO Token em uma faixa real;
- reprodução em Android TV ou Android comum;
- logs `ExoPlayer`/`OkHttp`/`HttpDataSource` via `adb logcat`.

Sem esses testes, não é tecnicamente correto afirmar que o CDN deixou de responder 403 em runtime. O que está comprovado é a camada de origem, os defeitos de integração encontrados e as correções implementadas para URL/headers/cache/retry.

---

## 15. Atualização da investigação e instrumentação segura — 18/08/2026

Esta atualização foi feita sobre o código atual, sem aceitar a hipótese de headers como causa exclusiva.

### 15.1 Instrumentação adicionada

Em `src/services/mediaService.js`, foram adicionados eventos seguros no console JS:

- `STREAM_PLAYER_REQUEST`: registra `method=GET`, `requestType`, domínio, caminho sem query, `fromCache`, idade do stream, formato, extensão, container, MIME, codecs, protocolo, nomes dos headers e presença de expiração;
- `STREAM_HTTP_ERROR`: registra `status`, `method=GET`, `requestType`, domínio, metadados do stream, nomes dos headers e informação segura de Range;
- `stream-cache-hit`, `ytdlp-result` e `remote-result`: registram somente metadados não sensíveis e nomes de headers.

A query string e o fragmento da URL são substituídos por `?...REDACTED`. Não são registrados valores de `User-Agent`, `Referer`, `Origin`, cookies, assinaturas, tokens, `sig`, `n` ou `poToken`.

### 15.2 Limite importante da instrumentação

`Audio.Sound.createAsync()` delega a requisição ao `DataSource` interno do `expo-av`/ExoPlayer. O JavaScript recebe apenas o status de reprodução ou a rejeição da Promise; ele não recebe o objeto `DataSpec`, o header `Range` final, redirects nem o status de cada chamada OkHttp.

Por isso:

- `STREAM_PLAYER_REQUEST` informa `hasRange=false` apenas como característica da abertura da fonte na posição zero;
- erros de abertura inicial também são registrados com `hasRange=false`;
- resume, seek e erros recebidos sem confirmação do DataSource registram `hasRange=null`;
- `null` significa “não observável no JS”, não “sem Range”.

Para identificar definitivamente se o 403 foi inicial ou Range, ainda é necessário `adb logcat` com uma APK executando ou uma build/fonte nativa do `expo-av` instrumentada. Não foi feita uma substituição silenciosa do player nem foi desativado Range.

### 15.3 Resultado dos testes desta rodada

| Comando/ação | Resultado | Status |
|---|---|---|
| `git diff --check` | Sem erros | PASS |
| AST Python dos cinco módulos | `PYTHON_AST_PASS 5` | PASS |
| `JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 ./gradlew :app:assembleRelease --no-daemon` | Gradle, Kotlin, Expo e bundle avançaram; falhou em `:app:installReleasePythonRequirements` com `Couldn't find Python 3.10` | BLOCKED BY ENVIRONMENT |
| `npm run lint` | `eslint: not found` | BLOCKED BY ENVIRONMENT |
| `command -v adb` | Nenhum executável encontrado | BLOCKED BY ENVIRONMENT |
| `command -v yt-dlp` / `import yt_dlp` | Executável e módulo ausentes | BLOCKED BY ENVIRONMENT |
| `git status --short` | Verificação concluída; as alterações posteriores de diagnóstico estão listadas na seção 16 | PASS |

O build **não** terminou com `BUILD SUCCESSFUL` e nenhum APK novo foi validado. O bundle JavaScript foi processado durante o build, mas o APK final não foi produzido por falta do Python 3.10 exigido pelo Chaquopy.

### 15.4 Estado da causa

A causa da camada continua comprovada: o 403 é uma resposta HTTP recebida pelo cliente de mídia do ExoPlayer/OkHttp e propagada como `InvalidResponseCodeException`.

A causa específica no CDN continua **NÃO COMPROVADA POR FALTA DE RUNTIME**. Não há evidência suficiente para escolher entre:

- expiração ou assinatura da URL;
- rejeição de Range;
- header específico ou contexto de User-Agent/Referer;
- bloqueio por IP/provedor;
- restrição do formato;
- autenticação, CAPTCHA, PO Token ou política regional.

A filtragem de `User-Agent` e `Accept-Encoding` permanece porque elimina uma duplicação real demonstrada no caminho de construção da requisição, mas esta rodada não produziu um teste A/B ou resposta CDN que prove que ela foi o gatilho exclusivo do 403.

### 15.5 Correção de tratamento mantida

O código atual mantém:

- invalidação do cache após 403;
- no máximo uma nova extração por tentativa da faixa;
- retry para rejeição inicial de `createAsync()`;
- retry para `status.error`;
- retry para falha de `resumeAudio()`;
- cache limitado por TTL e por expiração explícita detectável;
- proteção de geração contra uma faixa antiga sobrescrever uma nova;
- callbacks tardios de uma faixa antiga são ignorados antes de serem associados ao diagnóstico do stream atual.

A instrumentação não transforma 403 em sucesso, não desativa Range e não cria retry infinito. A segunda revisão também confirmou que callbacks tardios de uma reprodução substituída não contaminam o diagnóstico da faixa atual.

### 15.6 Validação runtime pendente

Continuam não testados em dispositivo/emulador:

1. extração de uma URL real pelo yt-dlp empacotado no Chaquopy;
2. GET inicial com resposta 200/206;
3. Range durante buffering, seek e resume;
4. status e domínio do request que recebe 403;
5. comparação A/B de headers;
6. reprodução, pausa, retomada, troca A → B → A e expiração real;
7. ausência de `InvalidResponseCodeException` após a correção.

Conclusão desta atualização: a correção está validada por análise estática, bundle/processamento JS e build parcial; **não está validada em runtime Android e o motivo específico do 403 no CDN ainda não pode ser declarado como causa comprovada**.

---

## 16. Diagnóstico estruturado de erros — 18/08/2026

Esta etapa não altera a causa do HTTP 403. Ela corrige a perda de informação entre a exceção original e a interface do Player.

### 16.1 Problema encontrado

Antes desta alteração, o fluxo podia reduzir uma falha a:

```text
{ success: false, code: "HTTP_403", error: "..." }
```

ou transformar o resultado em `new Error(...)` no `Player.js`, descartando `stage`, `source`, exceção original, formato, cache e contexto de retry.

### 16.2 Estrutura implementada

`src/utils/errors.js` agora fornece:

- `createStreamDiagnostic()`;
- `withRetryContext()`;
- `formatStreamError()`;
- `formatStreamDebug()`;
- `safeUrlParts()`;
- `safeErrorText()`;
- `getHttpStatus()`;
- `getHeaderPresence()`.

Para uma falha de carregamento do ExoPlayer, a estrutura inclui, quando conhecida:

```text
success=false
code=STREAM_HTTP_403
stage=PLAYER_LOAD
source=EXOPLAYER_OKHTTP
httpStatus=403
method=GET
mediaType=audio
domain=<domínio seguro>
path=<caminho sem query>
format/container/mimeType/protocol
formatId/codec/bitrate
range=false ou null
fromCache/cacheHit/cacheAge/cacheExpired/cacheInvalidated
retryAttempt/retryPerformed
headerPresence
exceptionClass/exceptionMessage/originalError
providerError
causes/attempts
```

Campos ausentes não são inventados. A interface usa `Não disponível` ou `NÃO OBSERVÁVEL NESTA CAMADA` quando o dado não existe.

### 16.3 Preservação por camada

- `python/ytdlp/stream.py`: erros viram `YTDLP_EXTRACTION_ERROR`, `YTDLP_FORMAT_NOT_FOUND`, `YTDLP_VIDEO_UNAVAILABLE`, `YTDLP_AUTH_REQUIRED`, `YTDLP_PROVIDER_BLOCKED` ou `YTDLP_TIMEOUT`, com `stage`, `source`, `exceptionClass`, `exceptionMessage`, `providerError` e `originalError` seguros.
- `python/ytdlp/main.py`: exceções na fronteira Python mantêm código, etapa, classe e mensagem segura.
- `YtDlpModule.kt`: o transporte Chaquopy preserva os campos estruturados; falhas nativas recebem `stage=CHAQUOPY` ou `stage=NATIVE_MODULE` e classe da exceção.
- `src/native/YtDlpBridge.js`: não reduz mais a exceção a apenas `code/error`; mantém a estrutura recebida e sanitiza mensagens antes do log.
- `src/services/mediaService.js`: cria diagnósticos para `STREAM_URL`, `YTDLP_EXTRACTION`, `HTTP_RESPONSE`, `PLAYER_LOAD`, `PLAYER_PLAY`, `PLAYER_RESUME` e `PLAYER_SEEK`. O cache, a extração, a URL segura, os headers presentes e o histórico de tentativas são anexados.
- `src/services/streamService.js`: aplica o mesmo contrato ao consumidor alternativo e diferencia falhas do backend das falhas do yt-dlp.
- `src/screens/Player.js`: não transforma mais uma falha estruturada em erro genérico. O retry 403 preserva tentativa 1, invalidação do cache e tentativa 2; a mensagem final inclui o histórico.

### 16.4 Interface

A tela Player passa a exibir uma mensagem rastreável, por exemplo:

```text
Não foi possível reproduzir o áudio.
Etapa: PLAYER_LOAD
Origem: EXOPLAYER_OKHTTP
Resultado: HTTP 403
Domínio: <domínio>
Caminho seguro: <path>
Cache: NÃO
Retry: Tentativa 2; Uma nova tentativa foi realizada.
Range: NÃO OBSERVÁVEL NESTA CAMADA
Causa detectada: O servidor/CDN rejeitou a requisição HTTP.
Detalhes: O servidor retornou HTTP 403 durante PLAYER_LOAD.
Detalhe original: Response code: 403
```

Quando `__DEV__` estiver ativo, o painel adicional mostra `formatStreamDebug()` com código, etapa, MIME, protocolo, cache, retry, headers presentes/ausentes, redirects disponíveis, mensagem original, provider error e tentativas. Nenhuma URL assinada completa é exibida.

### 16.5 Retry e cadeia de tentativas

O retry continua limitado a uma nova tentativa:

```text
Tentativa 1 → falha estruturada
cacheInvalidated=true
nova extração
Tentativa 2 → falha estruturada
Resultado → falha definitiva com attempts=[tentativa1,tentativa2]
```

A mesma lógica é usada para rejeição inicial do `createAsync`, `status.error` e falha de `resumeAudio`. Não há retry infinito.

### 16.6 Logcat nativo seguro

`YtDlpModule.kt` adicionou o método `logStreamEvent()` com a tag:

```text
LomaTunesStream
```

São registrados somente `stage`, `status`, `domain`, `format`, `protocol`, `fromCache`, `retry` e `range`. O domínio/formato/protocolo são filtrados por caracteres permitidos; URL, query, cookies, assinaturas e valores de headers não entram no log.

O JavaScript envia eventos observáveis de `YTDLP_EXTRACTION`, `PLAYER_LOAD`, `PLAYER_RESUME` e `PLAYER_SEEK`. O request Range real do OkHttp continua não observável no JavaScript; nesses casos o log registra `range=unknown`, não uma conclusão inventada.

### 16.7 Códigos e diferenciação de origem

- CDN/player: `STREAM_HTTP_<status>` com `source=EXOPLAYER_OKHTTP`;
- backend/fallback: `BACKEND_HTTP_<status>` com `source=BACKEND`;
- yt-dlp: códigos `YTDLP_*` com `source=YTDLP`;
- Python/Chaquopy/native: `PYTHON_ERROR`, `CHAQUOPY_ERROR` ou `NATIVE_MODULE_ERROR` com sua etapa;
- player: `PLAYER_LOAD_ERROR`, `PLAYER_PLAY_ERROR`, `PLAYER_RESUME_ERROR` e `PLAYER_SEEK_ERROR` quando não há status HTTP.

Isso impede que um 403 do endpoint remoto seja apresentado como se fosse o mesmo 403 do CDN de mídia.

### 16.8 Testes desta implementação

| Teste | Resultado | Status |
|---|---|---|
| AST dos cinco módulos Python | `PYTHON_AST_PASS 5` | PASS |
| Redação Python de URL com `sig` e `n` | Segredos removidos; somente domínio/caminho preservado | PASS |
| Diagnóstico JS sintético de `InvalidResponseCodeException` 403 | `STREAM_HTTP_403`, `PLAYER_LOAD`, `EXOPLAYER_OKHTTP`, domínio/caminho seguros | PASS |
| Histórico sintético de duas tentativas | `retryAttempt=2`, `retryPerformed=true`, `cacheInvalidated=true` | PASS |
| Formatação debug sintética | Cache, Range, headers, exceção e tentativas presentes | PASS |
| `git diff --check` | Sem erros | PASS |
| `JAVA_HOME=JDK17 ./gradlew :app:createBundleReleaseJsAndAssets --no-daemon` | 772 módulos; `BUILD SUCCESSFUL` do bundle | PASS |
| `JAVA_HOME=JDK17 ./gradlew :app:compileReleaseKotlin --no-daemon` | Compilação Kotlin concluída; somente warnings de parâmetros não utilizados | PASS |
| `npm run lint` | `eslint: not found` | BLOCKED BY ENVIRONMENT |
| `./gradlew :app:assembleRelease` | Ainda depende do Python 3.10 do Chaquopy; APK final não validado | BLOCKED BY ENVIRONMENT |
| Reprodução com música pública | Sem APK/dispositivo nesta sessão | NOT TESTED |
| GET 200/206/403 real do CDN | Sem URL extraída pelo yt-dlp | NOT TESTED |
| Range, seek e resume reais | Sem `adb`/logcat/dispositivo | NOT TESTED |

### 16.9 Limitação e conclusão

Os testes sintéticos comprovam que a informação não é mais reduzida a `403`, `500`, `Stream Error` ou `InvalidResponseCodeException` na camada JavaScript. O bundle e o Kotlin comprovam que o contrato compila.

Eles não comprovam que o CDN aceitará a URL em runtime. A causa específica do 403 continua **NÃO COMPROVADA POR FALTA DE RUNTIME** até existir uma reprodução real com `adb logcat` e, idealmente, observação do DataSource/OkHttp.
