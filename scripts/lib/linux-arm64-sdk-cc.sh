#!/bin/bash
set -eu

if [[ ${0##*/} == arm64-ar ]]; then
  exec "$HALO_CROSS_ZIG" ar "$@"
fi

args=()
while (($#)); do
  case "$1" in
    --target=aarch64-unknown-linux-gnu|--target=aarch64-linux-gnu) ;;
    -target|--target)
      case "${2-}" in
        aarch64-unknown-linux-gnu|aarch64-linux-gnu) shift ;;
        *) echo "Unexpected Linux ARM64 compiler target: ${2-}" >&2; exit 1 ;;
      esac ;;
    --target=*|-target=*) echo "Unexpected Linux ARM64 compiler target: $1" >&2; exit 1 ;;
    *) args+=("$1") ;;
  esac
  shift
done
exec "$HALO_CROSS_ZIG" cc -target aarch64-linux-gnu.2.28 "-ffile-prefix-map=$HALO_CROSS_WORK=/build/halo" "${args[@]+"${args[@]}"}"
