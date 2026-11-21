# Status da Rev G

- A branch `LomaTunesBox` deriva da `main` com o código da Rev G já integrado.
- Os três arquivos Kotlin novos compilaram contra as APIs Android 14 e React Native 0.74.5 em compilação isolada.
- O teste JVM da validação de redes passou, com WPA2, WPA3, rede aberta, SSID Unicode, escapes e entradas inválidas.
- A tela de Wi-Fi passou no teste montado, incluindo envio único, limpeza da senha após o sucesso da solicitação e modo de rede oculta.
- Passaram a auditoria e os 78 grupos de regressão JavaScript do LomaTunes com o patch aplicado.

## Rodar os testes JavaScript e Python

Com as dependências de romanização de `python/requirements.txt` disponíveis, execute na raiz do repositório:

```sh
npm --prefix tests ci
npm --prefix tests test
npm --prefix tests run test:python
node LomaTunesBox/Android/tests/kiosk-wifi.test.cjs .
```

## A verificar na placa

Gerar o APK com a chave de assinatura da caixa, ativar o proprietário do dispositivo e reiniciar para confirmar o quiosque na ROM. Testar toque com o teclado aberto, tentativas de usar Home e Recentes, abertura de links externos, redes sem senha e com WPA2/WPA3, persistência da rede e reprodução com HDMI e DAC conectados. O projeto 3D depende das dimensões das peças escolhidas.
