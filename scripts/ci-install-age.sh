#!/usr/bin/env bash
# Installs the reference `age` release that test/custody-stock-age.test.ts and test/custody-guide-script.test.ts use, and
# prints the path of its binary. The version and the checksum of each archive are pinned here; a different byte fails.
#
# Usage: scripts/ci-install-age.sh <folder>
set -euo pipefail
folder="${1:?usage: scripts/ci-install-age.sh <folder>}"
version=v1.4.0
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) arch=amd64; sha256=63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd ;;
  Linux-aarch64) arch=arm64; sha256=2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436 ;;
  *) echo "ci-install-age: no pinned age release for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
mkdir -p "$folder"
archive="$folder/age-$version-linux-$arch.tar.gz"
curl -fsSL --retry 3 --retry-all-errors --max-time 120 -o "$archive" "https://github.com/FiloSottile/age/releases/download/$version/age-$version-linux-$arch.tar.gz"
echo "$sha256  $archive" | sha256sum --check --quiet >&2
tar -xzf "$archive" -C "$folder"
"$folder/age/age" --version >&2
echo "$folder/age/age"
