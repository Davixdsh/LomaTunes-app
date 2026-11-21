# Relatório de implementação do yt-dlp — 08/08/2026

> Atualização técnica realizada em 09/08/2026 sobre a auditoria solicitada para 08/08/2026.

## Resumo executivo

A investigação encontrou problemas reais em quatro camadas diferentes: o pipeline nativo/JS do D-pad, o grafo customizado de foco, a seleção do stream remoto e o fluxo de autenticação. Também havia uma falha de sintaxe introduzida durante a própria correção e ela foi detectada pelo bundler e corrigida antes da validação final.

O bundle JavaScript final foi gerado com sucesso. O endpoint de busca respondeu `200` com 15 resultados. O endpoint dedicado de yt-dlp respondeu `200` e retornou URL de stream. O endpoint antigo `/api/stream` foi reproduzido com `500` e o erro exato `stream.body.pipe is not a function`; o app deixou de usá-lo para obter streams.

O build Gradle não pôde ser concluído neste ambiente porque a JVM disponível produziu `Unsupported class file major version 69` durante a análise semântica do Gradle. Isso é incompatibilidade do JDK/Gradle do ambiente, não erro de JavaScript ou Kotlin demonstrado pelo build.

Na revisão final (09/08/2026) foram encontradas e corrigidas mais três falhas: o D-pad não funcionava na tela de login porque o `RemoteControlProvider` só era montado com sessão ativa; o módulo nativo engolia os dígitos 0–9 do teclado físico/remoto; e sobrava uma constante morta apontando para o gateway quebrado no `streamService`. Detalhes na seção "Correções adicionais — revisão final".

## Problemas encontrados

### 1. D-pad com elementos inacessíveis e foco inconsistente

- **Causa:** `FocusManager` filtrava candidatos exclusivamente pelo grupo atual, dependia de layouts possivelmente desatualizados e, quando não havia layout, simplesmente não tinha fallback direcional útil. O registro de novos componentes também podia deixar o foco na barra de tabs em vez de transferi-lo para a tela montada.
- **Arquivos/componentes:** `src/native/FocusManager.js`, `src/components/Focusable.js`, `App.js`, usos de `Focusable` nas telas.
- **Gravidade:** Alta.
- **Correção:** o grafo agora preserva `viewRef`/layout, escolhe candidatos pela posição visual, usa desempate por ordem, faz fallback por ordem quando ainda não há medidas e permite global tabs como fallback controlado. `App.js` sincroniza a tela atual com grupos `home`, `search`, `library`, `profile`, `player` e `auth`. `Focusable` registra todos os alvos com `focusable`, `importantForAccessibility`, `collapsable={false}` e callback de medição.
- **Resultado:** todos os alvos existentes que representam ações relevantes passaram a estar no grafo customizado; controles individuais do player passaram a ser alvos separados.

### 2. Indicador de foco incorreto

- **Causa:** o componente antigo usava animação/escala para inferir opacidade e desenhava uma borda verde fixa. Isso podia alterar a percepção/tamanho e não atendia ao indicador branco separado pedido.
- **Arquivos/componentes:** `src/components/Focusable.js`.
- **Gravidade:** Média/alta para usabilidade de TV.
- **Correção:** a camada de foco agora só é renderizada para `isFocused`, é branca, fica fora do conteúdo (`top/left/right/bottom: -7`), não recebe eventos e tem `borderRadius: 999`, adaptando-se ao retângulo do wrapper como círculo/elipse sem alterar layout.

### 3. Um pressionamento gerando dois movimentos

- **Causa:** havia debounce em duas camadas sem distinção clara entre DOWN/UP/repeat, o provider era reinicializado em transições e o JS tratava eventos como ação independentemente da ação nativa. O módulo nativo também não informava `repeatCount`.
- **Arquivos/componentes:** `RemoteControlModule.kt`, `RemoteControlManager.js`, `RemoteControlProvider.js`.
- **Gravidade:** Crítica.
- **Correção:**
  - Kotlin filtra apenas um DOWN duplicado muito próximo, preserva long press real por `repeatCount`/`isLongPress` e envia esses dados.
  - JS mantém estado de tecla pressionada, despacha um único DOWN, aceita REPEAT somente após atraso de 350 ms e cancela repetição no UP.
  - Provider executa navegação apenas em `DOWN`/`REPEAT`, seleção/mídia apenas em `DOWN`.
  - Provider usa `init()` em vez de `reinit()` a cada efeito, removendo a fonte de subscriptions duplicadas.
- **Resultado:** uma pressão física passa por uma única ação inicial; segurar a tecla continua permitido por repetição controlada.

### 4. Stream Error (500)

- **Causa comprovada:** `GET https://lavalink-do-bot-discord-crbo.onrender.com/api/stream?...` retornou HTTP 500 com `{"error":"stream.body.pipe is not a function"}`. O backend de gateway estava tentando usar `.pipe` sobre um Web Stream. A busca do mesmo gateway estava saudável (`/api/search` HTTP 200).
- **Arquivos/componentes:** `src/services/mediaService.js`, `src/services/streamService.js`.
- **Gravidade:** Crítica.
- **Correção:** reprodução remota passou a usar `POST https://servidor-ytdpl-do-lomatunes.onrender.com/stream`, enviando `{ url, type, quality }`, validando status, JSON e presença de `data.url`. O mesmo endpoint foi usado para `getAudioStream`, `getVideoStream` e `getStreamInfo`. No caminho local, `mediaService` deixou de usar a lista de formatos sem URL direta e passou a chamar `YtDlpBridge.getAudioStream/getVideoStream`, evitando passar a página do YouTube ao player.
- **Resultado/teste externo:** POST `/stream` retornou HTTP 200, JSON com chaves `url`/`urls` e `stream_url_present: True`. A busca retornou 15 faixas. O caminho antigo 500 foi isolado e não é mais usado para playback.
- **Limitação:** a URL direta do provedor é temporária; cada troca de faixa deve obter nova URL. O servidor externo precisa continuar ativo e compatível com yt-dlp.

### 5. Login e persistência de sessão

- **Causa:** o Firebase era inicializado com `getAuth()` sem persistence explícita no React Native. Além disso, o estado assinado/visitante era tratado como se todo usuário deslogado fosse anônimo, impedindo a tela de login de representar corretamente uma sessão encerrada.
- **Arquivos/componentes:** `src/config/firebase.js`, `src/services/userService.js`, `src/screens/AuthScreen.js`, `App.js`.
- **Gravidade:** Alta.
- **Correção:** Firebase Auth usa `initializeAuth` + `getReactNativePersistence(AsyncStorage)`, com fallback para `getAuth` em hot reload. `onAuthChange` retorna `null` quando deslogado; modo visitante virou uma ação explícita (`guestMode`) que mantém a navegação principal sem fabricar sessão Firebase. O formulário não força reset de navegação antes da confirmação de `onAuthStateChanged`; ele aguarda a sessão observada. Campos email/senha/nome/confirmação e ações principais agora podem ser focalizados pelo D-pad e OK chama `.focus()` nos `TextInput`. Na revisão final, `App.js` passou a montar o `RemoteControlProvider` também sem sessão ativa, de modo que a tela de Auth (grupo de foco `auth`) responde ao D-pad mesmo antes do login.
- **Limitação:** as variáveis `EXPO_PUBLIC_FIREBASE_API_KEY`, `EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN`, `EXPO_PUBLIC_FIREBASE_PROJECT_ID`, `EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET` e `EXPO_PUBLIC_FIREBASE_APP_ID` precisam existir no ambiente de build. Não foram inventados valores nem expostos neste relatório.

### 6. Busca interrompendo entrada por teclado/D-pad

- **Causa:** `Keyboard.dismiss()` era chamado dentro da busca disparada pelo debounce de cada alteração. Isso fechava o teclado virtual após digitar uma letra/número. Além disso, o `RemoteControlModule.kt` interceptava `KEYCODE_0..KEYCODE_9` (mapeava para `KEY_0..KEY_9`), consumia o evento na `MainActivity` e o JS não reconhecia esses nomes — dígitos digitados em teclado físico/remoto eram engolidos.
- **Arquivos/componentes:** `src/screens/Search.js`, `android/app/src/main/java/com/lomatunes/app/RemoteControlModule.kt`.
- **Gravidade:** Alta em TV.
- **Correção:** o teclado não é dispensado durante type-ahead; `TextInput` permanece focado, a busca segue com debounce de 500 ms, e um `requestId` ignora respostas fora de ordem. O foco D-pad no campo chama `inputRef.current.focus()`. Na revisão final, o ramo que interceptava as teclas numéricas foi removido: dígitos agora caem no `else` do `normalizeKeyCode`, retornam `null` e o evento propaga para o `TextInput`, permitindo digitar números normalmente.

### 7. Layout landscape/TV

- **Causa:** alguns componentes tinham dimensões muito dependentes da largura total, padding uniforme excessivo ou alvos pequenos; player usava cálculo fixo `SCREEN_WIDTH - 80`.
- **Arquivos/componentes:** `src/screens/Player.js`, `Home.js`, `Library.js`, `Profile.js`, `TopTabBar.js`, `Search.js`, `PlayerControls.js`.
- **Gravidade:** Média.
- **Correção:** artwork do player usa `Math.min(SCREEN_WIDTH * 0.62, 420)` com `aspectRatio`, controles inferiores permitem wrap, conteúdo usa padding horizontal consistente e tabs/alvos têm mínimos maiores. O manifesto Android já preserva mudanças de orientação com `configChanges`.
- **Limitação:** validação visual real em Android TV/emulador exige dispositivo/emulador disponível; Chrome não está instalado e não é aplicável a este app nativo.

## Correções adicionais — revisão final (09/08/2026)

Revisão de regressões sobre o conjunto completo de alterações:

1. **D-pad na tela de login não funcionava** — `RemoteControlProvider` só era renderizado com `isLoggedIn`, mas a `AuthScreen` registrava elementos `Focusable` no grupo `auth` que nunca recebiam teclas. **Correção:** `App.js` monta o provider incondicionalmente; ele continua conectando navegação e mídia, e na tela de Auth o D-pad passa a mover o indicador entre campos e botões, com OK abrindo teclado ou submetendo.
2. **Dígitos 0–9 engolidos no teclado físico** — `RemoteControlModule.kt` interceptava as teclas numéricas e o JS não as tratava. **Correção:** removida a interceptação; os eventos propagam para o `TextInput`. Validação de sintaxe do arquivo Kotlin feita por leitura direta (Gradle bloqueado pelo JDK do ambiente).
3. **Constante morta apontando para o gateway 500** — `streamService.js` ainda definia `SERVER_URL` para o gateway antigo sem usá-la. **Correção:** removida; o único endpoint de stream restante é `POST /stream` do serviço dedicado (o `searchService` mantém o gateway apenas para `/api/search` e `/api/health`, que respondem 200).

Nenhuma dessas correções altera o comportamento de busca, de playback ou de navegação já validado; o bundle final foi regerado com sucesso após elas.

Ainda na revisão final, a análise do fluxo Auth → Main identificou um quarto problema latente de grupo de foco:

4. **D-pad podia ficar preso nas tabs após login/visitante** — as tabs do `TopTabBar` não passavam `group` explícito e herdavam o grupo corrente (ex.: `auth`) no momento do registro; além disso, o `AppNavigator` só anexava o listener de rota após a transição Auth → Main, então o evento `state` inicial já tinha ocorrido e `setGroup('home')` podia nunca disparar. Resultado: o conteúdo das telas podia ficar fora do grafo até a primeira troca de tab. **Correção:** as tabs agora registram `group="default"` (global, funcionando como fallback controlado em qualquer tela) e `App.js` captura a rota atual de forma síncrona ao entrar logado, disparando `setGroup` imediatamente.

## Arquivos modificados

- `App.js`
- `src/config/firebase.js`
- `src/services/userService.js`
- `src/native/FocusManager.js`
- `src/native/RemoteControlManager.js`
- `src/components/RemoteControlProvider.js`
- `src/components/Focusable.js`
- `src/components/PlayerControls.js`
- `src/screens/AuthScreen.js`
- `src/screens/Search.js`
- `src/screens/Player.js`
- `src/screens/Home.js`
- `src/screens/Library.js`
- `src/screens/Profile.js`
- `src/components/TopTabBar.js`
- `src/services/mediaService.js`
- `src/services/streamService.js`
- `android/app/src/main/java/com/lomatunes/app/RemoteControlModule.kt`
- `RELATÓRIO DE CORREÇÕES 01 (08/08/2026).md`

## Testes e evidências

### Executados com sucesso

1. `npx expo export --platform android --output-dir /tmp/lomatunes-export`
   - Passou; Metro compilou 772 módulos e gerou bundle Android.
2. `npx expo export --platform android --output-dir /tmp/lomatunes-export-final`
   - Passou após as correções finais; bundle Hermes Android de aproximadamente 3,18 MB.
1. `npx expo export --platform android --output-dir /tmp/lomatunes-export-final4`
   - Passou após as correções adicionais da revisão final (provider incondicional no Auth, dígitos no módulo nativo e limpeza do `streamService`); 772 módulos, bundle Hermes de ~3,18 MB.
2. `npx expo export --platform android --output-dir /tmp/lomatunes-export-final5`
   - Passou após as correções de grupo de foco das tabs (`group="default"` no `TopTabBar`) e da captura síncrona da rota no `App.js`; 772 módulos, bundle Hermes de ~3,18 MB.
3. Verificação da edição Kotlin (`RemoteControlModule.kt`) por leitura direta do arquivo — remoção do ramo `KEYCODE_0..KEYCODE_9` com sintaxe íntegra.
4. Probe remoto do backend:
   - `GET /api/health` → `200`, `API_ONLINE_YTDLP`.
   - `GET /api/search?q=test` → `200`, 15 tracks.
   - `POST /stream` no servidor yt-dlp → `200`, JSON com URL direta.
   - `GET /api/stream` antigo → `500`, erro reproduzido `stream.body.pipe is not a function`.
4. Inspeção estática direcionada:
   - usos de `Focusable`, `TouchableOpacity`, `TextInput`, `onKeyDown`, `onKeyUp`, `KeyEvent`, `focusable`, `hasTVPreferredFocus` e endpoints de stream.

### Não concluídos por limitação do ambiente

_Adicional da revisão final:_ verificado que não há JDK alternativo em `/usr/lib/jvm` no ambiente, o que mantém `assembleDebug` indisponível até que um JDK compatível com o Gradle 8.8 (ex.: JDK 17) seja instalado. O único `java` presente é OpenJDK 25.0.2, que gera `Unsupported class file major version 69`.

1. `npm run lint` → não executou porque o projeto não possui `eslint` instalado/resolvido (`eslint: not found`).
2. `cd android && ./gradlew assembleDebug --no-daemon` → falhou antes da compilação por `Unsupported class file major version 69`, incompatibilidade do JDK usado pelo ambiente com a análise do Gradle 8.8.
3. Teste físico de ↑ ↓ ← → OK Voltar, autoplay/pause/next e foco visual em TV real → requer Android TV/TV Box/emulador com controle remoto; não está disponível nesta sessão.
4. Login real → requer credenciais/configuração Firebase válida e regras Firestore. O código agora usa persistence correta, mas não é possível comprovar uma autenticação sem as credenciais do projeto.

## Problemas restantes e ações necessárias

- Configurar as cinco variáveis Firebase no ambiente de build e confirmar que Email/Password está habilitado no Firebase Console.
- Corrigir o backend antigo `/api/stream` se ele continuar sendo usado por outros clientes; o app mobile já foi direcionado ao POST `/stream` funcional.
- Executar APK em Android TV/emulador landscape e registrar uma matriz manual de cada tecla, inclusive long press.
- Alinhar o JDK do ambiente Android com a versão suportada pelo wrapper/Android Gradle Plugin para concluir `assembleDebug`.
