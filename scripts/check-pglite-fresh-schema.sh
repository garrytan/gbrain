#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
bun scripts/build-pglite-fresh-schema.ts --out "$TMP"
if ! diff -q src/core/pglite-fresh-schema.generated.ts "$TMP"; then
  echo 'FAIL: the fresh PGLite schema differs from a full migration replay.' >&2
  echo 'Why: the schema, migrations, seeds, or generator changed.' >&2
  echo 'Fix: run bun run build:pglite-fresh-schema and commit the generated file.' >&2
  exit 1
fi
echo '✓ fresh PGLite schema matches cold replay'
