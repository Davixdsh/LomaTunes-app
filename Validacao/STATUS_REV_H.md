# Validação da Rev H

A ROCK 2F de 4 GB com eMMC de 32 GB e a tela de 5″ são a base do protótipo. A Radxa fornece Android 13 para a placa. A compatibilidade da ROM e dos periféricos com o APK precisa ser confirmada na amostra. [Android 13 para a ROCK 2F](https://docs.radxa.com/en/rock2/rock2f/download)

## Verificação de código

O provisionamento usa por padrão o perfil ROCK 2F e compara as arquiteturas informadas pela ROM com as bibliotecas do APK. A variante dedicada inclui ARM de 32 e 64 bits. A [Rev G](STATUS_REV_G.md) registra os testes anteriores do aplicativo.

Na raiz da branch:

```sh
python -m unittest discover -s Validacao -p 'teste_placa.py' -v
```

A suíte simula as respostas ADB e a leitura do APK. Ela cobre o novo perfil, a escolha do perfil anterior e a recusa de um APK que não serve para a arquitetura da placa.

## Validar na amostra

1. Confira Android 13, RAM, eMMC e a ABI informada no provisionamento. Registre o SKU da placa, a versão da ROM, o modelo da tela e os cabos usados.
2. Configure o quiosque pelo [guia de instalação](../Android/README.md). Reinicie, rode `verificar` no provisionador e confirme que a caixa abre no LomaTunes. Confira a navegação por toque e a conexão Wi-Fi dentro do app.
3. Confirme a imagem e o toque desde a primeira inicialização. Com o HDMI conectado, teste o alto-falante pela saída de 3,5 mm, o áudio mono e o retorno após reiniciar. Se for necessário usar DAC USB, registre-o na configuração a cotar.
4. Na mesma rede, cronometre a primeira faixa sem URL em cache e as próximas faixas com o prefetch ativo. Separe nos logs a extração da URL, o buffer e o total até sair som. Compare os tempos com uma configuração que você já considere rápida usando a mesma lista de faixas. Repita com um clipe e teste a troca vídeo–áudio.
5. Teste reprodução contínua na carcaça com a tela acesa e volume de uso normal. Registre travamentos, interrupções, aquecimento ou perda de toque. Confirme a fonte, o cabo e a rota de áudio que entrarão no pedido do lote.

A meta anterior de **US$ 60–65 por unidade em 100 peças** é referência de negociação na origem. O orçamento entregue em Manaus depende de estoque, condições comerciais, frete e demais despesas. A tabela pública da ROCK 2F lista a variante de 4 GB e 32 GB por US$ 29,90, sem disponibilidade no fornecedor consultado. [Referência de preço da placa](https://shop.allnetchina.cn/products/rock-2f)
