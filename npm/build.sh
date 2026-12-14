#!/usr/bin/env bash
# Cross-build from Linux using Rust, Zig, LLVM ar and MinGW-w64.
set -eu
cd "$(dirname "$0")/.."
export CARGO_TARGET_DIR="$PWD/target"
export CARGO_PROFILE_RELEASE_STRIP=symbols
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
mkdir -p target/npm-tools
for target in "${@:-}"; do
  case "$target" in
    x86_64-unknown-linux-musl) platform=linux-x64; triple=x86_64-linux-musl ;;
    aarch64-unknown-linux-musl) platform=linux-arm64; triple=aarch64-linux-musl ;;
    x86_64-apple-darwin) platform=darwin-x64; triple=x86_64-macos.11.0 ;;
    aarch64-apple-darwin) platform=darwin-arm64; triple=aarch64-macos.11.0 ;;
    x86_64-pc-windows-gnu) platform=win32-x64; triple= ;;
    *) echo "Pass Rust target triples as arguments" >&2; exit 1 ;;
  esac
  key=${target//-/_}
  if [[ -n "$triple" ]]; then
    wrapper="$PWD/target/npm-tools/$target"
    printf '#!/bin/sh\nexec bash "%s/npm/zig-cc.sh" %s "$@"\n' "$PWD" "$triple" > "$wrapper"
    chmod +x "$wrapper"
    export "CC_$key=$wrapper" "AR_$key=llvm-ar"
    if [[ $platform == linux-* ]]; then
      export "CARGO_TARGET_${key^^}_LINKER=rust-lld"
    else
      export "CFLAGS_$key=-mmacosx-version-min=11.0" MACOSX_DEPLOYMENT_TARGET=11.0
      export "CARGO_TARGET_${key^^}_LINKER=$wrapper"
    fi
  else
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc
  fi
  cargo build --release --locked --bin codemode --target "$target"
  exe=codemode
  if [[ $platform == win32-* ]]; then exe=codemode.exe; fi
  install -Dm755 "target/$target/release/$exe" "npm/prebuilt/$platform/$exe"
done
