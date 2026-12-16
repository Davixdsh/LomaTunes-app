# Causal investigation of APK non-installation on Android TV/Google TV

**Investigation date:** 14/08/2026
**Project:** LomaTunes
**Analyzed branch:** `ytdlp`
**Current APK:** `/workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk`
**Package:** `com.lomatunes.app`
**Version name:** `1.0.17`
**Version code:** `19`
**Physical TV:** not connected to Codespace; ABI, API, features, and package state on the TV have not yet been obtained.
**Control AVD:** `LomaTunes_Test`, Android 34, `x86_64`, installation and opening confirmed.

> This update replaces the previous diagnosis's generic conclusion with a Git-history reconstruction, a comparison of the six available APKs, and a causal tree. No old APK was installed.

---

## 1. Executive result — most likely cause

### CAUSE FOUND

The first project change that introduced a real potential incompatibility with the TV was the local **Chaquopy/Python** integration, in commit `ddb7448` dated 10/08/2026. That change occurred while the project was at version `1.0.15` and simultaneously made:

1. default `minSdk`: **23 → 24**;
2. packaged ABIs: **`armeabi-v7a, arm64-v8a, x86, x86_64` → `arm64-v8a, x86_64`**;
3. new native runtime: **Chaquopy 17 + Python**;
4. inclusion of additional Python, OpenSSL, and SQLite native libraries.

The 1.0.17 APK keeps that configuration. In the artifacts, the difference is objective:

```text
Old APK: armeabi-v7a + arm64-v8a + x86 + x86_64; minSdk 23
1.0.17 APK: arm64-v8a + x86_64; minSdk 24
```

### INDEPENDENT CAUSE, VERY STRONG IN THE UPDATE SCENARIO

The 1.0.17 APK was also signed with a different key from version 1.0.14:

```text
1.0.14: 3e87fe96a51a4bf541419e4af58077fec9debdab398565502a5bd7a1d563c2be
1.0.17: fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c
```

If the TV already has version 1.0.14 or another old version installed, trying to install 1.0.17 as an update can directly produce:

```text
INSTALL_FAILED_UPDATE_INCOMPATIBLE
```

The clean AVD does not reproduce that block. The pipeline change documented in commit `ef71d9a` — from EAS to local Gradle — explains why the 1.0.17 APK started using the local `android/app/debug.keystore` key.

### Responsible conclusion

There is a proven compatibility change and a proven signing change. Without the TV PackageManager error, it is not possible to honestly choose a single physical-device `INSTALL_FAILED_*`.

The causal order is:

1. **If installation is being done over an old version:** the different signature is the most direct and likely blocker.
2. **If installation is clean or the old version was removed:** removal of `armeabi-v7a` is the main technical suspect, if the TV exposes only 32-bit ABI.
3. **If the TV has API 23 or lower:** `minSdk 24` blocks installation with `INSTALL_FAILED_OLDER_SDK`.

**Certainty level:** **VERY LIKELY — the causal change in the project is proven; confirmation of the specific error depends on the physical TV.**

---

## 2. Scope and Markdown files analyzed

All project Markdown files outside generated dependencies/cache/build were located and read:

- `reports/white-screen-problem.md`
- `reports/audit-report.md`
- `reports/implementation-report-yt-dlp.md`
- `reports/REMOTE_CONTROL_FIXES.md`
- `reports/fix-apk-not-installing.md`
- `reports/apk-non-installation-fix.md`
- `README.md`

Also consulted:

- `diagnostico_lomatunes.txt`;
- `android/app/build.gradle`;
- `android/build.gradle`;
- `android/gradle.properties`;
- `android/settings.gradle`;
- `android/app/src/main/AndroidManifest.xml`;
- `apk-generate.sh`;
- native Kotlin files;
- Git history and diffs of relevant commits.

Search for `ABI`, `arm64`, `armeabi`, `Chaquopy`, `Python`, `minSdk`, `TV`, `Manifest`, `microphone`, `Leanback`, `Gradle`, `native`, `.so`, `React Native`, `Expo`, signing, and APK found no other Markdown report outside these locations. The only Markdown at the root is `README.md`, which remained at the root.

---

## 3. Project causal timeline

### 18/07 — Android base before Python integration

Commit `23458db` — `LomaTunes finalmente funcionando acho eu ainda não testei`.

Configuration observed in history:

```text
Native React Native/Expo
Default minSdk: 23
targetSdk: 34
ABIs declared by React Native: armeabi-v7a, arm64-v8a, x86, x86_64
Chaquopy: absent
Python packaged in APK: absent
```

The Manifest already contained `RECORD_AUDIO`, but did not declare `LEANBACK_LAUNCHER` or explicit TV features.

### 19/07 — remote-control fixes

Commits `13f166f`, `a044b4a`, `7661ebe`, and `16fd713` fixed remote-control events, `onKeyDown`/`onKeyUp`, `sendEvent`, focus, and safety against `event == null`.

These changes were in Kotlin/JavaScript key-input code. They did not alter:

- `minSdk`;
- ABIs;
- Chaquopy/Python;
- feature Manifest;
- signing;
- package or launcher.

Therefore, the remote-control system is not the cause of the installation regression.

### 22/07 — UI, Firebase, and icons

Commits `e2ecf2e`, `38a2d58`, and `7f7de4f` altered UI components, Firebase configuration, displayed versions, and icons. There was no `minSdk`, ABI, Chaquopy, or TV Manifest change.

### 06–09/08 — last APKs before local yt-dlp

APKs 1.0.10, 1.0.13, and 1.0.14 were still produced with:

```text
minSdk 23
ABIs: armeabi-v7a, arm64-v8a, x86, x86_64
without libchaquopy_java.so
without libpython*.so
```

The Manifest, permissions, `microphone`/`faketouch` inference, and Leanback absence were already the same as in the current APK.

### 10/08 — inflection point: Chaquopy/Python

Commit `ddb7448` — `implementação ainda não deu certo`.

Concrete changes:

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

Repositories needed to resolve the Chaquopy plugin were added.

**Native/Python code**

`YtDlpModule.kt`, module registration in `LomaTunesPackage.kt`, and React Native → Kotlin → Chaquopy → Python → yt-dlp integration were added.

This is the change that technically explains the compatibility loss: the Python runtime introduced a native requirement and the build was explicitly limited to 64-bit.

### 10/08 — plugin reorganization

Commit `39131b6` only moved the `plugins` block inside `android/build.gradle`. It did not alter the `17.0.0` value, `minSdk`, or ABIs.

### 10/08 — final configuration and 1.0.17 APK

Commit `ef71d9a` — `oi`.

Relevant changes:

```diff
- version = "3.12"
+ version = "3.10"

- versionName "1.0.15"
+ versionName "1.0.17"
```

The documented justification was that the EAS/Ubuntu 22.04 image used Python 3.10. Switching Python 3.12 to 3.10 **did not restore** the removed ABIs or reduce `minSdk`; the final APK continued with only `arm64-v8a` and `x86_64`, now containing `libpython3.10.so`.

In the same commit, `apk-generate.sh` stopped using:

```bash
eas build --platform android --profile preview
```

to use:

```bash
(cd android && ./gradlew :app:assembleRelease)
```

And started copying the APK produced locally by Gradle. `release` uses `signingConfigs.debug`, pointing to `android/app/debug.keystore`. This explains the third key observed in the 1.0.17 APK.

---

## 4. APKs found and static audit

Requested command:

```bash
find /workspaces/LomaTunes-app/builds -maxdepth 1 -type f -name "*.apk" -print
```

APKs found:

- `LomaTunes-v1.0.6.apk`
- `LomaTunes-v1.0.7.apk`
- `LomaTunes-v1.0.10.apk`
- `LomaTunes-v1.0.13.apk`
- `LomaTunes-v1.0.14.apk`
- `LomaTunes-v1.0.17.apk`

There is no saved 1.0.15 or 1.0.16 artifact. Version `1.0.15` is proven by Git history as the first configuration that introduced Chaquopy, but cannot be compared as an APK file.

### 4.1 Main comparative table

| APK | VersionCode | VersionName | Size | minSdk | targetSdk | compileSdk | ABIs | `.so` per ABI | Python/Chaquopy | SHA-256 signature | Inferred features |
|---|---:|---|---:|---:|---:|---:|---|---:|---|---|---|
| 1.0.6 | 1 | 1.0.0 | 67,961,600 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | No | `1e61cc53…` | `faketouch`, `microphone` |
| 1.0.7 | 1 | 1.0.0 | 67,962,685 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | No | `1e61cc53…` | `faketouch`, `microphone` |
| 1.0.10 | 1 | 1.0.10 | 67,962,679 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | No | `1e61cc53…` | `faketouch`, `microphone` |
| 1.0.13 | 14 | 1.0.13 | 68,080,785 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | No | `3e87fe96…` | `faketouch`, `microphone` |
| 1.0.14 | 14 | 1.0.14 | 68,081,177 B | 23 | 34 | 34 | `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64` | 47 | No | `3e87fe96…` | `faketouch`, `microphone` |
| 1.0.17 | 19 | 1.0.17 | 74,161,452 B | 24 | 34 | 34 | `arm64-v8a`, `x86_64` | 55 | Python 3.10 / Chaquopy 17.0.0 | `fac61745…` | `faketouch`, `microphone` |

Note: code history for version 1.0.14 records `versionCode 16`, but the found `LomaTunes-v1.0.14.apk` file contains `versionCode 14`. The artifact is therefore earlier or does not exactly correspond to code state in the commit that changed the version name. This does not eliminate signing incompatibility: the 1.0.17 APK remains signed by another certificate.

### 4.2 Native libraries and structure

ZIP inspection result:

```text
Old APK: 47 libraries per ABI × 4 ABIs = 188 .so entries
1.0.17 APK: 55 libraries per ABI × 2 ABIs = 110 .so entries
```

1.0.17 contains, among others:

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

It also contains, in the two included ABIs, the expected libraries for:

- Hermes (`libhermes.so`, `libhermes_executor.so`);
- React Native (`libreactnativejni.so` and React/Fabric libraries);
- Expo AV (`libexpo-av.so`);
- Expo Modules Core;
- C++/JNI runtime.

All APKs passed:

```text
unzip -t: no errors
zipalign -c -p -v 4: Verification succesful
```

ZIP entry count:

```text
Old APKs: 1601 entries, classes.dex through classes4.dex
1.0.17 APK: 1553 entries, classes.dex through classes3.dex
```

The size and structure difference is compatible with the runtime change and does not indicate corruption.

---

## 5. Signing and updating over an old version

### 5.1 Observed certificates

All certificates are 2048-bit RSA.

| APKs | SHA-256 certificate | V1 | V2 | DN |
|---|---|---:|---:|---|
| 1.0.6, 1.0.7, 1.0.10 | `1e61cc5303b75eeb4afe6f0fec0e596956f588acbf38c180cf337dec253b4fa5` | valid | valid | `CN=, OU=, O=, L=, ST=, C=US` |
| 1.0.13, 1.0.14 | `3e87fe96a51a4bf541419e4af58077fec9debdab398565502a5bd7a1d563c2be` | valid | valid | `CN=, OU=, O=, L=, ST=, C=US` |
| 1.0.17 | `fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c` | invalid/absent | valid | `CN=Android Debug, OU=Android, O=Unknown, L=Unknown, ST=Unknown, C=US` |

The current `android/app/debug.keystore` file exists locally, is Git-ignored, and has exactly the `fac61745…` fingerprint. The old APKs' EAS private keys/certificates are not in the repository; therefore, it is possible to identify the certificates that signed the APKs, but not recover the old private key from this history.

### 5.2 Why the key changed

The signing change was not caused by package, versionCode, or Manifest. It occurred together with the build-process change:

```text
Old builds: EAS artifacts, EAS certificates
1.0.17: local Gradle + signingConfigs.debug + android/app/debug.keystore
```

The current release configuration is:

```groovy
release {
    signingConfig signingConfigs.debug
}
```

Consequently, installing 1.0.17 over an APK signed with `3e87fe96…` should be rejected by Android as an incompatible update. `-d` allows versionCode downgrade, but does not ignore certificate incompatibility.

**Limitation:** there is no TV log to confirm that this was the effectively returned error. If the TV has no old package, the different signature does not prevent a clean installation.

---

## 6. Chaquopy, Python, ABIs, and minSdk

### Current configuration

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

**`android/gradle.properties`** still contains:

```properties
reactNativeArchitectures=armeabi-v7a,arm64-v8a,x86,x86_64
```

This does not contradict the final APK: the explicit `ndk.abiFilters` in the Android/Chaquopy module restricts effective packaging. The presence of the four architectures in that property does not recover 32-bit Python libraries.

### Configuration history

| State | Chaquopy | Python | minSdk | Effective ABIs |
|---|---|---|---:|---|
| Before `ddb7448` | absent | absent in APK | 23 | 4 ABIs |
| `ddb7448`, version 1.0.15 | 17.0.0 | 3.12 | 24 | `arm64-v8a`, `x86_64` |
| `ef71d9a`, version 1.0.17 | 17.0.0 | 3.10 | 24 | `arm64-v8a`, `x86_64` |

The yt-dlp implementation report documents that Chaquopy 17 requires `minSdk >= 24`. The `23 → 24` change was therefore a direct consequence of choosing Chaquopy 17; it was not an independent UI or remote-control change.

The first implementation used Python 3.12 and explicitly recorded the reason “Python 3.12 runtime is 64-bit only”. Later, the version was reduced to Python 3.10 because of the build environment, but the 64-bit ABI list remained. Therefore:

- **switching to Python 3.10 is not, in isolation, the cause**;
- **Chaquopy integration and the 64-bit `abiFilters` are the change that removed 32-bit compatibility**;
- **the minSdk increase also came from that same integration**.

### Causal relationship

```text
Add Chaquopy 17 + Python/yt-dlp
                ↓
Chaquopy requires minSdk 24 and native runtime
                ↓
Project changes minSdk 23 → 24
                ↓
Build receives abiFilters arm64-v8a + x86_64
                ↓
APK no longer contains armeabi-v7a and x86
                ↓
TV with 32-bit Android finds no compatible ABI
                ↓
Likely result: INSTALL_FAILED_NO_MATCHING_ABIS
```

If the TV is API 23 or lower, the same branch produces:

```text
APK requires minSdk 24
        ↓
TV has API <= 23
        ↓
INSTALL_FAILED_OLDER_SDK
```

It is not safe to simply edit `minSdk` back to 23 keeping Chaquopy 17; the chosen runtime documents a minimum requirement of 24.

---

## 7. TV physical ABI and comparison with the AVD

The project contains a textual reference to **Xiaomi Mi TV Stick** in the previous report. There is, however, no ADB output with:

```text
ro.product.cpu.abilist
ro.product.cpu.abilist32
ro.product.cpu.abilist64
```

There is also no active connection to the TV in this session. Therefore, the TV's physical ABI still needs to be confirmed.

The important point is that a 64-bit ARM SoC does not guarantee that installed Android exposes `arm64-v8a`. Some devices may use a 32-bit Android system and expose only `armeabi-v7a`.

The AVD works because it has the two conditions necessary for this APK:

```text
Android API 34 >= minSdk 24
x86_64 ABI present in APK
```

In addition, the test AVD was clean or did not have the TV's old certificate, so it did not reproduce the signing conflict.

---

## 8. Manifest, permissions, and features

### 8.1 Comparison between versions

Static comparison showed that old APKs and 1.0.17 keep the same relevant permissions:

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

The internal dynamic permission `com.lomatunes.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` also appears in the current and old APKs.

### 8.2 `RECORD_AUDIO` and microphone

`aapt dump badging` inferred in **all** APKs:

```text
uses-feature: name='android.hardware.microphone'
uses-implied-feature: name='android.hardware.microphone'
  reason='requested android.permission.RECORD_AUDIO permission'
```

Therefore, `RECORD_AUDIO` really generates an implicit microphone feature. However, that feature already existed in APKs preceding 1.0.17. It may be a filter risk for a TV without a microphone, but does not explain the current version's specific regression.

`aapt` also inferred in all:

```text
android.hardware.faketouch
```

Again, it is not a new change.

### 8.3 Features not found

No requirement was found for:

```text
android.hardware.touchscreen
android.hardware.audio_output
android.software.leanback
```

There is also no explicit `<uses-feature>` in the binary Manifest.

### 8.4 Launcher and Leanback

The main activity in all versions has:

```text
MAIN + LAUNCHER
```

None has:

```text
MAIN + LEANBACK_LAUNCHER
```

Separate consequences:

| Situation | Effect |
|---|---|
| `MAIN + LAUNCHER` | Activity can be started by the common Android launcher and by ADB. |
| absence of `LEANBACK_LAUNCHER` | May prevent the app from appearing correctly in the Android TV/Google TV launcher. |
| absence of `LEANBACK_LAUNCHER` | Does not prove installation failure via ADB. |
| absence of `LEANBACK_LAUNCHER` | Does not prevent `adb shell am start -n com.lomatunes.app/.MainActivity` after installed. |

Leanback absence is a TV/launcher integration pending item, but is not the main cause of the “does not install” message.

---

## 9. Components and APK integrity

The audit verified:

- correct package: `com.lomatunes.app`;
- coherent versionName/versionCode in the current APK;
- `MainApplication` present;
- `MainActivity` present and `exported=true`;
- `MAIN` + `LAUNCHER` intent-filter present;
- deep link present;
- Expo/AndroidX providers present;
- no missing component explaining a parsing error;
- intact ZIP;
- aligned APK;
- valid V2 signature;
- Hermes libraries present;
- React Native/Expo libraries present in the current APK's two ABIs;
- Chaquopy/Python libraries present in the current APK's two ABIs.

Valid V2 signature proves the APK's cryptographic integrity; it does not prove the key is compatible with a previous installation.

Causes ruled out as isolated explanations:

- corrupted APK;
- invalid ZIP;
- invalid `zipalign`;
- cryptographically invalid signature;
- wrong package;
- missing `MainActivity`;
- missing Hermes;
- missing ARM64 library inside the APK;
- Manifest without launcher;
- missing Leanback as installation cause;
- `RECORD_AUDIO` as an exclusive 1.0.17 regression.

---

## 10. Signing, ABI, and minSdk: final decision tree


```text
1.0.17 installation fails on the TV
             │
             ├── TV already has com.lomatunes.app installed?
             │       │
             │       ├── YES
             │       │     ↓
             │       │   Installed certificate is 3e87fe96… or 1e61cc53…
             │       │     ↓
             │       │   Certificate is different from fac61745…
             │       │     ↓
             │       │   INSTALL_FAILED_UPDATE_INCOMPATIBLE
             │       │
             │       └── NO / app removed
             │             ↓
             │           ro.product.cpu.abilist contains arm64-v8a?
             │                 │
             │                 ├── NO, only armeabi-v7a
             │                 │     ↓
             │                 │   Current APK has no lib/armeabi-v7a
             │                 │     ↓
             │                 │   INSTALL_FAILED_NO_MATCHING_ABIS
             │                 │
             │                 └── YES
             │                       ↓
             │                     ro.build.version.sdk >= 24?
             │                           │
             │                           ├── NO
             │                           │     ↓
             │                           │   INSTALL_FAILED_OLDER_SDK
             │                           │
             │                           └── YES
             │                                 ↓
             │                               investigate remaining method/error
```

This tree is not a list of unrelated hypotheses: each branch is linked to a concrete change observed in history and in the APK.

---

## 11. What still needs to be confirmed on the TV

The TV is not connected to Codespace. No ABI, API, or error message was invented.

Run on the TV connected via ADB, using the same method that fails:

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

Interpretation:

- `INSTALL_FAILED_UPDATE_INCOMPATIBLE`: confirms the signing branch;
- `INSTALL_FAILED_NO_MATCHING_ABIS` or `INSTALL_FAILED_CPU_ABI_INCOMPATIBLE`: confirms the 32-bit ABI branch;
- `INSTALL_FAILED_OLDER_SDK`: confirms the minSdk branch;
- `INSTALL_FAILED_MISSING_FEATURE`: compare the reported feature with `pm list features`;
- `Success`, but does not appear in the launcher: investigate `LEANBACK_LAUNCHER`, banner, and TV identification separately;
- `INSTALL_FAILED_INSUFFICIENT_STORAGE`: investigate TV space, unrelated to the ABI/minSdk change;
- session/ADB signing error: investigate installation method, not the APK.

---

## 12. Proposed fix — not applied

No code fix was applied during this investigation.

### If the TV confirms incompatible signing

**Files/origin to modify:** build signing configuration and EAS/keystore credentials.
**Current configuration:** release uses `signingConfigs.debug` and `android/app/debug.keystore`.
**Fix:** recover and preserve the same private key that signed the version installed on the TV; or uninstall the old version before installing the new one, accepting loss of local data.
**Important:** do not replace the key with another without a migration strategy; Android does not accept updates with a different certificate.

The old key is not in Git. The old APK fingerprint should be used to locate the corresponding EAS credentials.

### If the TV confirms 32-bit ABI

**Likely files:** `android/app/build.gradle`, `android/build.gradle`, and Chaquopy/Python configuration.
**Necessary fix:** evaluate a Chaquopy/Python combination that provides runtime and dependencies for `armeabi-v7a`, simultaneously keeping `arm64-v8a`.
**Do not do:** merely add `armeabi-v7a` to `abiFilters`; that would produce an APK declaring the ABI without the necessary Python/Chaquopy libraries.
**Desired preservation:** keep `arm64-v8a`, `x86_64`, yt-dlp, and Python functionality.

### If the TV confirms API 23 or lower

**Likely files:** `android/build.gradle` and `android/app/build.gradle`.
**Necessary fix:** evaluate an alternative version/runtime compatible with API 23.
**Do not do:** merely lower `minSdk` to 23 keeping Chaquopy 17 without proving support; the implementation report documents `minSdk >= 24` for that version.

### If the TV installs but does not display in the launcher

**File:** `android/app/src/main/AndroidManifest.xml`.
**Potential fix:** declare optional TV/mobile features, add `android.software.leanback` as optional when appropriate, and add `LEANBACK_LAUNCHER`/banner according to the goal. This is separate from ADB installation and must not be used to mask an ABI, SDK, or signing error.

---

## 13. Files that were not modified

During this investigation, the following were not changed:

- `AndroidManifest.xml`;
- `android/app/build.gradle`;
- `android/build.gradle`;
- `android/gradle.properties`;
- `android/settings.gradle`;
- `app.json`;
- `package.json`;
- `apk-generate.sh`;
- React Native code;
- Java/Kotlin code;
- dependencies;
- Chaquopy/Python;
- ABIs;
- old APKs;
- cache/build files.

The only change in this stage is this report:

```text
reports/fix-apk-not-installing.md
```

---

## 14. Final conclusion

The cause is not Codespace: the Android 34 `x86_64` AVD installed and opened the current APK, demonstrating that the artifact is valid for API 34 and x86_64.

The compatibility regression arose in history when the project added Chaquopy/Python for yt-dlp:

```text
Chaquopy 17 + Python
        ↓
minSdk 23 → 24
        ↓
abiFilters restricted to arm64-v8a/x86_64
        ↓
armeabi-v7a removed from the APK
        ↓
32-bit TV may return INSTALL_FAILED_NO_MATCHING_ABIS
```

In parallel, the build moved from EAS to local Gradle and started using `debug.keystore`:

```text
old certificate 3e87fe96…
        ↓ local build with debug.keystore
current certificate fac61745…
        ↓ installation over old version
INSTALL_FAILED_UPDATE_INCOMPATIBLE
```

The `microphone` feature derived from `RECORD_AUDIO`, `faketouch`, absence of `LEANBACK_LAUNCHER`, and remote control are not new changes in 1.0.17 and therefore are not the main explanation for the observed regression.

**Verdict:** the change responsible for potential compatibility loss is the Chaquopy/Python integration in commit `ddb7448`, especially `minSdk 24` and the 64-bit `abiFilters`. The signing change in the local pipeline is a second concrete blocker and probably explains the failure when installation is done as an update over an old version. Final confirmation requires the physical TV's `INSTALL_FAILED_*` and properties.

---

# FIX FOR THE armeabi-v7a INCOMPATIBILITY

**Fix date:** 14/08/2026
**Generated APK:** `builds/LomaTunes-v1.0.18.apk`
**Package:** `com.lomatunes.app`
**Version name/code:** `1.0.18` / `20`

## Confirmed cause and solution

The confirmed cause was removal of `armeabi-v7a` from the APK when the Chaquopy/Python integration was added. The previous APK packaged only `arm64-v8a` and `x86_64`, although `reactNativeArchitectures` still listed four ABIs.

Official Chaquopy 17.0 documentation confirms that:

- `minSdk` must be at least 24;
- `armeabi-v7a` is supported with Python 3.11 and earlier versions;
- Python 3.12 or later is 64-bit only;
- `arm64-v8a` and `x86_64` remain supported.

Source consulted: <https://chaquo.com/chaquopy/doc/current/android.html>.

Therefore, the chosen combination was kept as **Chaquopy 17.0.0 + Python 3.10 + minSdk 24**, without removing Python, Chaquopy, the Kotlin/React Native bridge, or yt-dlp.

## Files modified

- `android/app/build.gradle`: effective inclusion of the three ABIs in `ndk.abiFilters` and comment/documentation of the Python 3.10 requirement for 32-bit.
- `android/gradle.properties`: alignment of `reactNativeArchitectures` to `armeabi-v7a,arm64-v8a,x86_64`; removed `x86`, since Chaquopy's Python 3.10 runtime does not support it.
- `app.json`, `android/app/build.gradle`, and `src/screens/Profile.js`: automatic version update performed by `apk-generate.sh` (`1.0.17` → `1.0.18`, versionCode `19` → `20`).
- This report: fix and audit results.

Manifest, Kotlin, Java, functional React Native code, Firebase, Expo dependencies, and yt-dlp implementation were not modified.

## Previous and new configuration

| Item | Before | New configuration |
|---|---|---|
| Chaquopy | 17.0.0 | 17.0.0 |
| Chaquopy Python | 3.10 | 3.10 |
| minSdk | 24 | 24 |
| compileSdk | 34 | 34 |
| targetSdk | 34 | 34 |
| NDK | 26.1.10909125 | 26.1.10909125 |
| `android/app` `abiFilters` | `arm64-v8a,x86_64` | `armeabi-v7a,arm64-v8a,x86_64` |
| `reactNativeArchitectures` | `armeabi-v7a,arm64-v8a,x86,x86_64` | `armeabi-v7a,arm64-v8a,x86_64` |
| ABIs in APK | `arm64-v8a`, `x86_64` | `armeabi-v7a`, `arm64-v8a`, `x86_64` |

`gradle/libs.versions.toml` does not exist at this project's root; React Native version configuration is resolved by the catalog supplied by the installed React Native 0.74.5 package. The AGP observed/documented in the project is 8.2.1 and the wrapper is Gradle 8.8, a combination accepted by Chaquopy 17.0.0.

## APK build and audit

`apk-generate.sh` was run in full. The `:app:assembleRelease` build finished with `BUILD SUCCESSFUL` and the script process completed APK copying, configured upload, and email sending.

Result of `unzip -Z1 builds/LomaTunes-v1.0.18.apk | grep '^lib/'`:

```text
lib/armeabi-v7a/
lib/arm64-v8a/
lib/x86_64/
```

Native library count:

```text
armeabi-v7a: 55 .so
arm64-v8a:   55 .so
x86_64:      55 .so
```

Name comparison showed exactly the same set of 55 `.so` in the three ABIs. There is no missing or extra library among them. Each ABI contains, among others, libraries for:

- Chaquopy/Python: `libchaquopy_java.so`, `libpython3.10.so`;
- OpenSSL: `libcrypto_chaquopy.so`, `libcrypto_python.so`, `libssl_chaquopy.so`, `libssl_python.so`;
- SQLite: `libsqlite3_chaquopy.so`, `libsqlite3_python.so`;
- React Native/Expo/Hermes: `libreactnativejni.so`, `libexpo-modules-core.so`, `libexpo-av.so`, `libhermes.so`, `libhermes_executor.so`, and other native libraries in the set.

The Chaquopy `installReleasePythonRequirements` task installed `yt-dlp` for `arm64-v8a`, `armeabi-v7a`, and `x86_64`; the wheel used was `yt_dlp-2026.7.4-py3-none-any.whl`, with no additional native Python dependency. Assets `requirements-armeabi-v7a.imy`, `requirements-arm64-v8a.imy`, and `requirements-x86_64.imy` were generated.

## ELF validation

All 165 libraries were extracted directly from the APK and checked with `readelf`:

```text
armeabi-v7a: 55/55 — ELF32, Machine ARM, Version5 EABI, soft-float ABI
arm64-v8a:   55/55 — ELF64, Machine AArch64
x86_64:      55/55 — ELF64, Machine Advanced Micro Devices X86-64
```

No ARM64 file was placed in the `lib/armeabi-v7a/` folder and no file was merely renamed to fake the ABI. ELF dependencies of Python/Chaquopy libraries are also coherent in all ABIs: `libchaquopy_java.so` references `libpython3.10.so`, and the Chaquopy/Python OpenSSL and SQLite pairs are present.

## Integrity, SDK, and signing

- `unzip -t`: passed, no errors.
- `zipalign -c -p -v 4`: `Verification succesful`.
- `aapt2`: package `com.lomatunes.app`, compileSdk 34, minSdk 24, targetSdk 34.
- `apksigner verify`: passed with APK Signature Scheme V2.
- Certificate used: SHA-256 `fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c`, RSA 2048, `android/app/debug.keystore`.

This is the same key used by the 1.0.17 APK, but is different from the old 1.0.13/1.0.14 APK keys. Clean installation is possible; updating over an installation signed with `3e87fe96...` or `1e61cc53...` will continue requiring the corresponding private key or app uninstallation, which may erase local data.

## Installation, opening, and yt-dlp tests

The only available AVD is `LomaTunes_Test`, Android 34 `x86_64`. It could not start in this session because the emulator reported lack of disk space. There is no connected physical device and no available `armeabi-v7a` AVD. Consequently:

- installation/opening test on `armeabi-v7a`: **not run — physical/AVD environment unavailable**;
- installation/opening test on `arm64-v8a`: **not run — no ARM64 device available**;
- Python/yt-dlp execution test on `armeabi-v7a`: **not run at runtime**;
- Python/yt-dlp packaging validation for `armeabi-v7a`: **passed by build and static audit**.

It is not correct to declare that the app opened or that yt-dlp ran on ARM32 without an ARM32 device/AVD. Build, dependency presence, and ELF architecture are proven; functional testing on compatible hardware or emulator remains.

## Remaining limitations

1. The old production/EAS key is not available in the repository; the new APK is not guaranteed as an update over the old version without uninstallation.
2. Real installation and opening on an `armeabi-v7a` TV still depend on testing on the physical TV, including `adb install`, `am start`, and logcat.
3. Functional testing of the Python/yt-dlp flow on ARM32 still depends on that device. The presence of `yt-dlp` in the package does not replace that test.
4. Absence of `LEANBACK_LAUNCHER` was not changed, as requested; it remains a separate Android TV launcher visibility issue and not an ABI/installation issue.
