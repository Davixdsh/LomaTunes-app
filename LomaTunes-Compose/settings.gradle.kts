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

// Windows-only build of the experimental Compose UI. Android/iOS source
// trees remain in the repository for the experiment, but are not
// configured, compiled or packaged by this build.
rootProject.name = "LomaTunesCompose"
include(":composeApp", ":desktopApp")
