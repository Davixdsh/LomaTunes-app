# Peças da LomaTunesBox ESP32-S3 com tela Kingtech

Os modelos abaixo definem o primeiro protótipo. A tela **Kingtech PV05034H0140F-CT** já está disponível. Os demais itens são referências de compra ou de cotação, com as verificações que afetam o encaixe e a montagem.

| Qtd. | Componente | Modelo selecionado e condição de uso |
| ---: | --- | --- |
| 1 | Tela tátil de 5″ | **Kingtech PV05034H0140F-CT**, 800 × 480, 120,70 × 75,80 × 4,43 mm. O ST7265 e o GT911 fazem parte do conjunto. [Ficha Kingtech](https://www.kingtechdisplay.com/uploads/file/20241216/5.0-pv05034h0140f-ct.pdf) |
| 1 | Módulo Wi-Fi e processador | **Espressif ESP32-S3-WROOM-1-N16R8**, 16 MB de flash e 8 MB de PSRAM octal, com antena na placa. [Ficha Espressif](https://www.espressif.com/sites/default/files/documentation/esp32-s3-wroom-1_wroom-1u_datasheet_en.pdf) |
| 1 | Conector do LCD | **Molex 503480-4000**, ZIF de 40 vias, passo de 0,50 mm, contato pelos dois lados. O desenho do conector aceita 0,30 ± 0,03 mm para 40 vias. Meça a ponta do LCD e confira o pino 1. [Desenho Molex](https://www.molex.com/content/dam/molex/molex-dot-com/products/automated/en-us/salesdrawingpdf/503/503480/5034802200_sd.pdf) |
| 1 | Conector do toque | **Molex 503480-0600**, ZIF de 6 vias, contato pelos dois lados. Use se o flat da amostra tiver passo de 0,50 mm (2,50 mm entre os centros dos pinos 1 e 6) e espessura de 0,30 ± 0,05 mm. [Ficha do conector](https://www.molex.com/en-us/products/part-detail/5034800600) |
| 1 | Expansor de GPIO | **TI TCA9534PWR**, endereço 0x20. P0 e P1 comandam RST e INT do GT911, P2 comanda DISP do LCD. [Ficha TI](https://www.ti.com/product/TCA9534) |
| 1 | Driver da luz de fundo | **TI TPS61165DBVR**, saída de corrente constante. O LED do Kingtech tem 18 V típicos a 60 mA. Referência de bancada de aproximadamente 57 mA com resistor de detecção de 3,48 Ω, 1%. [Ficha TI](https://www.ti.com/product/TPS61165) |
| 1 | Amplificador | **Analog Devices MAX98357AETE+T**, 5 V, mono classe D, entrada I²S. [Ficha Analog Devices](https://www.analog.com/en/products/max98357a.html) |
| 1 | Alto-falante | **Ole Wolff OWS-4021TA-4**, 4 Ω, 3 W, Ø 40 mm, 21 mm de altura máxima. Usar junta na grelha e chicote JST PH de 2 vias entre OUT+ e OUT−. [Ficha do falante](https://www.digikey.com/en/products/detail/ole-wolff-electronics-inc/OWS-4021TA-4/16735143) |
| 1 | Soquete do cartão | **Hirose DM3AT-SF-PEJM5**, ejetor lateral com detecção, ligado em SDMMC de 1 bit. [Catálogo Hirose](https://www.hirose.com/en/product/series/DM3) |
| 1 | Cartão | **Transcend TS16GUSD300S**, microSDHC de 16 GB, C10, em FAT32. [Ficha Transcend](https://us.transcend-info.com/products/Product_detail.aspx?catName=memory-card&modName=usd300s) |
| 1 de cada | Entrada USB-C | **GCT USB4105-GF-A** para alimentação e dados USB 2.0, **TI TUSB320LAIRWBR** para detecção da corrente em CC e **TI TPD2EUSB30ADRTR** para proteção ESD de D+ e D−. Completar a proteção de VBUS e CC no esquema. [GCT](https://gct.co/connector/usb4105) · [TI CC](https://www.ti.com/product/TUSB320LAI) · [TI ESD](https://www.ti.com/product/TPD2EUSB30A) |
| 1 | Carregador | **TI BQ24074RGTR**, power-path e carga de 4,2 V para uma célula. Projetar com 500 mA de carga nominal e janela térmica de +10 a +45 °C no TS, respeitando a corrente anunciada em USB-C. [Ficha TI](https://www.ti.com/product/BQ24074) |
| 1 de cada | Conversores | **TI TPS63070RNMR** para o trilho regulado de 3,3 V e **TI TPS61023DRLR** para 5 V do áudio. [TPS63070](https://www.ti.com/product/TPS63070) · [TPS61023](https://www.ti.com/product/TPS61023) |
| 1 | Bateria | **Jauch LI18650JC-26 1S1P, código 250262**, Li-ion 3,6 V, 2.600 mAh, 4,2 V carregada, 5 A máximos de descarga informados pelo fabricante. Pack montado com PCM, fusível e fios AWG22. Reservar Ø 20 × 72 mm mais os fios. [Ficha Jauch](https://www.jauch.com/downloadfile/61f106eda6b12b02805b86d3a00618229/2600%20mAh%2C%20LI18650JC_26%201s1p%2C%20Mat.%20250262.pdf) |
| 1 conjunto | Temperatura e chicote da bateria | **Semitec 103AT-2** de 10 kΩ acoplado ao pack e conector **JST XH de 3 vias**, com fios de potência AWG22 e terminais correspondentes. Encomendar o conjunto com proteção e polaridade conferidas. [Circuito de carga TI](https://www.ti.com/lit/ds/symlink/bq24074.pdf) · [Ficha JST](https://www.jst.com/wp-content/uploads/2021/01/eXH-new.pdf) |
| 1 conjunto | Controles e montagem | PCB de 4 camadas, chave de sinal de alimentação, botões BOOT e RESET, LED de carga, passivos, pontos de teste e conectores. Corpo, tampa, grelha, junta, suportes, parafusos e cabo USB-C de dados. As quantidades de passivos e a sequência de desligamento entram no esquema. |

O limite de descarga informado para o pack dá margem sobre o cenário de 2,4 A em VSYS. No piloto, medir a tensão sob carga, a autonomia e o aquecimento com tela e áudio ligados.

O LCD e o toque já têm seus próprios flats. A confirmação de largura, espessura e orientação na sua amostra vem antes de congelar os footprints e o gabinete. Os pinos, modo DE e sequência da luz de fundo estão na [documentação da placa](PLACA_ESP32S3.md).

## Estimativa de referência para 100 unidades

Referência de planejamento anterior à seleção desses modelos. Tela comparável e pack LiPo de 2.000 mAh serviram de base. Para o lote com o Kingtech e o pack Jauch, atualize as cotações.

Estimativa em dólares por unidade em um lote de **100 caixas**, com tela tátil de 5″, bateria, alto-falante, microSD de 16 GB e cabo USB. A fabricação inclui PCB de 4 camadas, soldagem, montagem final, teste e embalagem. Os valores de catálogo são referências de compra de 100 peças. As faixas dependem de cotação com os fornecedores.

| Local | Qtd. | Peça ou serviço | US$ por Box | Base |
| --- | ---: | --- | ---: | --- |
| PCB | 1 | ESP32-S3-WROOM-1-N16R8, flash 16 MB e PSRAM octal 8 MB | 5,04 | [Mouser](https://br.mouser.com/en/ProductDetail/Espressif-Systems/ESP32-S3-WROOM-1-N16R8?qs=Li%252BoUPsLEnvQc9gW6AMhZg%3D%3D) |
| Carcaça | 1 | LCD 5″ RGB 800 × 480 com GT911 e os dois flats | 14,00–20,00 | Faixa estimada. [Painel comparável anunciado a US$ 16](https://microtechlcd.en.made-in-china.com/product/AdxTZQYOOfab/China-5-0-Inch-800-480-RGB-Interface-IC-Gt911-40pin-TFT-LCD-Capacitive-Touch-Screen-Panel.html) |
| PCB | 2 | Conectores FPC do LCD e do toque | 0,70–1,50 | Par estimado. Fechar contatos e passo com o desenho da amostra. |
| PCB | 1 | TCA9534PWR em 0x20 | 0,90 | [DigiKey](https://www.digikey.com/en/products/detail/texas-instruments/TCA9534PWR/5178451) |
| PCB | 1 | Driver de luz de fundo TPS61165DBVR, candidato para o painel Kingtech | 1,55 | [DigiKey](https://www.digikey.com/en/products/detail/texas-instruments/TPS61165DBVR/2340764) |
| PCB | 1 | MAX98357AETE+T, amplificador mono com entrada I²S | 2,56 | [DigiKey](https://www.digikey.com/en/products/detail/analog-devices-inc-maxim-integrated/MAX98357AETE-T/4936122) |
| Carcaça | 1 | Alto-falante redondo de 40 mm, 4 Ω e 3 W, com chicote | 2,30–4,60 | Estimativa de fornecimento direto a referência de catálogo. [Ole Wolff de 40 × 21 mm](https://www.digikey.com/en/products/detail/ole-wolff-electronics-inc/OWS-4021TA-4/16735143) |
| PCB | 1 | Soquete lateral microSD | 0,30–0,75 | Faixa estimada. |
| Carcaça | 1 | MicroSDHC de 16 GB FAT32, classe 10 | 3,00–6,00 | Faixa estimada para cartão de consumo de fornecedor rastreável. |
| PCB | 1 | USB-C USB 2.0, dados e VBUS, com proteção ESD | 0,65–1,30 | Faixa estimada. |
| PCB | 1 | Circuito CC de detecção de corrente USB-C, classe TUSB320LAI | 0,90–1,40 | Faixa estimada. [Funções do TUSB320LAI](https://www.ti.com/product/TUSB320LAI) |
| PCB | 1 | BQ24074RGTR, carregador LiPo com power-path | 1,48 | [DigiKey](https://www.digikey.com/en/products/detail/texas-instruments/BQ24074RGTR/2047269) |
| PCB | 1 | TPS63070RNMR para 3,3 V da lógica | 2,09 | [DigiKey](https://www.digikey.com/en/products/detail/texas-instruments/TPS63070RNMR/6175216) |
| PCB | 1 | TPS61023DRLR para 5 V do amplificador | 0,70 | [DigiKey](https://www.digikey.com/en/products/detail/texas-instruments/TPS61023DRLR/11310629) |
| Carcaça | 1 | LiPo protegida 1S, 3,7 V e 2.000 mAh, com chicote | 4,50–10,00 | Estimativa de fornecimento direto a referência de preço. [Adafruit a US$ 10 em 100+](https://www.adafruit.com/product/2011). Fechar a descarga e a proteção térmica com o fornecedor do pack. |
| PCB | 1 lote | Resistores, indutores, capacitores, diodos, desacoplamento e pads | 1,25–2,40 | Faixa estimada. |
| PCB | 1 lote | Chave liga/desliga, LED, botões BOOT/RESET e conectores de bateria e falante | 0,65–1,40 | Faixa estimada. |
| PCB | 1 | PCB nua, 4 camadas, 100 × 65 mm de referência | 1,10–2,50 | Estimativa de fabricação. [Referência de 100 placas de 4 camadas](https://jlcpcb.com/news/discount-on-quality-4-layer-pcbs) |
| PCB | 1 | Soldagem e inspeção da PCB | 1,20–3,00 | Estimativa de serviço sem repetir o material. [Tabela de montagem](https://jlcpcb.com/help/article/pcb-assembly-price) |
| Carcaça | 1 conjunto | Corpo, tampa, grelha, junta, suportes e parafusos | 4,50–8,00 | Faixa de planejamento para carcaça simples. Molde dedicado é orçado à parte. |
| Box | 1 | Montagem final, gravação, teste e embalagem | 1,50–3,50 | Faixa estimada. |
| Box | 1 | Cabo USB-C com dados e alimentação | 0,60–1,20 | Faixa estimada. |
| | | **Total previsto por Box** | **51,47–81,87** | **Ponto médio US$ 66,67.** |
| | | **Total previsto para 100 Boxes** | **5.147–8.187** | Componentes, serviços e embalagem. |

A PCB montada soma **US$ 21,07–28,57** e já está no total. Com a PTAX de venda de 23/11/2026, de R$ 5,9708 por US$ 1, o Box fica em **R$ 307–489**, com ponto médio de **R$ 398**. Frete para Manaus, tributos, ferramental, desenvolvimento e fonte de tomada ficam fora dessa conta. O número é custo de fabricação estimado, anterior à margem de revenda. [Banco Central do Brasil](https://ptax.bcb.gov.br/ptax_internet/consultarUltimaCotacaoDolar.do)
