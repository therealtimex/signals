#!/usr/bin/env bash
# The packager validates the finished archive against its intended provisioning mode.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
mkdir -p "output archives" "decoy/output archives"
export CDPATH="$PWD/decoy"

for mode in 1 0; do
  for kind in basename subdirectory absolute; do
    archive="$kind output-$mode.zip"
    case "$kind" in
      subdirectory) archive="output archives/$archive" ;;
      absolute) archive="$PWD/output archives/$archive" ;;
    esac
    SIGNALS_PACKAGE_LOCAL_APP="$mode" bash "$root/scripts/package-realtimex-plugin.sh" "$archive"
    test -s "$archive"
    test ! -e "$CDPATH/output archives/$kind output-$mode.zip"
  done
done
