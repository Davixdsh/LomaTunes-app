# Instalação e uso do LomaTunesBox

## Preparar a caixa

1. Monte as peças de acordo com [o perfil da placa](PLACA_ESP32S3.md). Use um microSD FAT32 e insira o cartão antes de ligar.
2. Abra o terminal do ESP-IDF 5.4.x e execute os [comandos de gravação](../Firmware/esp32s3/README.md).
3. Abra **Configurações** na tela da caixa. Preencha o nome e a senha de uma rede Wi-Fi de 2,4 GHz e toque em **Conectar ao Wi-Fi**.
4. Quando o IP aparecer, toque em **Parear celular** para abrir o código de seis dígitos.

## Preparar o Android

Use uma instalação Android de `app/`, com os módulos nativos Chaquopy e LomaTunesBox. Os requisitos gerais para compilar o Android estão em [Android/README.md](../Android/README.md).

Na pasta `app`, rode `npm ci`. Em seguida, rode um destes comandos na pasta `app/android`.

- Windows: `gradlew.bat :app:assembleRelease`
- Linux ou macOS: `./gradlew :app:assembleRelease`

Use o modo padrão, com `lomaKiosk=false`. O APK do celular fica em `app/android/app/build/outputs/apk/release/app-release.apk`. Se o Android já tiver o LomaTunes instalado, a atualização precisa de uma assinatura e um código de versão compatíveis.

O celular e a caixa precisam alcançar um ao outro na rede Wi-Fi. O celular usa Internet para obter faixas novas. No app, abra **Perfil → LomaTunesBox**, informe o IP e o código que a caixa mostra, e toque em **Parear**. Mantenha o LomaTunes aberto no celular para atender novas buscas e envios. Se o roteador mudar o IP da caixa, use o novo endereço e faça outro pareamento.

## Buscar e tocar

- Na caixa, abra **Buscar**, digite o nome da faixa e escolha o resultado do YouTube Music. Também é possível iniciar um envio no menu **LomaTunesBox** no celular.
- A caixa começa a tocar após receber alguns segundos de áudio. Ela grava o áudio como WAV no microSD durante o recebimento.
- Em **Salvas**, é possível tocar uma faixa finalizada mesmo depois de fechar o app, desligar o Wi‑Fi do celular ou reiniciar a caixa.
- Se o celular ficar indisponível, a caixa mostra “Celular indisponível. Conecte o celular para continuar.” A reprodução de arquivos completos no microSD continua.
- Para liberar espaço, abra **Salvas**, mantenha uma faixa pressionada e confirme em **Apagar**.

## Comandos entre o Box e o app

| Início do pedido | Como o outro lado recebe |
| --- | --- |
| Você digita uma busca no Box | O Box põe a consulta na fila local. O app Android em primeiro plano consulta `/v1/state` em intervalos de 1,5 s, faz a busca de música e devolve a lista em `/v1/results`. |
| Você escolhe uma faixa no Box | Uma faixa salva toca direto do microSD. Para uma faixa nova, o app recebe o pedido pela mesma consulta, prepara o áudio e o envia em blocos PCM. |
| Você toca em **Tocar na caixa** no app | O celular pede a reprodução da faixa salva. Para uma faixa nova, envia o áudio em blocos e o Box gera o WAV no microSD. |
| Você pausa, para ou muda o volume na tela do Box | O player do próprio Box responde a esses controles. |

O código de seis dígitos inicia o pareamento pela rede local. O teste de protocolo e o teste no ESP32-S3 virtual exercitam a comunicação. O procedimento em bancada é feito com o APK Android padrão da branch e a tela física.

## Teste de bancada

| Teste | Resultado esperado |
| --- | --- |
| Tela e toque | Em **Configurações → Teste de tela e som**, as barras aparecem em vermelho, verde, azul, branco e preto. O toque abre e fecha o teste. |
| Saída de áudio | Com o player parado, o teste toca um tom curto e baixo no alto-falante. |
| Cartão | O painel mostra **microSD OK**. A caixa monta o cartão sem formatá-lo. |
| Pareamento | O celular informa que está conectado e a caixa mostra **Celular conectado**. |
| Busca | O resultado aparece na caixa. Selecionar a faixa inicia o envio pelo Android. |
| Queda durante o envio | O player segue enquanto houver áudio recebido. Com o retorno da rede, o app tenta enviar novamente o bloco pendente. |
| Modo offline | Depois que a faixa aparecer em **Salvas**, desligue o Wi-Fi do celular e toque a faixa completa. Reinicie a caixa e confira se ela ainda está listada. |
| Bateria | Teste alimentação, carga e troca entre USB e bateria de acordo com o módulo de energia escolhido. |

A recepção usa HTTP na rede local. Faça o pareamento numa rede privada e mantenha a caixa acessível somente nessa rede. A versão atual implementa áudio com Android, reprodução WAV no cartão e uma interface em português no ESP32.
