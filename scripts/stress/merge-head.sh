#!/usr/bin/env bash
# Merge a pull request's head commit into the checked-out master, for the READY
# check (scripts/stress/README.md#ready-check).
#
#   merge-head.sh merge <40-character commit> <patch>   merge, and write the result as a patch against master
#   merge-head.sh apply <patch>                         commit that patch on a plain checkout of the same master
#
# The plan job merges once and the shards apply, so only one job needs history.
# GitHub's own merge commit is not used: it can be many hours behind master.
set -euo pipefail
usage() { echo "usage: scripts/stress/merge-head.sh merge <40-character commit> <patch> | apply <patch>" >&2; exit 2; }
export GIT_AUTHOR_NAME=gbrain-ci GIT_AUTHOR_EMAIL=ci@example.invalid GIT_COMMITTER_NAME=gbrain-ci GIT_COMMITTER_EMAIL=ci@example.invalid
export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
base=$(git rev-parse HEAD)
case "${1:-}" in
  merge)
    head="${2:-}" patch="${3:-}"
    [[ "$head" =~ ^[0-9a-f]{40}$ && -n "$patch" ]] || usage
    git cat-file -e "$head^{commit}" 2>/dev/null || git fetch --quiet --no-tags --filter=tree:0 origin "$head"
    # In a partial clone, get every file either side changed up front: a merge
    # that downloads files halfway can ask for one it has just made itself.
    fork=$(git merge-base "$base" "$head")
    for side in "$base" "$head"; do git diff "$fork" "$side" > /dev/null; done
    if ! git merge --quiet --no-ff --no-edit -m "READY check: $head into $base" "$head"; then
      if [ -z "$(git ls-files --unmerged)" ]; then echo "::error::READY check: git could not merge $head into $base, and not because of a conflict; see the lines above"; exit 2; fi
      echo "::error::READY check: $head does not merge cleanly into master $base. Next: merge master into the branch. Docs: scripts/stress/README.md#ready-check"
      exit 1
    fi
    git diff --binary --full-index "$base" HEAD > "$patch"
    echo "merged $head into $base"
    ;;
  apply)
    [ -f "${2:-}" ] || usage
    if [ -s "$2" ]; then git apply --index --binary --whitespace=nowarn "$2"; fi
    git commit --quiet --allow-empty --no-verify -m "READY check: change applied to $base"
    ;;
  *) usage ;;
esac
echo "tree $(git rev-parse 'HEAD^{tree}')"
