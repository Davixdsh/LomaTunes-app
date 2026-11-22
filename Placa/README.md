# Preparar a placa Radxa ROCK 5C

A Rev G tem como referência a ROCK 5C ARM64, eMMC, tela HDMI com toque USB, DAC USB, amplificador e alto-falante. O [perfil da placa](rock5c.json) registra o Android de referência, a arquitetura e os componentes que o utilitário de provisionamento verifica. O manifesto do quiosque fica [no código Android](../app/android/app/src/kiosk/AndroidManifest.xml).

## Instalar o Android

1. Confira o modelo e a revisão impressos na placa. Baixe a imagem **ROCK 5C Android12** na [página oficial da Radxa](https://docs.radxa.com/en/rock5/rock5c/download).
2. Escolha **Android12 Update** para instalar o Android no eMMC pelo USB, ou **Android12 GPT** para gravar o módulo com um leitor/programador. Siga o procedimento para o método escolhido no [guia oficial de gravação](https://docs.radxa.com/en/rock5/rock5c/other-os/android/install-os). A gravação apaga o conteúdo do armazenamento selecionado.
3. Com a placa desligada, instale o eMMC. Ligue a tela no HDMI e conecte o USB de toque a uma porta host. Conecte o DAC e configure a alimentação conforme a [montagem de referência](../Documentacao/MONTAGEM_REV_G.md).
4. No primeiro boot, verifique se a tela mostra a interface Android e se o toque acompanha o dedo nos cantos. Ajustes de tamanho, rotação, idioma e saída de áudio dependem da imagem e dos periféricos. Confirme tudo antes de ativar a caixa como proprietária do dispositivo.
5. Termine a configuração inicial da ROM no usuário principal, com o dispositivo dedicado e sem contas adicionadas. Configure o idioma português do Brasil e confirme se o teclado virtual consegue digitar letras, números e símbolos.
6. Ative a depuração USB para o provisionamento, ligue a porta de dados ao computador e aceite a chave ADB na tela. Use a versão atual do [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools).

## Verificar a conexão no computador

Na raiz deste repositório:

```sh
python Placa/preparar.py listar
```

Use o número de série da ROCK 5C. O estado `unauthorized` significa que a confirmação está pendente na tela da placa. `offline` normalmente pede reconexão do cabo ou reinício do ADB. Consulte o [guia do ADB](https://developer.android.com/tools/adb).

O [guia Android](../Android/README.md) cobre a instalação do APK, o provisionamento, a verificação do quiosque e as atualizações. O utilitário usa ADB autenticado, verifica arquitetura e API e conserva o aplicativo e seus dados nas atualizações.

## Operação e bancada

- Configure o Wi-Fi do local dentro do LomaTunes. O formato do perfil da placa registra requisitos de hardware e pacote. A senha da rede é digitada na caixa.
- Se o Android escolher áudio pelo HDMI, teste o DAC em separado e confirme a saída antes de fechar a carcaça. A seleção padrão depende da ROM e da ordem em que os periféricos são conectados.
- Depois dos testes de bancada, desative a depuração USB para uso normal se a ROM permitir reativá-la no seu fluxo de manutenção. Planeje acesso físico à placa e ao armazenamento para recuperação.
- Para a tela, verifique legibilidade, digitação e área de toque com a orientação escolhida antes de fabricar a carcaça.
