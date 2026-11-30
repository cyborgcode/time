#!/bin/sh
# Build the device engine (kairos-core → WebAssembly) and copy it to both clients.
set -eu
cd "$(dirname "$0")/.."
cargo build -p kairos-wasm --target wasm32-unknown-unknown --profile wasm
cp target/wasm32-unknown-unknown/wasm/kairos_wasm.wasm web/kairos.wasm
cp target/wasm32-unknown-unknown/wasm/kairos_wasm.wasm gnome-extension/kairos@cyborgcode.github.io/kairos.wasm
ls -l web/kairos.wasm
