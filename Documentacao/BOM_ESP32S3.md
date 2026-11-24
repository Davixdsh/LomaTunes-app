# Peças e custo da LomaTunesBox ESP32-S3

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

## Tela e encaixe

O [Kingtech PV05034H0140F-CT](https://www.kingtechdisplay.com/products/5-0-pv05034h0140f-ct.html) é uma referência de 120,70 × 75,80 × 4,43 mm, com LCD RGB de 40 vias e opção de toque GT911. O [Microtech MTF050PA5SV1.0 + MTP050GG-13A](https://www.microtech-lcd.com/product/289.html) é uma segunda amostra candidata de 128,20 × 84,12 × 4,80 mm. Antes de desenhar o berço e fechar o conector, peça o desenho do conjunto fornecido e confirme a posição dos dois flats.

O [datasheet Kingtech](https://www.kingtechdisplay.com/uploads/file/20241216/5.0-pv05034h0140f-ct.pdf) mostra sinais HS/VS e descreve DE com nível baixo no texto da pinagem. O perfil atual usa DE ativo alto e deixa HS e VS sem GPIO. A escolha do painel depende de confirmação de DE sem HS/VS, polaridade, borda do PCLK, porches e sequência de DISP. O firmware oferece inversão de DE e ajuste de temporização em [board.hpp](../Firmware/esp32s3/main/board.hpp). A amostra precisa passar pelas barras de cores e pelos toques em toda a área antes da pinagem ser liberada.
