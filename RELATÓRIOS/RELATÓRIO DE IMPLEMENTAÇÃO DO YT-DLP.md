# Relatório de Implementação do yt-dlp local

**Data:** 10 de agosto de 2026  
**Projeto:** LomaTunes  
**Objetivo:** executar pesquisa e extração de streams com yt-dlp dentro do APK Android, sem usar um servidor externo como processamento principal.

## 1. Auditoria do projeto antes da implementação

- **Expo:** projeto Expo SDK 51 com projeto Android nativo presente e script `expo run:android`; portanto, não é Expo Go Managed puro. É um projeto Expo com workflow prebuild/bare (a pasta `android/` está versionada e contém alterações nativas).
- **Expo:** `~51.0.0`.
- **React Native:** `0.74.5`.
- **Gradle:** wrapper `8.8`.
- **Android Gradle Plugin:** `8.2.1`, declarado no catálogo do React Native 0.74.5; a resolução Gradle não pôde ser concluída neste ambiente.
- **Kotlin:** `1.9.23` no `android/build.gradle`; o catálogo do React Native declara `1.9.22` como referência de dependências. O plugin auxiliar Expo local usa `1.9.24` apenas para o build desse plugin. Esses valores são declarados/inferidos, não confirmados por uma avaliação Gradle bem-sucedida.
- **Java:** o ambiente desta sessão possui OpenJDK `25.0.2`. Esse JDK não é compatível com a cadeia atual Gradle/Groovy: a avaliação falhou com `Unsupported class file major version 69`. O build deve ser executado com JDK 17 (ou outro JDK suportado pelo AGP 8.2.1).
- **Android SDK:** `compileSdk 34`, `targetSdk 34`, Build Tools `34.0.0`, NDK `26.1.10909125`. O SDK instalado não pôde ser confirmado neste ambiente porque `ANDROID_HOME`/`ANDROID_SDK_ROOT` não estão definidos.
- **minSdk:** era 23 e foi elevado para 24, requisito do Chaquopy 17.0.
- **Arquitetura:** antes, React Native declarava `armeabi-v7a,arm64-v8a,x86,x86_64`. A configuração final usa somente `arm64-v8a` e `x86_64` (64-bit), alvo dos dispositivos atuais e Android TV; ARM64 é a arquitetura principal.
- **Player:** `expo-av` `~14.0.0`, usando `Audio.Sound.createAsync` com URL de mídia.

## 2. Como o sistema funcionava

### Pesquisa

`Search.js` faz debounce de 500 ms e chama `searchService.searchTracks`. O serviço tenta `YtDlpBridge.search` primeiro quando os módulos nativos existem e, antes desta implementação, caía no endpoint remoto `https://lavalink-do-bot-discord-crbo.onrender.com/api/search` quando o módulo local falhava.

### Stream

`Player.js` chama `mediaService.getStreamUrl`. Antes, `mediaService` tentava listar formatos através de módulos nativos inexistentes e depois chamava o endpoint remoto `/api/stream`. O erro de stream 500 ocorria nesse fallback remoto ou na indisponibilidade do backend, não em um servidor local do APK.

`streamService.js` também possuía fallback remoto semelhante. Não havia servidor HTTP local implementado.

### yt-dlp existente

Já existiam módulos Python em `python/ytdlp/`, mas eram código Python sem integração Android real. Também havia `src/native/YtDlpBridge.js` esperando `SearchModule`, `StreamModule`, `DownloadModule` e `PythonBridge`, porém esses módulos não estavam registrados em `LomaTunesPackage`. Assim, a ponte não funcionava no APK.

## 3. Viabilidade e compatibilidade

A documentação oficial do Chaquopy 17.0 foi consultada:

- Chaquopy 17.0 suporta AGP entre 7.3 e 9.2.
- Requer `minSdk` 24.
- Disponibiliza Python 3.10–3.14.
- A versão final adotada foi **Python 3.10** (Python do build EAS SDK 51 / Ubuntu 22.04, oficialmente suportado pelo Chaquopy 17.0.0), que também suporta `arm64-v8a` e `x86_64`.
- Gradle 8.8 é compatível com o AGP 8.2.1 do projeto.
- O código Python pode ser apontado para um diretório externo com `chaquopy.sourceSets`.
- Referências: [Chaquopy Android](https://chaquo.com/chaquopy/doc/current/android.html), [versões](https://chaquo.com/chaquopy/doc/current/versions.html), [Java API](https://chaquo.com/chaquopy/doc/current/java.html).

**Ajuste necessário:** elevar `minSdk` de 23 para 24. Essa mudança foi autorizada antes da implementação. O JDK 25 deve ser substituído por JDK 17 para executar o build nesta configuração.

## 4. Arquitetura implementada

```text
React Native
    ↓ NativeModules.YtDlpModule
Android/Kotlin (ExecutorService fora da UI thread)
    ↓ Chaquopy Java API
Python ytdlp.main.request_json
    ↓
yt-dlp
    ↓
URL direta de áudio/vídeo compatível
    ↓
expo-av / ExoPlayer
```

- Foi criado um único módulo nativo `YtDlpModule`, em vez de módulos nativos fictícios separados.
- Cada operação é executada em um executor de thread única, evitando concorrência desnecessária e bloqueio da UI.
- Existe `cancelCurrentRequest` para sinalizar/cancelar a tarefa atual antes de iniciar outra; a Promise é resolvida uma única vez e resultados obsoletos são descartados. Como yt-dlp executa chamadas Python síncronas, a interrupção física de uma chamada de rede depende do ponto em que a thread está; timeouts e descarte por geração evitam efeitos incorretos, mas não substituem uma interrupção cooperativa nativa completa.
- O transporte entre Kotlin e Python usa JSON estruturado e converte objetos JSON para `WritableMap`/`WritableArray` do React Native.
- Não foram adicionados cookies, senhas, tokens, contas ou credenciais.
- Não foi criado servidor HTTP local: a URL direta é suficiente para os formatos selecionados e evita manter uma porta aberta.

### Seleção de formatos

- Áudio: prioriza `bestaudio[ext=m4a]`, com fallback para melhor áudio disponível.
- Vídeo: seleciona `best[ext=mp4]` com vídeo e áudio no mesmo arquivo, limitado a 720p por padrão.
- Não há merge de `bestvideo+bestaudio`, pois isso exigiria FFmpeg. Consequentemente, vídeos que só oferecem DASH separado podem ter qualidade reduzida ou retornar `FORMAT_NOT_FOUND`.
- A resposta inclui `http_headers` extraídos pelo yt-dlp para permitir evolução futura do player; o `mediaService` também os repassa ao `expo-av`.

## 5. Arquivos modificados

- `android/build.gradle` — declarou Chaquopy 17.0.0 e alterou o default de minSdk para 24.
- `android/settings.gradle` — garantiu os repositórios de plugin necessários.
- `android/app/build.gradle` — aplicou Chaquopy, configurou Python 3.10, instalou apenas yt-dlp, apontou para `../../python` e restringiu ABIs para `arm64-v8a`/`x86_64`.
- `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` — ponte RN/Chaquopy assíncrona, operações locais e cancelamento.
- `android/app/src/main/java/com/lomatunes/app/LomaTunesPackage.kt` — registrou `YtDlpModule` mantendo o módulo de controle remoto.
- `src/native/YtDlpBridge.js` — substituiu referências a módulos que não existiam pela API do módulo real e normalizou erros/resultado de pesquisa.
- `src/services/mediaService.js` — usa extração local de áudio/vídeo como caminho principal e repassa headers ao player; mantém fallback somente para builds sem módulo nativo.
- `src/services/downloadService.js` — alinhado à ponte atual; mantém a API de downloads, mas retorna `DOWNLOAD_UNAVAILABLE` porque o escopo implementado é streaming local.
- `src/services/searchService.js` — não cai automaticamente em backend remoto quando o módulo local está presente e falha.
- `src/services/streamService.js` — foi simplificado para usar a ponte real, com cache temporário e fallback apenas sem módulo nativo.
- `src/screens/Player.js` — adicionou reprodução de vídeo com `expo-av`/`Video`, headers, troca de tipo e proteção contra resultados obsoletos.
- `src/utils/errors.js` — adicionou tradução de erros de yt-dlp para mensagens úteis.
- `python/requirements.txt` — deixou explícita a única dependência runtime.
- `python/ytdlp/main.py` — adicionou API JSON, validação e códigos de erro.
- `python/ytdlp/stream.py` — corrigiu seleção para streams diretos sem merge e incluiu metadados/headers.
- `RELATÓRIO DE IMPLEMENTAÇÃO DO YT-DLP.md` — este relatório.

## 6. Tratamento de erros

A camada Python e a ponte retornam códigos distintos, incluindo:

- `INVALID_URL` / `INVALID_QUERY`
- `VIDEO_UNAVAILABLE`
- `FORMAT_NOT_FOUND`
- `NETWORK_ERROR`
- `TIMEOUT`
- `AUTH_REQUIRED`
- `PROVIDER_BLOCKED`
- `PYTHON_ERROR`
- `NATIVE_MODULE_UNAVAILABLE`
- `STREAM_ERROR`

A UI existente já exibe o texto retornado em `Player.js` e `Search.js`; a função `translateYtDlpError` está disponível para telas que desejem mensagens traduzidas. O erro genérico “Stream Error (500)” deixou de ser a única informação no caminho local.

## 7. Testes realizados

### Realizados

- Auditoria estática dos arquivos Expo, React Native, Gradle, Kotlin, Python, serviços, ponte e player.
- Verificação das versões declaradas e do catálogo do React Native.
- Consulta da documentação oficial do Chaquopy 17.0.
- Verificação da disponibilidade do Python local: Python 3.12.1 presente no ambiente de desenvolvimento; no build EAS (Ubuntu 22.04) o `python3` é 3.10.12, versão adotada na configuração final.
- Verificação de que `yt-dlp` não está instalado no host; isso é esperado, pois será instalado pelo Chaquopy durante o build.
- Tentativa de avaliação Gradle: falhou antes da configuração por Java 25 (`Unsupported class file major version 69`).

### Ainda não realizados por limitação do ambiente

- Build APK/debug ou release com Chaquopy.
- Instalação pip de yt-dlp via Gradle.
- Teste real de pesquisa, thumbnail, duração e título no dispositivo.
- Reprodução real, pausa, retomada, troca de faixa e teste de vídeo.
- Teste em Android TV/ARM64, D-pad/foco e reprodução em background.
- Teste de URLs reais do YouTube. A disponibilidade depende da rede, versão do extractor, região e políticas do provedor.

## 8. Problemas restantes e próximos passos

1. **JDK do ambiente:** configurar JDK 17 e `JAVA_HOME` antes do build. Sem isso, o Gradle não avalia o projeto. O ambiente desta sessão possui apenas JDK 21 e 25, sem JDK 17 instalado.
2. **Android SDK:** configurar `ANDROID_HOME` ou `ANDROID_SDK_ROOT` e instalar SDK 34/Build Tools 34/NDK conforme necessário.
3. **Expo prebuild:** como `android/` é versionado, alterações manuais funcionam na árvore atual, mas uma execução futura de `expo prebuild --clean` pode sobrescrevê-las. Para regeneração automática, deve ser criado um config plugin Expo específico para Chaquopy.
4. **Vídeo HD:** sem FFmpeg, o app usa vídeo progressivo com áudio integrado. Para 1080p/DASH será necessário adicionar FFmpeg compatível ou trocar o player por uma solução que aceite manifest/duas fontes.
5. **URLs expiradas:** URLs extraídas têm validade limitada; o cache atual de URLs em JS continua temporário e não deve ser persistido indefinidamente. Em caso de expiração, a aplicação deve extrair novamente.
6. **YouTube sem login:** o app não tenta burlar autenticação. Conteúdos que exigirem login, CAPTCHA, verificação ou cookies retornam erro específico.
7. **Download:** o antigo `DownloadModule` nunca foi implementado/registrado. Esta implementação mantém a API de compatibilidade, mas o objetivo entregue é streaming local, não download persistente.
8. **Cancelamento físico:** a ponte cancela Future/Promise e descarta resultados obsoletos; uma chamada síncrona já dentro do yt-dlp pode continuar até o timeout de rede. Para interrupção física imediata, ainda seria necessário adicionar hook cooperativo ao extractor ou usar worker isolado.
9. **Licença e políticas:** o uso do yt-dlp e a reprodução de conteúdos devem respeitar os termos do provedor e os direitos aplicáveis.

**Conclusão:** a integração local foi preparada de forma não destrutiva para o workflow Expo com Android nativo. O código passou por validação sintática, mas a DSL Chaquopy, o empacotamento pip e a execução da ponte ainda não foram comprovados em um APK porque o ambiente só possui JDK 25 e falha antes da avaliação Gradle. É necessário repetir o build com JDK 17 e testar em dispositivo ARM64/Android TV antes de declarar a reprodução local validada.
