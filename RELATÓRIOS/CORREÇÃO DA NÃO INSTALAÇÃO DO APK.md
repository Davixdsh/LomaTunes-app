# Diagnóstico da não instalação do APK em Android TV/Google TV

**Data:** 13/08/2026  
**Projeto:** LomaTunes  
**APK analisado:** `/workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk`  
**Package:** `com.lomatunes.app`  
**Version name:** `1.0.17`  
**Version code:** `19`  
**Dispositivo Android TV/Google TV:** não conectado a este Codespace durante esta investigação; modelo, API, ABI e lista de features não puderam ser obtidos.  
**AVD de referência:** `LomaTunes_Test`, Android 34, `x86_64`, conforme o teste anterior documentado no projeto.

## 1. Resumo executivo

A investigação estática do APK foi concluída. O APK é íntegro, assinado com V2, contém as bibliotecas `arm64-v8a` necessárias e instala/executa no AVD Android 34 `x86_64`, conforme confirmado anteriormente.

Não foi possível determinar o **erro exato do PackageManager da TV física** nesta sessão porque não há dispositivo Android conectado ao ADB. Portanto, não seria correto afirmar que a TV recusou o APK por ABI, SDK, feature ou assinatura sem capturar o `INSTALL_FAILED_*` do aparelho.

Foram identificados três bloqueadores concretos possíveis, todos introduzidos como diferenças entre as versões antigas e a 1.0.17:

1. **Assinatura diferente das versões antigas:** a 1.0.17 foi assinada com um certificado diferente de 1.0.13/1.0.14. Se uma versão antiga estiver instalada na TV, a atualização pode falhar com `INSTALL_FAILED_UPDATE_INCOMPATIBLE`. Um AVD limpo não reproduz esse problema.
2. **ABIs 32-bit removidas:** versões antigas continham `armeabi-v7a`, `arm64-v8a`, `x86` e `x86_64`; a 1.0.17 contém somente `arm64-v8a` e `x86_64`. Uma TV com Android 32-bit, mesmo usando SoC ARM de 64 bits, pode retornar `INSTALL_FAILED_NO_MATCHING_ABIS`.
3. **`minSdk` elevado:** versões antigas usavam API 23; a 1.0.17 exige API 24. Uma TV com Android API 23 ou inferior pode retornar `INSTALL_FAILED_OLDER_SDK`.

As features inferidas por permissões também foram encontradas: `RECORD_AUDIO` implica `android.hardware.microphone`, e o `aapt` infere `android.hardware.faketouch` como feature padrão. Elas são problemas reais de compatibilidade/filtro para TV, mas aparecem também nas versões antigas e não explicam sozinhas uma regressão específica da 1.0.17. Além disso, a ausência de `LEANBACK_LAUNCHER` explica a não aparição no launcher da TV, não uma falha comprovada de instalação por ADB.

**Nenhuma alteração em código, Gradle, Manifest, configuração ou bibliotecas foi aplicada.**

## 2. Comandos e ambiente utilizados

SDK usado:

```text
/home/codespace/android-sdk
```

Ferramentas disponíveis:

- Build Tools `34.0.0`:
  - `aapt`
  - `apksigner`
  - `zipalign`
- `apkanalyzer` do SDK Command-line Tools
- `unzip`, `zipinfo`, `sha256sum`
- ADB em `/home/codespace/android-sdk/platform-tools/adb`

O `adb` não estava no `PATH`, por isso foi usado o caminho absoluto do SDK. O servidor ADB iniciou, mas não havia nenhum dispositivo:

```text
$ /home/codespace/android-sdk/platform-tools/adb devices -l
List of devices attached
```

O comando de instalação equivalente ao solicitado foi executado:

```bash
/home/codespace/android-sdk/platform-tools/adb install -r -d -g \
  /workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk
```

Resultado real nesta sessão:

```text
adb: no devices/emulators found
```

Antes da tentativa também foi tentado limpar o logcat:

```bash
/home/codespace/android-sdk/platform-tools/adb logcat -c
```

Como não havia dispositivo, o ADB ficou aguardando até o limite do comando:

```text
- waiting for device -
```

A captura posterior também não pôde produzir logcat da TV:

```text
- waiting for device -
```

Assim, **não existe nesta sessão um `PackageManager`/`PackageInstaller` da TV para fornecer `INSTALL_FAILED_*` ou `pm list features`**.

## 3. Integridade, assinatura e metadados do APK

### 3.1 Comandos

```bash
unzip -t builds/LomaTunes-v1.0.17.apk
sha256sum builds/LomaTunes-v1.0.17.apk
/home/codespace/android-sdk/build-tools/34.0.0/apksigner verify \
  --verbose --print-certs builds/LomaTunes-v1.0.17.apk
/home/codespace/android-sdk/build-tools/34.0.0/zipalign -c -p -v 4 \
  builds/LomaTunes-v1.0.17.apk
```

### 3.2 Resultados

```text
No errors detected in compressed data of builds/LomaTunes-v1.0.17.apk.

SHA-256:
6df49ac08a65ea1eb6768c5e4b3ea50c05f1057acc0129045e8cfa1689b99532

Verifies
Verified using v1 scheme (JAR signing): false
Verified using v2 scheme (APK Signature Scheme v2): true
Verified using v3 scheme (APK Signature Scheme v3): false
Verified using v4 scheme (APK Signature Scheme v4): false

Verification succesful
```

Certificado da 1.0.17:

```text
Signer #1 certificate DN: CN=Android Debug, OU=Android, O=Unknown, L=Unknown, ST=Unknown, C=US
Signer #1 certificate SHA-256 digest:
fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c
```

Conclusão: o APK não está corrompido como ZIP, está alinhado e a assinatura V2 é criptograficamente válida. A assinatura é de debug, não de distribuição, mas isso não impede uma instalação local limpa.

## 4. Manifest completo do APK

Foram executados:

```bash
/home/codespace/android-sdk/build-tools/34.0.0/aapt dump badging \
  builds/LomaTunes-v1.0.17.apk
/home/codespace/android-sdk/cmdline-tools/latest/bin/apkanalyzer manifest print \
  builds/LomaTunes-v1.0.17.apk
/home/codespace/android-sdk/build-tools/34.0.0/aapt dump xmltree \
  builds/LomaTunes-v1.0.17.apk AndroidManifest.xml
/home/codespace/android-sdk/cmdline-tools/latest/bin/apkanalyzer manifest permissions \
  builds/LomaTunes-v1.0.17.apk
```

### 4.1 SDK, package e versão

```text
package: name='com.lomatunes.app' versionCode='19' versionName='1.0.17'
platformBuildVersionCode='34'
compileSdkVersion='34'
sdkVersion:'24'
targetSdkVersion:'34'
```

O Manifest binário confirma:

```xml
<uses-sdk
    android:minSdkVersion="24"
    android:targetSdkVersion="34" />
```

### 4.2 Permissões declaradas

O Manifest final contém as permissões declaradas pelo projeto e adicionadas por dependências:

```text
android.permission.INTERNET
android.permission.MODIFY_AUDIO_SETTINGS
android.permission.READ_EXTERNAL_STORAGE
android.permission.RECORD_AUDIO
android.permission.SYSTEM_ALERT_WINDOW
android.permission.VIBRATE
android.permission.WRITE_EXTERNAL_STORAGE
android.permission.ACCESS_NETWORK_STATE
com.lomatunes.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION
```

A permissão dinâmica interna também é declarada no próprio APK:

```xml
<permission
    android:name="com.lomatunes.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"
    android:protectionLevel="0x2" />
<uses-permission
    android:name="com.lomatunes.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION" />
```

### 4.3 Features explícitas e inferidas

Não existe `<uses-feature>` explícito no XML binário do APK.

Entretanto, o resultado de `aapt dump badging`, que aplica as regras de features implícitas, foi:

```text
feature-group: label=''
  uses-feature: name='android.hardware.faketouch'
  uses-implied-feature: name='android.hardware.faketouch'
    reason='default feature for all apps'
  uses-feature: name='android.hardware.microphone'
  uses-implied-feature: name='android.hardware.microphone'
    reason='requested android.permission.RECORD_AUDIO permission'
```

Interpretação:

- `android.hardware.faketouch`: o `aapt` o infere como requisito padrão de aplicativos que não declaram o contrário.
- `android.hardware.microphone`: é inferido por causa de `android.permission.RECORD_AUDIO`.
- `android.hardware.touchscreen`: **não apareceu** no `aapt dump badging` nem no Manifest binário como feature exigida.
- `android.hardware.audio_output`: **não apareceu** como feature exigida.
- `android.software.leanback`: **não está declarado**.
- Não foram encontradas features de câmera, telefonia, GPS, NFC, sensores, Wi-Fi ou Bluetooth no APK.

A documentação oficial do Android informa que TVs normalmente não oferecem touchscreen, `faketouch` ou hardware de microfone. Também informa que `RECORD_AUDIO` implica `android.hardware.microphone` e recomenda declarar a feature como `required="false"` quando o app puder funcionar sem ela.

Isso constitui um risco real de filtragem/incompatibilidade em TV. Porém, essas mesmas duas inferências (`faketouch` e `microphone`) existem em 1.0.6, 1.0.7, 1.0.10, 1.0.13 e 1.0.14. Logo, elas não foram introduzidas pela 1.0.17.

### 4.4 Application e componentes

```xml
<application
    android:name="com.lomatunes.app.MainApplication"
    android:label="@string/app_name"
    android:icon="@mipmap/ic_launcher"
    android:roundIcon="@mipmap/ic_launcher_round"
    android:allowBackup="true"
    android:extractNativeLibs="false"
    ...>
```

Atividade principal:

```xml
<activity
    android:name="com.lomatunes.app.MainActivity"
    android:exported="true"
    android:launchMode="singleTask"
    android:configChanges="keyboard|keyboardHidden|orientation|screenSize|screenLayout|uiMode"
    android:windowSoftInputMode="adjustResize">
```

Não há no APK:

- `android:screenOrientation` explícito;
- `android:resizeableActivity` explícito;
- `android:banner` explícito.

A ausência desses atributos não é um erro de parsing/instalação por si só.

### 4.5 Intent filters e launcher

Launcher normal:

```xml
<intent-filter>
    <action android:name="android.intent.action.MAIN" />
    <category android:name="android.intent.category.LAUNCHER" />
</intent-filter>
```

Deep link:

```xml
<intent-filter>
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data android:scheme="com.lomatunes.app" />
    <data android:scheme="exp+lomatunes-mobile" />
</intent-filter>
```

Não há:

```xml
<category android:name="android.intent.category.LEANBACK_LAUNCHER" />
```

Consequências separadas:

| Situação | Resultado |
|---|---|
| `MAIN` + `LAUNCHER` | Launcher Android comum pode identificar a atividade. |
| `MAIN` + `LEANBACK_LAUNCHER` | Launcher Android TV pode identificar a atividade como launcher de TV. |
| Ausência de `LEANBACK_LAUNCHER` | Pode impedir a exibição no launcher/home da TV e a identificação como app de TV no Google Play. |
| Ausência de `LEANBACK_LAUNCHER` | Não prova falha de instalação por ADB. |
| Ausência de `LEANBACK_LAUNCHER` | Não impede, por si só, `adb shell am start -n com.lomatunes.app/.MainActivity`, se o pacote estiver instalado. |

Portanto, “não aparece no launcher” e “não instala” são problemas diferentes.

## 5. Compatibilidade Android TV/Google TV

O APK não está identificado no Manifest como app de TV porque não declara:

```xml
<uses-feature
    android:name="android.software.leanback"
    android:required="false" />
```

Também não declara touchscreen opcional:

```xml
<uses-feature
    android:name="android.hardware.touchscreen"
    android:required="false" />
```

Nem declara explicitamente as features de TV incompatíveis como opcionais:

```xml
<uses-feature android:name="android.hardware.faketouch" android:required="false" />
<uses-feature android:name="android.hardware.microphone" android:required="false" />
```

### Comparação objetiva possível sem a TV

Como `adb shell pm list features` não pôde ser executado, a coluna da TV permanece pendente:

| Feature/requisito observado no APK | Origem | Feature da TV nesta sessão | Compatibilidade conclusiva |
|---|---|---|---|
| `android.hardware.faketouch` | Inferida por `aapt` como padrão | Não obtida; TVs padrão normalmente não suportam | Pendente; risco de filtro/incompatibilidade |
| `android.hardware.microphone` | Inferida por `RECORD_AUDIO` | Não obtida; TVs padrão normalmente não suportam | Pendente; risco de filtro/incompatibilidade |
| `android.hardware.touchscreen` | Não presente no badging | Não obtida | Não há requisito `true` comprovado no APK |
| `android.hardware.audio_output` | Não presente | Não obtida | Nenhum requisito de feature comprovado |
| `android.software.leanback` | Não declarado | Não obtida | Não é requisito; falta identificação de app TV |
| `arm64-v8a` | ABI nativa presente | Não obtida | Compatível se a TV expõe ABI arm64 |
| `x86_64` | ABI nativa presente | Não obtida | Compatível se o dispositivo expõe ABI x86_64 |
| API 24 | `minSdkVersion=24` | Não obtida | Compatível somente se API >= 24 |

Referências oficiais consultadas:

- [`<uses-feature>`](https://developer.android.com/guide/topics/manifest/uses-feature-element)
- [Create and run a TV app](https://developer.android.com/training/tv/get-started/create)
- [Handle TV hardware](https://developer.android.com/training/tv/get-started/hardware)
- [Chaquopy 17.0 — ABIs e minSdk](https://chaquo.com/chaquopy/doc/current/android.html)

## 6. ABI e bibliotecas nativas

### 6.1 Inventário

Comando:

```bash
unzip -Z1 builds/LomaTunes-v1.0.17.apk | grep '^lib/.*\\.so$' | sort
```

Resultado resumido:

```text
lib/arm64-v8a/  55 bibliotecas .so
lib/x86_64/     55 bibliotecas .so
lib/armeabi-v7a/ 0
lib/x86/         0
```

Os nomes-base das 55 bibliotecas são idênticos entre `arm64-v8a` e `x86_64`. Não existe uma biblioteca presente em uma dessas duas arquiteturas e ausente na outra.

### 6.2 Componentes verificados

As bibliotecas necessárias de todos os componentes principais estão presentes nas duas ABIs incluídas:

- Chaquopy:
  - `libchaquopy_java.so`
  - `libpython3.10.so`
  - bibliotecas Chaquopy de OpenSSL e SQLite
- Expo AV:
  - `libexpo-av.so`
- Expo Modules Core:
  - `libexpo-modules-core.so`
- React Native:
  - `libreactnativejni.so`
  - `librninstance.so`
  - bibliotecas Fabric/React C++/JNI
- Hermes:
  - `libhermes.so`
  - `libhermes_executor.so`
  - `libhermesinstancejni.so`
- React Native Screens:
  - `librnscreens.so`
- Runtime e dependências:
  - `libc++_shared.so`
  - `libfbjni.so`
  - `libfolly_runtime.so`
  - `libglog.so`
  - `libyoga.so`
  - demais bibliotecas listadas no inventário

Foi feita identificação ELF de todas as 55 bibliotecas ARM64. Todas retornaram:

```text
ELF 64-bit LSB shared object, ARM aarch64
```

Conclusão ABI:

- Não foi encontrado `.so` incompatível dentro de `lib/arm64-v8a/`.
- Não existe lacuna interna entre as bibliotecas ARM64.
- A ABI pode ser incompatível com a TV somente se o **Android instalado na TV** não oferecer `arm64-v8a`.
- Ter um processador ARM físico não garante que o sistema operacional da TV seja 64-bit. Uma TV pode possuir SoC ARM64 e expor apenas `armeabi-v7a` ao Android.

A redução de ABIs foi uma alteração real entre versões:

| APK | ABIs | `.so` por ABI |
|---|---|---:|
| 1.0.6 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 |
| 1.0.7 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 |
| 1.0.10 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 |
| 1.0.13 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 |
| 1.0.14 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 |
| 1.0.17 | `arm64-v8a`, `x86_64` | 55 |

A documentação do Chaquopy 17.0 explica essa alteração: Python 3.12 ou mais recente suporta apenas 64-bit; a documentação também informa que o projeto precisa de `minSdk >= 24`. O APK final usa Python 3.10, mas a configuração atual foi restringida a 64-bit.

## 7. Comparação com versões anteriores

Foram analisados os APKs presentes em `builds/` sem instalar nenhum deles:

- `LomaTunes-v1.0.6.apk`
- `LomaTunes-v1.0.7.apk`
- `LomaTunes-v1.0.10.apk`
- `LomaTunes-v1.0.13.apk`
- `LomaTunes-v1.0.14.apk`
- `LomaTunes-v1.0.17.apk`

### 7.1 Manifest e permissões

Os APKs antigos e o 1.0.17 têm o mesmo conjunto funcional de permissões, a mesma atividade principal e os mesmos intent filters relevantes:

- package: `com.lomatunes.app`
- atividade: `com.lomatunes.app.MainActivity`
- `MAIN` + `LAUNCHER`
- deep link `VIEW` + `DEFAULT` + `BROWSABLE`
- sem `LEANBACK_LAUNCHER`
- sem declaração explícita de `android.software.leanback`
- sem declaração explícita de `android.hardware.touchscreen` opcional
- inferências `faketouch` e `microphone` em todos os APKs

Assim, essas features não são uma mudança exclusiva da 1.0.17.

### 7.2 SDK e versão

| APK | Version code | Version name | minSdk | targetSdk |
|---|---:|---|---:|---:|
| 1.0.6 | 1 | 1.0.0 | 23 | 34 |
| 1.0.7 | 1 | 1.0.0 | 23 | 34 |
| 1.0.10 | 1 | 1.0.10 | 23 | 34 |
| 1.0.13 | 14 | 1.0.13 | 23 | 34 |
| 1.0.14 | 14 | 1.0.14 | 23 | 34 |
| 1.0.17 | 19 | 1.0.17 | 24 | 34 |

A mudança `minSdk 23 -> 24` é um bloqueador determinístico para qualquer TV com API 23 ou menor.

### 7.3 Assinatura: diferença crítica

Digests de certificado observados:

| APK | Certificado SHA-256 |
|---|---|
| 1.0.6 | `1e61cc5303b75eeb4afe6f0fec0e596956f588acbf38c180cf337dec253b4fa5` |
| 1.0.7 | `1e61cc5303b75eeb4afe6f0fec0e596956f588acbf38c180cf337dec253b4fa5` |
| 1.0.10 | `1e61cc5303b75eeb4afe6f0fec0e596956f588acbf38c180cf337dec253b4fa5` |
| 1.0.13 | `3e87fe96a51a4bf541419e4af58077fec9debdab398565502a5bd7a1d563c2be` |
| 1.0.14 | `3e87fe96a51a4bf541419e4af58077fec9debdab398565502a5bd7a1d563c2be` |
| 1.0.17 | `fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c` |

Todos verificam V2, mas **não usam a mesma chave**.

Se a TV possui 1.0.13 ou 1.0.14 instalada e o usuário tenta instalar 1.0.17 como atualização, o Android deve considerar o pacote incompatível pela assinatura, mesmo que o package e o versionCode sejam válidos. O comando `-d` só permite downgrade de versão; ele não ignora incompatibilidade de certificado.

Esse é um motivo forte para a diferença “AVD instala / TV não instala” quando o AVD estava limpo e a TV já tinha uma versão antiga.

## 8. Causas investigadas e classificação

| Causa | Evidência | Status |
|---|---|---|
| APK corrompido/ZIP inválido | `unzip -t` sem erros | **Descartada** |
| Assinatura V2 inválida | `apksigner`: V2 `true` | **Descartada** |
| Package incorreto | package é `com.lomatunes.app` | **Descartada** |
| MainActivity ausente | `launchable-activity` aponta para `com.lomatunes.app.MainActivity` | **Descartada** |
| Tamanho aproximado de 71 MB | arquivo íntegro e tamanho normal para RN + Python | **Descartada como causa isolada** |
| `minSdk` incompatível | APK exige 24; API da TV não foi obtida | **Pendente; bloqueador se TV API 23 ou inferior** |
| ABI incompatível | apenas ARM64/x86_64; ABI da TV não foi obtida | **Pendente; bloqueador se TV for 32-bit** |
| Atualização com certificado diferente | certificado 1.0.17 difere do 1.0.14 | **Pendente no dispositivo; bloqueador se versão antiga estiver instalada** |
| `RECORD_AUDIO` -> microphone | comprovado pelo `aapt` | **Risco de filtro TV; presente também nas versões antigas** |
| `faketouch` implícito | comprovado pelo `aapt` | **Risco de filtro TV; presente também nas versões antigas** |
| `LEANBACK_LAUNCHER` ausente | comprovado no Manifest | **Problema de launcher/identificação TV, não prova falha de instalação ADB** |
| `android.hardware.touchscreen` exigido | não apareceu no badging | **Não comprovado** |
| `android.hardware.audio_output` exigido | não apareceu no badging | **Descartado como requisito declarado** |
| Hermes/React Native/Expo AV/Chaquopy `.so` ausente em ARM64 | 55/55 bibliotecas correspondentes e ELF AArch64 | **Descartado para uma TV arm64** |

## 9. Causa exata: conclusão responsável

### O que foi comprovado

O pacote 1.0.17 mudou em relação às versões antigas em três aspectos capazes de impedir uma instalação em determinados dispositivos:

1. assinatura do APK;
2. ABIs incluídas;
3. `minSdk`.

A assinatura diferente é especialmente importante em uma instalação sobre uma versão antiga já existente:

```text
APK antigo 1.0.14: 3e87fe96...
APK novo 1.0.17:  fac61745...
```

### O que não pode ser afirmado sem a TV

Não há, nesta sessão, evidência para escolher entre:

- `INSTALL_FAILED_UPDATE_INCOMPATIBLE` por instalação sobre versão antiga;
- `INSTALL_FAILED_NO_MATCHING_ABIS` por TV Android 32-bit;
- `INSTALL_FAILED_OLDER_SDK` por TV API 23 ou inferior;
- filtro/recusa específica de feature pelo instalador ou loja;
- outro erro de ambiente, espaço ou política do firmware.

A tentativa real solicitada não alcançou o PackageManager porque o ADB retornou `no devices/emulators found`. Portanto, a causa exata do **dispositivo físico** permanece pendente da coleta abaixo:

```bash
adb shell getprop ro.build.version.sdk
adb shell getprop ro.product.cpu.abilist
adb shell getprop ro.product.cpu.abilist32
adb shell getprop ro.product.cpu.abilist64
adb shell pm list features
adb shell pm list packages | grep com.lomatunes.app
adb shell dumpsys package com.lomatunes.app
adb install -r -d -g /workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk
```

A instalação deve ser feita com o mesmo método que falha na TV e o resultado completo deve ser preservado.

Antes da tentativa:

```bash
adb logcat -c
```

Depois:

```bash
adb logcat -d -v threadtime | grep -E \
  'PackageManager|PackageInstaller|PackageManagerService|INSTALL_FAILED|APK|ABI|feature|leanback|touchscreen|permission|native library|parse|AndroidRuntime'
```

Interpretação direta do próximo resultado:

- `INSTALL_FAILED_UPDATE_INCOMPATIBLE`: confirmação da assinatura diferente; desinstalar o app antigo permite um teste limpo, mas remove dados. A correção permanente é assinar futuras versões com a mesma chave.
- `INSTALL_FAILED_NO_MATCHING_ABIS` ou `INSTALL_FAILED_CPU_ABI_INCOMPATIBLE`: confirmação de TV Android 32-bit/ABI incompatível. O APK atual não pode carregar as bibliotecas somente 64-bit nessa TV.
- `INSTALL_FAILED_OLDER_SDK`: confirmação de TV API 23 ou menor.
- `INSTALL_FAILED_MISSING_FEATURE`: comparar diretamente a feature indicada com `pm list features`; verificar primeiro `faketouch`/`microphone`.
- `Success`, mas não aparece no launcher: problema de `LEANBACK_LAUNCHER`/identificação de TV, não de instalação.

## 10. Correções possíveis — não aplicadas

Nenhuma correção foi aplicada porque falta o erro do dispositivo físico.

### Caso A — assinatura incompatível com versão antiga

**ARQUIVO/ORIGEM:** configuração de assinatura usada no build, atualmente relacionada a `android/app/debug.keystore` e ao bloco de assinatura do APK.  
**ALTERAÇÃO:** gerar as futuras versões com a mesma chave usada para assinar a versão instalada na TV; alternativamente, desinstalar a versão antiga antes da instalação, aceitando perda dos dados locais.  
**MOTIVO:** Android não aceita atualização de um mesmo package com certificado diferente.  
**RISCO:** trocar/usar uma chave errada pode impedir novas atualizações; desinstalar remove dados do app.  
**Confirmação necessária:** capturar o certificado da versão instalada e o `INSTALL_FAILED_UPDATE_INCOMPATIBLE` da TV.

### Caso B — TV Android 32-bit

**ARQUIVO provável:** `android/app/build.gradle`, além da configuração Chaquopy/Python.  
**ALTERAÇÃO:** não basta adicionar `armeabi-v7a` no `abiFilters`: o runtime Python e todas as bibliotecas nativas precisam existir para essa ABI. A documentação do Chaquopy 17 informa que Python 3.11 e anteriores suportam 32-bit, enquanto Python 3.12+ suporta apenas 64-bit. Seria necessário avaliar uma configuração Chaquopy/Python compatível e manter simultaneamente `arm64-v8a`.  
**MOTIVO:** o APK atual contém zero bibliotecas `armeabi-v7a`.  
**RISCO:** alterar a versão Python/Chaquopy pode afetar o empacotamento do yt-dlp, tamanho, build e funcionamento do arm64.  
**Confirmação necessária:** `ro.product.cpu.abilist*` da TV e `INSTALL_FAILED_NO_MATCHING_ABIS`.

### Caso C — TV API 23 ou inferior

**ARQUIVOS prováveis:** `android/build.gradle` e `android/app/build.gradle`.  
**ALTERAÇÃO:** não é seguro simplesmente voltar `minSdk` para 23, pois Chaquopy 17 exige `minSdk >= 24`. Seria necessário usar uma combinação de Chaquopy/Python que suporte a API desejada ou excluir formalmente esse dispositivo antigo.  
**MOTIVO:** o APK 1.0.17 declara `minSdkVersion=24`; os APKs antigos declaravam 23.  
**RISCO:** trocar Chaquopy/Python pode exigir rebuild e alterar o runtime nativo.  
**Confirmação necessária:** `getprop ro.build.version.sdk` e `INSTALL_FAILED_OLDER_SDK`.

### Caso D — filtro/launcher de Android TV

**ARQUIVO:** `android/app/src/main/AndroidManifest.xml`.  
**ALTERAÇÃO potencial:** declarar explicitamente as features opcionais para uso móvel + TV, adicionar `android.software.leanback` com `required="false"` e configurar `LEANBACK_LAUNCHER`/banner conforme o objetivo de distribuição na TV. Para `RECORD_AUDIO` e `faketouch`, marcar como opcionais somente se o aplicativo realmente funcionar sem esses recursos.  
**MOTIVO:** impedir que permissões e defaults móveis sejam tratados como requisitos de hardware da TV e permitir que o app seja identificado pelo launcher de TV.  
**RISCO:** `required="false"` não torna automaticamente a UI compatível com D-pad nem resolve ABI/minSdk/assinatura; o código precisa lidar com microfone ausente.  
**Confirmação necessária:** resultado de `pm list features`, método de instalação e logcat/erro do instalador.

## 11. Comparação com o AVD

O teste anterior documentado em `RELATÓRIOS/correção da não instalação do apk.md` informa:

```text
AVD: LomaTunes_Test
Android: 34
ABI: x86_64
adb install -r ...
Success
com.lomatunes.app/.MainActivity
Status: ok
```

Essa comparação prova apenas que:

- API 34 satisfaz `minSdk 24`;
- `x86_64` está presente no APK;
- o AVD não tinha o conflito de assinatura de uma instalação antiga, ou estava limpo;
- o APK consegue iniciar nesse ambiente.

Ela não prova compatibilidade com a ABI, API, features, certificado instalado ou política do dispositivo físico.

## 12. O que não foi alterado

Nesta investigação não foram alterados:

- `AndroidManifest.xml`;
- `app.json`;
- `app.config.js`/`app.config.ts`;
- `android/app/build.gradle`;
- `android/build.gradle`;
- `gradle.properties`;
- `package.json`;
- `eas.json`;
- código React Native;
- código Java/Kotlin;
- bibliotecas nativas;
- APKs existentes;
- versões anteriores em `builds/`.

O relatório foi criado somente em:

```text
RELATÓRIOS/CORREÇÃO DA NÃO INSTALAÇÃO DO APK.md
```

Os Markdown existentes do projeto já estavam em `RELATÓRIOS/`, com exceção do `README.md`, que permanece na raiz. Nenhum arquivo de dependência, cache ou build foi movido/apagado.

## 13. Pendências para fechar a causa

1. Conectar a TV física ao ADB por USB ou ADB pela rede.
2. Informar o modelo exato e a versão Android/Google TV, caso a conexão ADB não seja possível.
3. Capturar `ro.build.version.sdk` e as três propriedades de ABI.
4. Capturar `pm list features`.
5. Verificar se `com.lomatunes.app` já está instalado.
6. Repetir a instalação e preservar o `INSTALL_FAILED_*` completo.
7. Capturar o logcat entre `adb logcat -c` e a instalação.
8. Só depois desses dados decidir se a correção é de assinatura, ABI/minSdk, Manifest/launcher ou ambiente.

**Conclusão final desta fase:** o APK não apresenta corrupção, assinatura inválida, package inválido, `MainActivity` ausente ou bibliotecas ARM64 incompletas. A causa do aparelho físico não pode ser declarada como única sem o teste no aparelho. A diferença mais crítica já demonstrada entre 1.0.17 e as versões antigas é a combinação de certificado diferente, remoção das ABIs 32-bit e aumento do `minSdk`; qualquer uma pode explicar a instalação no AVD limpo e a recusa na TV física.
