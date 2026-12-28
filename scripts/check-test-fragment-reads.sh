#!/usr/bin/env bash
# Fail when a test reads a named changelog.d fragment from the repository.
#
# A release folds every changelog.d/<fragment>.md into CHANGELOG.md and deletes
# it, so a test that opens one by name passes on its PR and fails on the release
# commit (v0.60.726.0 never published for this). Read CHANGELOG.md, or build the
# fragment in a temporary fixture directory, instead.
#
# A line counts when it names changelog.d, a .md file other than README.md and
# the repository root (ROOT, REPO, REPO_ROOT, import.meta.dir, __dirname or
# process.cwd()). Fixture paths built under a temporary directory don't.
# Seam: GBRAIN_GUARD_ROOT (fixture tree root, used by scripts/guard-self-test.sh).
set -euo pipefail

cd "${GBRAIN_GUARD_ROOT:-$(dirname "$0")/..}"

# grep and rg exit 1 for "no match" and 2 or more when they could not read something.
scan() {
  local rc=0
  "$@" || rc=$?
  [ "$rc" -le 1 ] || { echo "ERROR: $1 could not scan the tree (exit $rc)" >&2; return "$rc"; }
}

hits="$(scan grep -rnE --exclude-dir=guards 'changelog\.d' test/)" || exit 2
hits="$(printf '%s\n' "$hits" \
  | grep -E '[A-Za-z0-9_.-]+\.md' \
  | grep -vE "changelog\.d['\"/, ]+README\.md" \
  | grep -E '\b(ROOT|REPO|REPO_ROOT)\b|import\.meta\.dir|__dirname|process\.cwd\(\)' || true)"

if [ -n "$hits" ]; then
  echo "FAIL: a test reads a changelog.d fragment from the repository; the next release deletes it and the test breaks:"
  echo "$hits"
  echo "Fix:  read the entry from CHANGELOG.md (it holds the text once the release folds it), or write the fragment into a temporary fixture."
  echo "GBRAIN_CHECK_SHOWN: read the entry from CHANGELOG.md or a temporary fixture, then bun run check:test-fragment-reads"
  exit 1
fi
echo "OK: no test reads a changelog.d fragment from the repository."
