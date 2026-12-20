plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
android {
    namespace = "cz.familyshield.agent"
    compileSdk = 34
    defaultConfig {
        applicationId = "cz.familyshield.agent"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
    }
    buildTypes { release { isMinifyEnabled = false } }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    testOptions { unitTests.all { it.systemProperty("java.library.path", file("../../core-android/target/debug").absolutePath) } }
    // Native libs come from ../build-native.sh (Rust, fs-core-android) into src/main/jniLibs/<abi>/
}
dependencies {
    testImplementation("junit:junit:4.13.2")
}
