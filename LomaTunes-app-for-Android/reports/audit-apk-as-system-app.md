# AUDIT OF THE APK AS A SYSTEM APP

**Date:** 17/08/2026
**Branch:** `ytdlp`
**Package:** `com.lomatunes.app`
**Most recent tracked APK:** `builds/LomaTunes-v1.0.24.apk`
**Scope:** Git-tracked files, respecting `.gitignore`; no code or configuration fix was applied.

## EXECUTIVE RESULT

> **No evidence was found in the project that the APK is being converted into a system app.**

The hypothesis compatible with the evidence is:

- the project generates a normal APK, signed with a development certificate and installed through Android's normal flow;
- there is no installation, self-installation, root, partition-modification, PackageInstaller, PackageManager, or boot-service code in the project;
- the source Manifest and final Manifest have no persistent-app, shared-user, privileged-process, or system-partition installation attributes;
- the 1.0.24 APK was validated as a normal V2-signed APK, with expected package, permissions, components, and ABIs;
- the visual classification later displayed by the Google TV launcher does not prove `FLAG_SYSTEM` or location in `/system`/`/product`/`/vendor`;
- without ADB or device diagnostics, it is not possible to state the package's real state on the TV. The next investigation needs to be done on the device/firmware/launcher.

No change was made to “fix” the behavior.

## CAUSE FOUND

### Cause of the “system app” behavior

**No cause inside the project was found.** There is no concrete evidence that the app can move itself from `/data/app` to a system partition or alter PackageManager's internal flags.

**Severity for the investigated hypothesis:** not applicable — hypothesis not proven in the project.

### Relevant changes, but not system-app causes

Two historical changes were identified that can affect installation/update, but do not turn an APK into a system app:

1. **Chaquopy/yt-dlp, commit `ddb7448`**
   - added native Python runtime;
   - changed default `minSdk` from 23 to 24;
   - in intermediate versions restricted ABIs to 64 bits;
   - added Python, OpenSSL, and SQLite `.so` libraries.
   - This can cause ABI or API incompatibility on an old TV, but does not alter `FLAG_SYSTEM`.

2. **Signing change, commit `ef71d9a`**
   - the build stopped using EAS and started using local Gradle;
   - `release` uses `signingConfigs.debug` in `android/app/build.gradle`;
   - old APKs and the 1.0.24 APK may have different certificates.
   - This can prevent updating over a previous installation with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, but does not create a system app.

These points should be treated as independent compatibility/update problems, not as an explanation for the app being classified as system.

## TECHNICAL DEFINITION USED

An app truly recognized as system normally has its base in the system image, for example:

- `/system/app`;
- `/system/priv-app`;
- `/product/app`;
- `/product/priv-app`;
- on compatible devices, other system-image partition directories.

AOSP defines privileged apps as system apps located in `priv-app` directories of a system-image partition and requires a privileged-permission allowlist: [Privileged permission allowlist](https://source.android.com/docs/core/permissions/perms-allowlist).

The `ApplicationInfo` API differentiates, among other states, `FLAG_SYSTEM` (app installed in the system image) and `FLAG_UPDATED_SYSTEM_APP` (update of an app that was already part of the image). A common APK installed by a user is normally treated as a user package and stays under `/data/app`; definitive confirmation requires `pm path`/`dumpsys package` on the device.

Therefore, these concepts are not equivalent:

- launcher showing the app in a category called “sistema”;
- launcher not showing the app in the usual list;
- app having a special permission;
- app being preinstalled by firmware;
- PackageManager marking `FLAG_SYSTEM` or `FLAG_UPDATED_SYSTEM_APP`.

Only the last states, associated with PackageManager origin/flags, would support the system-app conclusion. The launcher's name or visual category is not enough.

## REPOSITORY INVESTIGATION

### Git scope and `.gitignore`

Inventory was run via `git ls-files`:

- **97 tracked files**;
- working tree initially clean;
- ignored files were not used as evidence source or modified;
- `.env`, `.google-token.json`, `android/local.properties`, `node_modules/`, `.build/`, `dist/`, and `android/app/build/` outputs remained outside the tracked-file audit, per `.gitignore`.

Relevant structure found:

- Expo SDK `~51.0.0`;
- React Native `0.74.5`;
- JavaScript/React Native in `App.js` and `src/`;
- native Android Kotlin in `android/app/src/main/java/`;
- Gradle 8.8, AGP 8.2.1, and Kotlin Gradle plugin;
- Chaquopy 17 with Python 3.10 and `yt-dlp`;
- scripts `apk-generate.sh`, `setup-google-oauth.sh`, and `update-icon.sh`;
- tracked APKs in `builds/`;
- no `app.config.js`, `app.config.ts`, or additional custom Expo plugin.

### Global search for installation and privilege

The search in tracked files looked, literally and semantically, for:

- `pm install`, `pm install-existing`, `PackageInstaller`, `PackageManager`;
- `adb install`, `adb push`;
- `Runtime.exec`, `ProcessBuilder`, `Runtime.getRuntime().exec`;
- `su`, root, Magisk, mount, chmod, chown, restorecon, sepolicy;
- `/system/`, `/product/`, `/system_ext/`, `/vendor/`, `/data/app/`, `/data/local/`;
- `priv-app`, `system-app`, `system_app`, `persistent`, `sharedUserId`;
- `BOOT_COMPLETED`, boot receivers, and automatic update.

Result:

- no APK installation or update mechanism was found in app code;
- no ADB or `pm` command was found;
- no system-partition access was found;
- no root, SELinux-modification, or partition-mount code was found;
- terms found were comments, dependencies, or build operations unrelated to Android installation.

## ANDROIDMANIFEST.XML

### Source Manifest

Analyzed file: `android/app/src/main/AndroidManifest.xml`.

Declared permissions:

```xml
android.permission.INTERNET
android.permission.MODIFY_AUDIO_SETTINGS
android.permission.READ_EXTERNAL_STORAGE
android.permission.RECORD_AUDIO
android.permission.SYSTEM_ALERT_WINDOW
android.permission.VIBRATE
android.permission.WRITE_EXTERNAL_STORAGE
```

The Manifest contains:

- `MainApplication`;
- `MainActivity`;
- `MAIN` + `LAUNCHER`;
- deep link `com.lomatunes.app` and `exp+lomatunes-mobile`;
- Expo Updates metadata;
- no `service`;
- no `receiver`;
- no manually declared `ContentProvider` in the source Manifest;
- no boot-started component.

### Investigated attributes

Not found in the source Manifest:

```text
android:persistent
android:sharedUserId
android:sharedUserMaxSdkVersion
android:process
android:permission on privileged application/activity
android:systemUserOnly
android:directBootAware
android:installLocation
android:required
android:debuggable
android:testOnly
```

`android:exported="true"` appears only on the launcher Activity, as expected for an Activity that must be opened by the launcher. `DevSettingsActivity` is `exported="false"`.

`SYSTEM_ALERT_WINDOW` is a special permission related to drawing over other apps. It does not turn the APK into a system app and does not place the package on a system-image partition.

### Debug Manifest

File: `android/app/src/debug/AndroidManifest.xml`.

It adds, only in the debug variant:

- `SYSTEM_ALERT_WINDOW`;
- `usesCleartextTraffic="true"`.

There is no system, installation, boot, root, or persistence configuration. This configuration does not alter the analyzed release variant.

## NATIVE KOTLIN/JAVA CODE

Analyzed files:

- `MainActivity.kt`;
- `MainApplication.kt`;
- `LomaTunesPackage.kt`;
- `RemoteControlModule.kt`;
- `YtDlpModule.kt`.

### `MainActivity.kt`

Implements a `ReactActivity`, configures theme, controls lifecycle, and intercepts `KeyEvent` for D-pad/remote control. Use of `moveTaskToBack(false)` in back-button handling only sends the Activity to the background; it does not install, move, or reclassify the APK.

### `MainApplication.kt` and `LomaTunesPackage.kt`

Initialize React Native/Expo and register the remote-control and yt-dlp native modules. They do not use `PackageManager`, `PackageInstaller`, `ActivityManager`, shell, root, partitions, or boot.

### `RemoteControlModule.kt`

Handles key codes and sends events to JavaScript. It does not access system storage or run processes.

### `YtDlpModule.kt`

Runs Python calls via Chaquopy on a worker thread. Python performs stream search/extraction; there is no APK installation or shell commands in the module.

There is no tracked Java file and no custom native module with an installation operation.

## REACT NATIVE / EXPO

- `app.json` defines only name, icon, version, Android package, versionCode, EAS project ID, and iOS bundle.
- `android.package` is `com.lomatunes.app`.
- There is no `app.config.js` or `app.config.ts`.
- There is no custom Expo plugin that modifies Manifest or Gradle.
- The `android/react-settings-plugin/src/main/kotlin/expo/plugins/ReactSettingsPlugin.kt` plugin implements an empty `apply`: it registers the plugin and does not alter settings.
- `android/settings.gradle` uses standard React Native/Expo autolinking and dependency resolution; it does not inject installation, privilege, or partition.
- The Manifest contains `expo.modules.updates.ENABLED=false`. `CHECK_ON_LAUNCH=ALWAYS` and `LAUNCH_WAIT_MS=0` metadata are present, but Updates is explicitly disabled; there is no active OTA update mechanism capable of installing an APK or making it a system app.

## GRADLE AND BUILD PROCESS

### `android/app/build.gradle`

Relevant settings:

```groovy
namespace 'com.lomatunes.app'
applicationId 'com.lomatunes.app'
minSdkVersion 24
targetSdkVersion 34
versionCode 26
versionName "1.0.24"
abiFilters "armeabi-v7a", "arm64-v8a", "x86_64"
```

The release variant uses:

```groovy
release {
    signingConfig signingConfigs.debug
    minifyEnabled enableProguardInReleaseBuilds
}
```

Using the debug key in release is inadequate practice for distribution and can break updates over versions signed by another key. It is not a system-app indicator.

There are no:

- `applicationVariants` with APK manipulation;
- `postBuild`/`doLast` tasks that move or modify APK;
- custom `zipalign`, `apksigner`, or `pm`;
- `exec` for installation commands;
- Manifest alteration after merge.

The `providers.exec`/`.execute` found in Gradle run `node` only to discover React Native/Expo versions and paths.

### `android/build.gradle`, `settings.gradle`, and `gradle.properties`

These files configure SDK, AGP, React Native, Expo, Chaquopy, repositories, Hermes, packaging, and ABIs. They do not configure:

- `persistent`;
- `sharedUserId`;
- `systemUserOnly`;
- privileged permissions;
- copying to system partitions;
- silent installation;
- post-build tasks that replace the APK.

The `reactNativeArchitectures` property and `abiFilters` control packaged native libraries, not the app's system status.

## `apk-generate.sh`

The script was analyzed in full, but **was not run literally**, because it alters tracked files before the build and performs external operations.

### What it does

1. loads `.env`;
2. increments `version` and `versionCode` in `app.json`;
3. alters `versionName`/`versionCode` in `android/app/build.gradle`;
4. alters the version displayed in `src/screens/Profile.js`;
5. validates `npx expo config`;
6. looks for JDK 17–21;
7. downloads a portable Python to `.build` if necessary;
8. configures `ANDROID_HOME` and may create ignored `android/local.properties`;
9. runs `./gradlew --stop`;
10. runs `./gradlew :app:assembleRelease`;
11. copies the APK from `android/app/build/outputs/apk/release/app-release.apk` to `builds/`;
12. authenticates to Google OAuth;
13. uploads the APK to Google Drive, makes the file public, and sends a link via SMTP/Gmail.

### What it does not do

There is no in the script:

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

`cp` copies the artifact between project directories; it does not copy the APK to an Android partition. `chmod 600` is applied to the local OAuth token. `rm`, `mv`, and `sed` handle versions, tokens, and temporary files. `curl` communicates with GitHub, Google Drive, Google OAuth, and SMTP; it does not install the APK on the device.

Conclusion about the script: it generates, copies, indirectly signs via Gradle, and uploads the APK. It does not install the APK and cannot turn it into a system app.

## INSPECTION OF THE 1.0.24 APK

SDK tools located and used:

- `/home/codespace/android-sdk/build-tools/34.0.0/aapt`;
- `apkanalyzer`;
- `apksigner`;
- `zipalign`.

### Identity and SDK

Output of `aapt dump badging`/`apkanalyzer`:

```text
package: com.lomatunes.app
versionCode: 26
versionName: 1.0.24
minSdk: 24
targetSdk: 34
compileSdk: 34
```

### Permissions

The final APK contains:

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

It does not contain `INSTALL_PACKAGES`, `REQUEST_INSTALL_PACKAGES`, package-management permissions, privileged permissions, or boot permissions.

The merged Manifest adds the internal permission:

```text
com.lomatunes.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION
protectionLevel=0x2
```

It is a signature permission for a non-exported dynamic component, created by an AndroidX/React Native library. It is not `signature|privileged`, does not place the APK in `priv-app`, and does not indicate a system app.

### Final components

The Manifest inside the APK contains:

- one launcher Activity: `com.lomatunes.app.MainActivity`, `exported=true`;
- `DevSettingsActivity`, `exported=false`;
- `expo.modules.filesystem.FileSystemFileProvider`, `exported=false`;
- `androidx.startup.InitializationProvider`, `exported=false`;
- normal Expo, AndroidX, and SoLoader metadata;
- no `service`;
- no boot or package `receiver`;
- no exported provider with privileged permission.

The Activity has `MAIN` + `LAUNCHER` and a deep link. There is no `LEANBACK_LAUNCHER` in the APK.

The complete list of suspicious attributes searched in the final Manifest did not find `persistent`, `sharedUserId`, `process`, `systemUserOnly`, `directBootAware`, `installLocation`, `debuggable`, or `testOnly`.

### Structure and ABIs

The 1.0.24 APK contains:

```text
classes.dex
classes2.dex
classes3.dex
55 .so libraries in arm64-v8a
55 .so libraries in armeabi-v7a
55 .so libraries in x86_64
```

Libraries include React Native, Hermes, Expo AV, and Chaquopy/Python. There are no ZIP entries with `/system`, `/product`, `/system_ext`, `/vendor`, `/data`, or `priv-app` paths.

A string search in the DEX files found generic references belonging to Android libraries, such as `/system/bin/getprop` and `java/lang/Runtime` classes; this is not evidence of a call made by LomaTunes code. The exact names `PackageInstaller`, `PackageManager`, installation permissions, `BOOT_COMPLETED`, `sharedUserId`, `Magisk`, `sepolicy`, or `priv-app` were not found in the examined DEX files.

### Signing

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

The V2 signature is valid. The debug certificate is not a system-app marker; it only limits update compatibility with versions signed by different certificates.

`zipalign -c -p -v 4` finished with `Verification succesful`.

### Comparison with the 1.0.20 APK

The 1.0.20 APK was also inspected. It has the same package, `minSdk=24`, `targetSdk=34`, component structure, permissions, debug signing, and three ABIs (`arm64-v8a`, `armeabi-v7a`, `x86_64`). The main observable difference is version/versionCode.

The comparison shows no configuration that appears only in 1.0.24 and could convert it into a system app.

## GIT HISTORY

Commands run:

```bash
git status --short
git ls-files
git log --oneline --decorate -20
git log --all -- <arquivos Android/build>
git log --all -G 'PackageInstaller|PackageManager|pm install|adb install|/system/|/product/|/vendor/|sharedUserId|persistent|priv-app|BOOT_COMPLETED|INSTALL_PACKAGES' -- .
```

The historical search found no installation, root, or partition-modification implementation. Relevant commits were:

- `ddb7448`: Chaquopy integration, Python, minSdk/ABI change;
- `39131b6`: reorganization of the Chaquopy plugin block;
- `ef71d9a`: local Gradle build and switch to debug key;
- `6e3044a`: restoration of `armeabi-v7a` and Python 3.10;
- `3a8052c`, `87e2190`, `db2ef99`: version and app-feature updates.

None of these commits adds a system-app mechanism.

## GOOGLE TV / LAUNCHER / FIRMWARE

Official Android TV documentation states that a TV app should declare `CATEGORY_LEANBACK_LAUNCHER`; that filter identifies the app as TV-enabled and determines its visibility in the TV launcher: [Create and run a TV app](https://developer.android.com/training/tv/get-started/create).

The project uses `MAIN` + `LAUNCHER`, but does not use `LEANBACK_LAUNCHER`, does not explicitly declare `android.software.leanback`, does not declare touchscreen as optional, and does not provide a TV banner. This can affect:

- in which list the launcher shows the app;
- whether the app appears in a TV-apps area or sideloaded-apps area;
- how the launcher categorizes or presents the icon.

This is a launcher/TV integration issue, not conversion to a system app. The absence of these elements already existed in previous versions, so it does not explain a late transformation of the package.

Without the device it was not possible to verify:

- `pm path com.lomatunes.app`;
- `dumpsys package com.lomatunes.app`;
- `ApplicationInfo.flags`;
- `sourceDir`/`publicSourceDir`;
- TV's real ABI;
- firmware version;
- kiosk/demo/MDM policy;
- launcher in use;
- whether the package was restored by firmware or updated by another manager.

Thus, the external hypothesis remains open and is the only one compatible with the description “works initially and later appears as system” in the absence of evidence in the APK/project. External possibilities include launcher, OEM firmware, app manager, demonstration/kiosk mode, backup restoration, OTA update, or specific classification of apps installed outside the store.

## TESTS RUN

| Command/check | Result |
|---|---|
| `git status --short` | working tree clean before the report |
| `git ls-files` | 97 tracked files, respecting `.gitignore` |
| `bash -n apk-generate.sh` | PASS |
| `bash -n setup-google-oauth.sh` | PASS |
| `bash -n update-icon.sh` | PASS |
| `git diff --check` | PASS before creating this report |
| `npx expo config --json` | PASS; Expo SDK 51, coherent package and versionCode |
| `npm run lint` | not run successfully: `eslint` is not installed/declared |
| `npm test -- --runInBand` | not available: `package.json` has no `test` script |
| in-memory Python syntactic compilation | PASS for the five Python files; without generating `__pycache__` |
| `./gradlew :app:assembleRelease` at the root | failed due to wrong directory; it was not the Gradle root |
| `android/gradlew :app:assembleRelease --no-daemon` | failed before compilation: incompatible JDK 25 (`Error resolving plugin ... > 25.0.2`) |
| full `./apk-generate.sh` | not run: increments tracked files and performs external upload/email; running it would violate the no-changes stage |
| `aapt dump badging` on the 1.0.24 APK | PASS |
| `aapt dump xmltree` on the 1.0.24 APK | PASS; final Manifest inspected |
| `apkanalyzer manifest/files` on the 1.0.24 APK | PASS |
| `apksigner verify --verbose --print-certs` | PASS; valid V2, certificate identified |
| `zipalign -c -p -v 4` | PASS; `Verification succesful` |
| ZIP/DEX/ABI inspection | PASS; three ABIs and no system-partition path |
| ADB/physical installation | not run; `adb` and device not available |

A second clean APK was not generated in this session because the current build fails with JDK 25 and the official script alters version/files and performs external upload before/during the process. Tracked APKs 1.0.20 and 1.0.24 were compared statically.

## SECOND TARGETED AUDIT

The search was repeated specifically for:

- automatic installation/self-update;
- `PackageInstaller`/`PackageManager`;
- root, `su`, Magisk;
- `/system`, `/product`, `/vendor`, `/data/app` paths;
- `persistent`, `sharedUserId`, `priv-app`;
- shell commands and `Runtime`/`ProcessBuilder`;
- Expo plugins/config plugins;
- Gradle Manifest-merge/post-build tasks;
- privileged permissions;
- boot/package-event receivers;
- APK alteration after build.

Result of the second review: no additional mechanism was found. The only relevant `install` occurrences are `pip install("yt-dlp>=2024.1.0")` in Gradle, dependency comments, and script messages; they are not APK installation on Android.

## FIX

No fix was applied.

Reason: no cause was proven in the project for the APK becoming a system app. Removing permissions, altering the Manifest, modifying the launcher, or changing the pipeline without evidence could break existing remote-control, D-pad, focus, search, login, audio, video, HUD, Landscape/Android TV, or ABI features.

## CONCLUSION

1. **Is the APK really being turned into a system app?**
   There is no evidence of that in the APK or project. The real state on the TV cannot be confirmed without `pm path`/`dumpsys package`.

2. **Is there anything in the code that could cause this?**
   No. JavaScript/Kotlin code does not install APKs, use PackageManager/PackageInstaller, root, privileged shell, partitions, or boot.

3. **Is there anything in the build that could cause this?**
   No. Gradle only compiles, packages, and signs. Using a debug keystore can cause update conflict, not system app.

4. **Is there anything in the Manifest that could cause this?**
   No. There is no `persistent`, `sharedUserId`, `systemUserOnly`, `directBootAware`, privileged `process`, or `signature|privileged` permission. `SYSTEM_ALERT_WINDOW` and the AndroidX dynamic permission do not change package status.

5. **Is there anything in `apk-generate.sh` that could cause this?**
   No. The script increments versions, runs Gradle, copies the APK, and uploads. It does not use ADB, `pm`, root, or system paths.

6. **Does the behavior probably come from Android TV/firmware/launcher?**
   It is the external hypothesis compatible with available evidence, especially because launcher/category are not equivalent to `FLAG_SYSTEM`. The absence of `LEANBACK_LAUNCHER` can also influence TV presentation, but does not turn the APK into a system app.

7. **What is the next test needed to confirm?**
   With ADB on the device, collect before and after the behavior:

   ```bash
   adb shell pm path com.lomatunes.app
   adb shell dumpsys package com.lomatunes.app
   adb shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.lomatunes.app
   adb shell getprop ro.product.cpu.abilist
   adb shell getprop ro.build.version.sdk
   adb shell pm list packages -s | grep com.lomatunes.app
   ```

   The decisive result is `pm path`: `/data/app/...` indicates normal installation; a path on a system-image partition and `FLAG_SYSTEM`/`FLAG_UPDATED_SYSTEM_APP` flags would indicate system state. The launcher/firmware and whether the APK was installed clean or as an update should also be recorded.

**Final conclusion:** no evidence was found in the project that the APK is being converted into a system app. Investigation should continue directly on the Google TV, PackageManager, launcher, and firmware.
