# LomaTunes — reprodução, clipe e escolha de letras

Entrega de 06/11/2026. Código preparado para **1.0.58 / build 60**, aplicado sobre o ZIP 1.0.57/build 59. Este relatório descreve o comportamento atual; relatórios anteriores permanecem como histórico.

## Problemas comprovados no código

1. **A falta de confirmação de estúdio impedia toda reprodução.** `mediaService`, `streamService` e `prefetchService` recusavam a fonte quando `fallback=true`, mesmo havendo um vídeo original utilizável. A ausência de Topic virava uma interrupção do áudio. Agora, a seleção automática continua preferindo estúdio; se não confirmar uma gravação, uma fonte original válida pode tocar com a indicação **“Áudio original · estúdio ainda não confirmado”**. Um ID explicitamente rejeitado pelo usuário continua impedido de servir de fallback de áudio. A aprovação manual de uma fonte ouvida continua disponível.
2. **O seletor de vídeo só admitia formatos com pelo menos 720p.** A falta desse formato impedia extrair o stream. Agora são priorizados MP4/H.264 e HLS com áudio e imagem na mesma fonte, respeitando o teto solicitado. Se HD não estiver disponível, há alternativa em resolução menor, registrada nos logs. Não são entregues URLs de vídeo sem áudio como se fossem clipes completos. O áudio também pode usar uma fonte multiplexada com áudio quando não há formato somente de áudio.
3. **O tipo da fonte podia se perder.** Os fluxos de prefetch/player preservavam a extensão do contêiner, mas não todo o protocolo de transporte. Um HLS transportando MP4/AAC pode precisar de `m3u8` como tipo da fonte. Foi criada uma regra compartilhada de construção da fonte; protocolo e `playback_ext` passam por Python → ponte existente → cache/prefetch → player. Isso foi reproduzido com dados controlados. Não prova, sem o log do aparelho, que esse foi o motivo específico de seu `PLAYER_LOAD`.
4. **O áudio era encerrado antes de confirmar que o vídeo carregava.** A troca agora mantém o áudio até receber `onLoad` ou um status nativo `isLoaded`. Erro e timeout rejeitam a operação. Somente após a confirmação o player encerra o áudio e aplica o seek/estado de reprodução. A posição também considera o avanço do áudio enquanto o clipe era preparado. Se o clipe falhar, o áudio já carregado é preservado. Uma URL recebida é registrada como etapa intermediária, sem ser confundida com reprodução concluída.
5. **A seleção de letras era somente automática.** Não havia lista de versões, prévia nem aprovação persistente. O serviço também descartava o ID do registro, necessário para guardar a escolha. Agora ele preserva o ID, disponibiliza alternativas e aplica a preferência antes do cache automático. Uma aprovação que ocorra durante uma consulta impede o retorno antigo de substituir a escolha. Uma troca de conta também descarta a resposta antiga; linhas malformadas em uma preferência salva são ignoradas sem derrubar o carregamento.

Não foram fornecidos logs exportados novos da TV. A expressão `PLAYER_LOAD` identifica uma etapa e pode representar causas diferentes, incluindo HTTP 403, fonte indisponível ou decoder. Foram corrigidos os defeitos demonstráveis acima, sem apresentar uma causa específica do aparelho como comprovada. Erros HTTP/provedor ainda dependem da rede e da disponibilidade real do YouTube.

## Reprodução e busca

- Continua usando **streaming**, sem baixar o arquivo inteiro antes de tocar.
- Busca remota padrão, apresentação sem cache e busca manual local foram preservadas.
- A busca por estúdio não foi tornada automaticamente confiável: aprovação, pontuação e rejeições continuam distinguindo uma gravação confirmada de um áudio original não confirmado.
- O orçamento agregado das estratégias de identificação foi limitado a 8 segundos para áudio e 12 para clipe. Isso limita essa etapa; não é promessa de tempo total de reprodução, pois extração, rede, fila nativa e buffer também levam tempo.
- O prefetch continua preparando a atual e as próximas três nos dois modos, salvo quando economia de dados estiver ativada. Áudio original permitido pode ser preparado sem confirmação de estúdio. Topic/áudio estático não é marcado como clipe oficial pronto.
- Se nenhum clipe for encontrado e o único retorno for Topic ou um vídeo explicitamente de áudio/letra/visualizer, a interface informa a ausência e preserva o áudio existente.
- A ponte Kotlin existente converte os campos JSON genericamente; não precisou de outra implementação para transportar os novos metadados.

## Letras: como usar

1. Abra **LETRAS** no Player.
2. Escolha **BUSCAR / ESCOLHER LETRA · A±**.
3. Confira as versões por artista, título, álbum, duração e indicação de sincronização.
4. Selecione uma versão para ver sua prévia completa, com rolagem por toque ou controle remoto. O foco pode sair da prévia ao alcançar suas bordas.
5. Use **Aprovar esta letra para esta música**. A escolha passa a ter prioridade nas próximas reproduções, inclusive sobre cache automático e atualização forçada.
6. Se estiver errada, pesquise outro título/artista, confira a prévia e aprove a correta. Também é possível remover a aprovação e voltar à seleção automática.

A pesquisa consulta os metadados do LRCLIB — título, artista ou álbum — e não o conteúdo dos versos. O provedor pode não oferecer todas as versões. A aprovação identifica uma letra; ela não inventa timestamps para texto simples nem corrige automaticamente diferenças de sincronização entre gravações.

**Tamanho e contraste:** botões A−/A+ ajustam de 75% a 180%. Alto contraste usa fundo preto, texto branco e linha ativa amarela nas letras sincronizadas. Texto simples também recebe o tamanho e o contraste. As medidas usadas para centralizar a linha ativa são recalculadas quando a aparência muda.

## Persistência e Firebase

Reutilizei `musicPreferencesService` e o Firebase já configurado. O documento de cada música em `users/{uid}/MusicPreferences` ganha `approvedLyrics`, com o ID LRCLIB e uma cópia normalizada e limitada da letra para reutilização offline. `player_settings` ganha `lyricsDisplay`, com tamanho e contraste.

As preferências continuam separadas por conta; no modo visitante ficam no aparelho. Salvamento local, fila de ações pendentes e transações Firebase foram mantidos. Falhas de sincronização aparecem como pendentes, sem apagar a escolha local. Letras não são registradas integralmente nos logs.

**Regras:** `firebase/music-preferences.rules.txt` foi atualizado para incluir os novos campos. Se você publicou o trecho da entrega anterior com `hasOnly`, mescle esta atualização às regras atuais; caso contrário, as escritas com os novos campos serão recusadas e ficarão pendentes. As regras não foram publicadas nem testadas com seu Firebase real nesta entrega.

## Arquivos modificados

| Arquivo | Alteração |
|---|---|
| `python/ytdlp/stream.py` | Seleção de fontes únicas MP4/HLS, alternativa de resolução, tipo de reprodução e validação de áudio/imagem. Mantidos os helpers antigos de download explícito. |
| `src/utils/streamMetadata.js` | Construção compartilhada da fonte do player, distinguindo transporte de contêiner e recusando página de vídeo como URL direta de mídia. |
| `src/utils/videoLoadGate.js` | Confirmação de carregamento nativo, erro, cancelamento e timeout. |
| `src/utils/errors.js` | Preserva códigos `STUDIO_*` no diagnóstico, em vez de mascará-los como erro genérico de player. |
| `src/services/audioSourceService.js` | Fallback de áudio permitido sem falsa confirmação de estúdio; rejeições respeitadas e orçamento das estratégias. |
| `src/services/mediaService.js` | Usa fallback permitido, preserva metadados e entrega o tipo correto ao player de áudio. |
| `src/services/streamService.js` | Mesma política de fallback no ponto de entrada existente. |
| `src/services/prefetchService.js` | Preserva protocolo/tipo da fonte e prepara áudio original permitido. |
| `src/screens/Player.js` | Transição de vídeo confirmada por evento nativo, preservação de áudio, controles de letras e aplicação de preferências. |
| `src/components/PlaybackReadiness.js` | Aviso de áudio original não confirmado. |
| `src/components/MusicPreferencesModal.js` | Permite aprovar manualmente uma fonte original efetivamente ouvida. |
| `src/services/lyricsService.js` | Busca de versões, IDs, prioridade da aprovação, proteção contra retorno antigo/troca de conta, normalização e respeito a `Retry-After` em 429/503 com pequeno atraso aleatório adicional. |
| `src/components/LyricsPickerModal.js` | Busca, lista, prévia, aprovação/desfazer, tamanho e contraste, com foco/rolagem. |
| `src/components/LyricsView.js` | Fonte escalável, alto contraste e recálculo da rolagem. |
| `src/utils/lyricsPreferences.js` | Validação e limites das letras/aparência persistidas. |
| `src/services/musicPreferencesService.js` | Novos campos/ações/eventos para letra aprovada e aparência. |
| `src/services/diagnosticsService.js` | Categoria `LYRICS`. |
| `firebase/music-preferences.rules.txt` | Novos campos permitidos no trecho de regras. |
| `android/app/build.gradle` | Versão 1.0.58/build 60. |
| `tests/playback-lyrics.test.cjs` | 14 grupos novos, incluindo Player e letras montados no React. |
| `tests/test_python_stream.py` | 5 testes novos do contrato de streams. |
| `tests/regression.cjs`, `tests/preferences.test.cjs` | Ambiente controlado e reutilização dos fixtures de Firebase. |
| `tests/music-queue.test.cjs`, `tests/focus.test.cjs` | Política atualizada de fallback e cobertura da prévia rolável. |
| `tests/package.json` | Nova suíte incluída no comando existente. |
| `validation/` | Saídas de testes, build tentado e patch da etapa. |

## Testes e limites da validação

- **72 grupos JavaScript/React aprovados:** 12 de regressão, 21 de música/fila/streaming, 9 de foco, 16 de preferências e 14 de reprodução/letras.
- **9 testes Python aprovados:** 4 de busca e 5 de streaming.
- **45 arquivos JS/JSX** analisados; imports relativos resolvidos e zero ocorrências nas regras estáticas configuradas.
- Compilação sintática Python, pyflakes e `git diff --check` aprovados.
- A tela real do Player foi montada em teste React com módulos nativos controlados: erro de decoder preserva o áudio; sucesso nativo permite completar a troca. Isso não testa um decoder Android real.
- Também foram testados: áudio original sem Topic; rejeição explícita; HLS com contêiner MP4 por extração local, resposta remota e prefetch; múltiplas letras; escolha durante consulta antiga; persistência/reinício offline; troca de conta; registros de letras malformados; busca manual com respostas fora de ordem; prévia com D-pad; tamanho/contraste na letra sincronizada e simples; aprovação/desfazer. Erros de vídeo posteriores ao carregamento continuam chegando ao diagnóstico existente.

**Sem teste real em TV/emulador, servidor remoto, YouTube/CDN, Firebase ou regras Emulator.** As respostas de rede e os módulos nativos são controlados nos testes automatizados. Os testes de formato Python verificam o contrato e os seletores enviados ao yt-dlp; não demonstram a disponibilidade dos formatos de um vídeo real. Para confirmar o erro específico do seu aparelho, ainda é necessário reproduzir o fluxo na TV e conferir o diagnóstico completo.

## APK e aplicação

Foi tentado o wrapper existente: `bash ./gradlew :app:assembleRelease --no-daemon`. Falhou antes de compilar ao baixar Gradle 8.8, com `java.net.SocketException: Network is unreachable`. O pacote também continua sem o package raiz, entrada e configuração Expo completos. Não substituí o package do seu repositório.

**APK não gerado.** Caminho, nome e tamanho de APK não se aplicam. A versão preparada é 1.0.58/build 60. Os arquivos Python alterados estão no ZIP e o caminho Chaquopy existente foi mantido; não foi possível confirmar o conteúdo de um APK novo. ADB não está disponível neste ambiente; nenhum dispositivo foi usado nesta entrega.

Extraia o ZIP na raiz do projeto completo e substitua os arquivos correspondentes, mantendo seu package raiz, lockfile, `.env` e entrada Expo. Se usar Prebuild, atualize também a versão na configuração Expo antes, para não regenerar os metadados antigos. O `tests/package.json` pertence somente ao ambiente de testes. Atualize o trecho das regras Firebase se necessário.

Na TV, valide uma música sem Topic confirmado, uma versão aprovada, uma versão rejeitada, um clipe com áudio em andamento, alternância pausada/em reprodução, retorno após erro, os próximos três pares, letras aprovadas após reiniciar e navegação por controle remoto. Se houver `PLAYER_LOAD` novamente, exporte os logs de Diagnóstico e Logs: código, mensagem original, HTTP, formato, protocolo e tentativa permitem distinguir decoder, URL e bloqueio do provedor.

## Mais ideias

- Gerenciar todas as letras e versões aprovadas em uma tela única, com busca e desfazer.
- Ajuste manual de atraso das letras por gravação, separado do alinhamento áudio/clipe.
- Recuperar fila e posição ao reabrir o aplicativo.
- Modo de leitura de letras com tela inteira, margens e alinhamento configuráveis.
- Indicador de queda de rede com retomada controlada, preservando posição e sem tentativas infinitas.

Essas ideias adicionais não foram implementadas. Não foi adicionado temporizador para desligar a música.

Referências de contrato consultadas: [LRCLIB — API](https://lrclib.net/docs.txt) e [yt-dlp — seleção de formatos](https://github.com/yt-dlp/yt-dlp#format-selection).
