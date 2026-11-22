# Montagem de referência da Rev H

| Origem | Destino | Verificação |
| --- | --- | --- |
| HDMI da ROCK 2F | Entrada HDMI da tela | Imagem legível, sem corte, após ligar e reiniciar. |
| USB host da ROCK 2F | USB de dados do toque | O toque acompanha o dedo nos cantos e funciona com o teclado. |
| Saída de 3,5 mm da ROCK 2F | Entrada analógica do amplificador | A ROM mantém o áudio na saída prevista com HDMI ligado, inclusive após reiniciar. |
| Saídas do amplificador | Terminais do alto-falante | No PAM8302A, ligue o alto-falante entre as duas saídas dedicadas, sem ligar os terminais do falante ao terra. |
| Fonte externa de 5 V | Entrada USB-C da placa | Confira a tensão de entrada e o consumo com tela acesa e áudio tocando. |

Para áudio mono, use um canal na bancada ou use soma resistiva dimensionada para a entrada do módulo se quiser preservar os dois canais. Evite unir as saídas esquerda e direita diretamente. Se o Android priorizar a saída HDMI, valide a saída analógica separadamente e compare com um DAC USB compatível antes de fechar a montagem.

A alimentação da tela e do amplificador depende das peças selecionadas. Confira a corrente disponível nas saídas USB e dimensione a fonte ou a alimentação separada pelos valores medidos. A entrada da ROCK 2F recebe somente 5 V. [Alimentação da ROCK 2F](https://docs.radxa.com/en/rock2/rock2f/getting-started/power-supply) · [Pinagem do PAM8302A](https://learn.adafruit.com/adafruit-pam8302-mono-2-5w-class-d-audio-amplifier/pinouts)

Para a carcaça, meça o contorno, os furos e a área visível da tela. Reserve folga para os cabos, grelha, dissipador e acesso de manutenção. A [lista de materiais](BOM_REV_H.md) traz a configuração do protótipo. O [roteiro de bancada](../Validacao/STATUS_REV_H.md) traz as condições para fechar a compra.
