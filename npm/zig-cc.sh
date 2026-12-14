#!/usr/bin/env bash
# Rust cc-rs also passes a clang-style target which Zig cannot parse.
set -eu
target=$1
shift
args=()
for arg in "$@"; do
  case "$arg" in
    --target=*|-arch) continue ;;
    arm64|x86_64|-liconv) continue ;;
  esac
  args+=("$arg")
done
exec zig cc -target "$target" "${args[@]}"
