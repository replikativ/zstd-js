#!/usr/bin/env bash
# Rebuilds the XXH64 WebAssembly module and embeds it in zstd.mjs.
# Needs clang with the wasm32 target and wasm-ld (LLVM's lld, or rust-lld:
# WASM_LD="rust-lld -flavor wasm").
set -euo pipefail
cd "$(dirname "$0")"
WASM_LD=${WASM_LD:-wasm-ld}
clang --target=wasm32 -Oz -nostdlib -ffreestanding -fno-unroll-loops -c xxh64.c -o xxh64.o
$WASM_LD --no-entry --strip-all -O3 -z stack-size=0 --initial-memory=65536 --global-base=0 xxh64.o -o xxh64.wasm
B64=$(base64 -w0 xxh64.wasm)
sed -i -E "s|^const XXH64_WASM = '[^']*';|const XXH64_WASM = '${B64}';|" ../zstd.mjs
echo "xxh64.wasm: $(wc -c < xxh64.wasm) bytes, embedded in zstd.mjs"
rm -f xxh64.o xxh64.wasm
