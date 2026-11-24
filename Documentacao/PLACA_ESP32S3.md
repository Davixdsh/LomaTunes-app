# Placa e montagem do LomaTunesBox ESP32-S3

A PCB de **100 × 65 mm** e a base de **150 × 150 mm** são as dimensões de referência da página 2 do Canva. O arquivo [board.hpp](../Firmware/esp32s3/main/board.hpp) concentra a pinagem e a temporização do painel. O painel selecionado é o **Kingtech PV05034H0140F-CT**, de 5″ e 800 × 480, com toque capacitivo GT911.


A lista com os códigos de compra fica no [BOM ESP32-S3](BOM_ESP32S3.md).

## GPIO do protótipo

| Função | GPIO do ESP32-S3 |
| --- | --- |
| LCD B3 a B7 | 4, 5, 6, 7, 8 |
| LCD G2 a G7 | 9, 10, 11, 12, 13, 14 |
| LCD R3 a R7 | 15, 16, 17, 18, 21 |
| LCD PCLK e DE | 40 e 41 |
| Habilitação da luz de fundo | 44 |
| I²C SDA e SCL do toque e do expansor | 1 e 2 |
| Reset e INT do GT911 | P0 e P1, respectivamente, do expansor em 0x20 |
| DISP do LCD | P2 do expansor em 0x20, com pull-down durante a partida |
| I²S BCLK, WS e DIN do MAX98357A | 38, 39 e 42 |
| SDMMC CLK, CMD e D0 | 43, 47 e 48 |
| USB nativa D− e D+ | 19 e 20 |
| BOOT e RESET | GPIO0 e EN |

A placa usa o console USB. GPIO43 é reservado ao relógio do SD e GPIO44 ao backlight nesse perfil. A validação estática de `board.hpp` verifica GPIOs repetidos e os reservados pela PSRAM, pela flash e pelos straps. Use folga para a antena conforme o datasheet do módulo.

### Ligações do Kingtech em modo DE

| Flat | Pinos | Sinal na PCB |
| --- | --- | --- |
| LCD | 1, 2 | LEDK e LEDA do TPS61165. O driver regula a corrente pela saída e pelo resistor de detecção. |
| LCD | 3, 29, 36 | GND. |
| LCD | 4 | Alimentação de lógica de 3,3 V. |
| LCD | 8–12, 15–20, 24–28 | R3–R7, G2–G7 e B3–B7 nos GPIOs da tabela acima. |
| LCD | 5–7, 13–14, 21–23 | Bits RGB inferiores fixados em nível baixo para o barramento RGB565. |
| LCD | 30, 31, 34 | PCLK, DISP e DE. |
| LCD | 32, 33 | HSYNC e VSYNC em VSS no modo DE, conforme o diagrama. |
| LCD | 35, 37–40 | A tabela elétrica e o desenho mecânico divergem. Reserve pontos de inspeção e opções de ligação sem componentes montados até confirmar a pinagem da amostra. |
| Toque | 1 a 6 | RST, 3,3 V, GND, INT, SDA, SCL. |

O diagrama DE mostra nível alto durante a região ativa, embora a descrição do pino 34 indique nível baixo. O perfil de bancada segue o diagrama com DE ativo alto. Mantém PCLK de **25 MHz**, 816 ciclos por linha e 496 linhas por quadro. Cada intervalo antes da região ativa incorpora o pulso interno de sincronismo. Confira polaridade, fase e imagem na amostra. Esses ajustes ficam em [board.hpp](../Firmware/esp32s3/main/board.hpp).

O firmware habilita DISP pelo TCA9534, inicia os sinais de vídeo e espera pelo menos 250 ms para ligar a luz de fundo. O fabricante também mostra uma sequência de RESET e a sequência de desligamento. Antes de desenhar a placa final, confirme se o pino 35 exige reset na sua revisão e reserve controle para ele no P3, se confirmado. No desligamento normal, manter a alimentação até a luz de fundo desligar, levar DISP a zero após pelo menos 5 ms e sustentar os sinais por pelo menos 100 ms depois de DISP baixo. [Ficha Kingtech V1.0, seções 4.3, 4.5 e 7](https://www.kingtechdisplay.com/uploads/file/20241216/5.0-pv05034h0140f-ct.pdf)

A tela RGB e o MAX98357A são configurados pelo firmware com o perfil da placa. O firmware identifica o GT911 no I²C, monta o cartão e expõe um teste visual e sonoro. A confirmação de imagem, som, potência e carga depende da montagem física. Confira consumo, corrente de carga permitida pela célula, tensão da luz de fundo e temperatura com a tampa fechada. O perfil ainda precisa de um esquema elétrico e de um layout de PCB para produção.

- [Guia de hardware do ESP32-S3](https://docs.espressif.com/projects/esp-hardware-design-guidelines/en/latest/esp32s3/schematic-checklist.html)
- [Requisitos de pull-up do cartão SD](https://docs.espressif.com/projects/esp-idf/en/release-v5.4/esp32s3/api-reference/peripherals/sd_pullup_requirements.html)
- [Periférico RGB do ESP32-S3](https://docs.espressif.com/projects/esp-idf/en/v5.4.2/esp32s3/api-reference/peripherals/lcd/rgb_lcd.html)
- [MAX98357A](https://www.analog.com/en/products/max98357a.html) e [BQ24074](https://www.ti.com/product/BQ24074)

## Alimentação, conexões e pontos de teste

O ESP32-S3-WROOM-1-N16R8 já reúne processador, flash, PSRAM e antena Wi-Fi. A placa principal reúne reguladores, carregador e proteção USB, soquete microSD, TCA9534, conectores da tela, driver da luz de fundo e MAX98357A. A tela com GT911, alto-falante, bateria e chicotes se conectam à placa. O Android no celular faz a busca e a extração do áudio. A caixa recebe PCM e guarda WAV.

| Circuito | Implementação a conferir no esquema |
| --- | --- |
| Alimentação | USB-C de 5 V, detecção de corrente anunciada em CC e carregador BQ24074 com power-path. Dimensionar corrente de entrada e carga conforme a fonte e o pack. Medir a temperatura com a carcaça fechada. |
| 3,3 V | TPS63070RNMR como buck-boost para ESP32-S3, LCD, toque e cartão. Calcular o pico agregado. O guia da Espressif pede capacidade mínima de 500 mA só para a alimentação do chip. |
| 5 V do áudio | TPS61023DRLR para o MAX98357A. Usar o ganho e o modo SD_MODE definidos no circuito. Ligar o alto-falante entre OUT+ e OUT− e medir a saída diferencial. |
| Backlight | TPS61165DBVR dimensionado para a luz de fundo Kingtech, com 18 V típicos a 60 mA. O GPIO44 aciona CTRL em 3,3 V, com estado apagado durante o boot. |
| Toque | GT911 em 0x5D e TCA9534PWR em 0x20, com A0/A1/A2 em GND. Usar pull-ups externos em SDA/SCL. P0 e P1 gerenciam reset e INT. P2 controla DISP. |
| microSD | 1 bit em CLK, CMD e D0. Usar 10 kΩ em CMD e DAT0 a DAT3 no lado do soquete. DAT1 a DAT3 ficam sem conexão ao ESP32. |
| USB nativa | D− e D+ nos GPIOs 19/20, com ESD e par diferencial de 90 Ω. Colocar a antena na borda e preservar a zona livre indicada pela Espressif. |

O pico das três cargas é cumulativo. Como exemplo de dimensionamento, lógica a 3,3 V × 0,70 A e 90% de eficiência, áudio a 3,2 W e 85% × 90%, e luz de fundo a 18 V × 60 mA e 85% somam cerca de **8,0 W em VSYS**. Isso equivale a aproximadamente **2,4 A em 3,3 V**. É um cenário ilustrativo de pico. Confirme a corrente contínua e de pico do pack, circuito de proteção, conectores, limites térmicos e capacidade da fonte. O BQ24074 pode priorizar a carga do sistema e reduzir a corrente de recarga. Verifique o comportamento com bateria fraca e USB ligado e desligado.

| Pontos de teste | O que medir |
| --- | --- |
| GND, VBUS, VBAT, VSYS, 3V3, 5V_AMP, LEDA/LEDK | Tensão, queda de carga e consumo. Reservar pontos para sonda e shunts ou pontes de 0 Ω nas alimentações relevantes. |
| GPIO0, EN, USB | Modo de gravação, reset, enumeração e log de boot. Encaminhar USB ao conector e manter os pontos de depuração acessíveis. |
| SDA, SCL, TP_RST e TP_INT | Reconhecer 0x20 e 0x5D e medir o reset do toque. |
| PCLK, DE e DISP | Verificar frequência, polaridade, sequência e faixas de imagem. |
| BCLK, LRCLK, DIN e OUT+/OUT− | Conferir I²S em 44,1 e 48 kHz, tom e distorção. Usar sonda diferencial ou técnica apropriada para a saída em ponte. |
| SD_CLK, SD_CMD, SD_D0 e detecção do soquete se disponível | Inicialização, integridade de sinal e gravação. Usar pads compactos e evitar derivações longas. |

Para o primeiro lote, colocar pads de teste acessíveis no mesmo lado, par de pontos GND e referências mecânicas para um gabarito de pinos de mola. Um ESP32 extra é dispensável. Para ensaiar com DevKitC-1, conferir a revisão antes de ligar periféricos. O LED RGB e o conversor USB–UART da placa de desenvolvimento podem compartilhar GPIOs atribuídos ao Box.

- [Layout, USB e folga da antena](https://docs.espressif.com/projects/esp-hardware-design-guidelines/en/latest/esp32s3/pcb-layout-design.html)
- [GPIOs do DevKitC-1](https://docs.espressif.com/projects/esp-idf/en/v5.3.1/esp32s3/hw-reference/esp32s3/user-guide-devkitc-1.html)
- [TPS63070](https://www.ti.com/product/TPS63070), [TPS61023](https://www.ti.com/product/TPS61023), [TPS61165](https://www.ti.com/product/TPS61165) e [TUSB320LAI](https://www.ti.com/product/TUSB320LAI)
- [Lista de peças e estimativa anterior](BOM_ESP32S3.md)

## Validação do lote piloto

1. Rode o [firmware em QEMU](../Firmware/esp32s3/qemu/README.md) e o teste de integração com o app Android na rede local.
2. Confira esquema, lista de conexões, footprints, ERC e DRC no KiCad. O perfil de GPIO e a maquete do Canva servem de entrada para o esquema e o layout.
3. Monte de três a cinco pilotos. Confira as tensões e o consumo com fonte de bancada e limite de corrente antes de conectar a bateria. Grave o firmware via USB e salve o log por placa.
4. Em cada piloto, execute o teste de cor e som em **Configurações**. Confira também os quatro cantos e o centro do toque, Wi-Fi com a carcaça fechada e leitura/gravação no cartão FAT32.
5. Com Android real, pesquise uma faixa, toque durante o envio, interrompa a rede, retome o envio e termine o WAV. Reinicie a caixa e reproduza a faixa pelo menu **Salvas** com o telefone desconectado.
6. Faça a transição entre bateria e USB com a tela ligada e áudio em reprodução. Registre corrente, aquecimento, reinicializações e autonomia sob a carga definida. Faça a inspeção mecânica, elétrica e do conjunto de áudio antes de aprovar o lote.
