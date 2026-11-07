# LomaTunes — busca flexível e revisão de código

Versão preparada: **1.0.55 / build 57**. Esta atualização substitui a política restritiva descrita em `RELATORIO-MUSICAS-FILA.md`. As correções anteriores de foco, fila, prefetch, concorrência e resolução de estúdio foram preservadas.

## Por que os resultados podiam desaparecer

O código anterior exigia evidência musical explícita antes de apresentar qualquer resultado. Vídeos válidos que chegavam somente com título, artista, ID e URL eram descartados. Isso é um defeito comprovado no fluxo de apresentação; não foi recebida uma captura do servidor/dispositivo para confirmar que foi a única causa do caso relatado.

## Novo comportamento

- A busca pública **ordena por preferência musical**, em vez de exigir comprovação musical como condição para aparecer.
- Topic, categoria musical e outros metadados explícitos têm prioridade; marcadores como official audio, official video, lyrics e VEVO ajudam a ordenar os candidatos sem comprovação completa.
- Resultados com metadados incompletos continuam aparecendo. Entrevistas, podcasts, gameplay e outros conteúdos identificáveis ficam abaixo dos candidatos musicais e desconhecidos, mas não são eliminados da busca.
- Se o provedor só retornar vídeos comuns, eles ainda podem aparecer. Não há mais uma barreira que transforma uma resposta válida inteira em lista vazia por falta de classificação.
- A ordenação é estável: resultados com a mesma pontuação conservam a ordem do provedor.
- Cache e resposta nova passam pela mesma rotina. A resposta remota considera até 50 resultados antes de ordenar e aplicar o limite da tela, para não cortar uma música antes de promovê-la.
- Resultados apenas prováveis **não recebem automaticamente `isMusicTrack: true`**. A incerteza não vira uma confirmação falsa na persistência.
- Recomendações também aceitam metadados incompletos, preservando a exclusão de marcadores claramente não musicais e a deduplicação da fila.

A identificação de estúdio continua sendo uma etapa independente e mais exigente. Afrouxar a apresentação não transforma qualquer vídeo encontrado em fonte de áudio de estúdio. O bypass interno de ordenação usado pelos resolvedores permanece disponível.

## Erros e código morto corrigidos

A auditoria percorreu os **38 arquivos JS/JSX** de `src/`:

- Removido `return` inalcançável depois do retorno da tentativa de recuperação do player.
- Removidos temporizadores/instantes sem uso em Player e MediaService.
- Removidas variáveis `cacheInvalidated` cujo valor não era utilizado, **mantendo as chamadas de invalidação e seus efeitos**.
- Removido o estado de usuário da Home que nunca era lido; a consulta do usuário usada para carregar dados continua existindo.
- Removidos a função privada `joinCredits` e os locais sem uso `pool`, `joined` e `artistConfirmed` na identificação MusicBrainz. A propriedade retornada `artistConfirmed` foi preservada.
- Removido `runningTask`, que era somente escrito, sem consumidores.
- Removidos imports sem uso em RemoteControlProvider, MediaService e TrackIdentificationService.
- Removidos três imports Python sem uso (`os`, `sys`, `json`) em `python/ytdlp/download.py`.
- Removida a ramificação de TTL negativo que não era mais usada, pois fallbacks já não são gravados no cache de fontes.
- Corrigidos comentários/logs que ainda afirmavam uso do áudio original quando a reprodução já recusava fontes não confirmadas.

## Duplicações consolidadas

- As regras repetidas de extração da expiração de URLs, antes em MediaService, StreamService e PrefetchService, passaram para `src/utils/streamMetadata.js`.
- A normalização repetida de cabeçalhos do player, antes em dois serviços, passou para o mesmo helper.
- O fluxo de apresentação da busca agora calcula a ordenação, cópia dos itens e contagem uma única vez por resposta. Cache e remoto reutilizam essa função, sem repetir filtros e construir várias listas para os logs.

As APIs públicas dos serviços não foram removidas. A coexistência dos serviços de mídia e streams foi preservada, porque têm contratos públicos distintos; foram unificados apenas os helpers equivalentes.

## Arquivos desta etapa

- `src/services/musicContentPolicy.js`: separa comprovação forte de preferência/ordenação e candidatura para recomendações.
- `src/services/searchService.js`: apresentação flexível, corte após ordenação e rotina de apresentação sem cálculos repetidos.
- `src/services/recommendationService.js`: permite candidatos sem metadados completos.
- `src/utils/streamMetadata.js`: novo helper compartilhado de expiração e cabeçalhos.
- `src/services/mediaService.js`, `src/services/streamService.js`, `src/services/prefetchService.js`: usam o helper compartilhado; remoção dos trechos sem uso encontrados.
- `src/screens/Player.js`, `src/screens/Home.js`, `src/services/artistService.js`, `src/services/trackIdentificationService.js`, `src/components/RemoteControlProvider.js`: limpeza e correções descritas acima.
- `src/services/audioSourceService.js`: limpeza da ramificação morta e correção da documentação/logs, sem afrouxar a seleção de estúdio.
- `python/ytdlp/download.py`: limpeza de imports.
- `android/app/build.gradle`: versão 1.0.55/build 57.
- `tests/audit.cjs`: nova auditoria ESLint de código sem uso, referências indefinidas, duplicação de chaves/argumentos/condições, código inalcançável e outras regras selecionadas.
- `tests/music-queue.test.cjs`, `tests/regression.cjs`: expectativas atualizadas e regressões para a política flexível, inclusive tela montada sem marcação musical explícita.
- `tests/package.json` e lock: dependência isolada de auditoria e comando de teste atualizado. O package.json da raiz do aplicativo não está neste ZIP e não deve ser substituído pelo de testes.

## Testes e verificações

- **12 grupos anteriores JavaScript/React aprovados**, incluindo tela Search montada, busca fria sem marcação musical explícita, cache e termos consecutivos.
- **15 grupos de música/fila aprovados**. Incluem os quatro casos novos: ausência de metadados não esvazia a busca; música além do corte antigo é promovida; recomendações aceitam metadados incompletos; helpers compartilhados preservam expiração e cabeçalhos.
- **9 grupos de foco aprovados**.
- **4 testes Python aprovados**; compilação sintática Python aprovada.
- Auditoria ESLint dos 38 arquivos: **zero ocorrências nas regras configuradas**, saída `validation/code-audit.json`.
- Auditoria Pyflakes dos módulos Python: **zero ocorrências**, saída `validation/python-audit.txt`.
- `git diff --check`: aprovado.

Para repetir os testes JavaScript e a auditoria, usando Node compatível com as dependências (foi usado Node 24):

```bash
npm ci --prefix tests
npm test --prefix tests
python3 -m unittest discover -s tests -p 'test_python_*.py' -v
python3 -m compileall -q python
```

Pyflakes é uma ferramenta opcional de desenvolvimento e pode ser executado após sua instalação com `python3 -m pyflakes python`.

## Aplicação e limitações

Extraia o ZIP atualizado na raiz, mesclando pastas e substituindo arquivos. Mantenha o package.json original da raiz. Sincronize a versão da configuração Expo antes de executar Prebuild, caso ele faça parte do seu fluxo.

Os testes de rede e dos módulos nativos são controlados/simulados. As ferramentas estáticas não provam ausência de todo bug, código morto dependente de dados ou duplicação semântica. Os arquivos de raiz/dependências originais do aplicativo não estão disponíveis; não houve build completo, APK novo ou teste em dispositivo nesta etapa. A apresentação da busca ficou permissiva por construção e foi exercitada nos testes, mas a validação com a resposta real do servidor e no Android continua necessária.
