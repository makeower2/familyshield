#!/bin/sh
# Builds libfs_core_android.so for Android ABIs into app/src/main/jniLibs/<abi>/ (needs the Android NDK and rustup targets).
set -e
: "${ANDROID_NDK_HOME:?set ANDROID_NDK_HOME to the NDK directory}"
HERE=$(cd "$(dirname "$0")" && pwd)
TC="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
API=26
build() { # rust-target abi clang-prefix
  export "CARGO_TARGET_$(echo "$1" | tr 'a-z-' 'A-Z_')_LINKER=$TC/$3$API-clang"
  (cd "$HERE/../core-android" && cargo build --release --target "$1")
  mkdir -p "$HERE/app/src/main/jniLibs/$2"
  cp "$HERE/../core-android/target/$1/release/libfs_core_android.so" "$HERE/app/src/main/jniLibs/$2/"
}
build aarch64-linux-android arm64-v8a aarch64-linux-android
build x86_64-linux-android x86_64 x86_64-linux-android
build armv7-linux-androideabi armeabi-v7a armv7a-linux-androideabi
