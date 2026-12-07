#!/bin/bash
set -eu
compiler=$1
shift

# Cargo's host probes and build scripts need the original macOS sysroot.
previous=''
for arg in "$@"; do
  if [[ $arg == --target=aarch64-unknown-linux-gnu || ($previous == --target && $arg == aarch64-unknown-linux-gnu) ]]; then
    exec "$compiler" "$@" --sysroot "$HALO_CROSS_SYSROOT" --remap-path-prefix "$HALO_CROSS_WORK=/build/halo"
  fi
  previous=$arg
done
exec "$compiler" "$@"
