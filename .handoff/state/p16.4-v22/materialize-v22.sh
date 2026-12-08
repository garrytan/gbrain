#!/usr/bin/env bash
set -euo pipefail
: "${CUT_TYPESCRIPT:?compatible typescript.js path}"
: "${CUTTER:?parts-cutter/cut.ts path}"
: "${PINNED_REPO:?private worktree at 308325ac693bafaa2670c1ac1af1c34d4ba2c759}"
: "${OUT:?fresh output path}"
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
bun "$CUTTER" 5.1i --repo "$PINNED_REPO" --plan "$script_dir/plan.json" --out "$OUT"
