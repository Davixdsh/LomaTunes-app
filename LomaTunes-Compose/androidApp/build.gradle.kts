plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
}

android {
    namespace = "com.lomatunes.compose.exp"
    compileSdk {
        version = release(36)
    }

    defaultConfig {
        // Distinct from the production LomaTunes Android app, so this
        // experiment installs side by side with it and never replaces it.
        applicationId = "com.lomatunes.compose.exp"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0-exp"
        vectorDrawables.useSupportLibrary = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    buildFeatures {
        compose = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation(project(":composeApp"))
    implementation(libs.activity.compose)
    implementation(libs.core.ktx)
}
