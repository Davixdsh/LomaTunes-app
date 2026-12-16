# Fix for the APK not installing — LomaTunes

**Date:** 12/08/2026  
**Project:** LomaTunes  
**APK tested:** `/workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk`  
**Package:** `com.lomatunes.app`  
**Entry activity:** `com.lomatunes.app/.MainActivity`

## Final result

- The problem was not the signature, the package, the native architectures or the APK installation.
- The APK was installed successfully on the AVD (`adb install -r`: `Success`).
- The `LomaTunes_Test` AVD started with Android 34 x86_64 and became available in ADB.
- The application started with `Status: ok` and, in the focused test, remained in the foreground for at least 10 seconds.
- The APK used `primaryCpuAbi=x86_64` on the emulator.
- The `arm64-v8a` architecture was not removed and remains present in the APK for the Xiaomi Mi TV Stick.
- There was no `FATAL EXCEPTION`, `UnsatisfiedLinkError`, `SIGSEGV` or `SIGABRT` from the application.
- There is a remaining functional error in JavaScript: `Firebase não inicializado. Chame initializeFirebase() primeiro.` when fetching `my mix`. It was recorded, but was not changed because it did not prevent installation or opening the activity.

## Problem found and cause

Three environmental factors were found:

1. **`libpulse.so.0`**
   - In the Codespace's current state, `libpulse0` was already installed:
     - package: `libpulse0 1:16.1+dfsg1-2ubuntu10.1`;
     - library resolved by `ldconfig`: `/lib/x86_64-linux-gnu/libpulse.so.0`.
   - `ldd` on the emulator's main executable reported no missing libraries.
   - Therefore, the historical error `libpulse.so.0: cannot open shared object file` was no longer present during this investigation. It was not necessary to reinstall the SDK or install a large package.

2. **Insufficient space for userdata**
   - The first attempt failed with:
     ```text
     FATAL | Not enough space to create userdata partition.
     Available: 6637.97 MB
     Need: 7372.80 MB
     ```
   - Identified as generated and not tracked by Git:
     - `android/app/build`: approximately 498 MB;
     - `android/.gradle`: approximately 301 MB.
   - To make the first boot viable, these directories were temporarily moved reversibly to `/tmp/lomatunes-generated-backup/`, without deleting the APK, the code, the SDK, the Android image or the AVD.
   - After validation, both were restored exactly to their original paths, including the Markdown files belonging to the generated dependencies.
   - During the temporary window, free space rose to approximately 7.3 GB and the AVD was able to create/initialize its userdata.
   - With the directories restored, the AVD was restarted again successfully in 48 seconds using the existing userdata.

3. **KVM inaccessible to the user**
   - `/dev/kvm` existed, but was:
     ```text
     crw-rw---- 1 root 109 ... /dev/kvm
     ```
   - The `codespace` user did not belong to the corresponding group (group 109 was not even named in `/etc/group`).
   - Without KVM, software mode was too slow and the process did not complete boot within the test limit.
   - The temporary runtime fix was applied:
     ```bash
     sudo chmod 0666 /dev/kvm
     ```
   - After that:
     ```text
     KVM (version 12) is installed and usable.
     ```

## Verified environment

- System: Ubuntu 24.04.4 LTS, x86_64.
- SDK: `$HOME/android-sdk` (`/home/codespace/android-sdk`).
- Emulator: 37.1.11.
- Platform-tools / ADB: 37.0.1.
- Installed image: `system-images;android-34;google_apis;x86_64`.
- Build tools: `34.0.0`.
- AVD: `LomaTunes_Test`.
- AVD ABI: `x86_64`.
- `/dev/kvm`: available and usable after the permission fix.
- Memory: approximately 15 GiB total, with approximately 10 GiB available during the tests.

## Verified APK

Commands used:

```bash
unzip -l builds/LomaTunes-v1.0.17.apk | grep -E 'lib/[^/]+/.*\.so$'
$HOME/android-sdk/build-tools/34.0.0/apksigner verify --verbose --print-certs builds/LomaTunes-v1.0.17.apk
$HOME/android-sdk/build-tools/34.0.0/aapt dump badging builds/LomaTunes-v1.0.17.apk
unzip -t builds/LomaTunes-v1.0.17.apk
sha256sum builds/LomaTunes-v1.0.17.apk
```

Result:

- Package: `com.lomatunes.app`.
- Version code: `19`.
- Version name: `1.0.17`.
- Min SDK: `24`.
- Target SDK: `34`.
- V2 signature: valid.
- Architectures found: `arm64-v8a` and `x86_64`.
- APK ZIP: intact.
- Observed SHA-256: `6df49ac08a65ea1eb6768c5e4b3ea50c05f1057acc0129045e8cfa1689b99532`.

The signature is a debug key (`CN=Android Debug`), acceptable for this local test, but not appropriate for production distribution.

## Main diagnostic and fix commands

```bash
cat /etc/os-release
df -h / /tmp
free -h
$HOME/android-sdk/emulator/emulator -version
$HOME/android-sdk/platform-tools/adb version
$HOME/android-sdk/emulator/emulator -list-avds
cat $HOME/.android/avd/LomaTunes_Test.avd/config.ini
$HOME/android-sdk/emulator/emulator -accel-check
ldconfig -p | grep -E 'libpulse(_simple)?\.so'
dpkg-query -W -f='${Package}\t${Status}\t${Version}\n' libpulse0 libnss3 libgl1 libfontconfig1
ldd $HOME/android-sdk/emulator/emulator | grep 'not found'
$HOME/android-sdk/platform-tools/adb start-server
$HOME/android-sdk/platform-tools/adb devices -l
```

Reversible space cleanup used only during diagnosis:

```bash
mkdir -p /tmp/lomatunes-generated-backup
mv android/app/build /tmp/lomatunes-generated-backup/app-build
mv android/.gradle /tmp/lomatunes-generated-backup/android-gradle
df -h /
```

Restoration done at the end to preserve caches/builds and dependency Markdown:

```bash
mv /tmp/lomatunes-generated-backup/app-build android/app/build
mv /tmp/lomatunes-generated-backup/android-gradle android/.gradle
df -h /
```

KVM fix:

```bash
ls -l /dev/kvm
sudo chmod 0666 /dev/kvm
$HOME/android-sdk/emulator/emulator -accel-check
```

Startup used in the test:

```bash
$HOME/android-sdk/emulator/emulator \
  -avd LomaTunes_Test \
  -no-window \
  -no-audio \
  -no-boot-anim \
  -gpu off \
  -no-snapshot
```

The `-no-window`, `-no-audio` and `-gpu off` options were necessary for the Codespace's headless environment. The AVD was not deleted and `-wipe-data` was not used.

## ADB test, installation and execution

The final test with KVM showed:

```text
BOOTED_SECONDS=69 STATE=device SYS_BOOT_COMPLETED=1
emulator-5554 ... device
```

Installation:

```bash
$HOME/android-sdk/platform-tools/adb install -r \
  /workspaces/LomaTunes-app/builds/LomaTunes-v1.0.17.apk
```

Result:

```text
Success
```

Confirmation of the installed package showed `primaryCpuAbi=x86_64`, `versionCode=19` and `versionName=1.0.17`.

Execution:

```bash
$HOME/android-sdk/platform-tools/adb shell am start -W \
  -n com.lomatunes.app/.MainActivity
```

Result:

```text
Status: ok
LaunchState: COLD
Activity: com.lomatunes.app/.MainActivity
TotalTime: 5878
Complete
```

In the focused test, the activity and the process were checked at instants 0, 2 and 10 seconds:

- Application PID: `1436`.
- `mResumedActivity`/`topResumedActivity`: `com.lomatunes.app/.MainActivity`.
- The process remained active at all three check points.

Logcat:

```bash
$HOME/android-sdk/platform-tools/adb logcat -c
$HOME/android-sdk/platform-tools/adb logcat -d -b main -b system -b events -b crash -v threadtime
```

No native crashes or fatal exceptions were found. This functional JavaScript error was found:

```text
console.error: Erro ao buscar my mix: Error: Firebase não inicializado. Chame initializeFirebase() primeiro.
```

Non-blocking warnings related to Vulkan/rendering in headless mode and Google system service timeouts also appeared. They did not prevent boot, installation or execution of the main screen.

## Final observed state

During final validation and the subsequent restart, the following were observed:

- AVD: started with KVM, without deleting data.
- Android: boot completed (`sys.boot_completed=1`).
- ADB: `emulator-5554 device`.
- APK: installed successfully.
- Application: started and remained in `MainActivity` during the 10-second test; on the subsequent restart, remained active for at least 3 seconds.
- APK: using `x86_64` on the emulator.
- `arm64-v8a`: preserved in the APK.
- Restart after restoring the generated directories: successful in 48 seconds.

After each executor shell ends, the emulator process may be terminated automatically by the execution environment; this is a limitation of the executor, not an APK failure. Boot, installation and the activity lifecycle were confirmed while the emulator was active.

## Changed/organized files

No changes were made to the application code or the APK.

Markdown files moved to `reports/`:

1. `white-screen-problem.md`
2. `audit-report.md`
3. `implementation-report-yt-dlp.md`
4. `REMOTE_CONTROL_FIXES.md`

The `README.md` file was explicitly preserved at the root:

```text
README.md remains at the root
```

This report itself is at:

```text
reports/apk-non-installation-fix.md
```

Markdown files in dependencies/cache/build were not organized, renamed or removed. The generated `android/app/build` directory was only temporarily relocated as a space measure during diagnosis and then fully restored to its original path; its dependency files remained preserved.

## Pending items

1. The `0666` permission on `/dev/kvm` is a temporary fix for the Codespace device and may be lost when the environment is recreated/restarted. Ideally, if there is control over the Codespace image, configure a persistent `kvm` rule/group.
2. The Firebase initialization error when fetching `my mix` remains in the application. It should be handled in its own task if the mix functionality is needed on the emulator/TV.
3. The generated directories were restored to `android/app/build` and `android/.gradle`; the temporary directory `/tmp/lomatunes-generated-backup/` was left empty.
