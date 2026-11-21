# LomaTunes — versões aprovadas, Firebase e preferências

Atualização de 06/11/2026 sobre o último ZIP de streaming. Versão Android preparada: **1.0.57 / build 59**. Este relatório descreve a entrega atual; os relatórios anteriores documentam as etapas anteriores.

## Implementado

No Player, abra **VERSÕES / GOSTOS**. Ouça uma música no modo Áudio antes de aprovar sua versão. A tela usa a fonte que foi efetivamente carregada pelo player, evitando aprovar um candidato diferente que tenha acabado de entrar no cache.

- **Aprovar estúdio:** guarda o ID e o link estável do vídeo correto. As próximas resoluções dessa música consultam a preferência e reutilizam a versão aprovada sem repetir a pesquisa automática.
- **Rejeitar estúdio:** exclui esse ID dos candidatos de áudio para a mesma música e conta. Remove uma aprovação anterior daquele ID, invalida caches de áudio/prefetch e permite procurar outra gravação. O resolvedor de clipes permanece independente: o vídeo rejeitado como estúdio ainda pode ser usado como clipe. Rejeitar enquanto um clipe toca não troca sua reprodução para áudio.
- **Desfazer:** é possível voltar à seleção automática e permitir novamente cada versão rejeitada.
- **Gostei / não recomendar:** prioriza ou exclui a música das recomendações automáticas. A busca manual continua disponível. O restante futuro da fila é recalculado, preservando a faixa atual e o histórico anterior.
- **Prontidão:** o Player mostra se áudio e clipe têm URLs reutilizáveis, estão preparando ou falharam. URL pronta não significa arquivo inteiro baixado nem garante buffer instantâneo.
- **Economia de dados opcional:** prepara somente áudio em segundo plano; clipes são resolvidos ao escolher vídeo. Vem desativada: o padrão continua preparando áudio e clipe da atual e das próximas três.
- **Desempenho:** Perfil → Diagnóstico e Logs mostra última medição e mediana de até 20 amostras por etapa: busca remota, identificação de estúdio, extração yt-dlp, buffer inicial de áudio e total até o início do áudio. São amostras independentes, que podem pertencer a faixas diferentes; não são somadas como uma única reprodução. Falhas não entram nas amostras de sucesso.

**Sem temporizador de desligamento**, conforme solicitado.

## Banco de dados existente

Reutilizei a inicialização de Auth/Firestore de `src/config/firebase.js`, sem criar outro projeto Firebase nem outra implementação de login. Os documentos ficam em:

```text
users/{uid}/MusicPreferences/{musica_normalizada}
users/{uid}/MusicPreferences/player_settings
```

A chave da música combina artista e título normalizados. O documento contém `approved`, `rejectedAudioIds`, `feedback`, `offsets`, `dataSaver` e `updatedAt`. A aprovação guarda `https://www.youtube.com/watch?v=VIDEO_ID`, nunca uma URL temporária de streaming com parâmetros de acesso. O yt-dlp continua extraindo a URL de reprodução quando necessário.

As decisões são **pessoais, por conta e música**. Uma rejeição não bloqueia o vídeo para todos os usuários. No modo visitante, as preferências ficam somente no aparelho; não são enviadas para um usuário fictício nem transferidas automaticamente para outra conta.

As alterações são gravadas localmente antes da sincronização. Sem conexão ou com erro de permissão, continuam aplicadas no aparelho e aparecem como pendentes. Ações pendentes sobrevivem ao reinício e são reaplicadas sobre o documento mais recente em uma transação Firebase. Novas ações durante uma transação bem-sucedida seguem em outro lote. Falhas não criam um loop de tentativas. Há uma ação explícita para tentar sincronizar novamente. Leituras/ações aguardam por tempo limitado a nuvem para evitar bloquear a interface indefinidamente.

**Regras:** incluí `firebase/music-preferences.rules.txt` para mesclar dentro de `match /databases/{database}/documents` das regras existentes. O trecho restringe os documentos ao próprio usuário autenticado. Não substitui regras de perfil, histórico ou playlists. Não foi publicado, nem validado com Emulator ou com seu Firebase real. Se suas regras atuais não permitirem essa subcoleção, a sincronização ficará pendente até incluir a permissão correspondente. O salvamento local continuará funcionando.

## Sincronização áudio/clipe

Incluí somente um **ajuste manual opcional**, sem depender de uma ferramenta de reconhecimento ou de um banco público de alinhamentos. Quando as duas fontes estão identificadas, os botões de ±1 segundo permitem salvar o deslocamento da introdução do clipe. Positivo significa que a música começa depois no clipe; negativo significa antes.

O valor é salvo para o **par exato de IDs áudio + vídeo**, limitado a ±120 segundos. Uma troca de versão não herda um alinhamento de outro par. O padrão é zero, mantendo o recuo de 2 segundos que já existia na alternância. Atualizações assíncronas não sobrescrevem um ajuste que ainda esteja sendo editado. Sem ajuste salvo, a alternância não faz uma nova busca das duas fontes apenas para calcular o seek.

Isto não identifica automaticamente diferenças de montagem, cortes, tempo musical ou versões com durações diferentes. Esses casos continuam exigindo teste e ajuste do usuário.

## Problemas comprovados e correções

1. A base anterior selecionava fontes automaticamente, sem persistir decisões pessoais sobre versões. Foi integrada uma única política de aprovação/rejeição ao resolvedor de áudio existente.
2. Uma resposta de extração do prefetch podia terminar depois de sua janela ser cancelada e escrever novamente o estado `ready`. Há agora uma verificação de sessão após a extração e antes de publicar o resultado. O teste reproduz rejeição durante a extração e confirma que a URL antiga não reaparece.
3. Ao descartar respostas atrasadas, estados em preparação também precisam ser liberados. O cancelamento agora os marca como cancelados, permitindo que uma janela seguinte prepare a faixa novamente.
4. Caches de identificação/prefetch não separavam decisões por conta. Suas chaves agora incluem o escopo autenticado/visitante. A decisão mais recente é conferida novamente antes de criar o player de áudio, impedindo usar uma versão rejeitada durante a extração.
5. Resultados já avaliados só são reavaliados quando a lista de rejeições muda durante uma busca. Uma preferência aprovada pula a pesquisa automática; fontes automáticas continuam passando pelos critérios anteriores de estúdio.

Não foi demonstrado aqui que todas as gravações reais serão classificadas corretamente. A aprovação do usuário oferece uma escolha persistente e reversível; o reconhecimento automático ainda depende dos metadados e da disponibilidade das fontes.

## Arquivos alterados nesta entrega

| Arquivo | Alteração |
|---|---|
| `src/services/musicPreferencesService.js` | Novo armazenamento local, transações no Firebase existente, separação por conta, decisões de versão, feedback, alinhamento e economia. |
| `src/components/MusicPreferencesModal.js` | Tela de preferências com rolagem, foco por controle remoto, desfazer e estado de sincronização. |
| `src/components/PlaybackReadiness.js` | Indicadores de prontidão e atualização da validade das URLs. |
| `src/utils/playbackAlignment.js` | Cálculo bidirecional do alinhamento, preservando o recuo existente. |
| `src/screens/Player.js` | Integração dos controles, preferência de dados, alinhamento e atualização da fila/áudio rejeitado. |
| `src/screens/Profile.js` | Resumo de desempenho dentro dos Diagnósticos existentes. |
| `src/services/audioSourceService.js` | Aplicação das escolhas, exclusão só no áudio, cache por conta, validação contra decisões recentes e tempos de identificação. |
| `src/services/mediaService.js` | Fonte efetivamente carregada, conferência final de rejeição e medidas de extração/buffer. |
| `src/services/prefetchService.js` | URLs por conta, economia de dados, invalidação e proteção contra respostas canceladas. |
| `src/services/recommendationService.js` | Feedback aplicado às fontes de recomendações existentes. |
| `src/services/diagnosticsService.js` | Resumo das medições existentes, separado por etapa. |
| `src/services/searchService.js` | Identificação explícita da amostra de desempenho da busca remota concluída. |
| `firebase/music-preferences.rules.txt` | Trecho de regras para mesclar, sem publicação automática. |
| `android/app/build.gradle` | Versão 1.0.57, versionCode 59. |
| `tests/preferences.test.cjs` | 16 grupos novos de regressão, incluindo tela React montada, persistência, concorrência e desempenho. |
| `tests/regression.cjs` | Suporte aos novos módulos nos testes controlados, sem alterar suas verificações anteriores. |
| `tests/package.json` | Inclui a nova suíte no comando de testes já existente. |
| `validation/` | Resultados dos testes e patch desta etapa. |
| `RELATORIO-PREFERENCIAS-FIREBASE.md` | Este relatório e instruções de aplicação. |

Nenhum arquivo Python ou Kotlin foi alterado nesta etapa. Os caminhos de integração existentes de Chaquopy, yt-dlp e ExoPlayer foram preservados.

## Testes executados

| Verificação | Resultado |
|---|---|
| Regressões JS/React anteriores | 12 grupos aprovados; inclui busca sem cache, cache, consultas consecutivas e refresh. |
| Música, fila e streaming | 21 grupos aprovados; inclui preparação dos pares atual + próximas três. |
| Foco | 9 grupos aprovados; auditoria inclui os novos controles. |
| Preferências/Firebase/alinhamento/UI/desempenho | 16 grupos aprovados. |
| Python | 4 testes aprovados. |
| Sintaxe JS/JSX e imports relativos | 42 arquivos verificados. |
| Auditoria estática JS | Zero ocorrências nas regras configuradas. |
| Compilação sintática Python e pyflakes | Aprovados. |
| `git diff --check` | Aprovado. |

Total: **58 grupos JavaScript/React e 4 testes Python**. Saídas em `validation/`. Os testes usam respostas controladas de rede, Firebase e módulos nativos. Não substituem testes do servidor real, Firestore real, regras de segurança, buffer nativo ou dispositivo Android.

## APK e limitações

Foi tentado `bash ./gradlew :app:assembleRelease --no-daemon` pelo wrapper existente. A execução falhou no download de Gradle 8.8 com `java.net.SocketException: Network is unreachable`, antes da compilação. O pacote recebido também não contém o `package.json` raiz, a entrada Expo ou sua configuração completa, necessários para compilar o aplicativo completo. Não criei outro package raiz para contornar isso.

**Nenhum novo APK foi gerado:** caminho, nome e tamanho de APK não se aplicam. A versão preparada no código é 1.0.57/build 59. ADB não está disponível; não houve instalação ou teste real em TV/emulador. Não foi possível confirmar o empacotamento final dos arquivos Python em um APK novo.

## Como aplicar e validar no seu projeto

1. Extraia o ZIP na raiz do seu projeto completo, substituindo os arquivos correspondentes. Mantenha seu `package.json` raiz, lockfile, `.env`, entrada e configuração Expo. O `tests/package.json` é apenas o ambiente de testes e não substitui o package do aplicativo.
2. Mescle o trecho Firebase às regras existentes se a nova subcoleção ainda não estiver autorizada. Teste com duas contas para verificar que uma não acessa as preferências da outra.
3. Se executar Expo Prebuild, ajuste também a versão na configuração Expo para 1.0.57/build 59 antes, para não regenerar metadados antigos.
4. No player, aprove uma versão ouvida, feche/reabra e reproduza novamente; confira a reutilização. Rejeite outra versão, confira sua exclusão somente no áudio e teste desfazer.
5. Teste offline/reconexão, troca de conta, sincronização em outro aparelho, áudio/clipe no meio da faixa e os próximos três pares da fila.
6. Confira o ajuste manual para um par com introdução conhecida e confirme que outro par não herda esse valor. Teste economia ativada e desativada.
7. Compile pelo fluxo habitual do seu repositório e valide foco, fila, letras, Perfil e Diagnósticos na TV.

## Próximas melhorias sugeridas

- Uma lista central de todas as versões aprovadas/rejeitadas, com busca e desfazer sem abrir cada música.
- Recuperar fila e posição depois de fechar/reabrir o aplicativo, pedindo ao usuário se deseja continuar.
- Configurações de tamanho, contraste e distância das letras para diferentes TVs.
- Normalização opcional de volume entre músicas, com suporte real do player e medição antes de ativar por padrão.
- Navegação por álbum e ano, quando houver metadados suficientes, preservando a busca atual.

Estas sugestões adicionais não foram implementadas nesta entrega.
