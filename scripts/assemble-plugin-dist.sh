#!/usr/bin/env bash
# scripts/assemble-plugin-dist.sh — assemble the slim plugin tree a release
# publishes to the `codex-plugin` branch: the launcher, both plugin manifests,
# the generated skill tree, the persona variants and the license, and nothing
# else from the development repo (CLAUDE.md, src/, test/ stay behind).
#
# One file list for two consumers, so they cannot drift:
#   - .github/workflows/release.yml `publish-codex-plugin` (the published tree)
#   - test/e2e/claude-plugin-install-real.serial.test.ts (validates and
#     installs exactly that tree with the real claude binary)
#
# Usage: bash scripts/assemble-plugin-dist.sh <repo-root> <out-dir>
set -euo pipefail

src=${1:?usage: assemble-plugin-dist.sh <repo-root> <out-dir>}
out=${2:?usage: assemble-plugin-dist.sh <repo-root> <out-dir>}

if [ -d "$out" ] && [ -n "$(ls -A "$out")" ]; then
  echo "assemble-plugin-dist: $out is not empty; the published tree must hold only the plugin files" >&2
  exit 1
fi
mkdir -p "$out"
cp -R "$src/.agents" "$src/.codex-plugin" "$src/.claude-plugin" "$src/plugin" "$src/plugin-variants" "$out/"
# Both plugin manifests declare "license": "MIT"; the slim tree is exactly the
# artifact whose consumers never see the repo root, so it carries the text.
cp "$src/LICENSE" "$out/LICENSE" 2>/dev/null || cp "$src/LICENSE.md" "$out/LICENSE"
test -f "$out/LICENSE"
# The launcher's exec bit is load-bearing (cp -R preserves it; assert it).
# Persona variants are self-contained plugin roots, so each carries its own.
test -x "$out/.agents/gbrain-launcher"
for v in "$out"/plugin-variants/*/; do
  test -x "$v/.agents/gbrain-launcher"
done
