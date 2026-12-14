# Correção da não instalação do APK — LomaTunes

**Data:** 12/08/2026  
**Projeto:** LomaTunes  
**APK testado:** `/workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk`  
**Package:** `com.lomatunes.app`  
**Atividade de entrada:** `com.lomatunes.app/.MainActivity`

## Resultado final

- O problema não era a assinatura, o package, as arquiteturas nativas ou a instalação do APK.
- O APK foi instalado com sucesso no AVD (`adb install -r`: `Success`).
- O AVD `LomaTunes_Test` iniciou com Android 34 x86_64 e ficou disponível no ADB.
- A aplicação iniciou com `Status: ok` e, no teste focado, permaneceu em primeiro plano por pelo menos 10 segundos.
- O APK usou `primaryCpuAbi=x86_64` no emulador.
- A arquitetura `arm64-v8a` não foi removida e continua presente no APK para o Xiaomi Mi TV Stick.
- Não houve `FATAL EXCEPTION`, `UnsatisfiedLinkError`, `SIGSEGV` ou `SIGABRT` do aplicativo.
- Existe um erro funcional restante no JavaScript: `Firebase não inicializado. Chame initializeFirebase() primeiro.` ao buscar `my mix`. Ele foi registrado, mas não foi alterado porque não impediu a instalação nem a abertura da atividade.

## Problema encontrado e causa

Foram encontrados três fatores ambientais:

1. **`libpulse.so.0`**
   - No estado atual do Codespace, `libpulse0` já estava instalado:
     - pacote: `libpulse0 1:16.1+dfsg1-2ubuntu10.1`;
     - biblioteca resolvida por `ldconfig`: `/lib/x86_64-linux-gnu/libpulse.so.0`.
   - `ldd` no executável principal do emulator não reportou bibliotecas ausentes.
   - Portanto, o erro histórico `libpulse.so.0: cannot open shared object file` não estava mais presente durante esta investigação. Não foi necessário reinstalar o SDK nem instalar um pacote grande.

2. **Espaço insuficiente para userdata**
   - A primeira tentativa falhou com:
     ```text
     FATAL | Not enough space to create userdata partition.
     Available: 6637.97 MB
     Need: 7372.80 MB
     ```
   - Foram identificados como gerados e não rastreados pelo Git:
     - `android/app/build`: aproximadamente 498 MB;
     - `android/.gradle`: aproximadamente 301 MB.
   - Para viabilizar o primeiro boot, esses diretórios foram temporariamente movidos de forma reversível para `/tmp/lomatunes-generated-backup/`, sem apagar o APK, o código, o SDK, a imagem Android ou o AVD.
   - Após a validação, ambos foram restaurados exatamente aos caminhos originais, incluindo os arquivos Markdown pertencentes às dependências geradas.
   - Durante a janela temporária, o espaço livre subiu para aproximadamente 7,3 GB e o AVD conseguiu criar/inicializar sua userdata.
   - Com os diretórios restaurados, o AVD foi reiniciado novamente com sucesso em 48 segundos usando a userdata existente.

3. **KVM inacessível ao usuário**
   - `/dev/kvm` existia, mas estava com:
     ```text
     crw-rw---- 1 root 109 ... /dev/kvm
     ```
   - O usuário `codespace` não pertencia ao grupo correspondente (o grupo 109 nem estava nomeado em `/etc/group`).
   - Sem KVM, o modo software ficou lento demais e o processo não concluiu o boot dentro do limite do teste.
   - Foi aplicada a correção temporária de runtime:
     ```bash
     sudo chmod 0666 /dev/kvm
     ```
   - Depois disso:
     ```text
     KVM (version 12) is installed and usable.
     ```

## Ambiente verificado

- Sistema: Ubuntu 24.04.4 LTS, x86_64.
- SDK: `$HOME/android-sdk` (`/home/codespace/android-sdk`).
- Emulator: 37.1.11.
- Platform-tools / ADB: 37.0.1.
- Imagem instalada: `system-images;android-34;google_apis;x86_64`.
- Build tools: `34.0.0`.
- AVD: `LomaTunes_Test`.
- ABI do AVD: `x86_64`.
- `/dev/kvm`: disponível e utilizável depois da correção de permissão.
- Memória: aproximadamente 15 GiB total, com aproximadamente 10 GiB disponíveis durante os testes.

## APK verificado

Comandos usados:

```bash
unzip -l builds/LomaTunes-v1.0.17.apk | grep -E 'lib/[^/]+/.*\\.so$'
$HOME/android-sdk/build-tools/34.0.0/apksigner verify --verbose --print-certs builds/LomaTunes-v1.0.17.apk
$HOME/android-sdk/build-tools/34.0.0/aapt dump badging builds/LomaTunes-v1.0.17.apk
unzip -t builds/LomaTunes-v1.0.17.apk
sha256sum builds/LomaTunes-v1.0.17.apk
```

Resultado:

- Package: `com.lomatunes.app`.
- Version code: `19`.
- Version name: `1.0.17`.
- Min SDK: `24`.
- Target SDK: `34`.
- Assinatura V2: válida.
- Arquiteturas encontradas: `arm64-v8a` e `x86_64`.
- ZIP do APK: íntegro.
- SHA-256 observado: `6df49ac08a65ea1eb6768c5e4b3ea50c05f1057acc0129045e8cfa1689b99532`.

A assinatura é de chave de debug (`CN=Android Debug`), aceitável para este teste local, mas não apropriada para distribuição de produção.

## Comandos principais de diagnóstico e correção

```bash
cat /etc/os-release
df -h / /tmp
free -h
$HOME/android-sdk/emulator/emulator -version
$HOME/android-sdk/platform-tools/adb version
$HOME/android-sdk/emulator/emulator -list-avds
cat $HOME/.android/avd/LomaTunes_Test.avd/config.ini
$HOME/android-sdk/emulator/emulator -accel-check
ldconfig -p | grep -E 'libpulse(_simple)?\\.so'
dpkg-query -W -f='${Package}\\t${Status}\\t${Version}\\n' libpulse0 libnss3 libgl1 libfontconfig1
ldd $HOME/android-sdk/emulator/emulator | grep 'not found'
$HOME/android-sdk/platform-tools/adb start-server
$HOME/android-sdk/platform-tools/adb devices -l
```

Limpeza reversível de espaço usada apenas durante o diagnóstico:

```bash
mkdir -p /tmp/lomatunes-generated-backup
mv android/app/build /tmp/lomatunes-generated-backup/app-build
mv android/.gradle /tmp/lomatunes-generated-backup/android-gradle
df -h /
```

Restauração feita ao final para preservar caches/builds e Markdown de dependências:

```bash
mv /tmp/lomatunes-generated-backup/app-build android/app/build
mv /tmp/lomatunes-generated-backup/android-gradle android/.gradle
df -h /
```

Correção de KVM:

```bash
ls -l /dev/kvm
sudo chmod 0666 /dev/kvm
$HOME/android-sdk/emulator/emulator -accel-check
```

Inicialização usada no teste:

```bash
$HOME/android-sdk/emulator/emulator \
  -avd LomaTunes_Test \
  -no-window \
  -no-audio \
  -no-boot-anim \
  -gpu off \
  -no-snapshot
```

As opções `-no-window`, `-no-audio` e `-gpu off` foram necessárias para o ambiente headless do Codespace. O AVD não foi apagado e não foi usado `-wipe-data`.

## Teste do ADB, instalação e execução

O teste final com KVM apresentou:

```text
BOOTED_SECONDS=69 STATE=device SYS_BOOT_COMPLETED=1
emulator-5554 ... device
```

Instalação:

```bash
$HOME/android-sdk/platform-tools/adb install -r \
  /workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk
```

Resultado:

```text
Success
```

A confirmação do pacote instalado mostrou `primaryCpuAbi=x86_64`, `versionCode=19` e `versionName=1.0.17`.

Execução:

```bash
$HOME/android-sdk/platform-tools/adb shell am start -W \
  -n com.lomatunes.app/.MainActivity
```

Resultado:

```text
Status: ok
LaunchState: COLD
Activity: com.lomatunes.app/.MainActivity
TotalTime: 5878
Complete
```

No teste focado, a atividade e o processo foram verificados nos instantes 0, 2 e 10 segundos:

- PID do aplicativo: `1436`.
- `mResumedActivity`/`topResumedActivity`: `com.lomatunes.app/.MainActivity`.
- O processo permaneceu ativo nos três pontos de verificação.

Logcat:

```bash
$HOME/android-sdk/platform-tools/adb logcat -c
$HOME/android-sdk/platform-tools/adb logcat -d -b main -b system -b events -b crash -v threadtime
```

Não foram encontrados crashes nativos ou exceções fatais. Foi encontrado este erro funcional JavaScript:

```text
console.error: Erro ao buscar my mix: Error: Firebase não inicializado. Chame initializeFirebase() primeiro.
```

Também apareceram avisos não bloqueantes relacionados a Vulkan/renderização em modo headless e timeouts de serviços do sistema Google. Eles não impediram o boot, a instalação ou a execução da tela principal.

## Estado final observado

Durante a validação final e o reinício posterior, foram observados:

- AVD: iniciado com KVM, sem apagar dados.
- Android: boot concluído (`sys.boot_completed=1`).
- ADB: `emulator-5554 device`.
- APK: instalado com sucesso.
- Aplicativo: iniciado e permaneceu em `MainActivity` durante o teste de 10 segundos; no reinício posterior, permaneceu ativo por pelo menos 3 segundos.
- APK: usando `x86_64` no emulador.
- `arm64-v8a`: preservada no APK.
- Reinício após restaurar os diretórios gerados: bem-sucedido em 48 segundos.

Após o encerramento de cada shell executor, o processo do emulador pode ser encerrado automaticamente pelo ambiente de execução; isso é uma limitação do executor, não uma falha do APK. O boot, a instalação e o ciclo de vida da atividade foram confirmados enquanto o emulador estava ativo.

## Arquivos alterados/organizados

Não foram feitas alterações no código do aplicativo nem no APK.

Arquivos Markdown movidos para `RELATÓRIOS/`:

1. `PROBLEMA DA TELA BRANCA.md`
2. `RELATÓRIO DE AUDITORIA.md`
3. `RELATÓRIO DE IMPLEMENTAÇÃO DO YT-DLP.md`
4. `REMOTE_CONTROL_FIXES.md`

O arquivo `README.md` foi explicitamente preservado na raiz:

```text
README.md permanece na raiz
```

Este próprio relatório está em:

```text
RELATÓRIOS/correção da não instalação do apk.md
```

Arquivos Markdown em dependências/cache/build não foram organizados, renomeados nem removidos. O diretório gerado `android/app/build` foi apenas realocado temporariamente como medida de espaço durante o diagnóstico e depois restaurado integralmente ao caminho original; seus arquivos de dependência permaneceram preservados.

## Pendências

1. A permissão `0666` de `/dev/kvm` é uma correção temporária do dispositivo do Codespace e pode ser perdida quando o ambiente for recriado/reiniciado. O ideal, se houver controle da imagem do Codespace, é configurar uma regra/grupo `kvm` persistente.
2. O erro de inicialização do Firebase ao buscar `my mix` continua no aplicativo. Ele deve ser tratado em uma tarefa própria caso a funcionalidade de mix seja necessária no emulador/TV.
3. Os diretórios gerados foram restaurados para `android/app/build` e `android/.gradle`; o diretório temporário `/tmp/lomatunes-generated-backup/` ficou vazio.
