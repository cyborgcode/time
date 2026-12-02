#!/bin/sh
# Build the device engine (time-engine → WebAssembly) and copy it to both clients.
set -eu
cd "$(dirname "$0")/.."
cargo build -p time-wasm --target wasm32-unknown-unknown --profile wasm
cp target/wasm32-unknown-unknown/wasm/time_wasm.wasm web/time.wasm
cp target/wasm32-unknown-unknown/wasm/time_wasm.wasm gnome-extension/time@cyborgcode.github.io/time.wasm
ls -l web/time.wasm
