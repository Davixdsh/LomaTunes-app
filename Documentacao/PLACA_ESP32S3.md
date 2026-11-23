# Placa e montagem do LomaTunesBox ESP32-S3

A PCB de **100 × 65 mm** e a base de **150 × 150 mm** são as dimensões de referência da página 2 do Canva. O arquivo [board.hpp](../Firmware/esp32s3/main/board.hpp) concentra a pinagem e a temporização do painel. O perfil usa um painel RGB de 800 × 480 em modo DE e toque capacitivo GT911.

## Peças para o protótipo

| Qtd. | Componente | Uso no perfil |
| ---: | --- | --- |
| 1 | ESP32‑S3‑WROOM‑1‑N16R8 | 16 MB de flash, 8 MB de PSRAM octal e antena Wi-Fi no módulo. |
| 1 | Tela TFT 5″ RGB 800 × 480 | Painel compatível com modo DE e lógica de 3,3 V. Escolha o painel pelo datasheet do fabricante. |
| 1 conjunto | Conector do LCD, conector do toque e cabos flat | Passo, quantidade de vias, lado dos contatos e pinagem dependem da tela. |
| 1 | GT911 | Controlador do toque, geralmente no painel ou no cabo do conjunto comprado. |
| 1 | TCA9534 ou PCA9534 compatível | Expansor I²C para o reset e a seleção de endereço do GT911. O perfil usa o endereço 0x20. |
| 1 | Driver de corrente do backlight | Dimensionado pela tensão e corrente dos LEDs da tela. O ESP32 só comanda a entrada de habilitação. |
| 1 de cada | Soquete lateral e cartão microSD de 16 GB | Cartão FAT32, interface SDMMC de 1 bit e resistores de pull-up externos conforme a Espressif. |
| 1 de cada | MAX98357A e alto-falante | Amplificador digital I²S mono e alto-falante de 40 mm, 4 Ω, 3 W. Inclua o chicote de dois fios, a grelha e a vedação. |
| 1 | USB‑C com dados e alimentação | USB D−/D+, resistores CC de dispositivo, proteção ESD e passivos do circuito. |
| 1 | LiPo protegida de uma célula | 3,7 V nominal e 2.000 mAh de referência, com conector e chicote com polaridade confirmada. |
| 1 conjunto | Carregador com power-path, conversão e regulação | BQ24074 como exemplo de carregador. A saída do BQ24074 tem limite de 4,4 V, por isso o trilho de 5 V do desenho usa conversão regulada separada. Há também trilho de 3,3 V para a lógica. |
| 1 de cada | Chave física e LED | A chave comanda a habilitação do sistema e o LED pode vir do carregador. Carga e desligamento são funções do circuito de energia. |
| 2 | Tácteis BOOT e RESET | BOOT em GPIO0, RESET em EN, com o circuito indicado no guia da Espressif. |
| Conforme a PCB | Resistores, capacitores, indutores e proteções | Dimensionados pelo esquema e pelos datasheets de cada peça. |
| 1 conjunto | Carcaça, berços e fixadores | Suporte da bateria, grelha, junta do alto-falante, fixação da tela, guias dos cabos, parafusos e pilares da placa. |

## GPIO do perfil de referência

| Função | GPIO do ESP32-S3 |
| --- | --- |
| LCD B3 a B7 | 4, 5, 6, 7, 8 |
| LCD G2 a G7 | 9, 10, 11, 12, 13, 14 |
| LCD R3 a R7 | 15, 16, 17, 18, 21 |
| LCD PCLK e DE | 40 e 41 |
| Habilitação da luz de fundo | 44 |
| I²C SDA e SCL do toque e do expansor | 1 e 2 |
| Reset e INT do GT911 | P0 e P1, respectivamente, do expansor em 0x20 |
| I²S BCLK, WS e DIN do MAX98357A | 38, 39 e 42 |
| SDMMC CLK, CMD e D0 | 43, 47 e 48 |
| USB nativa D− e D+ | 19 e 20 |
| BOOT e RESET | GPIO0 e EN |

A placa usa o console USB. GPIO43 é reservado ao relógio do SD e GPIO44 ao backlight nesse perfil. A validação estática de `board.hpp` verifica GPIOs repetidos e os reservados pela PSRAM, pela flash e pelos straps. Use folga para a antena conforme o datasheet do módulo.

Antes de ligar o painel, confira o modo DE, a polaridade de DE e PCLK, as temporizações, a alimentação, a configuração dos bits RGB inferiores, o controle DISP e o estado exigido para HSYNC/VSYNC pelo fabricante. Os pinos HSYNC e VSYNC ficam sem GPIO no perfil padrão. Se a revisão do painel exige ambos os sinais, esse painel precisa de outra pinagem ou de uma controladora compatível. Ajuste `lcd_de_active_low`, `lcd_clock_negative` e os porches em `board.hpp` conforme o painel. Ajuste também a orientação e os espelhamentos do toque.

A tela RGB e o MAX98357A são configurados pelo firmware com o perfil da placa. O firmware identifica o GT911 no I²C, monta o cartão e expõe um teste visual e sonoro. A confirmação de imagem, som, potência e carga depende da montagem física. Confira consumo, corrente de carga permitida pela célula, tensão da luz de fundo e temperatura com a tampa fechada. O perfil ainda precisa de um esquema elétrico e de um layout de PCB para produção.

- [Guia de hardware do ESP32-S3](https://docs.espressif.com/projects/esp-hardware-design-guidelines/en/latest/esp32s3/schematic-checklist.html)
- [Requisitos de pull-up do cartão SD](https://docs.espressif.com/projects/esp-idf/en/release-v5.4/esp32s3/api-reference/peripherals/sd_pullup_requirements.html)
- [Periférico RGB do ESP32-S3](https://docs.espressif.com/projects/esp-idf/en/v5.4.2/esp32s3/api-reference/peripherals/lcd/rgb_lcd.html)
- [MAX98357A](https://www.analog.com/en/products/max98357a.html) e [BQ24074](https://www.ti.com/product/BQ24074)
