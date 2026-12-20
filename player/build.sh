#!/bin/sh
# Rebuilds the WASM policy core used by the player.
set -e
cd "$(dirname "$0")/../core-wasm"
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/fs_core_wasm.wasm ../player/fs_core.wasm
