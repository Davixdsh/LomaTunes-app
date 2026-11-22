# Preparar a Radxa ROCK 2F

A LomaTunesBox Rev H usa a configuração de **4 GB de RAM com 32 GB de eMMC integrado**. A ROCK 2F tem Wi-Fi, saída HDMI, portas USB host e saída analógica de 3,5 mm. Confira o SKU, o armazenamento e o tipo de antena antes de comprar. [Especificações da Radxa](https://docs.radxa.com/en/rock2/rock2f/getting-started/introduction)

## Instalar o Android

1. Baixe o **Android 13 para ROCK 2F** na [página de downloads da Radxa](https://docs.radxa.com/en/rock2/rock2f/download). A Radxa informa que a ROCK 2A e a ROCK 2F compartilham a imagem.
2. Para gravar o eMMC, siga a seção de eMMC do [guia Android da Radxa](https://docs.radxa.com/en/rock2/rock2a/other-os/android/install-os), usando os arquivos indicados para o método escolhido. Use a [orientação de Maskrom da ROCK 2F](https://docs.radxa.com/en/rock2/rock2f/getting-started/install-os/maskrom/linux) para localizar o botão e a porta na placa. A gravação substitui o conteúdo do armazenamento selecionado.
3. Com a placa desligada, ligue a tela pelo HDMI e conecte o toque a uma porta USB host. Monte a alimentação e a saída de áudio conforme a [montagem Rev H](../Documentacao/MONTAGEM_REV_H.md).
4. No primeiro boot, verifique imagem e toque nos quatro cantos. Confirme a saída de áudio com o HDMI conectado. Conclua a configuração inicial no usuário principal e configure o idioma português do Brasil. Para provisionar como Device Owner via ADB, deixe o Android sem contas adicionadas.
5. Ative a depuração e autorize a conexão do seu computador. Se a ROM expuser ADB por rede, use o procedimento indicado para essa imagem e uma rede de bancada. Instale o [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools) no computador.

## Verificar e provisionar

Na raiz do repositório, liste as conexões:

```sh
python Placa/preparar.py listar
```

Use o número de série que corresponde à ROCK 2F. O estado `unauthorized` indica que falta aceitar a autorização na placa. Consulte o [guia do ADB](https://developer.android.com/tools/adb).

O [perfil padrão da ROCK 2F](rock2f.json) exige Android 13 ou posterior e aceita as ABIs `arm64-v8a` e `armeabi-v7a`. O script lê as ABIs que a própria ROM informa e verifica se o APK corresponde antes de instalá-lo. O perfil também registra a capacidade de eMMC escolhida para compra. Confira manualmente a capacidade na amostra.

O [guia de instalação do APK](../Android/README.md) explica o provisionamento e as atualizações. Para unidades da Rev G, use `--perfil rock5c` antes da ação e consulte a [montagem da Rev G](../Documentacao/MONTAGEM_REV_G.md).
