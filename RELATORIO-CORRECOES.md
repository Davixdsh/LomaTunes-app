# LomaTunes — correções e validação

Data: 05/11/2026. O código foi corrigido e validado em testes controlados. A entrega **não equivale à aprovação final em Android**: não foi possível gerar o APK nem testar com o servidor real/dispositivo.

## 1. Problemas comprovados na análise

- **Metadados descartados:** `normalizeTrack` produzia outro objeto sem `channel`, `channelTitle` e `uploader`; a classificação de fontes procura esses campos. A busca podia encontrar Topic e perder a evidência antes da validação.
- **Contratos incompletos:** a normalização ignorava `url` e metadados aninhados `info`/`data.tracks`. Esses formatos agora têm testes. Sem uma captura do servidor real, não é possível afirmar qual formato ele entregou nos testes anteriores.
- **Artista confundido com canal:** o Python usa o canal no campo `artist`. Um nome como `BTS – Topic` podia virar o artista esperado inteiro e não corresponder a `BTS`. A resolução remove o sufixo Topic da consulta.
- **Topic/formatação:** a classificação só reconhecia hífen ASCII; buscas com travessões ou sem hífen não tinham o mesmo tratamento.
- **Busca local antes da remota:** ocorria sempre que o módulo nativo estava disponível. O Kotlin usa executor único e novas operações podem cancelar a anterior. Isso foi confirmado no código, mas a causa dos erros locais relatados **não foi comprovada**, porque não há logs do dispositivo no ZIP.
- **Corrida na digitação:** `requestId` só mudava quando o debounce iniciava a próxima busca. Uma resposta anterior podia ser aceita depois de o usuário já alterar o termo.
- **Limpeza incompleta:** os botões de limpar não limpavam `queryRef`/`latestResultRef`, permitindo reaplicações antigas ao recuperar foco.
- **Renovação ignorada pelo prefetch:** áudio e vídeo consultavam o prefetch mesmo com `cacheInvalidated=true`. Também usavam o booleano “alguma entrada foi removida” como intenção de renovar, embora a URL resolvida possa ter outra chave.
- **Refresh/cache:** o serviço de streams não atualizava seu cache quando `useCache=false`; a busca também não armazenava o resultado de um bypass. Um refresh deve ignorar a leitura antiga e substituir o valor armazenado.
- **Diagnósticos:** a tela registrava “resultados exibidos” imediatamente após `setResults`, sem confirmação da lista. Não havia categorias CACHE/REFRESH nem ID automático por operação. `reloadLogs` descartava entradas ainda não persistidas; o Python media etapas com relógio de parede.
- **Home:** falhas do Firestore eram devolvidas como listas vazias sem erro, o que impedia distinguir falha de atualização de uma resposta vazia válida.

**Limite da investigação visual:** não há logs exportados, captura da resposta remota nem código da navegação raiz. Portanto, a causa exata do sintoma “só aparece depois de voltar” não foi reproduzida com o backend/dispositivo real. Foram corrigidos os defeitos comprovados e testado o caminho remoto → normalização → estado da tela. Isso não prova que outra causa nativa ou de navegação não exista.

## 2. Arquivos modificados

| Arquivo | Alteração |
|---|---|
| `src/services/searchService.js` | Remoto por padrão; local somente explícito; normalização de URL/metadados e formatos aninhados; rejeição de envelopes inválidos/erros; timeout inclui leitura do corpo; apresentação uniforme de cache e remoto; refresh substitui cache; instrumentação correlacionada. |
| `src/screens/Search.js` | Invalidação ao digitar; limpeza completa das referências; cópias de resultados; preservação durante carregamento; logs de foco/descarte; confirmação por visibilidade da FlatList; botão de atualização acessível ao D-pad e pull-to-refresh. |
| `src/services/audioSourceService.js` | Preserva evidência de canal; variações Topic; limpeza de artista; validação comum da própria origem; tolerância a marcadores de título; avaliação deduplicada por candidato/metadados; reuso seguro de cache de consultas; tempos e motivos por candidato/estratégia. |
| `src/services/diagnosticsService.js` | CACHE/REFRESH; IDs propagados; tempos parciais; preservação de logs pendentes no reload; avisos de falha de persistência; redação adicional de credenciais em URLs/textos. |
| `src/services/mediaService.js` | Ignora prefetch quando a URL deve ser renovada; exclui entrada antiga antes de renovar; rastreia armazenamento e uso no player; diferencia cancelamento de retry; logs de tempo monotônicos/URL sanitizada. |
| `src/services/streamService.js` | Cache-hit identificado; bypass invalida entrada antiga e uma extração bem-sucedida atualiza o cache. |
| `src/screens/Player.js` | Retry força renovação independentemente do retorno da remoção; prefetch ignorado nesse caso; confirmação de carregamento de vídeo renovado e logs sanitizados. |
| `src/services/musicService.js` | Propaga falhas de carregamento de músicas/mix para que Home não registre atualização vazia como sucesso. |
| `src/screens/Home.js` | Eventos próprios de atualização da Home, incluindo falha e confirmação de aplicação dos dois conjuntos de dados ao estado. |
| `src/screens/Profile.js` | Identifica separadamente a atualização do snapshot de diagnósticos. |
| `python/ytdlp/main.py` | Tempos medidos com `time.monotonic()`. |
| `python/ytdlp/search.py` | Limite de playlist na extração; tempo de enriquecimento; falhas de enriquecimento sem mensagem bruta potencialmente sensível. |
| `python/ytdlp/stream.py` | Medição monotônica do tempo de obtenção do arquivo de vídeo. |
| `android/app/build.gradle` | Próxima versão configurada como `1.0.53`, `versionCode 55`; fluxo de build e sourceSets preservados. |

Adicionados `tests/regression.cjs`, `tests/test_python_search.py`, `tests/package.json`, `tests/package-lock.json`, este relatório e os resultados em `validation/`. O ZIP omite caches Python gerados e o repositório temporário de comparação.

## 3. Comportamento implementado

### Studio e desempenho

A aprovação usa os metadados preservados e combina canal, artista, título, duração e variação. Foram mantidos os limiares de pontuação e bloqueios de versões alternativas não solicitadas. A correspondência de canal não aceita apenas conter o nome do artista: canais como `BTS fans - Topic` são rejeitados.

A própria faixa Topic passa pelo avaliador comum, sem rejeição automática por ter o mesmo ID original nem confiança fixa artificial de 100. Uma fonte Topic forte encerra a estratégia cedo. Consultas válidas podem ser reutilizadas; o mesmo candidato com os mesmos metadados não é pontuado novamente entre estratégias. A duração usa segundos para resultados yt-dlp; `info.length` do Lavalink é convertido explicitamente de milissegundos.

### Busca e interface

`searchTracks()` usa remoto diretamente; `forceLocal:true` ou `engine:'local'` preservam diagnóstico manual. Não há fallback local automático. Cache e resposta nova retornam o mesmo contrato, com arrays/itens novos, canal e URL preservados. Resposta antiga é descartada assim que o termo muda, inclusive durante o debounce.

O serviço registra a entrega; a tela registra estado atualizado; a FlatList registra itens visíveis. Esses três marcos não são tratados como equivalentes. A busca vazia válida também tem confirmação própria. Resultados anteriores permanecem durante a próxima requisição.

### Atualizações separadas

- **Busca:** botão ↻ e gesto consultam novamente, ignoram leitura de cache, substituem seu conteúdo e aplicam a resposta na tela.
- **URL de mídia:** bypass invalida a entrada anterior e impede a reutilização do prefetch naquela tentativa. O ID acompanha a URL até a confirmação de carregamento do player. Armazenar uma URL não é registrado como reprodução concluída.
- **Home/Firestore:** resposta é validada; falha mantém evidência de erro; confirmação acontece após os dois estados serem aplicados.
- **Diagnósticos:** atualizar o snapshot não dispara busca/download; recarregar persistência preserva registros ainda em memória.
- **Fontes identificadas:** `force` continua disponível para ignorar o cache de identificação e o cache das consultas usadas nessa identificação.

## 4. Testes e resultados

### Automatizados JavaScript/React: 12 grupos aprovados

1. Parse de todos os 35 arquivos JS/JSX e existência dos imports relativos estáticos.
2. Remoto direto; metadados; busca fria, cache, segunda busca fria e refresh substituindo cache.
3. Erros/envelopes inválidos e contrato aninhado do Lavalink.
4. Local manual, sem reutilizar cache de outro mecanismo.
5. Cinco variações de nomes Topic, saída após primeira busca forte e cache positivo.
6. Origem com `artist: 'BTS – Topic'` aceita sem qualquer busca adicional.
7. Rejeição de live, cover, remix, instrumental, canal indevido, duração distante e título incompatível.
8. Resolução de vídeo pesquisa no YouTube normal, separadamente do áudio.
9. **Tela Search montada em React:** busca fria → cache → outro termo frio → refresh, sem remontar/navegar; a `data` da FlatList recebe cada resposta.
10. Respostas concorrentes: descarte durante debounce e chegada fora de ordem; lista anterior preservada enquanto outra busca carrega.
11. Renovação de URL substitui cache e é entregue à instância de áudio simulada, ignorando prefetch antigo.
12. IDs e persistência de logs; reload conserva entradas pendentes; parâmetros sensíveis ocultados.

A rede, os módulos nativos e os componentes host do React Native são simulados. A montagem usa React e react-test-renderer reais. O callback de visibilidade da lista é controlado pelo teste: **não é comprovação visual em Android**.

### Automatizados Python: 4 testes aprovados

Metadados flat evitam extração redundante; enriquecimento só quando falta canal; consulta com acentos/`&` é codificada e limitada; consulta vazia é rejeitada. yt-dlp é simulado nesses testes; não há pesquisa real de músicas conhecidas.

### Verificações estáticas

- Sintaxe JS/JSX: 35 arquivos aprovados pelo Babel.
- `python3 -m compileall -q python`: aprovado no Python 3.12 do ambiente. O runtime configurado no APK é Python 3.10; não foi executado aqui.
- `git diff --check`: aprovado.
- Imports relativos estáticos: existentes. A instalação completa das dependências do app não foi verificável sem `package.json`/lock da raiz; as dependências isoladas dos testes foram instaladas.
- O caminho Chaquopy `../../python`, relativo a `android/app`, aponta para a pasta Python entregue. Nenhuma assinatura pública da ponte Kotlin foi alterada. Isso é inspeção do código, não prova de empacotamento no APK.

### Repetir os testes

Na raiz do projeto, com Node compatível com Babel 8 (foi usado Node 24):

```bash
npm ci --prefix tests
node tests/regression.cjs
python3 -m unittest discover -s tests -p 'test_python_*.py' -v
python3 -m compileall -q python
git diff --check
```

Os testes são isolados em `tests/`: seu package.json não substitui o package.json ausente do aplicativo. Saídas registradas em `validation/javascript-tests.txt` e `validation/python-tests.txt`.

## 5. APK e compatibilidade

- **Build não concluído.** Foi executado o fluxo existente `./gradlew assembleRelease --console=plain`, sem substituir scripts.
- O wrapper falhou ao obter `https://services.gradle.org/distributions/gradle-8.8-all.zip` com `java.net.SocketException: Network is unreachable`. Saída em `validation/build-release.txt`.
- O ZIP recebido contém `src/`, `python/` e `android/`, mas não `package.json`, lock da raiz, entrada do app nem configuração Expo/Metro. Não foram inventadas versões de dependências para tentar reconstruir um projeto diferente.
- Não foi localizado SDK Android/adb/emulador utilizável. Kotlin/Chaquopy/ExoPlayer/Expo Prebuild não tiveram compilação ou execução real nesta sessão.
- **APK:** não existe arquivo produzido; nome/caminho/tamanho do binário não se aplicam.
- **Metadados preparados no código:** versão `1.0.53`, build `55`. Antes de executar Expo Prebuild no projeto completo, sincronizar esses valores com sua configuração Expo, ausente neste pacote, para evitar sobrescrita.
- Caminho esperado após um build bem-sucedido no projeto completo: `android/app/build/outputs/apk/release/app-release.apk`. Esse arquivo não existe nesta entrega.
- A inclusão efetiva dos módulos Python só poderá ser confirmada inspecionando o APK após um build bem-sucedido. Os sourceSets originais foram preservados.

## 6. Pendências para aprovação final

1. Integrar as pastas entregues no projeto completo, disponibilizar as dependências originais e um ambiente Android com acesso ao Gradle.
2. Capturar logs e respostas do servidor real; confirmar a fonte e os contratos que ele realmente retorna. A causa do erro local continua pendente, embora ele não participe mais da busca padrão.
3. Repetir em dispositivo os testes A–G: músicas oficiais conhecidas, busca fria/cache/termos consecutivos, refresh, URL expirada e reprodução real.
4. Verificar alternância áudio/vídeo e posição preservada, vídeo 720p–2K, prefetch das próximas três faixas, fila/D-pad e rolagem do Perfil. Esses mecanismos foram preservados e inspecionados, mas não receberam aprovação em dispositivo.
5. Confirmar persistência após encerrar/reabrir o processo Android, empacotamento Python e comportamento de cancelamento sob concorrência nativa.
6. Gerar e instalar o release, inspecionar seu conteúdo e registrar nome, tamanho e versão reais do binário.

O critério completo pedido pelo usuário permanece pendente até essas validações e o build. Os testes controlados confirmam as correções de código descritas, sem certificar comportamento externo ou nativo não executado.
