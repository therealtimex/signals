#!/usr/bin/env bash
# The packager validates the finished archive against its intended provisioning mode.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
mkdir "output archives"

for mode in 1 0; do
  for kind in relative absolute; do
    archive="$kind output-$mode.zip"
    if [[ "$kind" == absolute ]]; then
      archive="$PWD/output archives/$archive"
    fi
    SIGNALS_PACKAGE_LOCAL_APP="$mode" bash "$root/scripts/package-realtimex-plugin.sh" "$archive"
    test -s "$archive"
  done
done
