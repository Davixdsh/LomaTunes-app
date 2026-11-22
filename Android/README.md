# Instalar e manter o Android dedicado

O projeto do app está em [`app/`](../app). O APK dedicado usa o identificador `com.lomatunes.app.box`, a atividade `com.lomatunes.app.MainActivity` e o administrador `com.lomatunes.app.LomaKioskAdmin`. A Rev H usa a ROCK 2F com a imagem oficial Android 13. Primeiro [prepare a placa](../Placa/README.md).

## Gerar o APK para instalação

O projeto usa Node.js com npm, Java 17, Android SDK Platform 34, Build Tools 34.0.0 e NDK 26.1.10909125. A versão Python empacotada pelo Chaquopy é 3.10. Instale os componentes Android pelo SDK Manager e configure `ANDROID_HOME` ou um `app/android/local.properties` local com `sdk.dir`. Consulte a [documentação do Android SDK](https://developer.android.com/tools).

Na pasta `app`, instale as dependências:

```sh
npm ci
```

Crie uma chave exclusiva do aparelho com o `keytool` do JDK ou pelo Android Studio. A chave e as senhas ficam fora do repositório. Copie os parâmetros de [gradle.properties.exemplo](../Placa/gradle.properties.exemplo) para o `gradle.properties` da sua conta em `~/.gradle` no Linux ou em `%USERPROFILE%\.gradle` no Windows. No caminho da chave no Windows, use barras `/`.

Em `app/android`, gere o release com:

```sh
./gradlew :app:assembleRelease -PlomaKiosk=true
```

No Windows, execute `gradlew.bat :app:assembleRelease -PlomaKiosk=true`. O caminho padrão para o utilitário é `app/android/app/build/outputs/apk/release/app-release.apk`, relativo à raiz do repositório. Use `--apk` se o arquivo estiver em outra pasta. Preserve o pacote e a chave de assinatura nas atualizações.

## Provisionar pela primeira vez

Na raiz do repositório, liste as conexões e execute o provisionamento com o número de série da placa:

```sh
python Placa/preparar.py listar
python Placa/preparar.py --serial SERIE_DA_PLACA provisionar
```

O script usa o `aapt` para conferir o pacote, o tipo de APK e se há bibliotecas para a arquitetura da ROM. Se `adb` ou `aapt` estiverem fora do PATH, passe `--adb` e `--aapt` com caminhos para os executáveis. No Windows, use aspas em caminhos com espaços e execute `py -3` no lugar de `python` se necessário.

O script instala o APK, aplica o Device Owner ao usuário 0, abre a caixa e verifica se o Android registrou o LomaTunes como Home e se o modo Lock Task aparece como ativo. Em caso de recusa do fabricante ao ativar o Device Owner, anote a saída do ADB e confira a ROM, o usuário principal e as contas do Android. A caixa não pode assumir o gerenciamento de um dispositivo que já tenha outro proprietário.

Para usar o utilitário com o hardware da Rev G, acrescente `--perfil rock5c` antes da ação.

## Atualizar e confirmar a reinicialização

```sh
python Placa/preparar.py --serial SERIE_DA_PLACA atualizar --apk CAMINHO_DO_APK
adb -s SERIE_DA_PLACA reboot
python Placa/preparar.py --serial SERIE_DA_PLACA verificar
```

Espere a placa ligar antes do último comando. O utilitário devolve código `0` quando confirma proprietário, Home e bloqueio, `2` se ainda falta um desses estados e `1` se a operação falhar. Se o Android rejeitar a assinatura ou a versão do APK, gere o release com a chave registrada e uma versão compatível.

O Android aplica a política local de quiosque. O [roteiro de bancada](../Validacao/STATUS_REV_H.md) inclui os testes de toque, teclas do sistema e persistência do Wi-Fi.

- [Dispositivos Android dedicados](https://developer.android.com/work/dpc/dedicated-devices/cookbook)
- [Modo Lock Task](https://developer.android.com/work/dpc/dedicated-devices/lock-task-mode)
- [Assinatura de apps Android](https://developer.android.com/studio/publish/app-signing)
