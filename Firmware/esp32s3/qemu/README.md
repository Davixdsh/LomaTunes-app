# LomaTunesBox em um ESP32-S3 virtual

O QEMU da Espressif inicia uma imagem de flash com bootloader, tabela de partições e o executável Xtensa do Box. Usa o `app_main`, LVGL, HTTP, pareamento NVS e player WAV do firmware físico. O alvo virtual compila esses arquivos e escolhe adaptadores próprios para os periféricos.

| Periférico | Como o QEMU testa | Verificação física |
| --- | --- | --- |
| LCD 800 × 480 | Interface LVGL em RGB565, convertida para o framebuffer virtual | Clock, DE, FPC, iluminação e cores no painel comprado |
| Toque | Toques por coordenada injetados pela UART virtual | GT911, TCA9534, orientação e toda a área de toque |
| microSD | Volume FAT gravado na flash virtual | Soquete, SDMMC, pull-ups e desempenho real |
| Wi-Fi | Ethernet virtual, encaminhamento TCP para a API e lista Wi-Fi de teste | Antena, conexão e alcance Wi-Fi |
| Áudio | Conta frames e examina o PCM na entrada da saída virtual | I²S, amplificador, alto-falante e som audível |
| Bateria e USB | Bancada física | Potência, temperatura, consumo e conexão USB |

## Abrir no Windows

Baixe o artefato `LomaTunesBox-QEMU` da [execução do GitHub Actions](https://github.com/Davixdsh/LomaTunes-app/actions?query=branch%3ALomaTunesBox). Ele vem com `qemu-original.bin` e `run_qemu.py`. Para rodar esse build pronto, use Python 3 e o [QEMU para Windows x64 da Espressif](https://github.com/espressif/qemu/releases/download/esp-develop-9.2.2-20250817/qemu-xtensa-softmmu-esp_develop_9.2.2_20250817-x86_64-w64-mingw32.tar.xz), extraído com as DLLs e as pastas do pacote. A versão 9.2.2 de 17 de agosto de 2025 oferece PSRAM octal. Execute os comandos na pasta do artefato no PowerShell.

```powershell
$env:Path = "C:\caminho\para\qemu\bin;$env:Path"
qemu-system-xtensa --version
Copy-Item qemu-original.bin qemu-teste.bin
python run_qemu.py qemu-teste.bin --bind 0.0.0.0 --port 80
```

A cópia gravável mantém o pareamento, o catálogo, as buscas, os WAVs e as letras. Preserve a imagem original para repetir o teste do zero.

No terminal de execução, digite `tap X Y` para tocar em coordenadas da tela de 800 × 480 e `status` para ver o estado. Para gerar o código, digite `tap 700 84` para abrir **Perfil**, `tap 200 380` para **Rede, pareamento e diagnóstico** e `tap 115 291` para **Parear celular**. O PIN aparece na tela e no comando `status`.

1. Conecte PC e Android à mesma rede privada. Permita `qemu-system-xtensa` no Firewall do Windows para a rede privada. A porta 80 do PC precisa estar disponível.
2. No LomaTunes com o módulo nativo da branch `LomaTunesBox`, abra **Perfil → LomaTunesBox**. Informe o IPv4 do computador na rede Wi-Fi e o PIN mostrado pelo Box virtual. A tela do QEMU mostra o IP interno do convidado, que é usado pelo próprio emulador.
3. Use a aba **Busca** ou envie uma faixa curta pelo celular. O FAT virtual tem cerca de 13 MiB. Para o ensaio em estéreo, escolha um áudio de até 60 segundos com a imagem limpa. Durante o envio, interrompa a comunicação e verifique a leitura dos dados recebidos. Depois de concluir, abra **Biblioteca → No microSD** e reproduza a mesma faixa após reiniciar a imagem com o celular desconectado. A tela mostra o estado do player. `status` mostra o progresso em frames PCM.
4. Para teste no PC sem Android, omita os parâmetros de rede ao iniciar. A porta externa padrão é 18080 em `127.0.0.1`.

## Gerar e verificar a imagem

Execute os comandos nesta pasta com ESP-IDF 5.4.2 e QEMU disponíveis no PATH.

```sh
idf.py build
idf.py merge-bin --fill-flash-size 16MB
python smoke.py build/merged-binary.bin
```

O teste usa um cliente HTTP com catálogo, PCM e letra de teste, além de toques pela UART. Após reiniciar o Box, ele repete a busca e toca a faixa com a letra do cache sem reconectar o celular. Ele mantém uma cópia da flash em uma pasta temporária e reinicia o firmware mantendo FAT e NVS. Os logs UART e as capturas PPM ficam nesta pasta. A imagem virtual destina-se ao QEMU. Para gravar a placa, use o [build do firmware físico](../README.md).

- [QEMU oficial do ESP32-S3](https://docs.espressif.com/projects/esp-idf/en/latest/esp32s3/api-guides/tools/qemu.html)
- [Rede, PSRAM, flash e tela no QEMU](https://github.com/espressif/esp-toolchain-docs/blob/main/qemu/esp32s3/README.md)
