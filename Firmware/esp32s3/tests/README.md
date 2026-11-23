# Teste do cartão em computador

Execute na pasta `Firmware/esp32s3`, com um compilador C++17 em Linux, macOS ou WSL.

```sh
g++ -std=c++17 -Wall -Wextra -Werror main/audio_store.cpp tests/audio_store_test.cpp -Imain -o /tmp/loma-audio-test
/tmp/loma-audio-test
```

O teste cobre o perfil sem conflitos de GPIO, cabeçalho WAV, gravação incremental, leitura durante o envio, repetição de bloco após perda de resposta, índices de arquivos no reinício e recuperação de um envio incompleto. Tela, alto-falante, Wi-Fi e alimentação entram no [roteiro de bancada](../../../Documentacao/USO_ESP32S3.md).

## Teste do app

Na raiz do repositório, rode `node --experimental-vm-modules --test app/tests/box-companion.test.cjs`. O teste verifica a busca pedida pela caixa, reenvio de resposta e uso de uma faixa em cache.
