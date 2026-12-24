#!/usr/bin/env bash
# E6 — CI guard for docs/TOOL_CATALOG.md freshness.
#
# Mirrors scripts/check-eval-glossary-fresh.sh: regenerate the doc into a tmp
# file, diff against the committed version, fail the build if they drift.
# The renderer is config-independent + deterministic (no timestamps), so a
# diff means someone changed operations/surface metadata without running the
# generator.
#
# Run: bash scripts/check-tool-catalog-fresh.sh
# Wired into `bun run verify` via package.json `check:tool-catalog`.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
COMMITTED="$REPO_ROOT/docs/TOOL_CATALOG.md"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

cd "$REPO_ROOT"
bun -e "import { renderToolCatalogMarkdown } from './src/mcp/tool-catalog.ts'; process.stdout.write(renderToolCatalogMarkdown() + '\n');" > "$TMP"

if [ ! -d "$(dirname "$COMMITTED")" ] || [ ! -x "$(dirname "$COMMITTED")" ]; then
  echo "ERROR: $(dirname "$COMMITTED") is not a directory this check can read, so there is nothing to compare." >&2
  exit 2
fi
if [ ! -e "$COMMITTED" ]; then
  echo "ERROR: $COMMITTED not found." >&2
  echo "Run: bun run scripts/generate-tool-catalog.ts" >&2
  echo "GBRAIN_CHECK_SHOWN: bun run scripts/generate-tool-catalog.ts"
  exit 1
fi

differs=0
diff -q "$COMMITTED" "$TMP" >/dev/null || differs=$?
if [ "$differs" -gt 1 ]; then
  echo "ERROR: diff could not compare $COMMITTED (exit $differs)." >&2
  exit 2
fi
if [ "$differs" -eq 1 ]; then
  echo "ERROR: docs/TOOL_CATALOG.md is stale." >&2
  echo "" >&2
  echo "Diff between committed and freshly-generated:" >&2
  echo "" >&2
  diff -u "$COMMITTED" "$TMP" >&2 || true
  echo "" >&2
  echo "To regenerate: bun run scripts/generate-tool-catalog.ts" >&2
  echo "GBRAIN_CHECK_SHOWN: bun run scripts/generate-tool-catalog.ts"
  exit 1
fi

echo "✓ docs/TOOL_CATALOG.md is fresh"
