#!/usr/bin/env bash
# Replay recipe for the immutable V22 plan. Supply existing pinned tools/paths.
set -euo pipefail
: "${CUT_TYPESCRIPT:?point to a compatible typescript.js}"
: "${CUTTER:?point to parts-cutter/cut.ts}"
: "${PINNED_REPO:?private worktree at 308325ac693bafaa2670c1ac1af1c34d4ba2c759}"
: "${OUT:?fresh output directory}"
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
bun "$CUTTER" 5.1i --repo "$PINNED_REPO" --plan "$script_dir/plan.json" --out "$OUT"
