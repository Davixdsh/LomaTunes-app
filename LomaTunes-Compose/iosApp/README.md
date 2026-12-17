# iOS host (skeleton)

The shared UI lives in `../composeApp` (`iosArm64` + `iosSimulatorArm64`,
framework `ComposeApp`, entry `MainViewController()`). This folder only
holds the SwiftUI host (`LomaTunes/LomaTunesApp.swift`).

To build (macOS + Xcode required — not verified in this experiment):

1. `./gradlew :composeApp:linkDebugFrameworkIosSimulatorArm64`
2. Create an Xcode iOS App project here, bundle id
   `com.lomatunes.compose.exp`, add `LomaTunesApp.swift`, and link/embed
   the generated `ComposeApp.framework`
   (`composeApp/build/bin/iosSimulatorArm64/debugFramework/`).
3. Run on a simulator/device.

No iOS backend/player wiring exists yet; `App()` renders the demo shell
until the platform `YtDlpBackend`/`PlaybackController` implementations
are passed in from `MainViewController.kt`.
