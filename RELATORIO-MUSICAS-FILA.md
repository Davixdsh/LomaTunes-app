# LomaTunes — músicas, estúdio, desempenho e fila

Atualização aplicada sobre o último pacote entregue, incluindo as correções de foco. Versão preparada: **1.0.54 / versionCode 56**.

## Defeitos encontrados e corrigidos

- O áudio ainda utilizava o vídeo original como fallback quando não achava estúdio. Agora `mediaService`, `streamService` e o prefetch impedem esse fallback: a falha tem código `STUDIO_NOT_FOUND` em vez de tocar outra versão silenciosamente.
- Um clipe oficial podia atingir pontuação suficiente para áudio apesar de possuir introdução ou outra montagem. A avaliação exige Topic ou evidência explícita de áudio/gravação; marcador de videoclipe é rejeitado no modo áudio. Duração de áudio admite diferença de até 30 segundos; título precisa de similaridade mínima de 0,80, sem reduzir pontuações para ganhar velocidade.
- A consulta usava às vezes o nome do canal como artista e o título completo com artista repetido. O parse do título tem prioridade no fallback; o sufixo Topic é removido do artista também no caminho da identificação central.
- A fila inicial tentava reunir 28 faixas, aguardando estratégias sucessivas. Agora entrega uma janela inicial de três relacionadas, faz até duas variantes por rodada e repõe a janela conforme avança.
- A construção remota da fila agora começa junto com a abertura da faixa escolhida. O histórico não atrasa a primeira janela quando a busca remota já encontrou as três músicas.
- Duas janelas de prefetch podiam executar ao mesmo tempo. Agora há uma única execução, com coalescência do último agendamento. A janela cancelada é verificada depois da identificação remota e antes de iniciar outra extração nativa.
- Os vídeos eram intercalados entre os áudios seguintes. Agora os áudios das próximas três faixas têm prioridade sobre os clipes no modo áudio; a capacidade de preparar vídeo foi preservada.
- Uma falha em uma faixa não impede as tentativas nas outras duas. Há reagendamento limitado e uma tentativa de recuperação da fila curta depois de oito segundos.
- A consulta de status Python, usada no diagnóstico, passava pela rotina Kotlin que cancela a requisição anterior. Agora entra na fila de manutenção sem cancelar uma extração de reprodução.
- A troca de modo podia registrar sucesso depois que `loadAndPlay` havia capturado uma falha. A função agora devolve resultado explícito e o chamador verifica o modo realmente preparado. A recuperação de vídeo para áudio atualiza o modo correto.
- Consultas idênticas simultâneas agora compartilham uma resposta. Uma resposta antiga não pode substituir no cache um refresh posterior.
- O cache negativo de fonte podia prolongar falhas transitórias. Fallbacks não são mais gravados nesse cache; é possível tentar identificar novamente logo depois.
- A deduplicação da fila agora usa o título extraído do parse para reconhecer `Artista — Música` e `Música` como a mesma canção.

## Busca somente musical

Novo helper compartilhado `musicContentPolicy.js`: a busca pública e as recomendações exigem metadados musicais, como canal Topic, categoria Music/10, marcação musical explícita do provedor ou metadados de faixa/artista. Apenas conter o nome do artista ou enviar `type=music` não é suficiente.

Conteúdos como entrevistas, podcasts, reações, tutoriais, gameplay, notícias, documentários e playlists/álbuns inteiros são descartados pelos marcadores conhecidos; transmissões ao vivo também são descartadas. Resultados sem evidência suficiente são omitidos. O mesmo filtro é aplicado ao cache. Os resultados aprovados preservam a marcação musical ao serem salvos e recuperados de histórico/mais tocadas/playlists.

A busca interna de fontes continua consultando o YouTube normal para localizar clipes e outras fontes oficiais. Ela usa uma opção interna que não existe na tela pública, e seus candidatos passam pela avaliação de identidade/versão do resolvedor.

**Limite:** essa política depende da veracidade e qualidade dos metadados do provedor, não de análise semântica do conteúdo audiovisual. Ela pode omitir uma música legítima sem metadados. Não seria correto prometer classificação infalível de qualquer vídeo ou afirmar que o servidor remoto foi corrigido: seu código não está no pacote.

## Redução de espera

- Fonte original de estúdio que já passa pelos critérios é reutilizada sem outra pesquisa.
- Consultas simultâneas iguais são deduplicadas; resultados válidos e URLs de prefetch continuam reutilizados.
- A identificação usa um orçamento entre estratégias de 18 segundos, com timeout de até 10 segundos por chamada remota dentro desse orçamento. Isso é limite de planejamento/rede com abort, não garantia de tempo total de reprodução.
- Extração direta Python: socket de 12 segundos e uma repetição, mantendo os formatos de áudio/vídeo existentes. Esse socket timeout não é prazo absoluto de toda a execução do yt-dlp.
- A fila deixa de esperar 28 músicas; prepara três e repõe gradualmente. O prefetch continua sendo de URLs e metadados, sem baixar antecipadamente arquivos inteiros.

Não houve benchmark de rede real neste ambiente. O tempo final também depende de latência/cold start do servidor remoto, bloqueios do YouTube, extração e buffer do dispositivo.

## Arquivos desta etapa

| Arquivo | Alteração |
|---|---|
| `src/services/musicContentPolicy.js` | Política comum de conteúdo musical. |
| `src/services/searchService.js` | Filtro público/cache, evidência preservada, deduplicação de chamadas, proteção do cache contra respostas antigas, timeout ajustável e logs de contagem aprovada. |
| `src/services/audioSourceService.js` | Critérios de estúdio, parse da consulta, reutilização da origem comprovada, orçamento entre estratégias e fim do cache de fallback. |
| `src/services/mediaService.js` | Impede reprodução silenciosa da versão original quando a fonte de estúdio falha. |
| `src/services/streamService.js` | Aplica a mesma regra ao ponto de entrada alternativo de áudio. |
| `src/services/recommendationService.js` | Janela pequena, filtro musical, seleção de artista Topic, deduplicação de músicas e limite de estratégias por rodada. |
| `src/services/prefetchService.js` | Serialização/coalescência de janelas, guarda após cancelamento, prioridade das três próximas e continuidade após erro individual. |
| `src/services/musicService.js` | Persistência/recuperação da evidência musical. |
| `src/screens/Player.js` | Fila inicial de três, construção remota concorrente com abertura da atual, reposição, proteção de geração e resultados explícitos da troca de modo. |
| `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` | Status entra na fila sem cancelar a requisição atual. |
| `python/ytdlp/search.py` | Preserva categorias/faixa/status ao vivo e reduz socket da busca manual. |
| `python/ytdlp/stream.py` | Orçamento de socket/repetições da extração direta. |
| `android/app/build.gradle` | Metadados da próxima versão. |
| `tests/regression.cjs` | Harness reutilizável; fixtures da tela declaram evidência musical. |
| `tests/music-queue.test.cjs` | Novas regressões de conteúdo, fonte, cache e fila/prefetch. |
| `tests/package.json` | Inclui os testes novos no comando de testes. |

## Validação

- **12 grupos JavaScript/React anteriores aprovados**, incluindo análise sintática dos **37 arquivos JS/JSX** e existência dos imports relativos estáticos.
- **9 grupos de foco aprovados**, mantendo a cobertura das telas e componentes.
- **11 grupos novos aprovados**: filtro de música/cache; deduplicação de requisições; rejeição de clipe no modo áudio; falha explícita antes de extrair original; reutilização de official audio comprovado; três relacionadas após uma busca; prefetch serial e prioridade dos áudios; cancelamento antes de extração; recuperação de identificação após erro transitório; cache de refresh protegido; continuidade das outras duas após erro de uma pré-carga.
- **4 testes Python aprovados**; compilação sintática Python e `git diff --check` aprovados.

Saídas em `validation/`. Para repetir:

```bash
npm ci --prefix tests
node tests/regression.cjs
node tests/focus.test.cjs
node tests/music-queue.test.cjs
python3 -m unittest discover -s tests -p 'test_python_*.py' -v
python3 -m compileall -q python
```

Os testes usam rede e módulos nativos simulados. Não reproduzem o ambiente real do YouTube, o servidor remoto ou a renderização/áudio do Android. O componente Player completo não foi exercitado em um dispositivo.

## Pendências e aplicação

Extrair o ZIP na raiz do projeto completo, mesclando pastas e substituindo arquivos. Manter o `package.json` original da raiz. Antes de Expo Prebuild, sincronizar a configuração Expo com 1.0.54/build 56; essa configuração não foi fornecida.

Não há APK novo nesta entrega. O pacote não contém os arquivos da raiz/dependências originais necessários ao build completo; as limitações de ambiente já documentadas continuam. A alteração Kotlin precisa ser compilada e instalada para surtir efeito.

Sem logs novos do dispositivo, não foi possível atribuir causa a cada erro intermitente relatado. Foram corrigidas as corridas e falhas demonstráveis acima; continuam pendentes a reprodução com o servidor real, a compilação Kotlin/Android e testes físicos de fila, fontes, troca de modo e tempo até tocar. Quando uma música não tem fonte de estúdio comprovável, a opção deliberada é apresentar erro em vez de tocar uma versão diferente.
