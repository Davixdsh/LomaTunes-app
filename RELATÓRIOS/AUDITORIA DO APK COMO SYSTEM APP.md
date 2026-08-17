# AUDITORIA DO APK COMO SYSTEM APP

**Data:** 17/08/2026
**Branch:** `ytdlp`
**Package:** `com.lomatunes.app`
**APK mais recente rastreado:** `builds/LomaTunes-v1.0.24.apk`
**Escopo:** arquivos rastreados pelo Git, respeitando o `.gitignore`; nenhuma correção de código ou configuração foi aplicada.

## RESULTADO EXECUTIVO

> **Não foi encontrada evidência no projeto de que o APK esteja sendo convertido em system app.**

A hipótese compatível com as evidências é:

- o projeto gera um APK normal, assinado por certificado de desenvolvimento e instalado pelo fluxo normal do Android;
- não há código de instalação, auto-instalação, root, alteração de partição, PackageInstaller, PackageManager ou serviço de boot no projeto;
- o Manifest fonte e o Manifest final não têm atributos de aplicativo persistente, usuário compartilhado, processo privilegiado ou instalação em partição de sistema;
- o APK 1.0.24 foi validado como APK assinado V2 normal, com package, permissões, componentes e ABIs esperados;
- a classificação visual exibida depois pelo launcher da Google TV não prova `FLAG_SYSTEM` nem localização em `/system`/`/product`/`/vendor`;
- sem ADB ou diagnóstico do aparelho, não é possível afirmar o estado real do pacote na TV. A próxima investigação precisa ser feita no dispositivo/firmware/launcher.

Não foi feita nenhuma alteração para “corrigir” o comportamento.

## CAUSA ENCONTRADA

### Causa do comportamento “system app”

**Nenhuma causa dentro do projeto foi encontrada.** Não há evidência concreta de que o aplicativo possa se mover sozinho de `/data/app` para uma partição de sistema ou alterar os flags internos do PackageManager.

**Gravidade para a hipótese investigada:** não aplicável — hipótese não comprovada no projeto.

### Alterações relevantes, mas não causadoras de system app

Foram identificadas duas mudanças históricas que podem afetar instalação/atualização, mas que não transformam um APK em aplicativo de sistema:

1. **Chaquopy/yt-dlp, commit `ddb7448`**
   - adicionou runtime Python nativo;
   - alterou `minSdk` padrão de 23 para 24;
   - em versões intermediárias restringiu as ABIs a 64 bits;
   - adicionou bibliotecas `.so` de Python, OpenSSL e SQLite.
   - Isso pode causar incompatibilidade de ABI ou API em uma TV antiga, mas não altera `FLAG_SYSTEM`.

2. **Mudança de assinatura, commit `ef71d9a`**
   - o build deixou de usar EAS e passou a usar Gradle local;
   - `release` usa `signingConfigs.debug` em `android/app/build.gradle`;
   - os APKs antigos e o APK 1.0.24 podem ter certificados diferentes.
   - Isso pode impedir atualização sobre uma instalação anterior com `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, mas não cria um system app.

Esses pontos devem ser tratados como problemas independentes de compatibilidade/atualização, não como explicação para o aplicativo ser classificado como sistema.

## DEFINIÇÃO TÉCNICA USADA

Um aplicativo realmente reconhecido como sistema normalmente tem sua base no system image, por exemplo:

- `/system/app`;
- `/system/priv-app`;
- `/product/app`;
- `/product/priv-app`;
- em dispositivos compatíveis, outros diretórios de partições do system image.

O AOSP define aplicativos privilegiados como system apps localizados em diretórios `priv-app` de uma partição do system image e exige allowlist de permissões privilegiadas: [Privileged permission allowlist](https://source.android.com/docs/core/permissions/perms-allowlist).

A API `ApplicationInfo` diferencia, entre outros estados, `FLAG_SYSTEM` (aplicativo instalado na imagem do sistema) e `FLAG_UPDATED_SYSTEM_APP` (atualização de um aplicativo que já era integrante da imagem). Um APK comum instalado por usuário normalmente é tratado como pacote de usuário e fica sob `/data/app`; a confirmação definitiva exige `pm path`/`dumpsys package` no dispositivo.

Portanto, estes conceitos não são equivalentes:

- launcher mostrar o app em uma categoria chamada “sistema”;
- launcher não mostrar o app na lista usual;
- app ter uma permissão especial;
- app ser pré-instalado pelo firmware;
- PackageManager marcar `FLAG_SYSTEM` ou `FLAG_UPDATED_SYSTEM_APP`.

Somente os últimos estados, associados à origem/flags do PackageManager, sustentariam a conclusão de system app. O nome ou a categoria visual do launcher não bastam.

## INVESTIGAÇÃO DO REPOSITÓRIO

### Escopo Git e `.gitignore`

Foi executado o inventário por `git ls-files`:

- **97 arquivos rastreados**;
- working tree inicialmente limpa;
- arquivos ignorados não foram usados como fonte de evidência nem modificados;
- `.env`, `.google-token.json`, `android/local.properties`, `node_modules/`, `.build/`, `dist/` e saídas de `android/app/build/` permaneceram fora da auditoria de arquivos rastreados, conforme o `.gitignore`.

Estrutura relevante encontrada:

- Expo SDK `~51.0.0`;
- React Native `0.74.5`;
- JavaScript/React Native em `App.js` e `src/`;
- Android nativo Kotlin em `android/app/src/main/java/`;
- Gradle 8.8, AGP 8.2.1 e Kotlin Gradle plugin;
- Chaquopy 17 com Python 3.10 e `yt-dlp`;
- scripts `apk-generate.sh`, `setup-google-oauth.sh` e `update-icon.sh`;
- APKs rastreados em `builds/`;
- nenhum `app.config.js`, `app.config.ts` ou plugin Expo customizado adicional.

### Busca global por instalação e privilégio

A busca nos arquivos rastreados procurou, literal e semanticamente, por:

- `pm install`, `pm install-existing`, `PackageInstaller`, `PackageManager`;
- `adb install`, `adb push`;
- `Runtime.exec`, `ProcessBuilder`, `Runtime.getRuntime().exec`;
- `su`, root, Magisk, mount, chmod, chown, restorecon, sepolicy;
- `/system/`, `/product/`, `/system_ext/`, `/vendor/`, `/data/app/`, `/data/local/`;
- `priv-app`, `system-app`, `system_app`, `persistent`, `sharedUserId`;
- `BOOT_COMPLETED`, receivers de boot e atualização automática.

Resultado:

- nenhum mecanismo de instalação ou atualização de APK foi encontrado no código do aplicativo;
- nenhum comando ADB ou `pm` foi encontrado;
- nenhum acesso a partição de sistema foi encontrado;
- nenhum código de root, alteração de SELinux ou montagem de partição foi encontrado;
- os termos encontrados foram comentários, dependências ou operações de build sem relação com instalação no Android.

## ANDROIDMANIFEST.XML

### Manifest fonte

Arquivo analisado: `android/app/src/main/AndroidManifest.xml`.

Permissões declaradas:

```xml
android.permission.INTERNET
android.permission.MODIFY_AUDIO_SETTINGS
android.permission.READ_EXTERNAL_STORAGE
android.permission.RECORD_AUDIO
android.permission.SYSTEM_ALERT_WINDOW
android.permission.VIBRATE
android.permission.WRITE_EXTERNAL_STORAGE
```

O Manifest contém:

- `MainApplication`;
- `MainActivity`;
- `MAIN` + `LAUNCHER`;
- deep link `com.lomatunes.app` e `exp+lomatunes-mobile`;
- metadados do Expo Updates;
- nenhum `service`;
- nenhum `receiver`;
- nenhum `ContentProvider` declarado manualmente no Manifest fonte;
- nenhum componente iniciado por boot.

### Atributos investigados

Não foram encontrados no Manifest fonte:

```text
android:persistent
android:sharedUserId
android:sharedUserMaxSdkVersion
android:process
android:permission no application/activity privilegiado
android:systemUserOnly
android:directBootAware
android:installLocation
android:required
android:debuggable
android:testOnly
```

`android:exported="true"` aparece somente na Activity launcher, como esperado para uma Activity que deve ser aberta pelo launcher. `DevSettingsActivity` é `exported="false"`.

`SYSTEM_ALERT_WINDOW` é uma permissão especial relacionada a desenhar sobre outros apps. Ela não transforma o APK em system app e não coloca o pacote em uma partição do system image.

### Manifest debug

Arquivo: `android/app/src/debug/AndroidManifest.xml`.

Ele acrescenta, somente na variante debug:

- `SYSTEM_ALERT_WINDOW`;
- `usesCleartextTraffic="true"`.

Não há configuração de sistema, instalação, boot, root ou persistência. Essa configuração não altera a variante release analisada.

## CÓDIGO KOTLIN/JAVA NATIVO

Arquivos analisados:

- `MainActivity.kt`;
- `MainApplication.kt`;
- `LomaTunesPackage.kt`;
- `RemoteControlModule.kt`;
- `YtDlpModule.kt`.

### `MainActivity.kt`

Implementa uma `ReactActivity`, configura tema, controla ciclo de vida e intercepta `KeyEvent` para D-pad/controle remoto. O uso de `moveTaskToBack(false)` no tratamento do botão voltar apenas envia a Activity para segundo plano; não instala, move ou reclassifica o APK.

### `MainApplication.kt` e `LomaTunesPackage.kt`

Inicializam React Native/Expo e registram os módulos nativos de controle remoto e yt-dlp. Não usam `PackageManager`, `PackageInstaller`, `ActivityManager`, shell, root, partições ou boot.

### `RemoteControlModule.kt`

Trata códigos de teclas e envia eventos para JavaScript. Não acessa armazenamento de sistema nem executa processos.

### `YtDlpModule.kt`

Executa chamadas Python via Chaquopy em worker thread. O Python realiza busca/extração de streams; não há instalação de APK nem comandos shell no módulo.

Não existe arquivo Java rastreado e não existe módulo nativo personalizado com operação de instalação.

## REACT NATIVE / EXPO

- `app.json` define apenas nome, ícone, versão, package Android, versionCode, EAS project ID e bundle iOS.
- `android.package` é `com.lomatunes.app`.
- Não existe `app.config.js` ou `app.config.ts`.
- Não existe plugin Expo customizado que modifique Manifest ou Gradle.
- O plugin `android/react-settings-plugin/src/main/kotlin/expo/plugins/ReactSettingsPlugin.kt` implementa `apply` vazio: registra o plugin e não altera configurações.
- `android/settings.gradle` usa autolinking padrão do React Native/Expo e resolução de dependências; não injeta instalação, privilégio ou partição.
- O Manifest contém `expo.modules.updates.ENABLED=false`. Os metadados `CHECK_ON_LAUNCH=ALWAYS` e `LAUNCH_WAIT_MS=0` estão presentes, mas Updates está explicitamente desabilitado; não existe mecanismo de atualização OTA ativo capaz de instalar um APK ou torná-lo system app.

## GRADLE E PROCESSO DE BUILD

### `android/app/build.gradle`

Configurações relevantes:

```groovy
namespace 'com.lomatunes.app'
applicationId 'com.lomatunes.app'
minSdkVersion 24
targetSdkVersion 34
versionCode 26
versionName "1.0.24"
abiFilters "armeabi-v7a", "arm64-v8a", "x86_64"
```

A variante release usa:

```groovy
release {
    signingConfig signingConfigs.debug
    minifyEnabled enableProguardInReleaseBuilds
}
```

O uso da chave debug no release é uma prática inadequada para distribuição e pode quebrar atualizações sobre versões assinadas por outra chave. Não é indicador de system app.

Não existem:

- `applicationVariants` com manipulação de APK;
- tarefas `postBuild`/`doLast` que movam ou modifiquem APK;
- `zipalign`, `apksigner` ou `pm` customizados;
- `exec` para comandos de instalação;
- alteração de Manifest após o merge.

Os `providers.exec`/`.execute` encontrados em Gradle executam `node` apenas para descobrir versões e caminhos de React Native/Expo.

### `android/build.gradle`, `settings.gradle` e `gradle.properties`

Esses arquivos configuram SDK, AGP, React Native, Expo, Chaquopy, repositórios, Hermes, empacotamento e ABIs. Não configuram:

- `persistent`;
- `sharedUserId`;
- `systemUserOnly`;
- permissões privilegiadas;
- cópia para partições do sistema;
- instalação silenciosa;
- tarefas pós-build que substituam o APK.

A propriedade `reactNativeArchitectures` e o `abiFilters` controlam bibliotecas nativas empacotadas, não o status de sistema do aplicativo.

## `apk-generate.sh`

O script foi analisado integralmente, mas **não foi executado literalmente**, porque ele altera arquivos rastreados antes do build e faz operações externas.

### O que ele faz

1. carrega `.env`;
2. incrementa `version` e `versionCode` em `app.json`;
3. altera `versionName`/`versionCode` em `android/app/build.gradle`;
4. altera a versão exibida em `src/screens/Profile.js`;
5. valida `npx expo config`;
6. procura JDK 17–21;
7. baixa um Python portátil para `.build` se necessário;
8. configura `ANDROID_HOME` e pode criar `android/local.properties` ignorado;
9. executa `./gradlew --stop`;
10. executa `./gradlew :app:assembleRelease`;
11. copia o APK de `android/app/build/outputs/apk/release/app-release.apk` para `builds/`;
12. autentica no Google OAuth;
13. faz upload do APK para Google Drive, torna o arquivo público e envia link por SMTP/Gmail.

### O que ele não faz

Não há no script:

```text
adb
pm install
pm install-existing
PackageInstaller
PackageManager
su
root
Magisk
mount
/system
/product
/system_ext
/vendor
/data/app
priv-app
restorecon
sepolicy
```

O `cp` copia o artefato entre diretórios do projeto; não copia o APK para uma partição Android. `chmod 600` é aplicado ao token OAuth local. `rm`, `mv` e `sed` tratam versões, tokens e arquivos temporários. `curl` comunica-se com GitHub, Google Drive, Google OAuth e SMTP; não instala o APK no dispositivo.

Conclusão sobre o script: ele gera, copia, assina indiretamente via Gradle e faz upload do APK. Não instala o APK e não pode transformá-lo em system app.

## INSPEÇÃO DO APK 1.0.24

Ferramentas SDK localizadas e utilizadas:

- `/home/codespace/android-sdk/build-tools/34.0.0/aapt`;
- `apkanalyzer`;
- `apksigner`;
- `zipalign`.

### Identidade e SDK

Saída de `aapt dump badging`/`apkanalyzer`:

```text
package: com.lomatunes.app
versionCode: 26
versionName: 1.0.24
minSdk: 24
targetSdk: 34
compileSdk: 34
```

### Permissões

O APK final contém:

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

Não contém `INSTALL_PACKAGES`, `REQUEST_INSTALL_PACKAGES`, permissões de gerenciamento de pacotes, permissões privilegiadas ou permissões de boot.

O Manifest mesclado adiciona a permissão interna:

```text
com.lomatunes.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION
protectionLevel=0x2
```

Ela é uma permissão de assinatura para componente dinâmico não exportado, criada por biblioteca AndroidX/React Native. Não é `signature|privileged`, não coloca o APK em `priv-app` e não indica system app.

### Componentes finais

O Manifest dentro do APK contém:

- uma Activity launcher: `com.lomatunes.app.MainActivity`, `exported=true`;
- `DevSettingsActivity`, `exported=false`;
- `expo.modules.filesystem.FileSystemFileProvider`, `exported=false`;
- `androidx.startup.InitializationProvider`, `exported=false`;
- metadados normais de Expo, AndroidX e SoLoader;
- nenhum `service`;
- nenhum `receiver` de boot ou pacotes;
- nenhum provider exportado com permissão privilegiada.

A Activity tem `MAIN` + `LAUNCHER` e deep link. Não há `LEANBACK_LAUNCHER` no APK.

A lista completa de atributos suspeitos pesquisados no Manifest final não encontrou `persistent`, `sharedUserId`, `process`, `systemUserOnly`, `directBootAware`, `installLocation`, `debuggable` ou `testOnly`.

### Estrutura e ABIs

O APK 1.0.24 contém:

```text
classes.dex
classes2.dex
classes3.dex
55 bibliotecas .so em arm64-v8a
55 bibliotecas .so em armeabi-v7a
55 bibliotecas .so em x86_64
```

As bibliotecas incluem React Native, Hermes, Expo AV e Chaquopy/Python. Não há entradas ZIP com caminhos `/system`, `/product`, `/system_ext`, `/vendor`, `/data` ou `priv-app`.

Uma busca de strings nos DEX encontrou referências genéricas pertencentes a bibliotecas Android, como `/system/bin/getprop` e classes `java/lang/Runtime`; isso não é evidência de chamada feita pelo código do LomaTunes. Não foram encontrados os nomes exatos `PackageInstaller`, `PackageManager`, permissões de instalação, `BOOT_COMPLETED`, `sharedUserId`, `Magisk`, `sepolicy` ou `priv-app` nos DEX examinados.

### Assinatura

`apksigner verify --verbose --print-certs builds/LomaTunes-v1.0.24.apk`:

```text
V1: false
V2: true
V3: false
V3.1: false
V4: false
SourceStamp: false
Number of signers: 1
Certificate SHA-256: fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c
DN: CN=Android Debug, OU=Android, O=Unknown, L=Unknown, ST=Unknown, C=US
RSA 2048 bits
```

A assinatura V2 é válida. O certificado de debug não é um marcador de system app; ele apenas limita a compatibilidade de atualização com versões assinadas por certificados diferentes.

`zipalign -c -p -v 4` terminou com `Verification succesful`.

### Comparação com APK 1.0.20

O APK 1.0.20 também foi inspecionado. Ele tem o mesmo package, `minSdk=24`, `targetSdk=34`, estrutura de componentes, permissões, assinatura debug e três ABIs (`arm64-v8a`, `armeabi-v7a`, `x86_64`). A diferença observável principal é versão/versionCode.

A comparação não mostra uma configuração que apareça somente no 1.0.24 e possa convertê-lo em system app.

## HISTÓRICO GIT

Comandos executados:

```bash
git status --short
git ls-files
git log --oneline --decorate -20
git log --all -- <arquivos Android/build>
git log --all -G 'PackageInstaller|PackageManager|pm install|adb install|/system/|/product/|/vendor/|sharedUserId|persistent|priv-app|BOOT_COMPLETED|INSTALL_PACKAGES' -- .
```

A busca histórica não encontrou implementação de instalação, root ou alteração de partição. Os commits relevantes foram:

- `ddb7448`: integração Chaquopy, Python, alteração de minSdk/ABIs;
- `39131b6`: reorganização do bloco de plugin Chaquopy;
- `ef71d9a`: build Gradle local e mudança para chave debug;
- `6e3044a`: restauração de `armeabi-v7a` e Python 3.10;
- `3a8052c`, `87e2190`, `db2ef99`: atualização de versões e funcionalidades do aplicativo.

Nenhum desses commits adiciona mecanismo de system app.

## GOOGLE TV / LAUNCHER / FIRMWARE

A documentação oficial do Android TV informa que um app de TV deve declarar `CATEGORY_LEANBACK_LAUNCHER`; esse filtro identifica o app como habilitado para TV e determina sua visibilidade no launcher de TV: [Create and run a TV app](https://developer.android.com/training/tv/get-started/create).

O projeto usa `MAIN` + `LAUNCHER`, mas não usa `LEANBACK_LAUNCHER`, não declara explicitamente `android.software.leanback`, não declara touchscreen como opcional e não fornece banner TV. Isso pode afetar:

- em qual lista o launcher mostra o aplicativo;
- se o app aparece em uma área de apps de TV ou de apps sideloaded;
- como o launcher categoriza ou apresenta o ícone.

Isso é uma questão de integração com launcher/TV, não uma conversão para system app. A ausência desses elementos já existia em versões anteriores, portanto não explica uma transformação tardia do pacote.

Sem o dispositivo não foi possível verificar:

- `pm path com.lomatunes.app`;
- `dumpsys package com.lomatunes.app`;
- `ApplicationInfo.flags`;
- `sourceDir`/`publicSourceDir`;
- ABI real da TV;
- versão de firmware;
- política de kiosk/demo/MDM;
- launcher em uso;
- se o pacote foi restaurado pelo firmware ou atualizado por outro gerenciador.

Assim, a hipótese externa permanece aberta e é a única compatível com a descrição “funciona inicialmente e depois aparece como sistema” na ausência de evidência no APK/projeto. Possibilidades externas incluem launcher, firmware OEM, app manager, modo demonstração/kiosk, restauração de backup, atualização OTA ou classificação específica de apps instalados fora da loja.

## TESTES EXECUTADOS

| Comando/verificação | Resultado |
|---|---|
| `git status --short` | working tree limpa antes do relatório |
| `git ls-files` | 97 arquivos rastreados, respeitando `.gitignore` |
| `bash -n apk-generate.sh` | PASS |
| `bash -n setup-google-oauth.sh` | PASS |
| `bash -n update-icon.sh` | PASS |
| `git diff --check` | PASS antes da criação deste relatório |
| `npx expo config --json` | PASS; Expo SDK 51, package e versionCode coerentes |
| `npm run lint` | não executado com sucesso: `eslint` não está instalado/declarado |
| `npm test -- --runInBand` | não disponível: `package.json` não possui script `test` |
| compilação sintática Python em memória | PASS para os cinco arquivos Python; sem gerar `__pycache__` |
| `./gradlew :app:assembleRelease` na raiz | falhou por diretório incorreto; não era a raiz Gradle |
| `android/gradlew :app:assembleRelease --no-daemon` | falhou antes da compilação: JDK 25 incompatível (`Error resolving plugin ... > 25.0.2`) |
| `./apk-generate.sh` integral | não executado: incrementa arquivos rastreados e faz upload/email externos; executá-lo violaria a etapa sem alterações |
| `aapt dump badging` no APK 1.0.24 | PASS |
| `aapt dump xmltree` no APK 1.0.24 | PASS; Manifest final inspecionado |
| `apkanalyzer manifest/files` no APK 1.0.24 | PASS |
| `apksigner verify --verbose --print-certs` | PASS; V2 válido, certificado identificado |
| `zipalign -c -p -v 4` | PASS; `Verification succesful` |
| inspeção ZIP/DEX/ABIs | PASS; três ABIs e nenhum caminho de partição de sistema |
| ADB/instalação física | não executado; `adb` e dispositivo não disponíveis |

Não foi gerado um segundo APK limpo nesta sessão porque o build atual falha com JDK 25 e o script oficial altera versão/arquivos e realiza upload externo antes/durante o processo. Os APKs rastreados 1.0.20 e 1.0.24 foram comparados estaticamente.

## SEGUNDA AUDITORIA DIRECIONADA

Foi repetida a busca especificamente por:

- instalação automática/autoatualização;
- `PackageInstaller`/`PackageManager`;
- root, `su`, Magisk;
- caminhos `/system`, `/product`, `/vendor`, `/data/app`;
- `persistent`, `sharedUserId`, `priv-app`;
- comandos shell e `Runtime`/`ProcessBuilder`;
- plugins Expo/config plugins;
- tarefas Gradle de Manifest merge/pós-build;
- permissões privilegiadas;
- receivers de boot/package events;
- alteração do APK depois do build.

Resultado da segunda revisão: nenhum mecanismo adicional foi encontrado. As únicas ocorrências de `install` relevantes são `pip install("yt-dlp>=2024.1.0")` no Gradle, comentários de dependências e mensagens do script; não são instalação de APK no Android.

## CORREÇÃO

Nenhuma correção foi aplicada.

Motivo: não foi comprovada causa no projeto para o APK virar system app. Remover permissões, alterar Manifest, modificar o launcher ou trocar o pipeline sem evidência poderia quebrar funcionalidades existentes de controle remoto, D-pad, foco, busca, login, áudio, vídeo, HUD, Landscape/Android TV ou ABIs.

## CONCLUSÃO

1. **O APK realmente está sendo transformado em system app?**
   Não há evidência disso no APK ou no projeto. O estado real na TV não pode ser confirmado sem `pm path`/`dumpsys package`.

2. **Existe algo no código que possa causar isso?**
   Não. O código JavaScript/Kotlin não instala APK, usa PackageManager/PackageInstaller, root, shell privilegiado, partições ou boot.

3. **Existe algo no build que possa causar isso?**
   Não. Gradle apenas compila, empacota e assina. O uso de debug keystore pode causar conflito de atualização, não system app.

4. **Existe algo no Manifest que possa causar isso?**
   Não. Não há `persistent`, `sharedUserId`, `systemUserOnly`, `directBootAware`, `process` privilegiado ou permissão `signature|privileged`. `SYSTEM_ALERT_WINDOW` e a permissão dinâmica AndroidX não mudam o status do pacote.

5. **Existe algo no `apk-generate.sh` que possa causar isso?**
   Não. O script incrementa versões, executa Gradle, copia o APK e faz upload. Não usa ADB, `pm`, root ou caminhos de sistema.

6. **O comportamento provavelmente vem da Android TV/firmware/launcher?**
   É a hipótese externa compatível com as evidências disponíveis, especialmente porque launcher/categoria não equivalem a `FLAG_SYSTEM`. A ausência de `LEANBACK_LAUNCHER` também pode influenciar a apresentação na TV, mas não transforma o APK em system app.

7. **Qual é o próximo teste necessário para confirmar?**
   Com ADB no dispositivo, coletar antes e depois do comportamento:

   ```bash
   adb shell pm path com.lomatunes.app
   adb shell dumpsys package com.lomatunes.app
   adb shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.lomatunes.app
   adb shell getprop ro.product.cpu.abilist
   adb shell getprop ro.build.version.sdk
   adb shell pm list packages -s | grep com.lomatunes.app
   ```

   O resultado decisivo é `pm path`: `/data/app/...` indica instalação normal; caminho em partição de system image e flags `FLAG_SYSTEM`/`FLAG_UPDATED_SYSTEM_APP` indicariam estado de sistema. Também deve ser registrado o launcher/firmware e se o APK foi instalado limpo ou como atualização.

**Conclusão final:** não foi encontrada evidência no projeto de que o APK esteja sendo convertido em system app. A investigação deve continuar diretamente na Google TV, no PackageManager, no launcher e no firmware.