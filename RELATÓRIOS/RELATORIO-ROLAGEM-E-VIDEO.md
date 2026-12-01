# LomaTunes 1.0.60 — rolagem, letras no Perfil e vídeo

## 1. Problemas encontrados e limites da investigação

- Cada mudança de foco fazia todos os componentes Focusable medirem suas posições novamente. Além desse trabalho nativo, havia uma segunda tentativa de rolagem da fila após 60 ms. Medições assíncronas antigas podiam concluir depois de o foco mudar e rolar para o botão anterior.
- O acompanhamento da rolagem guardava o deslocamento, mas não atualizava as posições em cache dos botões. Remover simplesmente as medições globais causaria erros de navegação; a atualização dessas posições agora acompanha os eventos nativos de rolagem.
- O Perfil recebia eventos de diagnóstico continuamente, inclusive quando não estava em foco, e redesenhava os cartões a cada evento. Trocar o filtro também reiniciava a consulta dos dados do usuário.
- Na letra sincronizada, mudanças somente de contraste podiam esvaziar as métricas das linhas sem gerar novos eventos de layout. A rolagem automática também podia disputar com a manual. No Player, o término de um gesto de arrastar era tratado como toque para fechar as letras.
- Na extração Python, a mensagem `Requested format is not available` correspondia primeiro ao marcador genérico `not available` e era classificada como vídeo indisponível. A extração automática não tentava outro cliente quando faltava um formato com áudio e imagem juntos.
- A extração JavaScript encerrava falhas locais de vídeo com `remoteFallback: SKIPPED`. O Player então repetia a mesma extração. Uma URL recusada pelo player também não tinha uma recuperação específica por outra rota. O áudio anterior era descartado antes de confirmar a aplicação de play/seek no vídeo.
- A aplicação da troca também podia marcar como tocando uma mídia que deveria continuar pausada. Havia um segundo caminho de seek no callback de status, redundante com o carregamento principal.

**Observação real externa:** o endpoint padrão de `/api/stream` respondeu HTTP 500 para o clipe conhecido `gdZLi9oWNZg`. O código do servidor não está neste pacote. O endereço efetivamente usado no seu APK pode ser outro, por meio de `EXPO_PUBLIC_API_URL`.

Não foram fornecidos novos logs exportados do Android TV. As causas acima foram verificadas no código e nos testes; não é possível atribuir todos os erros vistos no aparelho a uma única delas. A reprodução real continua pendente de validação no dispositivo.

## 2. Alterações implementadas

### Rolagem

- Consolidação das solicitações de visibilidade em janelas de 16 ms, com descarte de callbacks de foco antigo.
- Animação nativa somente quando o botão sai da área visível; destinos repetidos não reiniciam a animação.
- Listas internas rolam primeiro; a página externa acompanha apenas a região visível da lista.
- Posições em cache acompanham o deslocamento nativo, sem medir novamente todos os botões a cada tecla.
- Diagnósticos na interface do Perfil são agrupados a cada 200 ms e observados somente enquanto a tela está em foco. A gravação e a persistência dos logs continuam funcionando.
- Busca binária da linha ativa da letra, callbacks de linha estáveis, preservação das métricas de layout e pausa de quatro segundos da rolagem automática após intervenção manual.

### Letras

- A janela completa passou para **Perfil → Configurar letras**. Inclui tamanho, contraste, romanização, pesquisa, prévia e aprovação.
- Aparência pode ser configurada sem reprodução. Para escolha da letra, o menu usa a música atual ou a última reproduzida nesta sessão, inclusive depois de sair de um vídeo.
- Em **Gerenciar letras e versões aprovadas**, cada registro também pode abrir a configuração da sua letra.
- O Player atualiza suas preferências pelo serviço existente. Letras aprovadas e aparência mantêm o comportamento de sincronização já implementado.
- Mantidos os 3,5 segundos. A área automática usa até 68% da altura da tela, respeitando as margens, em vez do teto anterior de 340 px. Em uma tela lógica de 720 px, são aproximadamente 490 px.
- Arrastar as letras não fecha o painel; tocar ou pressionar OK continua retornando aos controles.

### Vídeo

- Erro de formato é distinguido de vídeo removido/privado. Somente quando falta formato compatível, o Python tenta uma vez o cliente público Android. Se o primeiro cliente funciona, não há segunda extração.
- As tentativas continuam buscando URLs de streaming, com áudio e imagem na mesma fonte. Não baixam o clipe inteiro e não transformam áudio Topic em videoclipe.
- Se a extração local falhar, o vídeo pode usar a API remota já existente. Cancelamentos não disparam essa alternativa.
- Se o player rejeitar a URL ou exceder o tempo de carregamento, há uma tentativa pela rota remota, ignorando o cache anterior. A recuperação é limitada; não há repetição ilimitada.
- URLs de página do YouTube, respostas de erro e formatos explicitamente sem áudio ou sem imagem são recusados antes de entrar no cache.
- URL de prefetch só é reaproveitada quando corresponde ao ID do clipe resolvido.
- A instância de áudio é preservada até o vídeo aceitar carregamento e aplicação de play/seek. Posição e estado de pausa são mantidos. Falhas deixam diagnóstico, incluindo as tentativas anteriores.
- Logs distinguem extração, envio ao player, carregamento nativo e utilização, com ID de operação e duração. Uma URL recebida não é registrada como reprodução confirmada.

## 3. Arquivos modificados nesta atualização

| Arquivo | Alteração |
|---|---|
| `src/native/FocusManager.js` | Consolidação, geometria durante rolagem, listas aninhadas e proteção contra callbacks antigos. |
| `src/components/Focusable.js` | Remove medições globais a cada troca de foco, mantendo medição de layout e do botão focado. |
| `src/screens/Home.js` | Acompanha rolagem da página e das duas listas horizontais. |
| `src/screens/Search.js` | Acompanha rolagem dos resultados sem refazer medições globais. |
| `src/screens/Library.js` | Acompanha rolagem da biblioteca. |
| `src/screens/AuthScreen.js` | Acompanha rolagem dos controles de autenticação. |
| `src/screens/Player.js` | Letras mais altas, gesto de arrastar, configuração movida, recuperação de vídeo e preservação de pausa/posição. |
| `src/screens/Profile.js` | Menu de letras, integração com o catálogo, atualização agrupada dos logs e versão exibida. |
| `src/components/AddToPlaylistModal.js` | Integra a lista ao acompanhamento de rolagem. |
| `src/components/MusicPreferencesModal.js` | Integra a janela ao acompanhamento de rolagem. |
| `src/components/ApprovedChoicesModal.js` | Rolagem e abertura da configuração de letra de um registro. |
| `src/components/LyricsPickerModal.js` | Uso no Perfil, configuração sem música, retorno de foco e botão Voltar. |
| `src/components/LyricsView.js` | Busca binária, menos renderizações, métricas preservadas e rolagem manual sem disputa. |
| `src/services/mediaService.js` | Validação de fontes, alternativa remota para vídeo e contexto da última música reproduzida. |
| `src/services/streamService.js` | Mantém a entrada de compatibilidade com a mesma validação e alternativa remota de vídeo. |
| `src/utils/streamMetadata.js` | Rejeita fontes de vídeo explicitamente sem áudio ou sem imagem. |
| `python/ytdlp/stream.py` | Corrige classificação de erros e adiciona uma tentativa de cliente para formato ausente, com tempos. |
| `android/app/build.gradle` | Versão 1.0.60 e versionCode 62; fluxo e dependências preservados. |
| `tests/audit.cjs` | Corrige o diretório base do auditor para execução também por `npm --prefix tests`. |
| `tests/focus.test.cjs` | Atualiza o ambiente de teste das letras. |
| `tests/playback-lyrics.test.cjs` | Testa altura, gestos, recuperação de vídeo, abertura inicial em vídeo e pausa na troca. |
| `tests/shared-sources.test.cjs` | Atualiza o ambiente de teste do menu de letras. |
| `tests/scroll-video.test.cjs` | Novos testes integrados de rolagem, recuperação de URL, letras e Perfil. |
| `tests/test_python_stream.py` | Erros de formato, cliente alternativo e ausência de retry para restrições reais. |
| `tests/package.json` | Inclui a nova suíte na execução existente. |
| `validation/` | Resultados atuais, verificações estáticas e registro da falha externa. |

## 4. Testes e resultados

- **99 grupos JavaScript aprovados**, incluindo busca remota fria/cache/consecutiva, Studio/Topic, fila e prefetch, preferências/Firebase com simuladores, foco e letras. Dos novos testes: teclas rápidas, medição atrasada, geometria durante scroll, listas aninhadas, cancelamento, alternativa remota, fontes inválidas e configuração no Perfil.
- **18 testes Python aprovados**, incluindo seleção de mídia muxada/HLS, ausência de download, romanização e a nova recuperação de formato.
- Sintaxe JavaScript/JSX e imports relativos: **47 arquivos aprovados**. Auditor estático sem alertas.
- `compileall`, `pyflakes` e análise sintática de **7 arquivos para Python 3.10**: aprovados.
- `git diff --check`: aprovado.
- Origem Chaquopy `../../python` e correspondência entre dependências Gradle/requirements: verificadas. O ZIP contém o `python/ytdlp/stream.py` atualizado.
- Consulta real ao servidor padrão: **HTTP 500**, conforme `validation/external-video-check.txt`.
- Testes do player usam callbacks nativos simulados. Não são testes de decodificação real do ExoPlayer nem medição de fluidez/FPS no aparelho.

Os resultados completos estão em `validation/all-javascript-tests.txt`, `validation/python-tests.txt` e `validation/static-checks.txt`.

## 5. Entrega e aplicação

- Código **1.0.60**, build configurado **62**.
- **APK não gerado**, conforme sua solicitação. Não há APK novo nesta entrega.
- Extraia o ZIP na raiz do seu projeto completo, substituindo os arquivos correspondentes, e use sua ferramenta habitual de build.
- O pacote recebido não contém `package.json`, ponto de entrada Expo ou configuração Expo da raiz. Nenhum `package.json` de raiz foi criado. O arquivo `tests/package.json` pertence somente aos testes.
- O conjunto nativo existente foi preservado. Se sua ferramenta regenerar a pasta Android com Prebuild, a configuração Expo do seu repositório deve manter as integrações nativas já usadas pelo projeto; esse fluxo completo não pôde ser compilado aqui.

## 6. Pendências verificáveis no seu ambiente

1. Confirmar qual `EXPO_PUBLIC_API_URL` sua build utiliza e a saúde do endpoint de streaming. A falha HTTP 500 do endereço padrão depende do serviço externo, cujo código não veio no pacote.
2. Testar clipe e alternância áudio/vídeo no Android TV, incluindo reprodução pausada, posição preservada e URL expirada.
3. Conferir fluidez pelo controle remoto e a altura das letras na resolução real da TV, além do retorno ao Perfil e da sincronização Firebase.

Não havia adb nem emulador neste ambiente. A reprodução real de vídeo não está certificada por esta entrega; os caminhos de código e os contratos automatizados descritos acima foram corrigidos e validados.
