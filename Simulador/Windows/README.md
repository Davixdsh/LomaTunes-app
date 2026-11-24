# LomaTunesBox no Windows

Este simulador testa o protocolo básico de áudio. As quatro abas atuais, o catálogo, as buscas salvas e as letras são testados no [firmware ESP32-S3 executado no QEMU](../../Firmware/esp32s3/qemu/README.md).

Use o **LomaTunes instalado num Android real** e rode a caixa virtual no PC. O simulador tem as abas Tocando, Buscar, Salvas e Configurações. Ele recebe áudio pelo protocolo da caixa, reproduz pelo computador e grava arquivos WAV na pasta `dados`, que representa o microSD.

O simulador executa uma implementação para PC do protocolo e da interface. O firmware ESP32‑S3 e os testes elétricos da tela, do toque, do amplificador e da bateria ficam para o protótipo.

## Rodar

1. Tenha o **Node.js 20 ou mais recente** no Windows. O arquivo `Iniciar.bat` procura o Node no PATH e em `C:\Node\node.exe`. Também dá para executar `node servidor.mjs` nesta pasta.
2. Coloque o PC e o Android na mesma rede Wi‑Fi privada. Abra `Iniciar.bat` e acesse **http://127.0.0.1/** no navegador do PC. Mantenha a janela do simulador aberta.
3. No painel do PC, escolha **Configurações → Gerar código**. Anote o IP exibido para a interface Wi‑Fi e o código de seis dígitos. Se aparecerem IPs de VPN ou adaptadores virtuais, use o da sua rede doméstica.
4. No Android com o build recente da branch `LomaTunesBox`, abra **Perfil → LomaTunesBox** e informe o IP e o código. Mantenha o app aberto para responder a buscas. O APK precisa incluir o módulo nativo da caixa.
5. No PC, clique em **Ativar som**. Use **Buscar** no painel ou envie uma faixa pelo menu do Android.

O app usa TCP na porta **80**. Se a conexão for bloqueada, confira o IP e permita o Node.js nas redes privadas pelo Firewall do Windows. O painel abre pelo próprio PC e as requisições Android usam o IP da rede Wi‑Fi. [Guia do Firewall do Windows](https://support.microsoft.com/pt-br/windows/security/firewall/risks-of-allowing-apps-through-windows-firewall)

## Teste de ponta a ponta

1. Na aba **Buscar** do PC, procure uma música e abra um resultado. O Android consulta o catálogo, decodifica o áudio e envia blocos ao PC.
2. Durante o envio, abra **Configurações → Simular queda do Wi-Fi**. O som segue enquanto houver dados recebidos. Use **Restaurar conexão** para permitir a retomada. Se o app já encerrou o envio, escolha a mesma faixa no Android de novo. Enquanto o arquivo temporário estiver aberto, o app pode continuar do ponto anterior.
3. Aguarde **Faixa salva no microSD virtual**. Com o celular desconectado, abra a faixa em **Salvas**. Reinicie o simulador e toque de novo para conferir a persistência.
4. Com o player parado, **Teste de tela e som** exibe barras de cores e toca um tom curto no PC.

O diretório `dados` é criado ao iniciar e deve ter permissão de gravação. Ele guarda os WAVs, os títulos e o pareamento. A busca de músicas e a obtenção de faixas novas usam a internet do Android. A biblioteca local fica disponível mesmo com o celular desconectado.

## Teste automatizado

Nesta pasta, rode `node --test simulador.test.mjs`. O teste usa um áudio sintético pelo protocolo do Android, com pareamento, busca, envio em blocos, perda de conexão, recuperação e gravação WAV.
