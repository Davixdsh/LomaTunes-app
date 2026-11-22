# LomaTunesBox Rev H

A LomaTunesBox é uma caixa de música com tela tátil, Wi-Fi e áudio integrado. A Rev H usa a Radxa ROCK 2F de 4 GB com 32 GB de eMMC integrado, Android 13 e tela tátil de 5″. Depois do provisionamento, a caixa liga direto no aplicativo. A rede é configurada em **Perfil → Internet / Wi-Fi**.

## Por onde começar

| Etapa | Guia |
| --- | --- |
| Escolher e ligar as peças | [Lista de peças](Documentacao/BOM_REV_H.md) e [montagem de referência](Documentacao/MONTAGEM_REV_H.md) |
| Preparar o Android da ROCK 2F | [Imagem oficial, tela, áudio e ADB](Placa/README.md) |
| Preparar o app e instalar na placa | [APK, assinatura, provisionamento e atualização](Android/README.md) |
| Configurar a nuvem do app em um projeto próprio | [Firebase, regras e variáveis](Documentacao/FIREBASE.md) |
| Usar a caixa no dia a dia | [Wi-Fi, busca, clipes, fila, letras e Biblioteca](Documentacao/USO.md) |
| Reproduzir os testes de código | [Validação e roteiro de bancada](Validacao/STATUS_REV_H.md) |

`app/` contém o código Android, JavaScript e Python do LomaTunesBox, com os recursos e as dependências declaradas. `Placa/` contém o perfil da ROCK 2F e o utilitário de provisionamento.

A instalação usa a imagem oficial do Android da Radxa, o SDK indicado no guia e um APK gerado com a chave particular da caixa. Para o desenho 3D, use as peças desta revisão e a arte do Canva como referência de formato.

A [Rev G com ROCK 5C](Documentacao/BOM_REV_G.md) fica registrada como revisão anterior.
