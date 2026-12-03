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
# EMBER adapter counted set (4:08 AM PST Nov 29): SHADOW_ADAPTER_VERSION max over master, rust-engine/main,
# rust-engine/multiuser and every open PR head (any base). Lane branches do not count. Prints rows, MAX, NEXT.
cd "$REPO" || exit 1
# (local credential env for gh/git was sourced here; not included -- use your own gh auth)
# Since #10743 (721d7526bb) the adapter version is computed from file contents (src/shadow/adapter-identity.ts).
# A ref with the old constant in src/shadow/evidence-epoch.ts prints that number. A ref with adapter-identity.ts prints
# the legacy number while src/shadow/adapter-digests.generated.ts still hashes to LEGACY_ADAPTER_VERSION.sourceDigest,
# else "computed-<16 hex of the adapter digest>" (rule tags not hashed here). Only numbers count in MAX.
ver() {
  local n; n=$(git show "$1:src/shadow/evidence-epoch.ts" 2>/dev/null | sed -n 's/^export const SHADOW_ADAPTER_VERSION = \([0-9]*\);.*/\1/p')
  if [ -n "$n" ]; then echo "$n"; return; fi
  git cat-file -e "$1:src/shadow/adapter-identity.ts" 2>/dev/null || return
  python3 "$ADAPTER_VERSION_OF_REF" "$1"
}
out="$OUT"; : > $out
echo "counted-set $(date -u +%FT%TZ)"
for b in master rust-engine/main rust-engine/multiuser; do
  git fetch -q origin "+refs/heads/$b:refs/remotes/origin/$b" 2>/dev/null || { echo "FETCH-FAIL $b"; continue; }
  v=$(ver "refs/remotes/origin/$b"); printf '%s\t%s\t%s\n' "${v:-none}" "$b" "$(git rev-parse --short=10 refs/remotes/origin/$b)" >> $out
done
for pr in $(gh pr list -R garrytan/gbrain --state open --limit 500 --json number -q '.[].number'); do
  git fetch -q origin "+pull/$pr/head:refs/remotes/pr/$pr" 2>/dev/null || { echo "FETCH-FAIL PR$pr"; continue; }
  v=$(ver "refs/remotes/pr/$pr"); [ -n "$v" ] && printf '%s\tPR%s\t%s\n' "$v" "$pr" "$(git rev-parse --short=10 refs/remotes/pr/$pr)" >> $out
done
# Reservations (EMBER 5:10 AM PST Nov 29): a reserved number counts in the max until its PR pushes.
printf '38\treserved-PR10409\tEmber-0510-PST\n' >> $out
# EMBER-trunk-adapters:1447-PST: fixed numbers 46-54 count until replaced; trunk pushes take >= 55.
for r in 46:master 47:PR10710 48:PR10712 49:multiuser 50:PR10410 51:PR10690 52:lane14-watermark-PR 53:PR10623 54:next-multiuser-bump; do
  printf '%s\treserved-%s\tEmber-1447-PST\n' "${r%%:*}" "${r#*:}" >> $out
done
# EMBER-trunk-times:1550-PST: 55 sync 22, 56 b18 part 1, 57 lane E (land-import-e); 58+ next.
for r in 56:b18-part-1 57:lane-E-land-import-e; do printf '%s\treserved-%s\tEmber-1550-PST\n' "${r%%:*}" "${r#*:}" >> $out; done
grep -v '^none' $out | sort -n -r -k1,1 | head -12
m=$(grep -P '^[0-9]+\t' $out | cut -f1 | sort -n | tail -1)
echo "MAX $m (hand-numbered and reserved only)"; echo "NEXT $((m + 1)) (only for a ruled hand number; new adapter changes take a computed version)"; echo "computed: $(grep -c computed- $out)"
