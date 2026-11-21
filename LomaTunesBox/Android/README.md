# Android dedicado ao LomaTunes

A atualização usa Lock Task do Android e registra a atividade do LomaTunes como Home persistente. A configuração vale para o APK da caixa (`com.lomatunes.app.box`) depois de provisionado como proprietário do aparelho. O APK normal mantém a configuração de build habitual.

## Compilar

O código para a caixa está integrado nesta branch. Trabalhe a partir da raiz do repositório. O [patch original](LomaTunesBox-RevG.patch) fica como registro da alteração sobre o commit anterior à integração (`236b506e415f397b4dfd739344eb5c5a31dd0c9a`).

Prepare um keystore particular para a caixa. Guarde os quatro valores abaixo no `gradle.properties` da sua conta, localizado em `~/.gradle` no Linux e em `%USERPROFILE%\.gradle` no Windows. Use barras `/` no caminho do Windows. Use os mesmos identificador de pacote e chave nos updates do aparelho.

```properties
lomaKioskStoreFile=/caminho/absoluto/lomatunesbox-release.jks
lomaKioskStorePassword=<senha-do-keystore>
lomaKioskKeyAlias=<alias>
lomaKioskKeyPassword=<senha-da-chave>
```

No seu ambiente Android normal, dentro da pasta `android` do app:

```sh
./gradlew :app:assembleRelease -PlomaKiosk=true
```

No Windows, use `gradlew.bat :app:assembleRelease -PlomaKiosk=true`. O release da caixa adiciona o manifesto dedicado, exige Android 11 ou posterior e usa a assinatura privada definida acima. Na ROCK 5C, use a imagem Android 12 do fabricante.

## Configurar uma vez na placa dedicada

A preparação exige um Android provisionável, sem proprietário anterior e sem contas adicionadas. A primeira instalação é técnica. Confirme que a placa, e não seu telefone, é o dispositivo conectado antes de usar o ADB.

```sh
adb devices
adb install /caminho/app-release.apk
adb shell dpm set-device-owner com.lomatunes.app.box/com.lomatunes.app.LomaKioskAdmin
adb shell am start -n com.lomatunes.app.box/com.lomatunes.app.MainActivity
```

Após o provisionamento, o app limita o Android ao pacote da caixa e registra seu Home. Valide na imagem Android final, após reiniciar, o retorno direto ao LomaTunes e o bloqueio de Home, Recentes, notificações e tentativas de abrir outro aplicativo. Guarde uma forma de manutenção física e a chave de assinatura para instalar correções.

## Conectar a internet

Em **Perfil > Internet / Wi-Fi**, digite o nome exato da rede, o tipo de segurança e a senha. O menu também aparece enquanto o perfil carrega. Há redes abertas, WPA2 pessoal e WPA3 pessoal se o adaptador suportar, com opção de rede oculta. O LomaTunes mostra a disponibilidade de internet detectada pelo Android. Redes com portal de login ou autenticação empresarial ficam para uma revisão posterior da tela de rede.

- [Modo Lock Task](https://developer.android.com/work/dpc/dedicated-devices/lock-task-mode)
- [Android como dispositivo dedicado e Home persistente](https://developer.android.com/work/dpc/dedicated-devices/cookbook)
- [Provisionamento de teste](https://developer.android.com/work/guide.html)
- [APIs do Wi-Fi e poderes do proprietário do dispositivo](https://developer.android.com/reference/android/net/wifi/WifiManager)
