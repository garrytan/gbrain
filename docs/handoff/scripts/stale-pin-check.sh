#!/bin/bash
# Copied from the Rust trunk session for the handoff. Local paths were replaced by variables.
# Set these before use (none are secrets):
#   SCRIPTS            this directory (docs/handoff/scripts)
#   WORKTREE           the gbrain checkout under test (was the r234b worktree)
#   WORKTREE_NAME      its directory name; CARGO_TARGET_DIR is one subdirectory per worktree
#   CARGO_TARGET_ROOT  parent dir for per-worktree cargo target dirs
#   REPO               a gbrain checkout used for read-only git queries
#   BUN_BIN            directory holding bun >= 1.4.4
#   CARGO_LOCK, BUN_LOCK  flock files that serialize cargo and bun work on one machine
#   LOG_DIR, TOUCH_LIST, OUT, ADAPTER_VERSION_OF_REF  see the script that uses each
# Batch-intake stale-pin check (EMBER-core:1125-PST, msg 8941615 item 2).
# Usage: stale-pin-check.sh <sha> <next-push-date YYYY-MM-DD>
# Flags every test/rust-stop-pins/*.tsv row due on/before the next batch push date
# whose case name no longer appears in its parity file at <sha>.
# Template names (containing ${...}) are matched on their literal prefix and reported as TEMPLATE for review.
set -u
SHA=$1; NEXT=$2
cd "$REPO" || exit 2
rc=0; n=0; due=0
for f in $(git ls-tree -r --name-only "$SHA" test/rust-stop-pins/ | grep '\.tsv$'); do
  while IFS=$'\t' read -r file case member owner date rest; do
    case "$file" in ''|'#'*) continue;; esac
    n=$((n+1))
    [[ "$date" > "$NEXT" ]] && continue
    due=$((due+1))
    if ! git cat-file -e "$SHA:$file" 2>/dev/null; then echo "ORPHAN-FILE $f: $file | $case | due $date | $owner"; rc=1; continue; fi
    if [[ "$case" == *'${'* ]]; then
      pre=${case%%\$\{*}
      git show "$SHA:$file" | grep -qF -- "$pre" && echo "TEMPLATE-OK $f: $case (prefix found) due $date" || { echo "ORPHAN-TEMPLATE $f: $case | due $date | $owner"; rc=1; }
      continue
    fi
    # match the last segment of a "describe > test" name
    leaf=${case##*> }
    src=$(git show "$SHA:$file")
    if grep -qF -- "$leaf" <<<"$src"; then continue; fi
    # expanded template row: "page reads (owner): ..." vs source "page reads (${group})": match the text before "(" + "${" and the text after ")"
    if [[ "$leaf" == *'('*')'* ]]; then
      pre="${leaf%%(*}(\${"; post="${leaf#*)}"
      if grep -qF -- "$pre" <<<"$src" && { [ -z "$post" ] || grep -qF -- "$post" <<<"$src"; }; then echo "TEMPLATE-OK $f: $case (expanded from \${...} template) due $date"; continue; fi
    fi
    echo "ORPHAN $f: $file | $case | due $date | $owner"; rc=1
  done < <(git show "$SHA:$f")
done
echo "stale-pin-check sha=$SHA next-push=$NEXT rows=$n due-by-next=$due result=$([ $rc = 0 ] && echo CLEAN || echo ORPHANS)"
exit $rc
