// LomaTunes Compose (experimental UI)
// Copyright (C) 2026 Davi and contributors
// Licensed under the GNU General Public License v3.0. See LICENSE/NOTICE.md.
//
// SwiftUI host for the ComposeApp framework (composeApp iosArm64 /
// iosSimulatorArm64). Create the Xcode project around this file, add the
// framework produced by `./gradlew :composeApp:linkDebugFrameworkIosSimulatorArm64`
// (or the release equivalent), and set the bundle id to
// com.lomatunes.compose.exp so it stays distinct from production.
import SwiftUI
import ComposeApp

@main
struct LomaTunesApp: App {
    var body: some Scene {
        WindowGroup {
            ComposeView()
                .ignoresSafeArea(.all)
        }
    }
}

struct ComposeView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> UIViewController {
        MainViewControllerKt.MainViewController()
    }

    func updateUIViewController(_ uiViewController: UIViewController, context: Context) {}
}
