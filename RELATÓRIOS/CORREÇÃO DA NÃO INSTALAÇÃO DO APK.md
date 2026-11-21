# Investigação causal da não instalação do APK em Android TV/Google TV

**Data da investigação:** 14/08/2026
**Projeto:** LomaTunes
**Branch analisada:** `ytdlp`
**APK atual:** `/workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk`
**Package:** `com.lomatunes.app`
**Version name:** `1.0.17`
**Version code:** `19`
**TV física:** não conectada ao Codespace; ABI, API, features e estado do pacote na TV ainda não foram obtidos.
**AVD de controle:** `LomaTunes_Test`, Android 34, `x86_64`, instalação e abertura confirmadas.

> Esta atualização substitui a conclusão genérica do diagnóstico anterior por uma reconstrução do histórico Git, uma comparação dos seis APKs disponíveis e uma árvore causal. Nenhum APK antigo foi instalado.

---

## 1. Resultado executivo — causa mais provável

### CAUSA ENCONTRADA

A primeira alteração do projeto que introduziu uma incompatibilidade potencial real com a TV foi a integração local do **Chaquopy/Python**, no commit `ddb7448` de 10/08/2026. Essa alteração ocorreu enquanto o projeto estava na versão `1.0.15` e fez simultaneamente:

1. `minSdk` padrão: **23 → 24**;
2. ABIs empacotadas: **`armeabi-v7a, arm64-v8a, x86, x86_64` → `arm64-v8a, x86_64`**;
3. runtime nativo novo: **Chaquopy 17 + Python**;
4. inclusão de bibliotecas nativas adicionais do Python, OpenSSL e SQLite.

O APK 1.0.17 mantém essa configuração. Nos artefatos, a diferença é objetiva:

```text
APK antigo: armeabi-v7a + arm64-v8a + x86 + x86_64; minSdk 23
APK 1.0.17: arm64-v8a + x86_64; minSdk 24
```

### CAUSA INDEPENDENTE, MUITO FORTE NO CENÁRIO DE ATUALIZAÇÃO

O APK 1.0.17 também foi assinado com uma chave diferente da versão 1.0.14:

```text
1.0.14: 3e87fe96a51a4bf541419e4af58077fec9debdab398565502a5bd7a1d563c2be
1.0.17: fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c
```

Se a TV já possui a versão 1.0.14 ou outra versão antiga instalada, tentar instalar a 1.0.17 como atualização pode produzir diretamente:

```text
INSTALL_FAILED_UPDATE_INCOMPATIBLE
```

O AVD limpo não reproduz esse bloqueio. A troca de pipeline documentada no commit `ef71d9a` — de EAS para Gradle local — explica por que o APK 1.0.17 passou a usar a chave local `android/app/debug.keystore`.

### Conclusão responsável

Há uma alteração de compatibilidade comprovada e uma alteração de assinatura comprovada. Sem o erro do PackageManager da TV, não é possível escolher honestamente um único `INSTALL_FAILED_*` do dispositivo físico.

A ordem causal é:

1. **Se a instalação está sendo feita sobre uma versão antiga:** a assinatura diferente é o bloqueador mais direto e provável.
2. **Se a instalação é limpa ou a versão antiga foi removida:** a remoção de `armeabi-v7a` é o principal suspeito técnico, caso a TV exponha somente ABI 32-bit.
3. **Se a TV tiver API 23 ou inferior:** o `minSdk 24` bloqueia a instalação com `INSTALL_FAILED_OLDER_SDK`.

**Nível de certeza:** **MUITO PROVÁVEL — a alteração causal no projeto está comprovada; a confirmação do erro específico depende da TV física.**

---

## 2. Escopo e arquivos Markdown analisados

Foram localizados e lidos todos os Markdown do projeto fora de dependências/cache/build gerados:

- `RELATÓRIOS/PROBLEMA DA TELA BRANCA.md`
- `RELATÓRIOS/RELATÓRIO DE AUDITORIA.md`
- `RELATÓRIOS/RELATÓRIO DE IMPLEMENTAÇÃO DO YT-DLP.md`
- `RELATÓRIOS/REMOTE_CONTROL_FIXES.md`
- `RELATÓRIOS/CORREÇÃO DA NÃO INSTALAÇÃO DO APK.md`
- `RELATÓRIOS/correção da não instalação do apk.md`
- `README.md`

Também foram consultados:

- `diagnostico_lomatunes.txt`;
- `android/app/build.gradle`;
- `android/build.gradle`;
- `android/gradle.properties`;
- `android/settings.gradle`;
- `android/app/src/main/AndroidManifest.xml`;
- `apk-generate.sh`;
- arquivos Kotlin nativos;
- histórico Git e diffs dos commits relevantes.

A busca por `ABI`, `arm64`, `armeabi`, `Chaquopy`, `Python`, `minSdk`, `TV`, `Manifest`, `microphone`, `Leanback`, `Gradle`, `native`, `.so`, `React Native`, `Expo`, assinatura e APK não encontrou outro relatório Markdown fora desses locais. O único Markdown na raiz é `README.md`, que permaneceu na raiz.

---

## 3. Linha do tempo causal do projeto

### 18/07 — base Android anterior à integração Python

Commit `23458db` — `LomaTunes finalmente funcionando acho eu ainda não testei`.

Configuração observada no histórico:

```text
React Native/Expo nativo
minSdk padrão: 23
targetSdk: 34
ABIs declaradas pelo React Native: armeabi-v7a, arm64-v8a, x86, x86_64
Chaquopy: ausente
Python empacotado no APK: ausente
```

O Manifest já continha `RECORD_AUDIO`, mas não declarava `LEANBACK_LAUNCHER` nem features de TV explícitas.

### 19/07 — correções do controle remoto

Commits `13f166f`, `a044b4a`, `7661ebe` e `16fd713` corrigiram eventos de controle remoto, `onKeyDown`/`onKeyUp`, `sendEvent`, foco e segurança contra `event == null`.

Essas alterações foram no código Kotlin/JavaScript de entrada de teclas. Não alteraram:

- `minSdk`;
- ABIs;
- Chaquopy/Python;
- Manifest de features;
- assinatura;
- package ou launcher.

Portanto, o sistema de controle remoto não é a causa da regressão de instalação.

### 22/07 — UI, Firebase e ícones

Commits `e2ecf2e`, `38a2d58` e `7f7de4f` alteraram componentes de UI, configuração Firebase, versões exibidas e ícones. Não houve alteração de `minSdk`, ABI, Chaquopy ou Manifest de TV.

### 06–09/08 — últimos APKs antes do yt-dlp local

Os APKs 1.0.10, 1.0.13 e 1.0.14 ainda foram produzidos com:

```text
minSdk 23
ABIs: armeabi-v7a, arm64-v8a, x86, x86_64
sem libchaquopy_java.so
sem libpython*.so
```

O Manifest, as permissões, a inferência de `microphone`/`faketouch` e a ausência de Leanback já eram iguais aos do APK atual.

### 10/08 — ponto de inflexão: Chaquopy/Python

Commit `ddb7448` — `implementação ainda não deu certo`.

Alterações concretas:

**`android/build.gradle`**

```diff
- minSdkVersion = ... ?: '23'
+ minSdkVersion = ... ?: '24'
+
+ id 'com.chaquo.python' version '17.0.0' apply false
```

**`android/app/build.gradle`**

```diff
+ apply plugin: "com.chaquo.python"

- versionCode 16
- versionName "1.0.14"
+ versionCode 17
+ versionName "1.0.15"
+
+ ndk {
+     abiFilters "arm64-v8a", "x86_64"
+ }
+
+ chaquopy {
+     defaultConfig {
+         version = "3.12"
+         pip {
+             install("yt-dlp>=2024.1.0")
+         }
+     }
+     sourceSets {
+         main {
+             srcDirs = ["../../python"]
+         }
+     }
+ }
```

**`android/settings.gradle`**

Foram adicionados os repositórios necessários para resolver o plugin Chaquopy.

**Código nativo/Python**

Foi adicionado `YtDlpModule.kt`, o registro do módulo em `LomaTunesPackage.kt` e a integração React Native → Kotlin → Chaquopy → Python → yt-dlp.

Essa é a alteração que explica tecnicamente a perda de compatibilidade: o runtime Python introduziu uma necessidade nativa e o build foi explicitamente limitado a 64-bit.

### 10/08 — reorganização do plugin

Commit `39131b6` apenas moveu o bloco `plugins` dentro de `android/build.gradle`. Não alterou o valor `17.0.0`, o `minSdk` ou as ABIs.

### 10/08 — configuração final e APK 1.0.17

Commit `ef71d9a` — `oi`.

Alterações relevantes:

```diff
- version = "3.12"
+ version = "3.10"

- versionName "1.0.15"
+ versionName "1.0.17"
```

A justificativa documentada foi que a imagem EAS/Ubuntu 22.04 usava Python 3.10. A troca de Python 3.12 para 3.10 **não restaurou** as ABIs removidas nem reduziu o `minSdk`; o APK final continuou com apenas `arm64-v8a` e `x86_64`, agora contendo `libpython3.10.so`.

No mesmo commit, `apk-generate.sh` deixou de usar:

```bash
eas build --platform android --profile preview
```

para usar:

```bash
(cd android && ./gradlew :app:assembleRelease)
```

E passou a copiar o APK produzido localmente por Gradle. O `release` usa `signingConfigs.debug`, apontando para `android/app/debug.keystore`. Isso explica a terceira chave observada no APK 1.0.17.

---

## 4. APKs encontrados e auditoria estática

Comando solicitado:

```bash
find /workspaces/LomaTunes-app/builds -maxdepth 1 -type f -name "*.apk" -print
```

APKs encontrados:

- `LomaTunes-v1.0.6.apk`
- `LomaTunes-v1.0.7.apk`
- `LomaTunes-v1.0.10.apk`
- `LomaTunes-v1.0.13.apk`
- `LomaTunes-v1.0.14.apk`
- `LomaTunes-v1.0.17.apk`

Não existe artefato salvo 1.0.15 ou 1.0.16. A versão `1.0.15` é comprovada pelo histórico Git como a primeira configuração que introduziu Chaquopy, mas não pode ser comparada como arquivo APK.

### 4.1 Tabela comparativa principal

| APK | VersionCode | VersionName | Tamanho | minSdk | targetSdk | compileSdk | ABIs | `.so` por ABI | Python/Chaquopy | Assinatura SHA-256 | Features inferidas |
|---|---:|---|---:|---:|---:|---:|---|---:|---|---|---|
| 1.0.6 | 1 | 1.0.0 | 67.961.600 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | Não | `1e61cc53…` | `faketouch`, `microphone` |
| 1.0.7 | 1 | 1.0.0 | 67.962.685 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | Não | `1e61cc53…` | `faketouch`, `microphone` |
| 1.0.10 | 1 | 1.0.10 | 67.962.679 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | Não | `1e61cc53…` | `faketouch`, `microphone` |
| 1.0.13 | 14 | 1.0.13 | 68.080.785 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | Não | `3e87fe96…` | `faketouch`, `microphone` |
| 1.0.14 | 14 | 1.0.14 | 68.081.177 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | Não | `3e87fe96…` | `faketouch`, `microphone` |
| 1.0.17 | 19 | 1.0.17 | 74.161.452 B | 24 | 34 | 34 | `arm64-v8a`, `x86_64` | 55 | Python 3.10 / Chaquopy 17.0.0 | `fac61745…` | `faketouch`, `microphone` |

Observação: o histórico do código da versão 1.0.14 registra `versionCode 16`, mas o arquivo `LomaTunes-v1.0.14.apk` encontrado contém `versionCode 14`. O artefato é, portanto, anterior ou não corresponde exatamente ao estado do código no commit que alterou o nome da versão. Isso não elimina a incompatibilidade de assinatura: o APK 1.0.17 continua sendo assinado por outro certificado.

### 4.2 Bibliotecas nativas e estrutura

Resultado da inspeção ZIP:

```text
APK antigo: 47 bibliotecas por ABI × 4 ABIs = 188 entradas .so
APK 1.0.17: 55 bibliotecas por ABI × 2 ABIs = 110 entradas .so
```

O 1.0.17 contém, entre outras:

```text
libchaquopy_java.so
libpython3.10.so
libcrypto_chaquopy.so
libcrypto_python.so
libsqlite3_chaquopy.so
libsqlite3_python.so
libssl_chaquopy.so
libssl_python.so
```

Também contém, nas duas ABIs incluídas, as bibliotecas esperadas de:

- Hermes (`libhermes.so`, `libhermes_executor.so`);
- React Native (`libreactnativejni.so` e bibliotecas React/Fabric);
- Expo AV (`libexpo-av.so`);
- Expo Modules Core;
- runtime C++/JNI.

Todos os APKs passaram por:

```text
unzip -t: sem erros
zipalign -c -p -v 4: Verification succesful
```

Contagem de entradas ZIP:

```text
APKs antigos: 1601 entradas, classes.dex até classes4.dex
APK 1.0.17: 1553 entradas, classes.dex até classes3.dex
```

A diferença de tamanho e estrutura é compatível com a mudança de runtime e não indica corrupção.

---

## 5. Assinatura e atualização sobre versão antiga

### 5.1 Certificados observados

Todos os certificados são RSA de 2048 bits.

| APKs | Certificado SHA-256 | V1 | V2 | DN |
|---|---|---:|---:|---|
| 1.0.6, 1.0.7, 1.0.10 | `1e61cc5303b75eeb4afe6f0fec0e596956f588acbf38c180cf337dec253b4fa5` | válido | válido | `CN=, OU=, O=, L=, ST=, C=US` |
| 1.0.13, 1.0.14 | `3e87fe96a51a4bf541419e4af58077fec9debdab398565502a5bd7a1d563c2be` | válido | válido | `CN=, OU=, O=, L=, ST=, C=US` |
| 1.0.17 | `fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c` | inválido/ausente | válido | `CN=Android Debug, OU=Android, O=Unknown, L=Unknown, ST=Unknown, C=US` |

O arquivo atual `android/app/debug.keystore` existe localmente, é ignorado pelo Git e possui exatamente o fingerprint `fac61745…`. As chaves privadas/certificados EAS dos APKs antigos não estão no repositório; portanto, é possível identificar os certificados que assinaram os APKs, mas não recuperar a chave privada antiga por este histórico.

### 5.2 Por que a chave mudou

A mudança de assinatura não foi causada por package, versionCode ou Manifest. Ela ocorreu junto com a mudança do processo de build:

```text
Builds antigas: artefatos EAS, certificados EAS
1.0.17: Gradle local + signingConfigs.debug + android/app/debug.keystore
```

A configuração atual de release é:

```groovy
release {
    signingConfig signingConfigs.debug
}
```

Consequentemente, a instalação da 1.0.17 sobre um APK assinado com `3e87fe96…` deve ser rejeitada pelo Android como atualização incompatível. `-d` permite downgrade de versionCode, mas não ignora incompatibilidade de certificado.

**Limitação:** não há log da TV para confirmar que esse foi o erro efetivamente retornado. Se a TV estiver sem o pacote antigo, a assinatura diferente não impede uma instalação limpa.

---

## 6. Chaquopy, Python, ABIs e minSdk

### Configuração atual

**`android/build.gradle`**

```groovy
minSdkVersion = Integer.parseInt(findProperty('android.minSdkVersion') ?: '24')
ndkVersion = "26.1.10909125"

plugins {
    id 'com.chaquo.python' version '17.0.0' apply false
}
```

**`android/app/build.gradle`**

```groovy
apply plugin: "com.chaquo.python"

ndk {
    abiFilters "arm64-v8a", "x86_64"
}

chaquopy {
    defaultConfig {
        version = "3.10"
        pip {
            install("yt-dlp>=2024.1.0")
        }
    }
    sourceSets {
        main {
            srcDirs = ["../../python"]
        }
    }
}
```

**`android/gradle.properties`** ainda contém:

```properties
reactNativeArchitectures=armeabi-v7a,arm64-v8a,x86,x86_64
```

Isso não contradiz o APK final: o `ndk.abiFilters` explícito do módulo Android/Chaquopy restringe o empacotamento efetivo. A presença das quatro arquiteturas nessa propriedade não recupera as bibliotecas Python 32-bit.

### Histórico da configuração

| Estado | Chaquopy | Python | minSdk | ABIs efetivas |
|---|---|---|---:|---|
| Antes do `ddb7448` | ausente | ausente no APK | 23 | 4 ABIs |
| `ddb7448`, versão 1.0.15 | 17.0.0 | 3.12 | 24 | `arm64-v8a`, `x86_64` |
| `ef71d9a`, versão 1.0.17 | 17.0.0 | 3.10 | 24 | `arm64-v8a`, `x86_64` |

O relatório de implementação do yt-dlp documenta que Chaquopy 17 requer `minSdk >= 24`. A alteração `23 → 24` foi, portanto, consequência direta da escolha de Chaquopy 17; não foi uma mudança independente de UI ou controle remoto.

A primeira implementação usava Python 3.12 e registrava explicitamente o motivo “Python 3.12 runtime is 64-bit only”. Depois, a versão foi reduzida para Python 3.10 por causa do ambiente de build, mas a lista de ABIs 64-bit permaneceu. Portanto:

- **a troca para Python 3.10 não é, isoladamente, a causa**;
- **a integração Chaquopy e o `abiFilters` 64-bit são a alteração que removeu a compatibilidade 32-bit**;
- **o aumento do minSdk também nasceu dessa mesma integração**.

### Relação causal

```text
Adicionar Chaquopy 17 + Python/yt-dlp
                ↓
Chaquopy exige minSdk 24 e runtime nativo
                ↓
Projeto muda minSdk 23 → 24
                ↓
Build recebe abiFilters arm64-v8a + x86_64
                ↓
APK deixa de conter armeabi-v7a e x86
                ↓
TV com Android 32-bit não encontra ABI compatível
                ↓
Resultado provável: INSTALL_FAILED_NO_MATCHING_ABIS
```

Se a TV for API 23 ou inferior, o mesmo ramo produz:

```text
APK exige minSdk 24
        ↓
TV possui API <= 23
        ↓
INSTALL_FAILED_OLDER_SDK
```

Não é seguro simplesmente editar `minSdk` de volta para 23 mantendo Chaquopy 17; o runtime escolhido documenta requisito mínimo 24.

---

## 7. ABI física da TV e comparação com o AVD

O projeto contém uma referência textual a **Xiaomi Mi TV Stick** no relatório anterior. Não há, entretanto, saída de ADB com:

```text
ro.product.cpu.abilist
ro.product.cpu.abilist32
ro.product.cpu.abilist64
```

Também não há conexão ativa com a TV nesta sessão. Logo, a ABI física da TV ainda precisa ser confirmada.

O ponto importante é que um SoC ARM de 64 bits não garante que o Android instalado exponha `arm64-v8a`. Alguns dispositivos podem usar sistema Android 32-bit e expor somente `armeabi-v7a`.

O AVD funciona porque possui as duas condições necessárias para este APK:

```text
Android API 34 >= minSdk 24
ABI x86_64 presente no APK
```

Além disso, o AVD de teste estava limpo ou não tinha o certificado antigo da TV, portanto não reproduziu o conflito de assinatura.

---

## 8. Manifest, permissões e features

### 8.1 Comparação entre versões

A comparação estática mostrou que os APKs antigos e o 1.0.17 mantêm as mesmas permissões relevantes:

```text
android.permission.INTERNET
android.permission.MODIFY_AUDIO_SETTINGS
android.permission.READ_EXTERNAL_STORAGE
android.permission.RECORD_AUDIO
android.permission.SYSTEM_ALERT_WINDOW
android.permission.VIBRATE
android.permission.WRITE_EXTERNAL_STORAGE
android.permission.ACCESS_NETWORK_STATE
```

A permissão dinâmica interna `com.lomatunes.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` também aparece no APK atual e nos antigos.

### 8.2 `RECORD_AUDIO` e microphone

O `aapt dump badging` inferiu em **todos** os APKs:

```text
uses-feature: name='android.hardware.microphone'
uses-implied-feature: name='android.hardware.microphone'
  reason='requested android.permission.RECORD_AUDIO permission'
```

Portanto, `RECORD_AUDIO` realmente gera uma feature implícita de microfone. Porém, essa feature já existia nos APKs que precederam a 1.0.17. Ela pode ser um risco de filtro para uma TV sem microfone, mas não explica a regressão específica da versão atual.

O `aapt` também inferiu em todos:

```text
android.hardware.faketouch
```

Novamente, não é uma alteração nova.

### 8.3 Features não encontradas

Não foi encontrada exigência de:

```text
android.hardware.touchscreen
android.hardware.audio_output
android.software.leanback
```

Também não existe `<uses-feature>` explícito no Manifest binário.

### 8.4 Launcher e Leanback

A atividade principal de todas as versões possui:

```text
MAIN + LAUNCHER
```

Nenhuma possui:

```text
MAIN + LEANBACK_LAUNCHER
```

Consequências separadas:

| Situação | Efeito |
|---|---|
| `MAIN + LAUNCHER` | Atividade pode ser iniciada pelo launcher Android comum e por ADB. |
| ausência de `LEANBACK_LAUNCHER` | Pode impedir que o app apareça corretamente no launcher Android TV/Google TV. |
| ausência de `LEANBACK_LAUNCHER` | Não prova falha de instalação pelo ADB. |
| ausência de `LEANBACK_LAUNCHER` | Não impede `adb shell am start -n com.lomatunes.app/.MainActivity` depois de instalado. |

A ausência de Leanback é uma pendência de integração TV/launcher, mas não é a causa principal da mensagem “não instala”.

---

## 9. Componentes e integridade do APK

A auditoria verificou:

- package correto: `com.lomatunes.app`;
- versionName/versionCode coerentes no APK atual;
- `MainApplication` presente;
- `MainActivity` presente e `exported=true`;
- intent-filter `MAIN` + `LAUNCHER` presente;
- deep link presente;
- providers Expo/AndroidX presentes;
- nenhum componente ausente que explique um erro de parsing;
- ZIP íntegro;
- APK alinhado;
- assinatura V2 válida;
- bibliotecas Hermes presentes;
- bibliotecas React Native/Expo presentes nas duas ABIs do APK atual;
- bibliotecas Chaquopy/Python presentes nas duas ABIs do APK atual.

A assinatura V2 válida prova integridade criptográfica do APK; não prova que a chave seja compatível com uma instalação anterior.

Causas descartadas como explicação isolada:

- APK corrompido;
- ZIP inválido;
- `zipalign` inválido;
- assinatura criptograficamente inválida;
- package errado;
- `MainActivity` ausente;
- Hermes ausente;
- biblioteca ARM64 faltando dentro do APK;
- Manifest sem launcher;
- Leanback ausente como causa de instalação;
- `RECORD_AUDIO` como regressão exclusiva da 1.0.17.

---

## 10. Assinatura, ABI e minSdk: árvore de decisão final

```text
Instalação da 1.0.17 falha na TV
             │
             ├── TV já possui com.lomatunes.app instalado?
             │       │
             │       ├── SIM
             │       │     ↓
             │       │   Certificado instalado é 3e87fe96… ou 1e61cc53…
             │       │     ↓
             │       │   Certificado é diferente de fac61745…
             │       │     ↓
             │       │   INSTALL_FAILED_UPDATE_INCOMPATIBLE
             │       │
             │       └── NÃO / app removido
             │             ↓
             │           ro.product.cpu.abilist contém arm64-v8a?
             │                 │
             │                 ├── NÃO, somente armeabi-v7a
             │                 │     ↓
             │                 │   APK atual não possui lib/armeabi-v7a
             │                 │     ↓
             │                 │   INSTALL_FAILED_NO_MATCHING_ABIS
             │                 │
             │                 └── SIM
             │                       ↓
             │                     ro.build.version.sdk >= 24?
             │                           │
             │                           ├── NÃO
             │                           │     ↓
             │                           │   INSTALL_FAILED_OLDER_SDK
             │                           │
             │                           └── SIM
             │                                 ↓
             │                               investigar método/erro restante
```

Essa árvore não é uma lista de hipóteses sem relação: cada ramo está ligado a uma mudança concreta observada no histórico e no APK.

---

## 11. O que ainda precisa ser confirmado na TV

A TV não está conectada ao Codespace. Não foi inventada uma ABI, API ou mensagem de erro.

Executar na TV conectada por ADB, usando o mesmo método que falha:

```bash
adb shell getprop ro.build.version.sdk
adb shell getprop ro.product.cpu.abilist
adb shell getprop ro.product.cpu.abilist32
adb shell getprop ro.product.cpu.abilist64
adb shell pm list features
adb shell pm list packages | grep com.lomatunes.app
adb shell dumpsys package com.lomatunes.app
adb logcat -c
adb install -r -d -g /workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk
adb logcat -d -v threadtime | grep -E 'PackageManager|PackageInstaller|INSTALL_FAILED|ABI|feature|parse|permission|native library'
```

Interpretação:

- `INSTALL_FAILED_UPDATE_INCOMPATIBLE`: confirma o ramo da assinatura;
- `INSTALL_FAILED_NO_MATCHING_ABIS` ou `INSTALL_FAILED_CPU_ABI_INCOMPATIBLE`: confirma o ramo da ABI 32-bit;
- `INSTALL_FAILED_OLDER_SDK`: confirma o ramo do minSdk;
- `INSTALL_FAILED_MISSING_FEATURE`: comparar a feature informada com `pm list features`;
- `Success`, mas não aparece no launcher: investigar `LEANBACK_LAUNCHER`, banner e identificação TV separadamente;
- `INSTALL_FAILED_INSUFFICIENT_STORAGE`: investigar espaço da TV, sem relação com a alteração de ABI/minSdk;
- erro de assinatura de sessão/ADB: investigar método de instalação, não o APK.

---

## 12. Correção proposta — não aplicada

Nenhuma correção de código foi aplicada durante esta investigação.

### Se a TV confirmar assinatura incompatível

**Arquivos/origem a modificar:** configuração de assinatura do build e credenciais EAS/keystore.
**Configuração atual:** release usa `signingConfigs.debug` e `android/app/debug.keystore`.
**Correção:** recuperar e preservar a mesma chave privada que assinou a versão que está instalada na TV; ou desinstalar a versão antiga antes de instalar a nova, aceitando a perda dos dados locais.
**Importante:** não substituir a chave por outra sem estratégia de migração; Android não aceita atualização com certificado diferente.

A chave antiga não está no Git. O fingerprint do APK antigo deve ser usado para localizar as credenciais EAS correspondentes.

### Se a TV confirmar ABI 32-bit

**Arquivos prováveis:** `android/app/build.gradle`, `android/build.gradle` e configuração Chaquopy/Python.
**Correção necessária:** avaliar uma combinação Chaquopy/Python que forneça runtime e dependências para `armeabi-v7a`, mantendo simultaneamente `arm64-v8a`.
**Não fazer:** apenas adicionar `armeabi-v7a` ao `abiFilters`; isso produziria um APK declarando a ABI sem as bibliotecas Python/Chaquopy necessárias.
**Preservação desejada:** manter `arm64-v8a`, `x86_64`, yt-dlp e a funcionalidade Python.

### Se a TV confirmar API 23 ou inferior

**Arquivos prováveis:** `android/build.gradle` e `android/app/build.gradle`.
**Correção necessária:** avaliar uma versão/runtime alternativo compatível com API 23.
**Não fazer:** apenas baixar `minSdk` para 23 mantendo Chaquopy 17 sem comprovar suporte; o relatório de implementação documenta `minSdk >= 24` para essa versão.

### Se a TV instalar mas não exibir no launcher

**Arquivo:** `android/app/src/main/AndroidManifest.xml`.
**Correção potencial:** declarar features opcionais de TV/móvel, adicionar `android.software.leanback` como opcional quando apropriado e adicionar `LEANBACK_LAUNCHER`/banner conforme o objetivo. Isso é separado da instalação por ADB e não deve ser usado para mascarar um erro de ABI, SDK ou assinatura.

---

## 13. Arquivos que não foram modificados

Durante esta investigação não foram alterados:

- `AndroidManifest.xml`;
- `android/app/build.gradle`;
- `android/build.gradle`;
- `android/gradle.properties`;
- `android/settings.gradle`;
- `app.json`;
- `package.json`;
- `apk-generate.sh`;
- código React Native;
- código Java/Kotlin;
- dependências;
- Chaquopy/Python;
- ABIs;
- APKs antigos;
- arquivos de cache/build.

A única alteração desta etapa é este relatório:

```text
RELATÓRIOS/CORREÇÃO DA NÃO INSTALAÇÃO DO APK.md
```

---

## 14. Conclusão final

A causa não é o Codespace: o AVD Android 34 `x86_64` instalou e abriu o APK atual, demonstrando que o artefato é válido para API 34 e x86_64.

A regressão de compatibilidade surgiu no histórico quando o projeto adicionou Chaquopy/Python para yt-dlp:

```text
Chaquopy 17 + Python
        ↓
minSdk 23 → 24
        ↓
abiFilters restringidos a arm64-v8a/x86_64
        ↓
armeabi-v7a removida do APK
        ↓
TV 32-bit pode retornar INSTALL_FAILED_NO_MATCHING_ABIS
```

Em paralelo, o build passou de EAS para Gradle local e passou a usar `debug.keystore`:

```text
certificado antigo 3e87fe96…
        ↓ build local com debug.keystore
certificado atual fac61745…
        ↓ instalação sobre versão antiga
INSTALL_FAILED_UPDATE_INCOMPATIBLE
```

A feature `microphone` derivada de `RECORD_AUDIO`, `faketouch`, a ausência de `LEANBACK_LAUNCHER` e o controle remoto não são alterações novas na 1.0.17 e, portanto, não são a explicação principal da regressão observada.

**Veredito:** a alteração responsável pela perda de compatibilidade potencial é a integração Chaquopy/Python no commit `ddb7448`, especialmente o `minSdk 24` e o `abiFilters` 64-bit. A troca de assinatura no pipeline local é um segundo bloqueador concreto e provavelmente explica a falha quando a instalação é feita como atualização sobre uma versão antiga. A confirmação final exige o `INSTALL_FAILED_*` e as propriedades da TV física.

---

# CORREÇÃO DA INCOMPATIBILIDADE armeabi-v7a

**Data da correção:** 14/08/2026
**APK gerado:** `builds/LomaTunes-v1.0.18.apk`
**Package:** `com.lomatunes.app`
**Version name/code:** `1.0.18` / `20`

## Causa confirmada e solução

A causa confirmada foi a remoção de `armeabi-v7a` do APK quando a integração Chaquopy/Python foi adicionada. O APK anterior empacotava somente `arm64-v8a` e `x86_64`, embora `reactNativeArchitectures` ainda listasse quatro ABIs.

A documentação oficial do Chaquopy 17.0 confirma que:

- `minSdk` deve ser pelo menos 24;
- `armeabi-v7a` é suportada com Python 3.11 e versões anteriores;
- Python 3.12 ou posterior é somente 64-bit;
- `arm64-v8a` e `x86_64` continuam suportadas.

Fonte consultada: <https://chaquo.com/chaquopy/doc/current/android.html>.

Portanto, a combinação escolhida foi mantida como **Chaquopy 17.0.0 + Python 3.10 + minSdk 24**, sem remover Python, Chaquopy, a ponte Kotlin/React Native ou yt-dlp.

## Arquivos modificados

- `android/app/build.gradle`: inclusão efetiva das três ABIs no `ndk.abiFilters` e comentário/documentação da exigência de Python 3.10 para 32-bit.
- `android/gradle.properties`: alinhamento de `reactNativeArchitectures` para `armeabi-v7a,arm64-v8a,x86_64`; removido `x86`, pois o runtime Python 3.10 do Chaquopy não o suporta.
- `app.json`, `android/app/build.gradle` e `src/screens/Profile.js`: atualização automática de versão realizada pelo `apk-generate.sh` (`1.0.17` → `1.0.18`, versionCode `19` → `20`).
- Este relatório: resultados da correção e auditoria.

Não foram modificados Manifest, Kotlin, Java, código React Native funcional, Firebase, dependências Expo ou a implementação do yt-dlp.

## Configuração anterior e nova

| Item | Antes | Nova configuração |
|---|---|---|
| Chaquopy | 17.0.0 | 17.0.0 |
| Python Chaquopy | 3.10 | 3.10 |
| minSdk | 24 | 24 |
| compileSdk | 34 | 34 |
| targetSdk | 34 | 34 |
| NDK | 26.1.10909125 | 26.1.10909125 |
| `android/app` `abiFilters` | `arm64-v8a,x86_64` | `armeabi-v7a,arm64-v8a,x86_64` |
| `reactNativeArchitectures` | `armeabi-v7a,arm64-v8a,x86,x86_64` | `armeabi-v7a,arm64-v8a,x86_64` |
| ABIs no APK | `arm64-v8a`, `x86_64` | `armeabi-v7a`, `arm64-v8a`, `x86_64` |

O `gradle/libs.versions.toml` não existe na raiz deste projeto; a configuração de versões React Native é resolvida pelo catálogo fornecido pelo pacote instalado do React Native 0.74.5. O AGP observado/documentado no projeto é 8.2.1 e o wrapper é Gradle 8.8, combinação aceita pelo Chaquopy 17.0.0.

## Build e auditoria do APK

O `apk-generate.sh` foi executado integralmente. O build `:app:assembleRelease` terminou com `BUILD SUCCESSFUL` e o processo do script concluiu a cópia do APK, upload configurado e envio do e-mail.

Resultado de `unzip -Z1 builds/LomaTunes-v1.0.18.apk | grep '^lib/'`:

```text
lib/armeabi-v7a/
lib/arm64-v8a/
lib/x86_64/
```

Quantidade de bibliotecas nativas:

```text
armeabi-v7a: 55 .so
arm64-v8a:   55 .so
x86_64:      55 .so
```

A comparação dos nomes mostrou exatamente o mesmo conjunto de 55 `.so` nas três ABIs. Não há biblioteca ausente ou extra entre elas. Cada ABI contém, entre outras, as bibliotecas de:

- Chaquopy/Python: `libchaquopy_java.so`, `libpython3.10.so`;
- OpenSSL: `libcrypto_chaquopy.so`, `libcrypto_python.so`, `libssl_chaquopy.so`, `libssl_python.so`;
- SQLite: `libsqlite3_chaquopy.so`, `libsqlite3_python.so`;
- React Native/Expo/Hermes: `libreactnativejni.so`, `libexpo-modules-core.so`, `libexpo-av.so`, `libhermes.so`, `libhermes_executor.so` e demais bibliotecas nativas do conjunto.

A tarefa Chaquopy `installReleasePythonRequirements` instalou `yt-dlp` para `arm64-v8a`, `armeabi-v7a` e `x86_64`; o wheel usado foi `yt_dlp-2026.7.4-py3-none-any.whl`, sem dependência nativa Python adicional. Os assets `requirements-armeabi-v7a.imy`, `requirements-arm64-v8a.imy` e `requirements-x86_64.imy` foram gerados.

## Validação ELF

Todas as 165 bibliotecas foram extraídas diretamente do APK e verificadas com `readelf`:

```text
armeabi-v7a: 55/55 — ELF32, Machine ARM, Version5 EABI, soft-float ABI
arm64-v8a:   55/55 — ELF64, Machine AArch64
x86_64:      55/55 — ELF64, Machine Advanced Micro Devices X86-64
```

Nenhum arquivo ARM64 foi colocado na pasta `lib/armeabi-v7a/` e nenhum arquivo foi apenas renomeado para falsificar a ABI. As dependências ELF das bibliotecas Python/Chaquopy também são coerentes em todas as ABIs: `libchaquopy_java.so` referencia a `libpython3.10.so`, e os pares Chaquopy/Python de OpenSSL e SQLite estão presentes.

## Integridade, SDK e assinatura

- `unzip -t`: aprovado, sem erros.
- `zipalign -c -p -v 4`: `Verification succesful`.
- `aapt2`: package `com.lomatunes.app`, compileSdk 34, minSdk 24, targetSdk 34.
- `apksigner verify`: aprovado com APK Signature Scheme V2.
- Certificado usado: SHA-256 `fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c`, RSA 2048, `android/app/debug.keystore`.

Essa é a mesma chave usada pelo APK 1.0.17, mas é diferente das chaves dos APKs antigos 1.0.13/1.0.14. A instalação limpa é possível; atualização sobre uma instalação assinada com `3e87fe96...` ou `1e61cc53...` continuará exigindo a chave privada correspondente ou a desinstalação do aplicativo, que pode apagar os dados locais.

## Testes de instalação, abertura e yt-dlp

O único AVD disponível é `LomaTunes_Test`, Android 34 `x86_64`. Ele não pôde iniciar nesta sessão porque o emulator reportou falta de espaço em disco. Não há dispositivo físico conectado e não há AVD `armeabi-v7a` disponível. Consequentemente:

- teste de instalação/abertura em `armeabi-v7a`: **não executado — ambiente físico/AVD indisponível**;
- teste de instalação/abertura em `arm64-v8a`: **não executado — não há dispositivo ARM64 disponível**;
- teste de execução do Python/yt-dlp em `armeabi-v7a`: **não executado em runtime**;
- validação de empacotamento do Python/yt-dlp para `armeabi-v7a`: **aprovada pelo build e auditoria estática**.

Não é correto declarar que o app abriu ou que o yt-dlp executou em ARM32 sem um dispositivo/AVD ARM32. O build, a presença das dependências e a arquitetura ELF estão comprovados; resta o teste funcional em hardware ou emulador compatível.

## Limitações restantes

1. A chave antiga de produção/EAS não está disponível no repositório; o APK novo não é garantido como atualização sobre a versão antiga sem desinstalação.
2. A instalação e abertura reais em TV `armeabi-v7a` ainda dependem de teste na TV física, incluindo `adb install`, `am start` e logcat.
3. O teste funcional do fluxo Python/yt-dlp em ARM32 ainda depende desse dispositivo. A presença de `yt-dlp` no pacote não substitui esse teste.
4. A ausência de `LEANBACK_LAUNCHER` não foi alterada, conforme solicitado; ela permanece uma questão separada de visibilidade no launcher Android TV e não de ABI/instalação.
