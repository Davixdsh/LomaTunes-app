# LomaTunes — sugestões de pesquisa com YTMusicAPI

## Implementação

A tela de pesquisa agora consulta as sugestões públicas do YouTube Music enquanto o usuário digita. A integração utiliza a dependência `ytmusicapi==1.11.5` que já estava declarada no projeto e instalada pelo Chaquopy; nenhuma dependência duplicada foi adicionada.

Fluxo:
1. O campo de pesquisa aguarda uma pausa curta na digitação.
2. Consultas com pelo menos dois caracteres são encaminhadas ao módulo Python.
3. O Python chama `YTMusic.get_search_suggestions()` sem autenticação.
4. O módulo retorna até seis sugestões, removendo entradas vazias e duplicadas.
5. A tela apresenta as sugestões abaixo do campo. Ao selecionar uma, o LomaTunes executa a busca normal com o texto escolhido.
6. Se a API estiver indisponível, as sugestões desaparecem silenciosamente e a busca normal continua funcionando.

## Arquivos alterados

- `python/ytdlp/search.py`: consulta e normalização das sugestões.
- `python/ytdlp/main.py`: nova ação `search_suggestions`.
- `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt`: método nativo e execução na fila do catálogo.
- `src/native/YtDlpBridge.js`: ponte JavaScript.
- `src/services/searchService.js`: API de sugestões para a interface.
- `src/screens/Search.js`: debounce, lista de sugestões e seleção.
- `tests/test_python_search.py`: testes de normalização, deduplicação, limite e consulta curta.

## Compatibilidade e limites

A busca de resultados e a reprodução existentes não foram substituídas. A seleção de uma sugestão apenas preenche o campo e chama o fluxo de busca já existente. A falha da API de sugestões não bloqueia a pesquisa principal.

A biblioteca é não oficial e depende da compatibilidade com os serviços do YouTube Music. As sugestões são uma melhoria complementar, não uma garantia de disponibilidade contínua.

## Validação

A implementação foi revisada por inspeção do código e foram adicionados testes unitários Python. Não foi executado build Android nem teste em dispositivo nesta alteração.
