# White screen problem — LomaTunes

## Executive summary

The confirmed root cause in the execution flow reproduced with the available configuration was a failure in the Firebase initialization chain when the app is run without the Firebase configuration variables embedded in the bundle.

The defective flow was:

1. `App.js` called `initializeFirebase()` in the initial `useEffect`.
2. `src/config/firebase.js` called `initializeApp(firebaseConfig)` with incomplete configuration.
3. The error was caught internally, but Firebase state remained without a valid `[DEFAULT]` app.
4. Right after, `App.js` called `onAuthChange()`.
5. `src/services/userService.js` called `getAuth()` directly, without a valid Firebase instance.
6. The Firebase JS SDK threw a missing default app exception (`no Firebase App '[DEFAULT]' has been created` / `app/no-app`). That exception was not handled in React boot.
7. The JS runtime failed before the first screen was mounted; Android remained momentarily on the white background/splash and then ended the process.

The fix keeps login/registration when Firebase is configured and allows guest mode when configuration is not available. The guest fallback preserves the ID in `AsyncStorage`.

## Concrete evidence

### Code

- `App.js`, approximately lines 125–141: initializes Firebase and, immediately after, registers `onAuthChange`.
- `src/config/firebase.js`, approximately lines 17–23: all keys are read from `process.env.EXPO_PUBLIC_FIREBASE_*`.
- `src/config/firebase.js`, approximately lines 58–80: initialization can fail and not create the default app.
- `src/services/userService.js`, approximately line 199: the previous implementation called `getAuth()` directly, without checking whether Firebase had been initialized.
- History (`git blame`) identifies the switch to the `EXPO_PUBLIC_FIREBASE_*` variables in commit `38a2d589`.

### Environment and artifacts

- The `.env` file exists locally, is ignored by Git, and cannot be distributed through the repository.
- Environment verification showed the six required variables absent/empty in the context used for analysis: `EXPO_PUBLIC_FIREBASE_API_KEY`, `EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN`, `EXPO_PUBLIC_FIREBASE_PROJECT_ID`, `EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET`, `EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`, and `EXPO_PUBLIC_FIREBASE_APP_ID`.
- The exported Android bundle contains the internal Firebase messages `library name "projectId" not provided in firebase.initializeApp` and `no Firebase App '{$appName}' has been created - call initializeApp() first`, confirming that this is the SDK's relevant error path.
- `npx expo export --platform android` completed successfully before and after the fix. This confirms that Metro/Hermes can generate the bundle; the failure occurs during execution of the initialization flow, not due to absence of the bundle.
- The existing APK contains `assets/index.android.bundle`, `resources.arsc`, `libhermes.so`, `libreactnativejni.so`, and the expected Expo libraries.

There was no `logcat`, tombstone, or `FATAL EXCEPTION` report stored in the project. Therefore, it is not possible to assign a line number from a device stack trace that was not provided. The causal chain is demonstrated for the effective configuration analyzed: absent variables, initialization without a default app, immediate call to `getAuth()`, and the SDK's corresponding message. Since the affected device's `logcat` was not provided and EAS variables may differ from the local `.env`, the report does not falsely attribute a stack trace to the distributed APK; final confirmation on the device requires reproducing and capturing the `logcat` described below.

## Ruled-out causes

- **Missing bundle:** ruled out; the APK contains `assets/index.android.bundle` and Android export works.
- **Missing Hermes/ABI:** ruled out; the APK contains Hermes libraries and `armeabi-v7a`, `arm64-v8a`, `x86`, and `x86_64` architectures.
- **Missing manifest/activity:** ruled out; `MainApplication`, `MainActivity`, the launcher intent-filter, and themes are present.
- **Nonexistent splash resource:** ruled out; `AppTheme`, `Theme.App.SplashScreen`, `splashscreen.xml`, and `resources.arsc` are present in the project/APK.
- **`MainActivity.onCreate(null)`:** not the cause; this form is compatible with the React Native/Expo template used and avoids problematic fragment restoration.
- **R8/Proguard:** not the observed cause; the current release has `minifyEnabled` controlled by property and analysis reproduced the failure in JavaScript before any shrinker evidence.
- **Local Gradle:** the local build was prevented by Java 25 (`Unsupported class file major version 69`), a limitation of the investigation environment, not the already distributed APK's crash.
- **Icon:** `assets/icon.png` contains JPEG despite the PNG extension. Expo Doctor reported this as a configuration inconsistency; it is not the runtime crash cause because the APK was generated and contains the compiled resources.

## Fix applied

### `src/config/firebase.js`

- Imported `getApp` and `getApps`.
- The `initializeFirebase()` function now refuses incomplete configuration before calling `initializeApp()`.
- State returns `{ app: null, db: null, auth: null }` when Firebase cannot be used, instead of leaving consumers to discover the failure through a boot exception.
- Initialization became idempotent: it reuses the already registered default app and does not create duplicate instances.
- In case of error, partial state is cleared.

### `src/services/userService.js`

- Consumers now use `getFirebaseAuth()`, which explicitly represents the instance initialized by the configuration module.
- `onAuthChange()` now handles Firebase absence and delivers a guest user, returning a safe unsubscribe.
- The `getUserId()` fallback persists the guest ID in `AsyncStorage`, preserving identity, history, and playlists between calls.
- The direct `getAuth()` import was removed.

## Why a white screen appeared

The Android Activity was started normally, but React Native still could not mount the component tree. While the Hermes bundle executed the initial effects, the authentication exception interrupted JavaScript. Since the first screen would only be displayed after `loading` was changed by the authentication callback, the user saw only the white background/splash during the initialization interval.

## Why the app closed

The exception thrown by Firebase in `getAuth()` occurred outside handling on the initialization path. In a release build, there is no development redbox to display the error; the JS runtime's fatal exception ends the Android process.

## Validation performed

1. Inspection of the existing APK: Hermes bundle, resources, Activity/Application, and native libraries present.
2. Android export of the project before the change: completed successfully.
3. Android export after the change: completed successfully; final bundle generated in `/tmp/lomatunes-final-export`.
4. Post-fix static search: `userService.js` no longer uses `getAuth()` directly; `onAuthChange()` uses `getFirebaseAuth()` inside `try/catch`.
5. Independent review: identified and fixed guest ID preservation as a secondary problem.
6. `npm run lint` could not be run because the `eslint` binary is not installed in the environment (`eslint: not found`).
7. `./gradlew :app:assembleRelease` could not be completed in this environment because the active Java is JDK 25 and the Gradle/Groovy used fails with `Unsupported class file major version 69`. This does not invalidate bundle validation, but prevents claiming that a new APK was installed and tested in this container.

## Conclusion

In the analyzed configuration, the startup failure was in Firebase initialization and the subsequent access to `getAuth()` without a default app. The fix prevents that exception and makes the app start as a guest when credentials are not available, maintaining full authentication when they are configured in the build environment. To close confirmation on the specific device, generate the APK with this fix, install it, and capture `adb logcat -c && adb logcat | grep -E 'AndroidRuntime|ReactNativeJS|FATAL|Firebase'` during opening.
