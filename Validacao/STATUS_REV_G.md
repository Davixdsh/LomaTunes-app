# Validação da Rev G

A revisão parte da integração da `main` no commit `a1c49a347b58206216f7ce611fc19a08479a4e59`. A cópia dedicada em [`app/`](../app) reúne o código Android, JavaScript e Python do LomaTunesBox.

## O que foi conferido

| Área | Verificação de código |
| --- | --- |
| Busca e seleção | Catálogo do YouTube Music com filtro de músicas, seleção da gravação exata, cache, resultados atrasados e escolha do provedor |
| Streaming | URL direta sem download prévio, formatos HLS, renovação de URL, troca de áudio para vídeo e retorno ao áudio em falha |
| Videoclipes | Pesquisa no YouTube normal, preferência por clipe oficial e exclusão de canais Topic na seleção de clipes |
| Fila e prefetch | Janela das próximas três faixas, reaproveitamento da preparação, cancelamento e mudança da fila |
| Letras | LRCLIB, sincronização, versões alternativas, aparência, preferências e romanização |
| Biblioteca | Abertura da playlist, reprodução da faixa escolhida, escrita atômica da faixa com a playlist e prevenção de duplicatas |
| Conta e dados | Perfil, sessão anônima, sincronização de preferências e tratamento de falhas com serviços simulados |
| Toque e foco | Campos e botões, navegação por D-pad e envio único no formulário de Wi-Fi |
| Dispositivo | Perfil ROCK 5C, seleção do alvo ADB, provisionamento, atualização e leitura do estado do quiosque com respostas simuladas |

A revisão removeu os serviços de download sem entrada na interface, a segunda implementação de streaming, os binários FFmpeg ligados ao caminho desativado e os controles antigos de cache e prefetch que ficaram sem chamados. A limpeza dos arquivos legados do aplicativo tem um teste específico.

## Rodar os testes de código

Execute na raiz desta branch. A suíte JavaScript requer uma versão compatível com Babel 8, como Node 22.18 ou Node 24.11 ou posterior. No Windows, execute `py -3` no lugar de `python` conforme a instalação. O comando Python pode ser executado em um ambiente virtual.

```sh
npm --prefix app/tests ci
npm --prefix app/tests test
node Android/tests/kiosk-wifi.test.cjs app
python -m pip install -r app/python/requirements.txt
python -m unittest discover -s app/tests -p 'test_python_*.py' -v
python -m unittest discover -s Validacao -p 'teste_placa.py' -v
```

Para a validação isolada dos dados Wi-Fi, combine [`KioskNetworkTest.kt`](../Android/tests/KioskNetworkTest.kt) com [`LomaKioskNetwork.kt`](../app/android/app/src/main/java/com/lomatunes/app/LomaKioskNetwork.kt) em uma JVM com o compilador Kotlin.

Os testes do app usam dados e provedores simulados. Esta revisão verifica o código e os contratos do projeto. A confirmação de compatibilidade da ROM, dos serviços de produção e do hardware depende do teste abaixo.

## Roteiro na placa

Depois da [preparação do Android](../Placa/README.md) e do [provisionamento](../Android/README.md):

1. Reinicie a ROCK 5C e confirme que ela abre no LomaTunes. Pressione Home, Recentes e Voltar na tela inicial do app. Teste o painel de notificações e o bloqueio ao abrir outro app.
2. Em **Perfil → Internet / Wi-Fi**, teste rede aberta, WPA2 e WPA3 se o adaptador oferecer suporte. Teste uma senha errada, uma rede oculta e a reconexão depois de reiniciar.
3. Digite um SSID com números e símbolos pelo teclado virtual e por teclado USB. Teste o toque nas bordas da tela.
4. Pesquise um título com várias gravações. Selecione uma, toque, pause, avance e volte. Confira as três faixas seguintes e alterne para um clipe e de volta para o áudio.
5. Abra letras, troque a versão, altere a aparência e confirme o sincronismo. Crie uma playlist, adicione uma faixa, abra a lista na Biblioteca e toque a faixa salva.
6. Confira histórico, escolhas compartilhadas e diagnóstico. Teste início como visitante e login opcional com uma conta de teste.
7. Verifique a saída sonora com tela HDMI e DAC USB ligados. Registre modelo, revisão, ROM e periféricos usados na bancada.
