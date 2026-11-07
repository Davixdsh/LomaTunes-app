# LomaTunes — streaming de áudio de estúdio e clipe

Versão preparada: **1.0.56 / build 58**. Aplicado sobre a busca flexível da última entrega.

## Decisão final: streaming, conforme a instrução mais recente

O aplicativo continuará obtendo URLs diretas com yt-dlp e entregando-as ao player. Não foi incluída a implementação experimental de download de arquivos completos discutida nesta etapa: os arquivos/classes dessa tentativa foram removidos antes da entrega. Não há novo cache de arquivos de áudio/clipe nem novos workers de download.

Os bytes consumidos pela reprodução continuam chegando sob demanda e passando pelo buffer do player; isso é necessário para streaming e não significa esperar pelo arquivo inteiro. As APIs antigas de download manual permanecem por compatibilidade, mas o fluxo automático de reprodução/prefetch não as chama.

## Preparação das duas fontes

Antes, o prefetch já obtinha URLs para os dois modos, porém deixava a versão oposta da faixa atual para depois das próximas músicas. Agora:

1. A busca/identificação remota do áudio e do clipe começa em paralelo para cada faixa preparada.
2. A URL do modo atual vem primeiro, seguida da URL do outro modo da mesma faixa.
3. O processo continua em pares para as próximas três: áudio de estúdio + clipe oficial.
4. Uma URL pronta e ainda válida continua sendo reutilizada pelo player e pela alternância de modo.
5. URL expirada segue pelo mecanismo existente de renovação, sem exigir download completo.

A extração nativa das URLs permanece serial: o executor Kotlin/Python existente cancela a operação anterior quando recebe outra requisição. Executá-las cegamente em Promise.all causaria cancelamentos. A concorrência introduzida é a das buscas/identificação remotas; a extração local respeita o executor existente.

Cancelamentos impedem que uma busca de fonte que terminou tarde inicie nova extração nativa. Os pares são deduplicados durante a janela e invalidados quando a identidade da faixa muda. Falhas individuais são registradas e entram no reagendamento limitado; não são confundidas com fonte/clipe pronto.

Quando não existe um clipe oficial aprovado, o prefetch não marca o vídeo estático/original como clipe preparado. O tratamento manual de vídeo já existente foi preservado.

## Identificação de estúdio aprimorada

- Comparação de título passou a ser simétrica. A antiga contenção podia dar pontuação próxima de perfeita a um candidato como “Song unrelated extra words” ao buscar apenas “Song”. Esse candidato agora é rejeitado.
- Prefixos do artista e títulos no padrão “Artista — Música” são tratados antes da comparação, preservando pequenas diferenças de formatação.
- Um Topic aprovado recebe preferência sobre outro candidato oficial aprovado na mesma resposta. Os critérios de artista, título, versão e duração continuam obrigatórios.
- Créditos explícitos `feat.`, `ft.` e `featuring` ajudam a reconhecer o canal do artista principal/creditado sem aceitar um canal somente por conter o nome de um artista.
- Metadados estruturados de faixa/artista podem confirmar o artista em canais de gravadora, em vez de exigir que seu nome apareça no título.
- Títulos reais como “Live and Let Die” não são rejeitados apenas pela palavra Live; um qualificador extra “(Live)” continua sendo rejeitado para áudio de estúdio.
- Qualificadores de versão entre parênteses/colchetes são retirados da consulta de identificação quando necessário.
- Um Topic de título exato pode ter diferença de até 60 segundos em relação ao vídeo original, para tolerar introduções de clipe. Outros candidatos de áudio mantêm o limite de 30 segundos. A identidade forte continua exigida; o limite não foi relaxado para qualquer resultado.
- O cache de fonte confere novamente artista/título esperados. Uma identificação corrigida não recebe automaticamente a fonte antiga do mesmo vídeo. Requisições simultâneas de identidades diferentes também têm chaves separadas.

Não há promessa de acerto absoluto. Metadados incorretos, artistas homônimos, gravações sem canal oficial/Topic e ausência de versões disponíveis continuam sendo limitações reais.

## Arquivos alterados nesta etapa

| Arquivo | Alteração |
|---|---|
| `src/services/audioSourceService.js` | Comparação de títulos, créditos, prioridade Topic, confirmação por metadados, tolerância contextual de duração e validação da identidade do cache/in-flight. |
| `src/services/prefetchService.js` | Identificação pareada concorrente, prioridade da faixa atual e pares das próximas três, reutilização e recuperação dos pares. Somente URLs/metadados. |
| `tests/music-queue.test.cjs` | Novas regressões e expectativas atualizadas para a ordem pareada. |
| `android/app/build.gradle` | Metadados de versão da próxima compilação. |

Não foi alterado o fluxo do player para baixar arquivos. As funcionalidades de busca flexível, foco, fila, reprodução e seek da alternância foram preservadas.

## Validação

- **21 grupos de música/fila/streaming aprovados**: incluem início concorrente das duas identificações, extração nativa serial, preparação das oito URLs (duas da atual e duas para cada uma das próximas três), reutilização, cancelamento, prioridade Topic, rejeição de contenção frouxa, títulos com Live, tolerância a introduções e cache após mudança de identidade.
- **12 grupos de regressão anteriores aprovados**.
- **9 grupos de foco aprovados**.
- **4 testes Python aprovados** e compilação sintática Python aprovada.
- Auditoria ESLint dos **38 arquivos JS/JSX**: zero ocorrências nas regras configuradas.
- `git diff --check`: aprovado.

Total: **42 grupos JavaScript/React e 4 testes Python**. Saídas em `validation/`.

Os testes usam respostas/módulos nativos controlados. Não houve teste com o YouTube/servidor real, buffer real, dispositivo Android ou compilação do APK. URLs prontas reduzem a espera, mas não garantem troca instantânea: o player ainda pode precisar abrir a conexão e formar buffer. A regra existente de posição/seek foi mantida; clipes com introdução podem ter um deslocamento real em relação ao áudio.

## Sugestões para incrementar o aplicativo

1. **Escolher e lembrar a versão correta:** o usuário confirma uma gravação; o app guarda a preferência por música e permite desfazê-la quando necessário.
2. **Indicadores de prontidão:** “Áudio pronto”, “Clipe pronto” e “Preparando” na faixa atual/fila, para explicar o tempo de troca.
3. **Ajuste de sincronização áudio/clipe:** salvar por música o deslocamento da introdução do clipe, para a alternância cair no mesmo trecho musical.
4. **Gostei / não recomendar:** personalizar a fila e evitar versões/artistas indesejados sem bloquear a busca manual.
5. **Modo economia de dados:** preparar áudio das próximas e preparar clipes apenas quando escolhido, mantendo o modo completo como opção padrão quando desejado.
6. **Temporizador de desligamento:** parar ao final da faixa ou depois de um tempo escolhido.
7. **Painel de desempenho:** separar tempo de busca, identificação, extração e buffer para detectar gargalos reais no dispositivo.

As sugestões acima não foram implementadas nesta etapa.

## Aplicação

Extrair o ZIP na raiz do projeto completo e substituir os arquivos correspondentes, mantendo o package.json original. Se usar Expo Prebuild, sincronizar a configuração Expo com versão 1.0.56/build 58 antes de executá-lo. Não foi produzido APK nesta entrega.
