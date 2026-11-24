# LomaTunesBox

A versão atual usa **ESP32-S3, tela touch RGB e microSD**. O LomaTunes no celular Android pesquisa no YouTube Music, obtém o áudio e envia os dados à caixa pelo Wi-Fi. A caixa desenha as abas **Início, Busca, Biblioteca e Perfil**. O Android fornece os dados, inclusive com o app em segundo plano. A caixa guarda o catálogo, as buscas, os WAVs e as letras no microSD para reusar sem o celular.

| Onde | Conteúdo |
| --- | --- |
| [Firmware/esp32s3](Firmware/esp32s3) | Firmware ESP-IDF e configuração da placa |
| [Placa e montagem](Documentacao/PLACA_ESP32S3.md) | Pinagem do painel Kingtech, alimentação e preparação |
| [Instalação e uso](Documentacao/USO_ESP32S3.md) | Instalação no Windows, espaço em disco, APK, firmware e testes |
| [app](app) | App Android, com **Perfil → LomaTunesBox** para pareamento, busca e envio |
| [ESP32-S3 virtual com QEMU](Firmware/esp32s3/qemu) | Executar o firmware Xtensa em um ESP32-S3 virtual |
| [Peças e custos](Documentacao/BOM_ESP32S3.md) | Modelos selecionados e referência de custo para 100 caixas |
| [Simulador no Windows](Simulador/Windows) | Testar o app Android real com uma interface de referência em Node.js no mesmo Wi-Fi |
| [Validação](Firmware/esp32s3/tests) | Teste da gravação WAV no cartão e do ciclo de um envio |

A [Rev H](Documentacao/REV_H_ANDROID.md) documenta a configuração anterior com a Radxa ROCK 2F. O app em `app/` continua oferecendo o modo quiosque dessa revisão quando compilado com `-PlomaKiosk=true`.

O protótipo usa a tela Kingtech PV05034H0140F-CT. Valide a amostra, o esquema elétrico e os encaixes em bancada antes da produção.
