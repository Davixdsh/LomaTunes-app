pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

// Experimental Compose Multiplatform UI for LomaTunes, adapted from the
// visual layer of SimpMusic (GPL-3.0, see NOTICE.md). No InnerTube/domain
// modules: the UI talks only to the LomaTunes contracts in
// composeApp/src/commonMain/kotlin/com/lomatunes/{models,backend,ui/contract}.
rootProject.name = "LomaTunesCompose"
include(":composeApp", ":androidApp", ":desktopApp")
