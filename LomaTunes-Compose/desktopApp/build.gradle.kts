plugins {
    alias(libs.plugins.kotlin.multiplatform)
    alias(libs.plugins.compose.multiplatform)
    alias(libs.plugins.compose.compiler)
}

val appVersion = providers.gradleProperty("lomatunes.version").orElse("0.3.4").get()

kotlin {
    jvm {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }
    sourceSets {
        jvmMain.dependencies {
            implementation(project(":composeApp"))
            implementation(libs.compose.desktop.current.os)
            // Main.kt builds the floating miniplayer window directly,
            // so its Compose UI/foundation/material3 types must be on
            // this module's own compile classpath, not only transitive.
            implementation(libs.compose.ui)
            implementation(libs.compose.foundation)
            implementation(libs.compose.material3)
            implementation(libs.kotlinx.coroutines.swing)
        }
    }
}

compose.desktop {
    application {
        mainClass = "com.lomatunes.MainKt"
        nativeDistributions {
            // The distributable is the unpackaged app image. NSIS (the
            // same installer family as LomaTube) packages it; no MSI,
            // MSIX, DMG or DEB is produced by the Windows build, and
            // no WiX/jpackage installer tooling is downloaded.
            packageName = "LomaTunesCompose"
            // LrclibLyricsRepository uses java.net.http.HttpClient;
            // jlink does not include it by default (0.3.2 launch crash).
            modules("java.net.http")
            packageVersion = appVersion
            description = "LomaTunes Compose UI experiment (GPL-3.0)"
            vendor = "ThisIsLoma"
            windows {
                iconFile.set(
                    rootProject.file(
                        "../LomaTunes-app-for-Windows/windows/LomaTunesWindows/LomaTunesWindows.ico"
                    )
                )
            }
        }
    }
}
