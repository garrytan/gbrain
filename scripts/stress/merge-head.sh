#!/usr/bin/env bash
# Merge a pull request's head commit into the checked-out master, for the READY
# check (scripts/stress/README.md#ready-check). Every job of a run makes the
# same commit: identity and dates are fixed. GitHub's own merge commit is not
# used because it can be many hours behind master.
set -euo pipefail
head="${1:?usage: scripts/stress/merge-head.sh <40-character commit>}"
[[ "$head" =~ ^[0-9a-f]{40}$ ]] || { echo "merge-head: not a full commit: $head" >&2; exit 2; }
base=$(git rev-parse HEAD)
deepen=()
[ "$(git rev-parse --is-shallow-repository)" = true ] && deepen=(--unshallow)
git fetch --quiet --no-tags --filter=tree:0 ${deepen[@]+"${deepen[@]}"} origin "$base" "$head"
export GIT_AUTHOR_NAME=gbrain-ci GIT_AUTHOR_EMAIL=ci@example.invalid GIT_COMMITTER_NAME=gbrain-ci GIT_COMMITTER_EMAIL=ci@example.invalid
export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
if ! git merge --quiet --no-ff --no-edit -m "READY check: $head into $base" "$head"; then
  echo "::error::READY check: $head does not merge cleanly into master $base. Next: merge master into the branch. Docs: scripts/stress/README.md#ready-check"
  exit 1
fi
echo "merged $head into $base: $(git rev-parse HEAD)"
if [ -n "${GITHUB_ENV:-}" ]; then echo "GBRAIN_STRESS_SHA=$(git rev-parse HEAD)" >> "$GITHUB_ENV"; fi
