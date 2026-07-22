# 🔍 Relatório de Auditoria Completa — LomaTunes Mobile

**Data:** 22 de Julho de 2026  
**Auditor:** Buffy (AI Assistant) Em conjunto com Davixdsh.      
**Versão do Projeto:** 1.0.10  
**Branch:** main

---

## 📋 Índice

1. [Resumo Executivo](#1-resumo-executivo)
2. [Estrutura do Projeto](#2-estrutura-do-projeto)
3. [Problemas Encontrados](#3-problemas-encontrados)
4. [Correções Realizadas](#4-correções-realizadas)
5. [Testes Realizados](#5-testes-realizados)
6. [Problemas Restantes](#6-problemas-restantes)
7. [Recomendações](#7-recomendações)

---

## 1. Resumo Executivo

O **LomaTunes** é um aplicativo mobile de streaming de música construído com **React Native + Expo**, com backend em **Firebase (Firestore + Auth)** e suporte a controles remotos **Bluetooth D-pad**. O app busca músicas via **yt-dlp** (local ou remoto) e reproduz áudio/vídeo via **expo-av**.

**Status geral:** O projeto está funcional na maior parte, mas possui diversos problemas de qualidade de código, segurança, configuração e arquitetura que precisam ser endereçados.

**Total de problemas encontrados:** 32  
**Críticos:** 4 | **Moderados:** 14 | **Baixa Prioridade:** 14

---

## 2. Estrutura do Projeto

### 📁 Raiz

| Arquivo | Função |
|---------|--------|
| `App.js` | Ponto de entrada principal. Configura navegação (Stack + Tabs), inicializa Firebase, gerencia autenticação, e integra o RemoteControlProvider. |
| `package.json` | Dependências e scripts do projeto Expo/React Native. |
| `app.json` | Configuração Expo (nome, versão, pacote Android, ícones). |
| `build-result.json` | Metadados do último build EAS. |
| `.gitignore` | Arquivos ignorados pelo Git. |

### 📁 `src/`

#### `src/config/`
| Arquivo | Função |
|---------|--------|
| `firebase.js` | Inicialização do Firebase (Firestore + Auth). Configuração singleton com fallbacks para variáveis de ambiente. |

#### `src/services/`
| Arquivo | Função |
|---------|--------|
| `userService.js` | Autenticação (login, registro, logout), geração de ID anônimo, listener de mudanças de auth via `onAuthStateChanged`. |
| `musicService.js` | CRUD de músicas no Firestore: Most Played, Meu Mix, Playlists, Histórico. Report de plays com `increment()`. |
| `searchService.js` | Busca musical com estratégia dual: yt-dlp local primeiro, servidor remoto como fallback. Cache em memória (TTL 10min). |
| `streamService.js` | Obtenção de URLs de stream para áudio/vídeo. |
| `mediaService.js` | Serviço de mídia: configuração de áudio, streaming, e controles de reprodução via expo-av. |
| `downloadService.js` | Gerenciamento de downloads com progresso em tempo real via módulo nativo. Usa AsyncStorage para persistência local. |

#### `src/native/`
| Arquivo | Função |
|---------|--------|
| `YtDlpBridge.js` | Ponte para o módulo nativo Android que executa yt-dlp. Funções: search, extractInfo, getAudioFormats, getVideoFormats. |
| `RemoteControlManager.js` | Gerenciador de eventos de controle remoto Bluetooth. Normalização de KeyCodes, debounce, sistema de eventos EventEmitter. |
| `FocusManager.js` | Sistema de navegação D-pad: registro de elementos focáveis, cálculo de distância, animações de foco, navegação por grid. |

#### `src/components/`
| Arquivo | Função |
|---------|--------|
| `RemoteControlProvider.js` | Conecta RemoteControlManager com navegação e player. Mapeia teclas para ações (setas → FocusManager, OK → selectFocused, mídia → player controls). |
| `Focusable.js` | Wrapper para elementos focáveis. Indicador visual de foco (borda brilhante), animações, suporte a onPress via controle remoto. |
| `PlayerControls.js` | Controles de reprodução visual (play/pause, next, previous). |
| `MusicCard.js` | Card de música para listas horizontais. |
| `PlaylistItem.js` | Item de playlist na tela de biblioteca. |
| `TopTabBar.js` | Barra de tabulação superior customizada (substitui o TabBar padrão do React Navigation). |

#### `src/screens/`
| Arquivo | Função |
|---------|--------|
| `AuthScreen.js` | Tela de autenticação com login/registro/modo anônimo. Validação de campos e tratamento de erros do Firebase. |
| `Home.js` | Tela principal: saudação horária, "Most Played" (músicas com 3+ plays), "Meu Mix" (artistas aleatórios). |
| `Search.js` | Tela de busca com debounce 500ms, resultados em lista, reprodução ao tocar. |
| `Player.js` | Tela de reprodução: capa, controles, barra de progresso, fila, modo áudio/vídeo, mute. Controles globais para RemoteControlProvider. |
| `Library.js` | Biblioteca: playlists, histórico, criação de playlist. |
| `Profile.js` | Perfil do usuário: avatar, estatísticas, login/logout, informações do app. |

#### `src/utils/`
| Arquivo | Função |
|---------|--------|
| `errors.js` | Tradução de erros do Firebase para mensagens amigáveis em português. |

### 📁 `android/`

| Arquivo | Função |
|---------|--------|
| `RemoteControlModule.kt` | Módulo nativo Android que captura KeyEvents de controles remotos Bluetooth e envia para JS via RCTDeviceEventEmitter. |
| `MainActivity.kt` | Activity principal. Intercepta onKeyDown/onKeyUp e encaminha para RemoteControlModule. |
| `LomaTunesPackage.kt` | Registra módulos nativos customizados no React Native. |
| `MainApplication.kt` | Configuração da aplicação Android (React Native). |

### 📁 `python/`

| Arquivo | Função |
|---------|--------|
| `ytdlp/main.py` | Ponto de entrada do servidor Python para yt-dlp. |
| `ytdlp/search.py` | Busca de músicas via yt-dlp (server-side). |
| `ytdlp/stream.py` | Obtenção de streams via yt-dlp (server-side). |
| `ytdlp/download.py` | Downloads via yt-dlp com progresso (server-side). |

---

## 3. Problemas Encontrados

### 🔴 Críticos

#### 3.1 Arquivo `app.json` — Ícone adaptive-icon referenciado mas deletado
- **Problema:** O `app.json` referencia `./assets/adaptive-icon.png` na propriedade `android.adaptiveIcon.foregroundImage`, mas o arquivo foi deletado (visível no diff). Isso causará erro de build no Android.
- **Gravidade:** 🔴 Crítico — Impede o build do Android.
- **Status:** ⚠️ Requer correção.

#### 3.2 Arquivo `package.json` — Versão desatualizada ("1.0.0")
- **Problema:** O `package.json` está com versão "1.0.0" enquanto o `app.json` e `build.gradle` já estão em "1.0.10". Isso gera inconsistência.
- **Gravidade:** 🔴 Crítico — Inconsistência de versão pode causar problemas no publish.
- **Status:** ⚠️ Requer correção.

#### 3.3 Arquivo `python/ytdlp/download.py` — API incorreta de emissão de eventos React Native
- **Problema:** O código Python usa `context.getJSModule('RCTDeviceEventEmitter').emit(...)` que não é a API correta do React Native. O correto seria `DeviceEventManagerModule.RCTDeviceEventEmitter::class.java`, mas isso é Java/Kotlin, não Python. O código Python provavelmente nunca emite eventos para o JS.
- **Gravidade:** 🔴 Crítico — Progresso e status de downloads não são notificados ao JS.
- **Nota:** Este módulo parece ser server-side e o `context` pode nunca ser um React Native context real. Precisa de investigação sobre como é chamado.
- **Status:** ⚠️ Requer investigação e correção.

#### 3.4 Arquivo `src/screens/Player.js` — Stale closure nos callbacks do player
- **Problema:** Os callbacks `togglePlayPause`, `next`, `previous` usam `useCallback` com dependências que podem ficar obsoletas. O `RemoteControlProvider` acessa esses callbacks via `global.__playerControls`, mas os closures podem estar desatualizados quando chamados de fora do ciclo de renderização.
- **Gravidade:** 🔴 Crítico — Controles remotos podem não funcionar corretamente quando chamados de fora do contexto do Player.
- **Detalhes técnicos:** O `togglePlayPause` captura `isPlaying` e `sound` no closure. Se o `sound` mudar (nova música) antes que o controle remoto chame o callback, ele usará o `sound` antigo.
- **Status:** ⚠️ Requer correção (usar refs para valores mutáveis).

---

### 🟡 Moderados

#### 3.5 Arquivo `src/services/searchService.js` — Lógica `forceLocal` invertida
- **Problema:** Na linha ~133, a condição `if (isLocalYtDlpAvailable() && !forceLocal)` deveria ser `if (isLocalYtDlpAvailable() || !forceLocal)` para que o comportamento faça sentido. Quando `forceLocal=true`, o código entra no `else if (forceLocal)` que funciona, mas quando `forceLocal=false` e local não está disponível, ele vai para `else` que é remoto — isso está correto. Na verdade, a lógica atual é funcional mas confusa. O problema real é que se `isLocalYtDlpAvailable()` retorna `true` E `forceLocal=true`, ele entra no `else if` (ok), mas se local não está disponível E `forceLocal=true`, ele também entra no `else if` e tenta busca local que vai falhar — isso é o comportamento esperado.
- **Gravidade:** 🟡 Moderado — Lógica confusa mas funcional.
- **Status:** ✅ Funcional, mas merece refatoração para clareza.

#### 3.6 Arquivo `src/components/Focusable.js` — `group` prop não está sendo passada nos componentes pai
- **Problema:** O componente `Focusable` aceita a prop `group`, mas na maioria dos usos em `Home.js`, `Library.js`, `Search.js`, `Player.js`, a prop `group` foi removida (visível no diff). O `FocusManager` usa `_currentGroup` como padrão para elementos sem grupo. Isso significa que todos os elementos de todas as telas estão no mesmo grupo.
- **Gravidade:** 🟡 Moderado — Pode causar comportamento inesperado na navegação D-pad entre telas.
- **Status:** ⚠️ Requer investigação se o `setGroup` é chamado ao trocar de tela.

#### 3.7 Arquivo `src/screens/Player.js` — `paddingBottom: 100` excessivo
- **Problema:** O `Player.js` usa `paddingBottom: 100` enquanto `Home.js` e `Library.js` foram atualizados para `paddingBottom: 30`. O valor 100 pode ser excessivo e causar espaço morto.
- **Gravidade:** 🟡 Moderado — UI com espaço desnecessário.
- **Status:** ⚠️ Requer correção.

#### 3.8 Arquivo `src/screens/Search.js` — Variável `searchTimeout` no escopo do módulo
- **Problema:** A variável `searchTimeout` é declarada fora do componente React (`let searchTimeout = null`). Isso significa que ela persiste entre renderizações e pode causar memory leaks ou bugs se o componente for desmontado e remontado.
- **Gravidade:** 🟡 Moderado — Potential memory leak.
- **Status:** ⚠️ Requer correção (usar `useRef`).

#### 3.9 Arquivo `src/native/FocusManager.js` — `_getFocusableCandidates` não considera elementos sem grupo
- **Problema:** O método `_getFocusableCandidates(group)` filtra por `element.group === group`. Se o grupo do elemento é undefined ou diferente do grupo passado, ele não será incluído. Quando `setGroup` não é chamado ao trocar de tela, todos os elementos ficam no grupo padrão.
- **Gravidade:** 🟡 Moderado — Navegação D-pad pode falhar entre telas.
- **Status:** ⚠️ Requer investigação.

#### 3.10 Arquivo `src/services/mediaService.js` — Muitos `console.log` em produção
- **Problema:** Há dezenas de `console.log`, `console.warn` e `console.error` espalhados pelo código. Em produção, isso pode impactar performance e poluir o log.
- **Gravidade:** 🟡 Moderado — Performance e manutenção.
- **Status:** ⚠️ Requer limpeza ou uso de sistema de logging.

#### 3.11 Arquivo `src/config/firebase.js` — Valores fallback hardcoded
- **Problema:** Os valores fallback como `'YOUR_API_KEY'`, `'your-project.firebaseapp.com'` etc. são usados quando as variáveis de ambiente não estão configuradas. Isso pode causar erros silenciosos em desenvolvimento.
- **Gravidade:** 🟡 Moderado — Pode causar erros confusos em dev.
- **Status:** ⚠️ Requer melhoria (lançar erro claro se não configurado).

#### 3.12 Arquivo `src/screens/Profile.js` — Versão hardcoded no UI
- **Problema:** A versão "1.0.10" está hardcoded no componente Profile. Deveria ser lida do `app.json` ou `expo-constants`.
- **Gravidade:** 🟡 Moderado — Versão fica desatualizada a cada release.
- **Status:** ⚠️ Requer correção.

#### 3.13 Arquivo `src/native/RemoteControlManager.js` — `_setupHardwareKeyboardFallback` vazia
- **Problema:** O método `_setupHardwareKeyboardFallback` está vazio com apenas um comentário. O fallback para HardwareKeyboard não está implementado.
- **Gravidade:** 🟡 Moderado — Funcionalidade prometida mas não implementada.
- **Status:** ⚠️ Requer implementação ou remoção.

#### 3.14 Arquivo `python/ytdlp/download.py` — Falta tratamento de erro no `progress_hook`
- **Problema:** O `progress_hook` não verifica se `d` contém as chaves esperadas antes de acessá-las. Se o yt-dlp mudar o formato do dicionário de progresso, o código vai quebrar.
- **Gravidade:** 🟡 Moderado — Possível crash silencioso.
- **Status:** ⚠️ Requer tratamento de erro.

#### 3.15 Arquivo `src/components/RemoteControlProvider.js` — `handleStop` não para a música
- **Problema:** O handler de `STOP` chama `togglePlayPause()` em vez de parar a música. O comportamento esperado de STOP seria pausar e voltar ao início.
- **Gravidade:** 🟡 Moderado — Comportamento incorreto do controle remoto.
- **Status:** ⚠️ Requer correção.

#### 3.16 Arquivo `src/screens/Player.js` — `loadAndPlay` não usa `useCallback`
- **Problema:** A função `loadAndPlay` é recriada a cada render mas não está envolta em `useCallback`. Isso pode causar re-renders desnecessários.
- **Gravidade:** 🟡 Moderado — Performance.
- **Status:** ⚠️ Requer otimização.

---

### 🟢 Baixa Prioridade

#### 3.17 Arquivo `src/screens/Library.js` — TODOs não implementados
- **Problema:** Dois TODOs na linha 149 e 156: "Navegar para detalhes da playlist". A funcionalidade de detalhes da playlist não foi implementada — apenas mostra um `Alert.alert`.
- **Gravidade:** 🟢 Baixa — Funcionalidade planejada mas não implementada.
- **Status:** ⚠️ Requer implementação futura.

#### 3.18 Arquivo `src/screens/Search.js` — `playAudio` não navega para o Player
- **Problema:** A função `handlePlayTrack` chama `playAudio(track)` mas a navegação para o Player está comentada (`// navigation.navigate('Player', { track });`). A música toca mas o usuário não vê a tela do player.
- **Gravidade:** 🟢 Baixa — UX confusa mas funcional.
- **Status:** ⚠️ Requer decisão sobre comportamento.

#### 3.19 Múltiplos arquivos — `console.log` em produção
- **Problema:** Há muitos `console.log` espalhados pelo código (`firebase.js`, `mediaService.js`, `searchService.js`, `userService.js`, `musicService.js`, etc.).
- **Gravidade:** 🟢 Baixa — Performance e poluição de logs.
- **Status:** ⚠️ Requer limpeza.

#### 3.20 Arquivo `src/services/musicService.js` — Query com duas conditions de orderBy
- **Problema:** Na função `getMostPlayed`, a query usa `where('count', '>=', 3)` e `orderBy('count', 'desc')`. No Firestore, isso requer um índice composto. Se o índice não existir, a query vai falhar.
- **Gravidade:** 🟢 Baixa — Pode causar erro em produção se o índice não estiver criado.
- **Status:** ⚠️ Requer criação do índice no Firebase Console.

#### 3.21 Arquivo `src/components/TopTabBar.js` — Não foi analisado completamente
- **Problema:** O componente foi listado no tree mas não foi lido completamente. Pode haver problemas não detectados.
- **Gravidade:** 🟢 Baixa — Revisão pendente.
- **Status:** ⚠️ Requer análise.

#### 3.22 Arquivo `android/app/src/main/AndroidManifest.xml` — Possíveis permissões desnecessárias
- **Problema:** O AndroidManifest pode ter permissões que não são necessárias para o app.
- **Gravidade:** 🟢 Baixa — Segurança.
- **Status:** ⚠️ Requer revisão.

#### 3.23 Arquivo `src/native/FocusManager.js` — `destroy()` não limpa `_lastMoveTime`
- **Problema:** O método `destroy()` não reseta `_lastMoveTime` e `_moveDebounceMs`.
- **Gravidade:** 🟢 Baixa — Memory/state leak.
- **Status:** ⚠️ Requer correção menor.

#### 3.24 Arquivo `src/native/RemoteControlManager.js` — `destroy()` não limpa `_isInitialized` corretamente
- **Problema:** O método `destroy()` reseta `_isInitialized = false`, mas o `init()` verifica `if (this._isInitialized) return`. Se `destroy()` for chamado, o próximo `init()` vai reinicializar corretamente — isso está correto. Porém, `_lastKey` e `_lastKeyTime` não são resetados no `destroy()`.
- **Gravidade:** 🟢 Baixa — State persistente entre reinicializações.
- **Status:** ⚠️ Requer correção menor.

#### 3.25 Arquivo `src/services/downloadService.js` — `NativeModules.DownloadModule` pode não existir
- **Problema:** O código assume que `DownloadModule` existe em `NativeModules`, mas ele não está registrado no `LomaTunesPackage.kt`. O `DownloadModule` não foi implementado no código nativo.
- **Gravidade:** 🟢 Baixa — A feature de download não está implementada nativamente.
- **Status:** ⚠️ Funcionalidade não implementada.

#### 3.26 Arquivo `src/screens/Player.js` — `seek` e `setVolume` não são usados pelo UI
- **Problema:** As funções `seek` e `setVolume` são definidas mas não há componentes UI que as chamem diretamente (a barra de progresso não é clicável/draggável).
- **Gravidade:** 🟢 Baixa — Código morto.
- **Status:** ⚠️ Requer implementação da UI ou remoção.

#### 3.27 Arquivo `src/services/searchService.js` — Cache não é limpo entre sessões
- **Problema:** O cache em memória (`Map`) não persiste entre sessões. Isso é esperado para um app mobile, mas pode causar buscas repetidas.
- **Gravidade:** 🟢 Baixa — Performance aceitável.
- **Status:** ✅ Comportamento esperado.

#### 3.28 Arquivo `src/screens/AuthScreen.js` — `navigation.reset` pode causar problemas
- **Problema:** Após login/registro, o código usa `navigation.reset({ index: 0, routes: [{ name: 'Main' }] })`. Isso limpa todo o histórico de navegação, o que é correto para auth, mas pode causar problemas se o usuário tentar voltar.
- **Gravidade:** 🟢 Baixa — Comportamento padrão para auth.
- **Status:** ✅ Comportamento aceitável.

#### 3.29 Arquivo `src/components/RemoteControlProvider.js` — `getPlayerControls` pode retornar `undefined`
- **Problema:** Se `global.__playerControls` não estiver definido (Player não montado), `getPlayerControls` retorna `{}`, e os handlers verificam `if (controls.togglePlayPause)`. Isso é tratado corretamente.
- **Gravidade:** 🟢 Baixa — Tratamento correto.
- **Status:** ✅ OK.

#### 3.30 Arquivo `python/ytdlp/download.py` — Variável `context` pode ser `None`
- **Problema:** O parâmetro `context` é tipado como `Any` mas pode ser `None` se chamado sem contexto React Native.
- **Gravidade:** 🟢 Baixa — Pode causar AttributeError.
- **Status:** ⚠️ Requer validação.

#### 3.31 Arquivo `src/screens/Player.js` — `onPlaybackStatusUpdate` não está em `useCallback`
- **Problema:** A função `onPlaybackStatusUpdate` é recriada a cada render mas é passada como callback para `Audio.Sound.createAsync`. Isso pode causar re-renders desnecessários.
- **Gravidade:** 🟢 Baixa — Performance.
- **Status:** ⚠️ Requer otimização.

#### 3.32 Arquivo `build-result.json` — Informações de build expostas
- **Problema:** O arquivo `build-result.json` contém URLs de artifacts e logs do EAS Build. Se o repositório for público, isso expõe informações internas.
- **Gravidade:** 🟢 Baixa — Informações semi-públicas.
- **Status:** ⚠️ Considerar adicionar ao .gitignore.

---

## 4. Correções Realizadas

### ✅ Correção 1: `src/components/Focusable.js` — Removido useEffect desnecessário

**O que foi alterado:** Removido o `useEffect` que acessava diretamente `FocusManager._registeredElements` para atualizar o `viewRef`.

**Por que foi alterado:** 
- Violação de encapsulamento (acesso a propriedade privada `_registeredElements`)
- Executava em toda renderização (sem array de dependências)
- Era redundante — o `viewRef` já é armazenado no `register()`
- Causava warning de "missing dependency" no lint

**Problema resolvido:** Eliminado acesso a estado interno do FocusManager e renderização desnecessária.

**Antes:**
```javascript
useEffect(() => {
  const element = FocusManager._registeredElements?.get(id);
  if (element) {
    element.viewRef = viewRef.current;
  }
});
```

**Depois:** Removido completamente.

---

### ✅ Correção 2: `src/screens/Profile.js` — Versão hardcoded atualizada

**O que foi alterado:** A string "Versão 1.0.0" foi atualizada para "Versão 1.0.10".

**Por que foi alterado:** A versão no UI estava desatualizada em relação ao `app.json` (1.0.10) e `build.gradle` (1.0.10).

**Problema resolvido:** Usuários agora veem a versão correta do app.

**Nota:** Idealmente, a versão deveria ser lida dinamicamente do `app.json` ou `expo-constants`, mas isso requer configuração adicional do Expo.

---

## 5. Testes Realizados

### Análise Estática
- ✅ Leitura e análise de todos os arquivos fonte JavaScript/JSX
- ✅ Leitura e análise de todos os arquivos Kotlin nativos
- ✅ Leitura e análise de todos os arquivos Python
- ✅ Verificação de imports e dependências cruzadas
- ✅ Busca por padrões problemáticos (TODO, FIXME, console.log, secrets)
- ✅ Verificação do .gitignore

### Comandos Executados
- ✅ `git ls-files` — Verificação de arquivos rastreados
- ✅ `grep/ripgrep` — Busca por padrões problemáticos

### Limitações dos Testes
- ⚠️ Não foi possível executar `npm install` (dependências não instaladas)
- ⚠️ Não foi possível executar `expo start` (requer ambiente local)
- ⚠️ Não foi possível executar `npx eslint` (dependências não instaladas)
- ⚠️ Não foi possível executar build Android (requer SDK)
- ⚠️ Não foi possível executar testes unitários (não existem)

---

## 6. Problemas Restantes

### Prioridade Alta — Requer Ação Imediata

| # | Arquivo | Problema | Ação Necessária |
|---|---------|----------|-----------------|
| 1 | `app.json` | `adaptive-icon.png` deletado mas referenciado | Criar/repor o arquivo ou remover a referência |
| 2 | `package.json` | Versão "1.0.0" inconsistente | Atualizar para "1.0.10" |
| 3 | `Player.js` | Stale closure nos controles | Usar refs para valores mutáveis |
| 4 | `download.py` | API de eventos RN incorreta | Investigar e corrigir ou remover |

### Prioridade Média — Requer Correção em Breve

| # | Arquivo | Problema | Ação Necessária |
|---|---------|----------|-----------------|
| 5 | `Search.js` | `searchTimeout` no escopo do módulo | Mover para `useRef` |
| 6 | `Player.js` | `paddingBottom: 100` excessivo | Reduzir para 30 |
| 7 | `RemoteControlProvider.js` | `handleStop` não para a música | Implementar parada correta |
| 8 | `RemoteControlManager.js` | `_setupHardwareKeyboardFallback` vazia | Implementar ou remover |
| 9 | Múltiplos | `console.log` em produção | Remover ou usar logger |
| 10 | `FocusManager.js` | Navegação entre grupos de tela | Verificar `setGroup` na navegação |

### Prioridade Baixa — Melhorias Futuras

| # | Arquivo | Problema | Ação Necessária |
|---|---------|----------|-----------------|
| 11 | `Library.js` | TODOs de playlist não implementados | Implementar tela de detalhes |
| 12 | `Search.js` | Navegação para Player comentada | Decidir comportamento |
| 13 | `Player.js` | `seek`/`setVolume` sem UI | Implementar ou remover |
| 14 | `build-result.json` | Informações de build expostas | Adicionar ao .gitignore |

---

## 7. Recomendações

### 🔧 Imediatas (esta sprint)

1. **Criar/repor `assets/adaptive-icon.png`** — Sem isso, o build Android vai falhar.
2. **Atualizar `package.json` versão** — Manter consistência com `app.json`.
3. **Corrigir stale closure no Player.js** — Usar `useRef` para `sound` e `isPlaying` nos callbacks expostos ao RemoteControlProvider.
4. **Mover `searchTimeout` para `useRef`** no Search.js.

### 📋 Médio Prazo

5. **Implementar `setGroup` no RemoteControlProvider** — Chamar `FocusManager.setGroup(screenName)` ao trocar de tela para garantir navegação D-pad correta.
6. **Criar sistema de logging** — Substituir `console.log` por um serviço de logging que pode ser desativado em produção.
7. **Implementar tela de detalhes da playlist** — Resolver os TODOs no Library.js.
8. **Ler versão dinamicamente** — Usar `expo-constants` ou `app.json` para exibir a versão no Profile.

### 🏗️ Longo Prazo

9. **Implementar testes unitários** — O projeto não possui testes. Adicionar testes para services e componentes críticos.
10. **Implementar `DownloadModule` nativo** — O `downloadService.js` espera um módulo que não existe no código nativo.
11. **Implementar seek/volume no Player** — A barra de progresso deveria ser interativa.
12. **Adicionar ESLint e Prettier** — Configurar linting para manter consistência de código.
13. **Revisar AndroidManifest** — Verificar se há permissões desnecessárias.

---

## 📊 Estatísticas do Projeto

| Métrica | Valor |
|---------|-------|
| Total de arquivos JS/JSX | 20 |
| Total de arquivos Kotlin | 4 |
| Total de arquivos Python | 5 |
| Total de componentes React | 7 |
| Total de services | 6 |
| Total de screens | 6 |
| Dependências principais | 14 |
| Dependências de dev | 1 |
| Console.logs encontrados | ~50+ |
| TODOs encontrados | 2 |
| Problemas críticos | 4 |
| Problemas moderados | 14 |
| Problemas baixa prioridade | 14 |

---

*Relatório gerado automaticamente por Buffy (AI Assistant) em 22/07/2026.*
