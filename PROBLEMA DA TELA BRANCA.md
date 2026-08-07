# Problema da tela branca — LomaTunes

## Resumo executivo

A causa raiz confirmada no fluxo de execução reproduzido com a configuração disponível foi uma falha na cadeia de inicialização do Firebase quando o aplicativo é executado sem as variáveis de configuração Firebase embutidas no bundle.

O fluxo defeituoso era:

1. `App.js` chamava `initializeFirebase()` no `useEffect` inicial.
2. `src/config/firebase.js` chamava `initializeApp(firebaseConfig)` com configuração incompleta.
3. O erro era capturado internamente, mas o estado do Firebase permanecia sem um app `[DEFAULT]` válido.
4. Logo depois, `App.js` chamava `onAuthChange()`.
5. `src/services/userService.js` chamava `getAuth()` diretamente, sem uma instância válida do Firebase.
6. O Firebase JS SDK lançava uma exceção de app padrão ausente (`no Firebase App '[DEFAULT]' has been created` / `app/no-app`). Essa exceção não era tratada no boot do React.
7. O runtime JS falhava antes da primeira tela ser montada; o Android permanecia momentaneamente no fundo/splash branco e depois encerrava o processo.

A correção mantém login/registro quando o Firebase está configurado e permite o modo visitante quando a configuração não está disponível. O fallback visitante preserva o ID no `AsyncStorage`.

## Evidências concretas

### Código

- `App.js`, aproximadamente linhas 125–141: inicializa Firebase e, imediatamente depois, registra `onAuthChange`.
- `src/config/firebase.js`, aproximadamente linhas 17–23: todas as chaves são lidas de `process.env.EXPO_PUBLIC_FIREBASE_*`.
- `src/config/firebase.js`, aproximadamente linhas 58–80: a inicialização pode falhar e não criar o app padrão.
- `src/services/userService.js`, aproximadamente linha 199: a implementação anterior chamava `getAuth()` diretamente, sem verificar se o Firebase havia sido inicializado.
- O histórico (`git blame`) identifica a troca para as variáveis `EXPO_PUBLIC_FIREBASE_*` no commit `38a2d589`.

### Ambiente e artefatos

- O arquivo `.env` existe localmente, é ignorado pelo Git e não pode ser distribuído pelo repositório.
- A verificação do ambiente mostrou as seis variáveis exigidas ausentes/vazias no contexto usado para a análise: `EXPO_PUBLIC_FIREBASE_API_KEY`, `EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN`, `EXPO_PUBLIC_FIREBASE_PROJECT_ID`, `EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET`, `EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID` e `EXPO_PUBLIC_FIREBASE_APP_ID`.
- O bundle Android exportado contém as mensagens internas do Firebase `library name "projectId" not provided in firebase.initializeApp` e `no Firebase App '{$appName}' has been created - call initializeApp() first`, confirmando que esse é o caminho de erro relevante do SDK.
- `npx expo export --platform android` concluiu com sucesso antes e depois da correção. Isso confirma que Metro/Hermes conseguem gerar o bundle; a falha ocorre durante a execução do fluxo de inicialização, não por ausência do bundle.
- O APK existente contém `assets/index.android.bundle`, `resources.arsc`, `libhermes.so`, `libreactnativejni.so` e as bibliotecas Expo esperadas.

Não havia `logcat`, tombstone ou relatório `FATAL EXCEPTION` armazenado no projeto. Portanto, não é possível atribuir um número de linha de um stack trace do aparelho que não foi fornecido. A cadeia causal está demonstrada para a configuração efetiva analisada: variáveis ausentes, inicialização sem app padrão, chamada imediata a `getAuth()` e mensagem correspondente do SDK. Como o `logcat` do aparelho afetado não foi fornecido e variáveis EAS podem ser diferentes do `.env` local, o relatório não atribui falsamente um stack trace ao APK distribuído; a confirmação final no aparelho requer reproduzir e capturar o `logcat` descrito abaixo.

## Causas descartadas

- **Bundle ausente:** descartado; o APK contém `assets/index.android.bundle` e o export Android funciona.
- **Hermes/ABI ausente:** descartado; o APK contém bibliotecas Hermes e arquiteturas `armeabi-v7a`, `arm64-v8a`, `x86` e `x86_64`.
- **Manifest/activity ausente:** descartado; `MainApplication`, `MainActivity`, o launcher intent-filter e os temas estão presentes.
- **Splash resource inexistente:** descartado; `AppTheme`, `Theme.App.SplashScreen`, `splashscreen.xml` e `resources.arsc` estão presentes no projeto/APK.
- **`MainActivity.onCreate(null)`:** não é a causa; essa forma é compatível com o template React Native/Expo usado e evita restauração problemática de fragments.
- **R8/Proguard:** não é a causa observada; o release atual possui `minifyEnabled` controlado por propriedade e a análise reproduziu a falha no JavaScript antes de qualquer evidência de shrinker.
- **Gradle local:** o build local foi impedido pelo Java 25 (`Unsupported class file major version 69`), uma limitação do ambiente de investigação, não o crash do APK já distribuído.
- **Ícone:** `assets/icon.png` contém JPEG apesar da extensão PNG. O Expo Doctor reportou isso como inconsistência de configuração; não é a causa do crash em runtime porque o APK foi gerado e contém os recursos compilados.

## Correção aplicada

### `src/config/firebase.js`

- Importado `getApp` e `getApps`.
- A função `initializeFirebase()` agora recusa configuração incompleta antes de chamar `initializeApp()`.
- O estado retorna `{ app: null, db: null, auth: null }` quando o Firebase não pode ser usado, em vez de deixar consumidores descobrirem a falha por uma exceção de boot.
- A inicialização passou a ser idempotente: reutiliza o app padrão já registrado e não cria instâncias duplicadas.
- Em caso de erro, o estado parcial é limpo.

### `src/services/userService.js`

- Os consumidores passaram a usar `getFirebaseAuth()`, que representa explicitamente a instância inicializada pelo módulo de configuração.
- `onAuthChange()` agora trata a ausência de Firebase e entrega um usuário visitante, retornando um unsubscribe seguro.
- O fallback de `getUserId()` persiste o ID visitante no `AsyncStorage`, preservando identidade, histórico e playlists entre chamadas.
- O import direto de `getAuth()` foi removido.

## Por que aparecia uma tela branca

A Activity Android era iniciada normalmente, mas o React Native ainda não conseguia montar a árvore de componentes. Enquanto o bundle Hermes executava os efeitos iniciais, a exceção de autenticação interrompia o JavaScript. Como a primeira tela só seria exibida após `loading` ser alterado pelo callback de autenticação, o usuário via apenas o fundo/splash branco durante o intervalo de inicialização.

## Por que o aplicativo fechava

A exceção lançada pelo Firebase no `getAuth()` ocorria fora de um tratamento no caminho de inicialização. Em um build release, não há redbox de desenvolvimento para exibir o erro; a exceção fatal do runtime JS encerra o processo Android.

## Validação realizada

1. Inspeção do APK existente: bundle Hermes, recursos, Activity/Application e bibliotecas nativas presentes.
2. Exportação Android do projeto antes da alteração: concluída com sucesso.
3. Exportação Android após a alteração: concluída com sucesso; bundle final gerado em `/tmp/lomatunes-final-export`.
4. Busca estática pós-correção: `userService.js` não usa mais `getAuth()` diretamente; `onAuthChange()` usa `getFirebaseAuth()` dentro de `try/catch`.
5. Revisão independente: identificou e corrigiu a preservação do ID visitante como problema secundário.
6. `npm run lint` não pôde ser executado porque o binário `eslint` não está instalado no ambiente (`eslint: not found`).
7. `./gradlew :app:assembleRelease` não pôde ser concluído neste ambiente porque o Java ativo é o JDK 25 e o Gradle/Groovy usado falha com `Unsupported class file major version 69`. Isso não invalida a validação do bundle, mas impede afirmar que um novo APK foi instalado e testado neste container.

## Conclusão

Na configuração analisada, a falha de startup estava na inicialização do Firebase e no acesso subsequente a `getAuth()` sem app padrão. A correção impede essa exceção e faz o aplicativo iniciar como visitante quando as credenciais não estão disponíveis, mantendo autenticação completa quando elas estiverem configuradas no ambiente de build. Para fechar a confirmação no dispositivo específico, gere o APK com esta correção, instale-o e capture `adb logcat -c && adb logcat | grep -E 'AndroidRuntime|ReactNativeJS|FATAL|Firebase'` durante a abertura.
