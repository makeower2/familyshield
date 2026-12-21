import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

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
// The player (../player) is bundled into the APK as assets/player/ (same code as the web version).
val copyPlayer = tasks.register<Copy>("copyPlayer") {
    from("../../player") { include("index.html", "app.js", "style.css", "fs_core.wasm", "seed.json") }
    into(layout.buildDirectory.dir("generated/player-assets/player"))
    outputs.upToDateWhen { false }   // the stamp must be rewritten on every build
    // Visible build stamp (git commit + build time) so it is obvious which version is installed.
    doLast {
        val sha = try { ProcessBuilder("git", "rev-parse", "--short", "HEAD").directory(rootDir).start().inputStream.bufferedReader().readText().trim() } catch (e: Exception) { "?" }
        val at = LocalDateTime.now().format(DateTimeFormatter.ofPattern("d.M. HH:mm"))
        layout.buildDirectory.file("generated/player-assets/player/version.txt").get().asFile.writeText("$sha · $at")
    }
}
android.sourceSets.getByName("main").assets.srcDir(layout.buildDirectory.dir("generated/player-assets"))
tasks.matching { it.name.startsWith("merge") && it.name.endsWith("Assets") }.configureEach { dependsOn(copyPlayer) }

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    testImplementation("junit:junit:4.13.2")
}
