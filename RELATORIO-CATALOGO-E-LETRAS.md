# LomaTunes — estúdio, clipes, catálogo compartilhado e letras automáticas

Código preparado para **1.0.59 / build 61**, sobre o ZIP 1.0.58. Este é o relatório da entrega atual; os anteriores ficam como histórico. **Não foi executada tentativa de build do APK**, conforme solicitado.

## Identificação: problemas demonstrados e correções

Não foram recebidos novos logs exportados do aparelho. A investigação encontrou e reproduziu defeitos no processamento dos dados; isso não comprova que todo erro de indisponibilidade do YouTube tenha a mesma causa.

- **Caracteres coreanos:** a normalização decompunha Hangul com NFD e depois descartava seus componentes. Agora recompõe Unicode e preserva letras/números de diferentes alfabetos.
- **Aspas e apóstrofos:** um título como `Stray Kids "God's Menu" M/V` podia ser cortado em `God`. Aspas correspondentes são tratadas separadamente; também há suporte a aspas japonesas, prefixo `[MV]` e separador `_`.
- **Títulos em dois idiomas:** alternativas entre parênteses passam pela comparação junto com o título completo. Isso permite comparar, por exemplo, `소리꾼 (Thunderous)` com `Thunderous`, mantendo os demais critérios.
- **Empresas não reconhecidas:** nomes como HYBE LABELS, SMTOWN e 1theK eram classificados como desconhecidos e rejeitados. A identificação de publicadores foi centralizada e reutilizada na ordenação da busca. Artista/título, duração e tipo da gravação continuam sendo avaliados.
- **Metadados estruturados:** respostas com artista/canal como objetos ou listas são normalizadas. Uma faixa do catálogo com `resultType=song` ou `MUSIC_VIDEO_TYPE_ATV`, artista correspondente e título/duração coerentes pode ser reconhecida como estúdio sem inventar um canal Topic. O tipo é registrado como `catalog`, distinto de `topic`.
- **Áudio sendo considerado clipe:** vídeos de áudio oficial, letras, visualizer, art track e faixas estruturadas de áudio deixaram de concorrer como videoclipe normal. Um clipe legítimo publicado por empresa pode ser aceito.
- **Perda de evidência ao limpar títulos:** o enriquecimento agora preserva `originalTitle` e o canal de publicação. Isso permite reutilizar um clipe original identificado sem nova pesquisa. Histórico, mais tocadas e playlists também preservam esses metadados e a duração.
- **Metadados incompletos:** se um candidato com artista/título fortes não tiver prova suficiente de estúdio, o resolvedor pode consultar os metadados desse vídeo pela API remota já existente. A consulta é limitada a um candidato e ao orçamento de tempo restante; não usa a extração nativa local nem interrompe prefetch. Se o servidor não oferecer informações válidas, não aprova a fonte por esse motivo.

O cache de identidades inferidas foi versionado para não perpetuar títulos cortados pelo parser antigo. Aprovações manuais e letras salvas não foram apagadas. Dados antigos já gravados com título incompleto podem precisar de nova pesquisa para recuperar a identidade correta.

O aplicativo continua priorizando Topic/estúdio confirmado. Quando não há confirmação, o áudio original permitido continua disponível com o aviso existente, sem ser chamado de estúdio. Rejeições explícitas continuam sendo respeitadas. Uma aprovação de áudio não determina qual clipe será usado.

## Busca e prefetch

- Busca remota continua sendo o padrão; a busca local continua manual.
- Publicadores do artista, VEVO, gravadoras e empresas reconhecidas recebem prioridade, junto com a evidência musical. Resultados desconhecidos não são eliminados da busca.
- Títulos de vídeo oficial não viram estúdio apenas por conterem o nome do artista.
- As estratégias mantêm um orçamento agregado; o primeiro pedido não pode consumir sozinho todo o tempo disponível. Avaliações anteriores são reaproveitadas quando os dados e decisões não mudaram.
- O prefetch continua preparando as duas fontes da atual e das próximas três músicas, salvo no modo de economia. A romanização usa uma fila nativa separada de texto, que não cancela a fila de extração de URLs.
- Continua usando streaming. Não foi introduzido download completo de música/clipe antes da reprodução.

## Letras e apresentação

As até 20 alternativas permanecem disponíveis, agora dentro de uma **lista com rolagem própria e altura limitada**, para aparecerem apenas algumas opções por vez. O foco do controle remoto mantém o item selecionado visível; a prévia continua tendo rolagem independente.

O botão passou a se chamar **CONFIGURAR LETRAS** e abre busca, escolha, aprovação e aparência. Ele não ativa um modo manual de letras. Durante a reprodução, após 3,5 segundos de inatividade, os controles dão lugar às letras, com a transição visual existente. Toque, OK ou uma tecla direcional revela os controles novamente. O timer não fecha as janelas de configuração; as letras continuam rolando conforme a sincronização disponível. No vídeo, ficam em um painel inferior, preservando a imagem acima.

O tamanho e o contraste continuam configuráveis. Foram acrescentadas as opções **original**, **romanização** e **original + romanização**. Para letra sincronizada, as duas representações usam os mesmos timestamps. Para texto simples não são inventados tempos.

Alterar aparência ou idioma de exibição não dispara outra pesquisa da letra; a escolha já carregada é reutilizada.

A conversão é local: coreano, japonês e chinês têm conversores próprios; outros alfabetos usam transliteração genérica. O idioma pode ser automático ou selecionado para japonês/coreano/chinês. Isso é útil para texto somente em ideogramas, cujo idioma pode ser ambíguo. Romanização não é tradução e pode diferir da pronúncia cantada ou da leitura de um nome próprio. O original sempre é preservado; uma falha de conversão mostra uma indicação e mantém o texto original.

As dependências e suas versões estão declaradas tanto no Gradle/Chaquopy quanto em `python/requirements.txt`. Foi conferida a resolução de pacotes universais para Python 3.10; uma versão transitiva que exigia Python 3.12 foi substituída por uma compatível. Licenças e avisos das bibliotecas foram incluídos nos assets Android.

## Capas

A imagem não usa mais `stretch` por padrão. A proporção real recebida no carregamento adapta o quadro do Player. Capas quadradas, retratos e paisagens mantêm a proporção, com limites de largura e altura. Em TV, a capa fica à esquerda, reservando espaço para os controles. Quando todas as URLs de miniatura falham, aparece o placeholder em vez de ficar preso na última imagem inválida.

## Firebase: catálogo compartilhado, inclusive sem cadastro

As escolhas musicais agora usam a coleção comum:

```text
MusicKnowledge/{musica_normalizada}
```

Ela contém a versão de estúdio aprovada, IDs rejeitados como áudio, letra aprovada, alinhamentos por par e data de atualização. Guarda links estáveis/IDs de vídeo; não guarda URLs temporárias de streaming. Essas escolhas são **compartilhadas entre os aparelhos e usuários**, como solicitado. Uma alteração ou exclusão no gerenciador afeta a escolha comum.

Visitantes obtêm uma sessão anônima automática no **mesmo Firebase existente**, sem formulário de login. A inicialização espera a restauração da sessão para preservar uma conta já autenticada. O Perfil continua mostrando visitante quando a sessão é anônima.

Tamanho/contraste/idioma, economia e feedback pessoal da fila continuam nas coleções pessoais `users/{uid}/MusicPreferences`, também sincronizadas para a identidade anônima. Não bloqueiam músicas para todas as pessoas apenas porque um usuário marcou “não recomendar”.

Sem rede ou permissão, as ações ficam persistidas e pendentes no aparelho. Transações reaplicam o lote sobre o estado atual no Firebase. Escolhas antigas da coleção pessoal são importadas quando ainda não existe uma escolha comum. Ao abrir o gerenciador, também são examinadas escolhas locais de visitante, incluindo ações feitas offline antes de entrar numa conta.

Uma exclusão limpa os campos no catálogo e mantém um registro vazio de controle. Isso impede que apenas a leitura de um cache antigo restaure uma aprovação excluída. O gerenciador esconde esses registros vazios. A sincronização ocorre nas consultas e na atualização do gerenciador; não foi implementada assinatura em tempo real de todo o catálogo.

### Configuração necessária no seu Firebase

1. Em **Authentication → Sign-in method**, habilite **Anonymous/Anônima**.
2. Mescle `firebase/music-preferences.rules.txt` às regras existentes, dentro de `match /databases/{database}/documents`. Preserve as regras das demais coleções.
3. Use no projeto completo as variáveis Firebase já configuradas no seu `.env`.

Sem essas permissões/configurações, o app informa sincronização pendente; ele não diz que houve gravação no Firebase quando ela falhou. As regras não foram publicadas nem validadas no seu banco real nesta entrega.

## Gerenciar aprovações

Abra **Perfil → Gerenciar letras e versões aprovadas**. A janela lista escolhas do catálogo compartilhado, permite pesquisar por música/artista, atualizar do Firebase e excluir aprovação de estúdio, aprovação de letra ou as escolhas do registro. Também mostra quantas rejeições de áudio há e se existem ações pendentes. O BACK fecha a janela e restaura o foco no Perfil.

## Arquivos desta etapa

| Arquivo | Alteração |
|---|---|
| `src/services/artistService.js` | Unicode, aspas, marcadores, canal e título original; versão do cache inferido. |
| `src/utils/sourceIdentity.js` | Comparação de artistas e reconhecimento compartilhado de publicadores. |
| `src/services/audioSourceService.js` | Catálogo musical, títulos bilíngues, clipes de empresas, exclusão de áudio como clipe, enriquecimento remoto e reaproveitamento de avaliações. |
| `src/services/searchService.js` | Contratos com objetos/listas, duração/miniatura e consulta remota de metadados. |
| `src/services/musicContentPolicy.js` | Prioridade de publicadores na busca sem excluir resultados desconhecidos. |
| `src/services/musicService.js` | Preserva metadados necessários em histórico, playlists e mais tocadas. |
| `python/ytdlp/search.py` | Preserva artista, álbum, descrição, canal e metadados de gravação. |
| `src/config/firebase.js` | Sessão anônima deduplicada, inicialização e espera pela sessão restaurada. |
| `src/services/userService.js` | Trata a identidade anônima como visitante no Perfil. |
| `src/services/musicPreferencesService.js` | Coleção comum, transações, migração, listagem/exclusão, fila offline e IDs longos válidos. |
| `firebase/music-preferences.rules.txt` | Catálogo comum e preferências pessoais, incluindo visitantes autenticados anonimamente. |
| `src/components/ApprovedChoicesModal.js` | Gerenciador integrado ao Perfil com pesquisa, atualização e exclusões. |
| `src/screens/Profile.js` | Entrada do gerenciador e versão exibida. |
| `src/native/FocusManager.js` | Tratamento de BACK para a janela do gerenciador. |
| `src/components/RemoteControlProvider.js` | BACK da janela e revelação dos controles com a primeira tecla direcional. |
| `src/screens/Player.js` | Letras automáticas, menu de configuração, timer e proporção da capa. |
| `src/components/TrackArtwork.js` | Contain, dimensão real e fallback de miniaturas. |
| `src/components/LyricsPickerModal.js` | Lista limitada com rolagem, opções de texto/idioma e estado Firebase. |
| `src/components/LyricsView.js` | Original/romanização, timestamps preservados e indicação de falha. |
| `src/utils/lyricsPreferences.js` | Persistência e validação das novas opções de texto. |
| `src/components/MusicPreferencesModal.js` | Indicação do catálogo musical e compartilhamento no Firebase. |
| `src/services/lyricsService.js` | Conversão deduplicada, limites de cache e diagnóstico sem registrar os versos. |
| `src/native/YtDlpBridge.js` | Método de romanização pela ponte existente. |
| `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` | Fila de texto independente da extração yt-dlp. |
| `python/ytdlp/romanization.py` | Conversores locais e limites de entrada. |
| `python/ytdlp/main.py` | Entrada JSON para romanização. |
| `python/requirements.txt`, `android/app/build.gradle` | Dependências compatíveis, fontes Python existentes e versão 1.0.59/build 61. |
| `android/app/src/main/assets/licenses/romanization/` | Avisos e licenças originais das sete dependências de romanização. |
| `tests/shared-sources.test.cjs` | Novos cenários de identificação, catálogo comum, manager, lista, capa e romanização. |
| `tests/test_python_romanization.py` | Conversões reais offline e validação de entradas. |
| `tests/playback-lyrics.test.cjs` | Verifica o timer de 3,5 s, letras automáticas, retorno por toque e menu de configuração no Player montado. |
| `tests/preferences.test.cjs` | Contrato atualizado de visitante e dados compartilhados. |
| `tests/regression.cjs`, `tests/focus.test.cjs`, `tests/package.json` | Suporte aos novos módulos, relógio controlado e inclusão das suítes. |
| `validation/` | Resultados dos testes, auditoria, resolução de dependências e patch desta etapa. |

## Validação

- **90 grupos JavaScript/React aprovados:** 12 de regressão, 21 de música/fila, 16 de preferências, 14 de reprodução/letras, 9 de foco e 18 de catálogo/fontes/UX.
- **15 testes Python aprovados:** busca, streaming e seis testes de romanização com bibliotecas reais.
- **47 arquivos JS/JSX** analisados; imports relativos resolvidos e zero ocorrências nas regras estáticas configuradas.
- Compilação sintática Python, sintaxe compatível com Python 3.10, pyflakes e `git diff --check` aprovados.
- Resolução das sete dependências de romanização em wheels universais compatíveis com Python 3.10; declarações Gradle/requirements conferidas.
- O prefetch e os testes anteriores de busca sem cache, cache, consultas consecutivas, refresh, rejeição de fonte e carregamento nativo controlado continuam aprovados.

Os testes JavaScript usam Firebase/rede/módulos nativos controlados; os conversores Python foram executados de verdade no ambiente de testes. Não houve teste no seu Firebase, Emulator de regras, servidor remoto real, YouTube/CDN ou TV. Sem os logs novos do aparelho, indisponibilidade por bloqueio HTTP/provedor não pode ser declarada corrigida por estes testes. Não foram inventadas novas credenciais, nem removidas restrições reais do provedor.

## Aplicação e conferência no aparelho

Extraia o ZIP na raiz do projeto completo e substitua os arquivos correspondentes, preservando seu package raiz, lockfile, `.env`, entrada Expo e ferramenta de build. As novas bibliotecas Python já estão declaradas no fluxo Chaquopy existente. Se sua ferramenta regenera o Android por Prebuild, mantenha também as alterações nativas e a versão da configuração Expo sincronizadas com 1.0.59/build 61.

Depois de habilitar a autenticação anônima e mesclar as regras, valide na TV: pesquisa nova de estúdio/Topic, um resultado estruturado do catálogo, clipe do artista/gravadora, alternância no meio da música, próximos três pares, 20 letras com rolagem, exclusão compartilhada em outro aparelho, funcionamento offline/reconexão, romanização e retorno dos controles. O diagnóstico diferencia candidato rejeitado, clipe não encontrado e erro posterior de extração/player.

**APK:** nenhuma compilação foi tentada e nenhum APK foi gerado. A entrega é o código atualizado em ZIP para sua ferramenta de build.

Referências de contrato: [Firebase Anonymous Auth](https://firebase.google.com/docs/auth/web/anonymous-auth), [pykakasi](https://github.com/miurahr/pykakasi), [pypinyin](https://github.com/mozillazg/python-pinyin), [hangul-romanize](https://github.com/youknowone/hangul-romanize) e metadados/licenças das versões Python fixadas.
