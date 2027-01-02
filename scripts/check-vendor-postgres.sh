#!/usr/bin/env bash
# Rebuild the ESM driver, declarations, metadata and license from pinned inputs.
# Compare the entire directory so stale files also fail the check.
# The rebuild downloads from the npm registry and GitHub: under CI an unreachable download fails the check; on a machine
# without network it is a recorded skip (GBRAIN_CHECK_SKIPPED), never a pass.
# Wired into bun run verify (single guard registry: scripts/guards-manifest.tsv).
set -uo pipefail
cd "$(dirname "$0")/.."
log=$(mktemp)
trap 'rm -f "$log"' EXIT
if bash vendor/update-postgres.sh --check >"$log" 2>&1; then
  echo "check-vendor-postgres: vendor/postgres matches the pinned ESM distribution plus patches/postgres@3.4.9.patch"
  exit 0
fi
if grep -q '^curl: (' "$log"; then
  if [[ -z "${CI:-}" ]]; then
    echo "GBRAIN_CHECK_SKIPPED: the pinned upstream download failed (no network?); vendor/postgres was not compared"
    exit 0
  fi
  cat "$log"
  echo "check-vendor-postgres: the pinned upstream download failed, so vendor/postgres was not compared; rerun once the npm registry and GitHub are reachable." >&2
  exit 1
fi
grep -vE '^(patching file |Hunk #[0-9]+ succeeded)' "$log"
echo "check-vendor-postgres: vendor/postgres and patches/postgres@3.4.9.patch disagree." >&2
echo "Fix: update the patch against pristine upstream src/ and types/ or fix the packaging in vendor/update-postgres.sh." >&2
echo "Then run bash vendor/update-postgres.sh and commit the regenerated vendor/postgres tree (vendor/README.md)." >&2
exit 1
