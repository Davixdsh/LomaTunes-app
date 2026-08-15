# Relatório — Mudança na UI, Deslizamento de Tela e Correção do Bug da Saída do Teclado na Busca

**Data da revisão:** 15/08/2026  
**Versão gerada pelo script:** 1.0.23  
**Android versionCode:** 25  
**Tecnologia:** React Native 0.74.5, Expo SDK 51, React Navigation 6, expo-av, Firebase, Chaquopy/yt-dlp e módulo Android/Kotlin próprio para KeyEvent.

## 1. Resumo executivo

Foi feita uma investigação da árvore de navegação, telas, componentes focáveis, listas, player, serviços de busca/stream e ponte nativa Android antes das alterações.

As causas mais relevantes encontradas foram:

1. A barra chamada `TopTabBar` era fornecida ao `createBottomTabNavigator` sem alterar o slot físico do navigator. Visualmente ela era uma barra customizada, mas o layout ainda dependia do espaço inferior do bottom-tabs.
2. O `FocusManager` calculava o vizinho geométrico, porém não tinha nenhuma integração com `ScrollView` ou `FlatList`. Por isso era possível marcar um item fora da viewport sem fazê-lo aparecer.
3. `Library.js` colocava uma `FlatList` vertical com `scrollEnabled={false}` dentro de um `ScrollView` vertical. A lista interna não podia rolar e criava uma arquitetura de scroll conflitante.
4. `Search.js` chamava `Keyboard.dismiss()` dentro de `handleSearch`, que era acionado pelo debounce de 450 ms. Assim, após uma pausa curta entre caracteres, o teclado fechava enquanto a pessoa ainda digitava.
5. O player não tinha estado de HUD temporário. Os controles, progresso, fila e seletor permaneciam visíveis continuamente.
6. O modo vídeo já tinha infraestrutura real: `getVideoStream` local usa yt-dlp para selecionar um MP4 progressivo com áudio e vídeo integrados, e o player usa `expo-av/Video`. A UI, entretanto, ainda usava controles nativos e não possuía um HUD de vídeo coerente com o requisito.

A ponte de controle remoto existente foi preservada: `MainActivity.dispatchKeyEvent` encaminha a sequência completa para `RemoteControlModule`, que já separa `ACTION_DOWN`, `ACTION_UP`, `repeatCount` e teclas pressionadas. O JavaScript continua consumindo apenas os comandos normalizados no `RemoteControlProvider`; não foi introduzida uma API de TV inexistente nem um segundo listener de teclado.

## 2. Problemas encontrados

### 2.1 Menu e estrutura Landscape/TV — gravidade alta

**Arquivos afetados:** `App.js`, `src/components/TopTabBar.js`.

**Causa:** o projeto usava `createBottomTabNavigator` com um componente chamado `TopTabBar`, mas o navigator continuava calculando a barra como o slot inferior padrão. A barra não tinha logo, foto do perfil nem um indicador de página no rodapé. Em uma TV, isso deixava a experiência semelhante a uma interface mobile apenas reposicionada.

**Correção:** o slot do bottom-tabs passou a ter altura zero e o `TopTabBar` tornou-se uma camada de tela inteira, com `pointerEvents="box-none"`. A camada desenha:

- logo e nome LomaTunes no canto superior;
- uma única sequência de itens Home, Pesquisar, Biblioteca e Perfil no topo;
- foto do usuário no item Perfil quando disponível, ou inicial do nome como fallback;
- indicação ativa no item selecionado;
- texto não interativo `Página atual: ...` na parte inferior.

Não foi criada uma segunda barra de menu. O rodapé é somente um indicador de contexto e não duplica os botões superiores.

### 2.2 Foco sem rolagem — gravidade crítica para TV

**Arquivos afetados:** `src/native/FocusManager.js`, `src/components/Focusable.js`.

**Causa:** o foco era escolhido por `pageX/pageY`, mas a mudança de foco não acionava `scrollTo`/`scrollToOffset`. O item podia ser focado fora da área visível, especialmente depois do quinto resultado.

**Correção:** cada `Focusable` pode registrar a viewport vertical ou horizontal correspondente, junto com uma referência do offset atual. `FocusManager.ensureVisible()` mede o alvo e a viewport com `measureInWindow`, calcula a diferença com margem de 28 px e usa:

- `scrollTo({ y, animated: true })` para `ScrollView`/componentes compatíveis;
- `scrollToOffset({ offset, animated: true })` para `FlatList`/`VirtualizedList`;
- refs adicionais para casos como Home, em que um card precisa rolar simultaneamente a lista horizontal e a página vertical.

O indicador de foco permanece uma camada absoluta e não altera o layout. O wrapper usa `collapsable={false}` para que a medição nativa continue disponível.

### 2.3 Scroll conflitante na Biblioteca — gravidade alta

**Arquivo afetado:** `src/screens/Library.js`.

**Causa:** a página usava um `ScrollView` vertical e uma `FlatList` vertical interna com `scrollEnabled={false}` para o histórico. Isso impedia a lista interna de ser uma fonte real de rolagem e dificultava a geometria do foco.

**Correção:** o histórico agora é renderizado como parte da única `ScrollView` vertical principal, limitado aos 50 itens que o serviço já carrega. Playlists e histórico usam `Focusable` com a mesma viewport da página. O conteúdo não possui mais uma lista vertical aninhada desabilitada.

### 2.4 Listas e itens abaixo da viewport — gravidade alta

**Arquivos afetados:** `src/screens/Home.js`, `src/screens/Search.js`, `src/screens/Library.js`, `src/screens/Profile.js`, `src/screens/AuthScreen.js`, `src/screens/Player.js`.

**Causa:** várias telas tinham listas ou conteúdo longo, mas seus elementos focáveis não tinham relação com o scroll pai. Além disso, listas horizontais do Home não eram roladas quando o foco avançava com LEFT/RIGHT.

**Correção:**

- Home registra a página vertical e as duas listas horizontais; cards podem ser alcançados por D-pad e mantidos visíveis em ambos os eixos.
- Search registra a `FlatList` de resultados, desativa clipping de itens e configura renderização inicial/lotes de até 30 itens, suficiente para o contrato atual de 20 resultados e para navegação sem depender de toque.
- Library, Profile, Auth e Player registram suas `ScrollView`s verticais.
- Player exibe até 50 itens da fila, mantendo a fila acessível por foco.
- `removeClippedSubviews={false}`, `initialNumToRender`, `maxToRenderPerBatch` e `windowSize` foram usados somente onde ajudam a garantir que os candidatos do foco estejam registrados; não foram adicionados ScrollViews verticais redundantes.

### 2.5 Teclado da Busca — gravidade crítica

**Arquivo afetado:** `src/screens/Search.js`.

**Causa real:** `handleQueryChange` agenda `handleSearch` após 450 ms. `handleSearch`, por sua vez, executava `Keyboard.dismiss()` antes da chamada do serviço. Logo, ao digitar uma letra e esperar o intervalo do debounce, o próprio debounce fechava o teclado. O `TextInput` não tinha `key` dinâmico e não era remontado; o problema não era um remount causado pelo resultado.

**Correção:**

- removido `Keyboard.dismiss()` do caminho automático/debounced;
- o teclado só é dispensado em `onSubmitEditing`, quando a busca é explicitamente confirmada;
- `TextInput` continua com a mesma identidade e a mesma ref durante `onChangeText`;
- a FlatList mantém `keyboardShouldPersistTaps="handled"` e `keyboardDismissMode="none"`;
- o contador de requisições e o `mountedRef` continuam impedindo respostas antigas de substituir a consulta mais recente;
- limpar a busca cancela o timeout e invalida a requisição anterior.

Assim, a sequência `S` → `St` → `Str` → `Stray` permanece no campo e o teclado não é fechado pelo debounce.

### 2.6 Player sem HUD temporário — gravidade alta

**Arquivo afetado:** `src/screens/Player.js`, `src/components/PlayerControls.js`.

**Causa:** não existia estado para diferenciar conteúdo permanente de controles temporários. O player sempre renderizava progresso, fila, mute, controles de faixa e seletor de mídia.

**Correção:** foi criado um HUD com `Animated.Value`, estado/ref de visibilidade e um único timer de inatividade de 3.500 ms:

- ao iniciar/reiniciar uma reprodução, o HUD é mostrado;
- após 3,5 segundos sem interação enquanto reproduz, o HUD faz fade-out e é desmontado;
- no áudio permanecem capa, título e artista;
- progresso, voltar, anterior, play/pause, próxima, toggle de mídia, mute, fila e mensagens associadas ficam ocultos com o HUD;
- interação nos controles reinicia o timer;
- timers e requisições yt-dlp são cancelados no unmount;
- OK, quando o HUD está oculto, chama `revealControls()` e não seleciona acidentalmente um item do menu.

O provider expõe essa restauração por `global.__playerControls`, sem criar um segundo listener nativo.

### 2.7 Modo vídeo e controles duplicados — gravidade alta

**Arquivos afetados:** `src/screens/Player.js`, `src/components/PlayerControls.js`, `python/ytdlp/stream.py`.

**Verificação da infraestrutura:** há suporte real para vídeo. O yt-dlp local seleciona `best[ext=mp4]` com `vcodec` e `acodec` presentes, preferindo resolução até 720p. Esse é um stream progressivo único; não depende de mux de `bestvideo+bestaudio` nem de ffmpeg.

**Correção da interface:**

- `Video` usa `expo-av` com `useNativeControls={false}`;
- no modo vídeo, o vídeo ocupa a tela com fundo preto;
- quando o HUD está oculto, ficam somente o vídeo e nenhum texto/capa/progresso permanente;
- ao pressionar OK, o HUD reaparece com título e artista alinhados à esquerda acima da barra de progresso;
- a alternância áudio/vídeo é um único botão focável, ao lado do botão de próxima faixa;
- o player volta a carregar o stream apropriado ao alternar de modo.

A reprodução de vídeo real continua dependente de uma URL válida retornada por yt-dlp e da rede/provedor, como já acontecia com áudio.

## 3. Alterações realizadas por arquivo

| Arquivo | Alteração |
|---|---|
| `App.js` | Slot do navigator convertido em camada transparente; scene recebe área superior/inferior; menu permanece único e superior. |
| `src/components/TopTabBar.js` | Shell responsivo com logo, menu superior, perfil/foto e indicador inferior da página atual. |
| `src/native/FocusManager.js` | Registro de viewports, suporte a ScrollView/FlatList e `ensureVisible()` automático. |
| `src/components/Focusable.js` | Aceita refs de scroll, mede alvo e mantém indicador branco separado do layout. |
| `src/components/RemoteControlProvider.js` | D-pad renova interação do HUD; OK revela o player oculto antes de selecionar. |
| `src/components/PlayerControls.js` | Botão voltar, toggle áudio/vídeo ao lado de próxima faixa e foco individual por ação. |
| `src/screens/Player.js` | Layout TV em duas colunas, HUD temporário, limpeza de timers/streams, vídeo em tela dedicada e controles focáveis. |
| `src/screens/Search.js` | Removido dismiss do teclado no debounce; lista ligada ao foco/scroll e parâmetros de teclado estáveis. |
| `src/screens/Home.js` | Scroll vertical/horizontal ligado ao foco, listas com renderização suficiente e conteúdo máximo responsivo. |
| `src/screens/Library.js` | Removida FlatList vertical aninhada; histórico integrado ao ScrollView principal. |
| `src/screens/Profile.js` | Scroll da página ligado aos elementos focáveis e largura máxima para telas grandes. |
| `src/screens/AuthScreen.js` | Formulário ligado ao scroll da página para navegação por D-pad em telas menores. |
| `src/components/MusicCard.js` | Cards compactos ampliados proporcionalmente em Landscape/TV. |
| `app.json`, `android/app/build.gradle`, `src/screens/Profile.js` | Atualizados automaticamente pelo `apk-generate.sh` para versão 1.0.23/versionCode 25. As ABIs não foram alteradas. |
| `builds/LomaTunes-v1.0.23.apk` | Artefato release gerado pelo script. |

## 4. Navegação por controle remoto

A investigação confirmou os nomes e constantes Android usados no projeto:

- `KeyEvent.ACTION_DOWN` e `ACTION_UP`;
- `KEYCODE_DPAD_UP`, `KEYCODE_DPAD_DOWN`, `KEYCODE_DPAD_LEFT`, `KEYCODE_DPAD_RIGHT`;
- `KEYCODE_DPAD_CENTER` e `KEYCODE_ENTER` para OK;
- `KEYCODE_BACK` para voltar;
- teclas de mídia para play/pause, anterior, próxima e stop.

O fluxo atual é:

`MainActivity.dispatchKeyEvent` → `RemoteControlModule.handleKeyEvent` → `RCTDeviceEventEmitter` → `RemoteControlManager` → `RemoteControlProvider` → `FocusManager`/player.

A deduplicação permanece baseada no par DOWN/UP, `repeatCount` e conjunto de teclas pressionadas. O `FocusManager` não usa debounce temporal para movimentos, portanto duas pressões físicas rápidas separadas não são descartadas. Touchables internos continuam com `focusable={false}` para evitar dois alvos para a mesma ação.

Não foram encontrados `useTVEventHandler`, `TVEventHandler`, `hasTVPreferredFocus`, `nextFocusUp/Down/Left/Right` ou APIs Expo TV em uso. Como o projeto já possui uma ponte nativa centralizada e o módulo consome os eventos antes do bubbling normal, não foi adicionada uma segunda camada incompatível.

## 5. Testes realizados

| Comando/ensaio | Resultado |
|---|---|
| Investigação de imports/usos de `ScrollView`, `FlatList`, `VirtualizedList`, `TextInput`, `Keyboard`, `Dimensions` e APIs TV | Passou; arquitetura mapeada antes da implementação. |
| `npx expo export --platform android` antes do build | Passou; bundle Android com 772 módulos. |
| `npx expo export --platform android` após a implementação | Passou; bundle Android com 772 módulos. |
| `git diff --check` | Passou, sem whitespace inválido. |
| `python3 -m py_compile python/ytdlp/*.py` | Passou. |
| `npm run lint` | Não passou porque o projeto não declara/instala `eslint`; saída: `eslint: not found`. Não foi inventado um resultado de lint. Também não foi instalada uma configuração superficial sem regras/parser do projeto. |
| `./apk-generate.sh` | Passou integralmente: Expo config, JDK 21, Python portátil 3.10.15, Gradle, Chaquopy, Kotlin/Java, bundle e upload configurado. |
| `./gradlew :app:assembleRelease` dentro do script | `BUILD SUCCESSFUL` em 1m45s; 766 tarefas, 60 executadas e 706 up-to-date. |
| `unzip -tq builds/LomaTunes-v1.0.23.apk` | Passou: nenhum erro no APK. |
| Verificação de ABIs no APK | Passou: `armeabi-v7a: 55`, `arm64-v8a: 55`, `x86_64: 55`. |
| Upload Google Drive | Passou; arquivo `LomaTunes-v1.0.23.apk`, ID `1-SdCcK_Whe1Q2e-euk63yinx7UnXLwEp`. |
| Permissão pública do APK | Passou; `anyoneWithLink`/`reader`. |
| Envio de e-mail do script | Passou conforme o script: processo SMTP concluído. |

**Download do APK gerado:** https://drive.google.com/file/d/1-SdCcK_Whe1Q2e-euk63yinx7UnXLwEp/view

O Gradle exibiu somente avisos não bloqueantes: uma declaração de provider do Expo sem outra declaração correspondente, warnings do bundle Hermes/Metro e aviso de funcionalidades deprecated para Gradle 9. Nenhum erro Kotlin/Java/Gradle bloqueou o artefato.

## 6. Problemas restantes e limitações

1. **Teste físico de Android TV/Google TV:** este ambiente não possui `adb`, emulador TV ou controle remoto físico. Portanto, não é correto afirmar que a matriz física completa `↑ ↓ ← → OK ENTER BACK` foi exercitada no hardware.
2. **Pixels e resoluções reais:** o bundle foi compilado, mas não há captura/inspeção visual local em 1280x720, 1920x1080 ou 3840x2160. Os estilos usam dimensões flexíveis, limites máximos e `useWindowDimensions`, mas a verificação final de cortes e densidade requer instalação em cada TV.
3. **Áudio/vídeo real:** a arquitetura está presente e o build inclui yt-dlp/Chaquopy, mas a extração e reprodução dependem de rede, URL temporária, disponibilidade do YouTube e ausência de bloqueio/CAPTCHA. Não há credenciais/cookies inventados.
4. **Lint:** o projeto não possui ESLint nem configuração. O comando foi executado e falhou por ausência do binário. Adicionar somente o pacote sem configurar parser, regras React Native e compatibilidade com o código existente seria uma alteração de manutenção separada, não uma comprovação do comportamento da UI.
5. **Serviço remoto de fallback:** se a APK não conseguir usar o módulo local e cair no endpoint externo, erros HTTP desse provedor continuam dependentes da infraestrutura externa. O caminho local continua sendo o primário no release Android.
6. **Listas remotas:** a API de busca atual retorna no máximo 20 resultados na tela e a fila do player exibe no máximo 50 por decisão de memória/UX. Todos os itens carregados nesses limites são registrados e alcançáveis por foco; paginação de mais resultados exigiria contrato adicional do serviço.

## 7. Revisão final contra regressões

- Pesquisa, login, visitante, biblioteca, playlists, histórico e reprodução foram preservados.
- Não foi criada uma segunda barra de menu.
- O indicador branco é uma camada separada, aparece somente no foco atual e não desloca o layout.
- O foco de listas agora causa scroll automático, inclusive em mudanças para cima.
- O teclado da busca não é dispensado por cada caractere/debounce.
- O player continua com uma única instância de áudio e descarrega recursos ao trocar/unmount.
- Vídeo usa infraestrutura real já existente, sem prometer mux falso.
- `armeabi-v7a` foi mantida e comprovada no APK final.
- Nenhuma alteração foi feita nas ABIs.
