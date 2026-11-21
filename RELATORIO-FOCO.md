# LomaTunes — foco ajustado à superfície de cada controle

Alteração de 05/11/2026, aplicada sobre o pacote com as correções anteriores de busca e reprodução.

## Causa encontrada

O componente `Focusable` usava `borderRadius: 999` em todos os controles, quatro deslocamentos de -7 pixels, sombra/elevation e uma animação de escala. O contorno era calculado a partir do wrapper, cuja área pode incluir margens do botão. Assim, retângulos viravam elipses, e o destaque podia sobrar ou ficar deslocado em relação ao botão.

## Correção

O foco agora usa o `onLayout` da superfície real de cada controle: posição, largura e altura do botão, sem incluir suas margens. O contorno copia o raio e as configurações individuais de seus cantos, incluindo cantos lógicos para RTL. Retângulos, botões arredondados, pílulas e círculos conservam o próprio formato.

O traço padrão é de 2 pixels, desenhado dentro da área medida. Foram removidos os deslocamentos negativos, a sombra, elevation e a escala. A animação de opacidade permanece. Estilos específicos de foco podem escolher a cor/espessura do traço, mas não modificar a geometria.

Os estilos e dimensões dos botões foram preservados. O contorno é atualizado tanto por alterações de layout (inclusive orientação e modo compacto) quanto por mudanças somente nos cantos. Não foi adicionada uma View nativa intermediária que altere o layout flex. Referências e callbacks de layout já existentes são preservados.

## Cobertura do código disponível

A auditoria estática identificou **43 locais que usam Focusable** e **41 locais de clique/entrada** no código `src/`. As listas e os controles gerados por `map` usam o mesmo componente para cada item.

Foram cobertos: abas, busca/limpar/atualizar/tentar novamente, itens de resultados, cards da Home, Biblioteca e histórico, login/cadastro/campos, Perfil/diagnósticos, modal de playlists, controles normais e compactos do player, barra de progresso, fila, ações de letras e painéis roláveis. O link de tentar carregar letras novamente também passou a participar do foco por controle remoto.

Componentes customizados (`MusicCard`, `PlaylistItem` e `LyricsView`) reportam o layout e o estilo de sua própria superfície interna, em vez de usar uma aproximação do wrapper externo.

A auditoria exige um único filho válido em cada Focusable e verifica se todos os tipos de superfície utilizados são contemplados. Elementos clicáveis e campos não podem ficar fora do sistema, salvo as superfícies dos cards, que reportam a geometria ao Focusable que os contém.

## Arquivos desta etapa

| Arquivo | Alteração |
|---|---|
| `src/components/Focusable.js` | Medição do filho real, contexto compartilhado para superfícies customizadas, contorno exato e animação somente de opacidade. Preserva também o estilo do wrapper quando desativado. |
| `src/components/focusGeometry.js` | Novo helper comum para extrair cantos do estilo final e gerar o retângulo medido. |
| `src/components/MusicCard.js` | Reporta a superfície interna com o mesmo estilo responsivo usado para desenhar o card. |
| `src/components/PlaylistItem.js` | Reporta a superfície interna, sem somar margem inferior ao contorno. |
| `src/components/LyricsView.js` | Reporta a superfície em todos os estados; preserva a medição da viewport; inclui o botão de tentar novamente no foco D-pad. |
| `src/screens/Player.js` | Remove raios artificiais dos estilos específicos de foco; a forma vem da superfície correspondente. |
| `tests/focus.test.cjs` | Testes do componente real em React, com eventos de layout nativo controlados, e auditoria de cobertura. |
| `tests/package.json` | O script de testes passa a executar a regressão anterior e os testes de foco. |

Os resultados ficam em `validation/focus-tests.txt`. O patch desta etapa fica em `validation/focus-changes.patch`. Os arquivos anteriores de busca/reprodução foram mantidos.

## Testes

**9 grupos de foco aprovados:**

1. Retângulo, retângulo arredondado, pílula e círculo: posição e dimensões coincidem com os eventos do botão, sem margens extras.
2. Mudança de tamanho normal/compacto e alteração somente do raio em um controle já focado.
3. Cantos individuais/RTL e bloqueio de distorções por estilos de foco antigos.
4. Preservação de `onLayout`, ação, referência do input, callbacks direcionais e configuração de rolagem.
5. Superfícies internas de MusicCard e PlaylistItem, excluindo suas margens.
6. Todos os cinco controles do PlayerControls, nos layouts normal e compacto.
7. Superfície das letras e botão de retry com contornos independentes.
8. Controles desativados mantêm o layout, sem registrar ou desenhar foco.
9. Auditoria dos 43 locais de foco e 41 locais de clique/entrada em todas as telas e componentes disponíveis.

A regressão anterior também foi executada: **12 grupos JavaScript/React aprovados**, incluindo parse de **36 arquivos JS/JSX** e resolução dos imports relativos. Os **4 testes Python** passaram. `git diff --check` passou.

Para repetir, com as dependências isoladas de teste instaladas:

```bash
npm ci --prefix tests
node tests/regression.cjs
node tests/focus.test.cjs
python3 -m unittest discover -s tests -p 'test_python_*.py' -v
```

## Aplicação e limites da validação

Extrair o ZIP atualizado na raiz do projeto completo, mesclando pastas e substituindo os arquivos. O `package.json` original da raiz deve ser mantido; o package.json em `tests/` serve apenas aos testes.

Os testes montam componentes React reais e fornecem eventos de layout controlados. Eles não executam Yoga/Android nem comprovam a aparência final em uma TV. A revisão visual no Android TV e os testes com controle remoto continuam pendentes. Não foi gerado um APK nesta etapa. As limitações de build da etapa anterior continuam registradas em `RELATORIO-CORRECOES.md`.
