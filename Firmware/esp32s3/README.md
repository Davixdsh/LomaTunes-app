# Firmware do LomaTunesBox

O firmware usa **ESP-IDF 5.4.x a partir de 5.4.2**, ESP32‑S3 com 16 MB de flash e 8 MB de PSRAM octal, e LVGL 8.4.0. O ESP-IDF baixa a dependência LVGL na configuração do projeto.

```sh
idf.py set-target esp32s3
idf.py build
idf.py -p PORTA flash monitor
```

Os comandos são executados nesta pasta, no terminal configurado pelo ESP-IDF. Em Windows, use a porta `COM` que aparecer no Gerenciador de Dispositivos. A USB nativa é usada para gravação e serial. Se o dispositivo ainda não iniciar, mantenha **BOOT** pressionado, pulse **RESET** e solte **BOOT**.

- [Peças, pinagem e configuração da tela](../../Documentacao/PLACA_ESP32S3.md)
- [App, Wi-Fi e testes de bancada](../../Documentacao/USO_ESP32S3.md)
- [Firmware Xtensa no ESP32-S3 virtual (QEMU)](qemu/README.md)
- [Testes de unidade no computador](tests/README.md)

## Troca de dados com o celular

A caixa atua como servidora HTTP local. O app abre a conexão por IPv4 privado de porta 80. O pareamento usa um código de seis dígitos que a caixa exibe após um toque, com dois minutos de validade e cinco tentativas. O código é trocado por uma chave aleatória de 128 bits. Um novo pareamento substitui a chave anterior. Use uma rede privada em que ambos os dispositivos possam se comunicar.

| Método e rota | Operação |
| --- | --- |
| `POST /v1/pair` | Recebe `pin` e retorna a chave `key`. |
| `GET /v1/state` | Confirma a presença do celular e retorna o pedido atual, a revisão de catálogo e a faixa cuja letra falta. |
| `POST /v1/results` | Responde ao pedido identificado por `seq`, com `tracks` ou `error`. |
| `POST /v1/catalog` | Guarda a revisão, o perfil, as seções de Início e as playlists no microSD. |
| `POST /v1/lyrics` | Guarda letra legível ou sincronizada (`ms` e `text`) para a faixa e atualiza o player. |
| `POST /v1/cover` | Recebe `id` e `rgb` em Base64, com 112 × 112 pixels RGB565 little-endian. O estado anuncia a faixa em `coverFor`. A capa de uma faixa salva fica no microSD. |
| `POST /v1/recommendations` | Recebe o `id` anunciado em `recommendationsFor` e até 10 faixas em `tracks`. O Box guarda a lista junto da faixa salva. |
| `POST /v1/play` | Toca a faixa salva para o `id` dado. Retorna `cached` para o app decidir se precisa extrair o áudio. |
| `POST /v1/audio/begin` | Recebe `id`, `title`, `artist`, `rate` e `channels`. Retorna `offset` de retomada ou `cached`. |
| `POST /v1/audio/chunk` | Recebe até 64 KiB de PCM. Os cabeçalhos `X-Track` e `X-Offset` identificam a faixa e a posição. Responde com a posição de gravação. |
| `POST /v1/audio/end` | Recebe `id` e `bytes`. Confere o total e fecha o WAV. |

As rotas após o pareamento exigem `X-Box-Key`. O áudio usa PCM de 16 bits little-endian, mono ou estéreo, com taxas de 8, 11,025, 12, 16, 22,05, 24, 32, 44,1 ou 48 kHz. O app Android tira o áudio da origem no próprio celular. O ESP32 mistura os canais para a saída mono e envia PCM por I²S.

A caixa mantém um arquivo temporário durante o envio. A faixa começa a tocar após três segundos de áudio recebido, ou quando um clipe de áudio mais curto termina de chegar. A queda da conexão mantém disponível o que já foi recebido. Após finalizar, o WAV passa a aparecer em **Biblioteca → No microSD** e pode ser reproduzido sem celular. Um envio incompleto pode continuar enquanto o temporário estiver aberto. Envios abandonados expiram após 45 segundos sem novos blocos. Uma faixa que estiver tocando segue até consumir o que já recebeu. A caixa limpa os temporários pendentes ao reiniciar. Limites atuais de 128 MiB por WAV e 120 faixas por cartão.

O cache de catálogo e das últimas buscas usa JSON no microSD. A letra tem um arquivo por ID de faixa. O firmware consulta esses arquivos antes de pedir novos dados.
