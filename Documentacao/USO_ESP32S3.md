# Instalação e uso do LomaTunesBox

O Box tem uma interface própria para ESP32-S3 e tela Kingtech PV05034H0140F-CT de 800 × 480. O LomaTunes no Android sincroniza a página inicial, a biblioteca e o perfil pela rede local. Ele também busca músicas, prepara o áudio e encontra a letra quando a caixa pede.

## Escolher o que instalar no Windows

| O que você quer fazer | Instale | Espaço livre recomendado no PC |
| --- | --- | --- |
| Rodar a caixa virtual e instalar no Android um APK compilado em outro ambiente | Python 3 e QEMU da Espressif | 2 GB |
| Compilar o APK no PC e usar a caixa virtual pronta | Git, Node.js 22, JDK 17, SDK Android, NDK e Python 3.10 | 25 GB |
| Compilar e gravar o firmware da caixa física | Git e ESP-IDF 5.4.2 com ferramentas para ESP32-S3 | 15 GB |
| Compilar APK, firmware e rodar QEMU no mesmo PC | Todas as ferramentas acima | 40 GB |

Os números são estimativas com folga para baixar dependências, compilar e manter os caches. Use o celular Android físico, conectado por Wi-Fi, no lugar do emulador Android. Reserve **1 GB livre** no celular para instalar o APK e trabalhar com o cache de áudio. Para o Box físico, comece com um **microSD de 16 GB ou 32 GB em FAT32**. WAV de 44,1 kHz, 16 bits e estéreo ocupa cerca de **10 MiB por minuto**.

No [GitHub Actions da branch LomaTunesBox](https://github.com/Davixdsh/LomaTunes-app/actions?query=branch%3ALomaTunesBox), baixe **LomaTunesBox-QEMU** em **Artifacts** da execução de firmware. Para o celular, gere o APK no ambiente Android com a chave de assinatura e a configuração do Firebase que você já usa.

## Instalar o LomaTunes no celular

Use Android 7.0 ou mais recente. Copie `app-release.apk` para o telefone, abra o arquivo e autorize a instalação pelo aplicativo que o abriu. Para instalar pelo PC, habilite **Depuração USB** no Android, conecte um cabo de dados e confirme a autorização no aparelho. Use o PowerShell com as ferramentas Android SDK Platform-Tools no PATH.

```powershell
adb devices
adb install -r "C:\caminho\para\app-release.apk"
```

Para atualizar o LomaTunes já instalado, assine o APK com a mesma chave e use um código de versão compatível. Preserve os arquivos de assinatura do seu ambiente de compilação.

### Compilar o APK localmente

1. Instale Git, Node.js 22 LTS, JDK 17 e Python 3.10. Inclua `git`, `node`, `java` e o lançador `py` no PATH. Confira o Python com `py -3.10 --version`.
2. No Android Studio, abra o **SDK Manager**. Instale **Android 14 (API 34)**, **Build-Tools 34.0.0**, **Platform-Tools** e **NDK (Side by side) 26.1.10909125**. Em **Show Package Details**, escolha as versões exatas. Defina `JAVA_HOME` para o JDK 17. Defina `ANDROID_HOME` para a pasta mostrada pelo SDK Manager. O projeto baixa seu próprio Gradle.
3. Clone a branch no PowerShell e instale as dependências.

```powershell
git clone --branch LomaTunesBox --single-branch https://github.com/Davixdsh/LomaTunes-app.git
cd LomaTunes-app\app
npm ci
Copy-Item .env.example .env.local
```

4. Para sincronizar seu perfil, histórico e playlists, preencha no `.env.local` os campos `EXPO_PUBLIC_FIREBASE_API_KEY`, `EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN`, `EXPO_PUBLIC_FIREBASE_PROJECT_ID` e `EXPO_PUBLIC_FIREBASE_APP_ID` com os valores da aplicação Web no Firebase. O Console do Firebase também permite ativar o login anônimo para visitantes. Use seu projeto de teste ou a configuração pública do LomaTunes que você já usa. Busca, áudio e cache local podem ser testados com o perfil de convidado quando a configuração estiver vazia.
5. Compile por PowerShell, a partir de `app`.

```powershell
cd android
.\gradlew.bat :app:assembleRelease -PlomaKiosk=false
```

O arquivo sai em `app/android/app/build/outputs/apk/release/app-release.apk`. Para liberar espaço no PC, você pode compilar apenas para a arquitetura do seu celular. Confira com `adb shell getprop ro.product.cpu.abilist` e, para um aparelho `arm64-v8a`, acrescente `-PreactNativeArchitectures=arm64-v8a` ao comando Gradle.

## Rodar a caixa virtual

Siga o [guia do ESP32-S3 virtual](../Firmware/esp32s3/qemu/README.md) para instalar a versão certa do QEMU, abrir o arquivo de flash e permitir que o Android alcance o PC. No teste com o celular, informe **o IPv4 do PC** no pareamento e use a porta 80. O FAT virtual tem cerca de 13 MiB. Teste com uma faixa de até um minuto em estéreo ou mais curta se já houver arquivos na imagem.

## Rodar a caixa física

1. Monte as peças conforme o [perfil da placa](PLACA_ESP32S3.md) e insira o microSD FAT32 antes de ligar.
2. Instale [ESP-IDF 5.4.2 para Windows](https://docs.espressif.com/projects/esp-idf/en/v5.4.2/esp32s3/get-started/windows-setup.html). Abra o terminal ESP-IDF, entre no diretório clonado e execute a compilação e a gravação.

```powershell
cd Firmware\esp32s3
idf.py set-target esp32s3
idf.py build
idf.py -p COM5 flash monitor
```

Troque `COM5` pela porta que aparece no Gerenciador de Dispositivos. Para gravar, use o projeto físico `Firmware/esp32s3`. Se a placa ainda não aceitar a gravação, mantenha **BOOT**, pulse **RESET** e solte **BOOT**. Feche o monitor com `Ctrl+]`.

3. Na caixa, abra **Perfil → Rede, pareamento e diagnóstico**. Toque em **Redes Wi-Fi** e escolha uma rede de 2,4 GHz da lista. Para rede protegida, digite a senha e toque em **Conectar**. Redes abertas entram direto. Volte ao painel de rede para ver o IP da caixa.

## Parear e usar

1. Ponha a caixa e o Android na mesma rede Wi-Fi privada. Na caixa, em **Perfil → Rede, pareamento e diagnóstico**, toque em **Parear celular** e anote IP e PIN de seis dígitos. No QEMU, use o IP do PC com o mesmo PIN.
2. No LomaTunes, abra **Perfil → LomaTunesBox**, digite IP e PIN e toque em **Parear**.
3. No Android, toque em **Ativar segundo plano**. Permita a notificação no Android 13 ou mais recente para ver o serviço ativo e poder desativá-lo pela própria notificação. Você pode agora sair da tela do app ou apagar a tela do telefone.
4. Faça uma busca inédita em **Busca**, escolha a faixa e abra a letra no player. O Android precisa de internet para buscar conteúdo novo. Se o Android tiver sido reiniciado ou o serviço encerrado, reabra o app e ative o segundo plano. Se o IP do Box mudar, refaça o pareamento.

| Tela da caixa | O que aparece |
| --- | --- |
| **Início** | Mais ouvidas, tocadas recentemente e artistas da conta. Deslize para ver mais. |
| **Busca** | Faixas do YouTube Music. As 24 buscas mais recentes resolvidas com sucesso são mantidas no cartão. Variações de caixa e de espaços reaproveitam a mesma consulta. |
| **Biblioteca** | Faixas do microSD, histórico e playlists sincronizadas. A tela traz até 16 itens de histórico e até 12 playlists com 15 faixas cada. |
| **Perfil** | Nome da conta ou convidado, estado da sincronização, configuração de rede e diagnóstico. |
| **Tocando agora** | Reprodução, pausa, volume, letra, fila e recomendações. Quando há marcações de tempo, o Box avança pela letra conforme a faixa toca. O Android romaniza letras em alfabetos que a fonte da caixa não cobre, como coreano, japonês e chinês. |

Após três segundos de reprodução sem interação, os controles dão espaço para a letra. Toque na tela para trazê-los de volta. Abra **Recomendações** para ver sugestões calculadas pelo Android com o mesmo serviço do Player do app. A lista fica no cartão quando a faixa é salva. Para tocar uma recomendação offline, o áudio dela também precisa estar no cartão. Tocar fora do teclado o recolhe.

O Box consulta primeiro seus arquivos locais ao pesquisar ou tocar. Uma pesquisa salva mostra os resultados mesmo quando o Android estiver indisponível. Para tocar uma faixa offline, ela precisa ter concluído o envio e aparecer em **Biblioteca → No microSD**. O histórico e as playlists armazenam a lista de faixas. O áudio de cada faixa entra no cartão na primeira reprodução concluída.

Para uma faixa nova, o Box começa a tocar após receber alguns segundos de áudio e continua enquanto houver dados recebidos, mesmo durante uma queda breve de rede. O WAV, a letra disponível, as pesquisas e o catálogo persistem após reiniciar a caixa. A primeira sincronização ocorre depois do pareamento. O Android consulta o catálogo a cada cinco minutos e só o envia quando a revisão muda ou o Box pede uma cópia. Use **Sincronizar telas** no Android para atualizar antes.

Para apagar um WAV e a letra dele, abra **Biblioteca → No microSD**, mantenha a faixa pressionada e confirme **Apagar**.

## Testar

| Teste | Como conferir |
| --- | --- |
| Telas e scroll | Abra as quatro abas. Após sincronizar uma conta com dados, deslize a tela inicial e confira o histórico, uma playlist e o nome do perfil. |
| Celular em segundo plano | Ative o serviço, bloqueie o telefone e faça uma busca inédita pelo Box. Selecione uma faixa e verifique o início do áudio e a letra. |
| Queda durante o envio | Interrompa o Wi-Fi do telefone por alguns segundos. O player segue enquanto houver áudio recebido. Ao reconectar, o envio pode retomar do último bloco gravado. |
| Cache depois de reiniciar | Espere o WAV aparecer no microSD e a letra carregar. Desconecte o telefone, reinicie a caixa, repita a busca e toque a faixa. Faça uma busca inédita e confira o aviso de celular indisponível. |
| Tela, toque e alto-falante | Com o player parado, abra **Perfil → Rede, pareamento e diagnóstico → Teste de tela e som**. Verifique as barras de cor e ouça o tom curto. |
| Cartão e alimentação | O diagnóstico mostra **microSD OK**. Confira a alimentação, a carga e a troca entre USB e bateria em bancada. |

Os [testes automatizados](../Firmware/esp32s3/qemu/README.md) exercitam pareamento, conteúdo do catálogo, toque, busca e leitura offline no ESP32-S3 virtual. O telefone físico valida a integração com os serviços de música e o modo em segundo plano. A bancada física valida o painel Kingtech, o microSD, o Wi-Fi, a bateria e o caminho elétrico do alto-falante.

Use o pareamento por HTTP somente numa rede local privada.

- [Requisitos do Android Studio e do SDK](https://developer.android.com/studio/install)
- [Tipos de serviço em primeiro plano do Android](https://developer.android.com/develop/background-work/services/fgs/service-types)
- [Documentação do ESP-IDF 5.4.2](https://docs.espressif.com/projects/esp-idf/en/v5.4.2/esp32s3/get-started/index.html)
