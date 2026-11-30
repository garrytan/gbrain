#!/usr/bin/env bash
# Install ripgrep (the file agent's grep, eval/runner/systems/file-agent.ts) from its GitHub release, pinned by version
# and sha256, into /usr/local/bin. Eval VM setup runs it: eval/systems/bootstrap.sh setup and the Ubicloud setup.sh
# scripts. It never uses apt: on 2026-11-30 archive.ubuntu.com was unreachable and apt-based setup failed. The pin is
# the one CI installs (.github/workflows/ci.yml, "Install ripgrep (pinned release binary)"), so CI tests the grep the
# eval hosts run; eval/runner/cat41/Dockerfile carries the same pin. A failed download, a hash mismatch or a binary
# that doesn't report the pinned version fails setup, with no fallback, and so does an rg earlier on PATH at another
# version, since the file agent runs bare rg. Safe to rerun: an rg in the install directory that already reports the
# pinned version is kept. RG_INSTALL_DIR overrides the directory (tests use a temporary one).
set -euo pipefail
RG_VERSION=14.1.1
RG_SHA256=4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e
dest=${RG_INSTALL_DIR:-/usr/local/bin}

version() { "$1" --version | head -1 | cut -d' ' -f2; }

if [ -x "$dest/rg" ] && [ "$(version "$dest/rg")" = "$RG_VERSION" ]; then
  echo "install-ripgrep: ripgrep $RG_VERSION already at $dest/rg"
else
  if [ "$(uname -m)" != x86_64 ]; then
    echo "install-ripgrep: only the x86_64 release is pinned; this host is $(uname -m)" >&2
    exit 1
  fi
  asset="ripgrep-$RG_VERSION-x86_64-unknown-linux-musl"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 --connect-timeout 20 --max-time 300 -o "$tmp/rg.tar.gz" "https://github.com/BurntSushi/ripgrep/releases/download/$RG_VERSION/$asset.tar.gz"
  echo "$RG_SHA256  $tmp/rg.tar.gz" > "$tmp/rg.sha256"
  sha256sum --check --strict --quiet "$tmp/rg.sha256"
  tar -xzf "$tmp/rg.tar.gz" -C "$tmp"
  if [ -w "$dest" ]; then install -m 0755 "$tmp/$asset/rg" "$dest/rg"; else sudo install -m 0755 "$tmp/$asset/rg" "$dest/rg"; fi
  got=$(version "$dest/rg")
  [ "$got" = "$RG_VERSION" ] || { echo "install-ripgrep: $dest/rg reports version '$got', not $RG_VERSION" >&2; exit 1; }
  echo "install-ripgrep: ripgrep $RG_VERSION at $dest/rg (sha256 checked)"
fi

onpath=$(command -v rg) || { echo "install-ripgrep: $dest is not on PATH, so the file agent's bare rg won't find the pinned binary" >&2; exit 1; }
[ "$(version "$onpath")" = "$RG_VERSION" ] || { echo "install-ripgrep: rg on PATH is $onpath ($(version "$onpath")), not the pinned $RG_VERSION at $dest/rg" >&2; exit 1; }
