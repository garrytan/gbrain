#!/usr/bin/env bash
# Generates C1 ownership and next-stop metadata from a supplied resolved stack top.
set -Eeuo pipefail
ROOT=${1:?usage: c1-ownership-map.sh <clean-repo-root> <out-dir>}
OUT=${2:?usage: c1-ownership-map.sh <clean-repo-root> <out-dir>}
mkdir -p "$OUT"
for sha in \
  bbda503ef301680334bc86307831a17ae973bcad \
  7c61c80e425053afaf78e9a46c1d8c1fc2a97da1 \
  7da81050b92d3737f303e6f49e99622769c7b495 \
  b6d99c12303847d990f30e0a8a79f021b41e3b84; do
  git -C "$ROOT" cat-file -e "$sha^{commit}" 2>/dev/null || { printf '%s\tmissing locally\n' "$sha"; continue; }
  if git -C "$ROOT" merge-base --is-ancestor "$sha" HEAD; then relation=ancestor; else relation=not-ancestor; fi
  printf '%s\t%s\t%s\n' "$sha" "$relation" "$(git -C "$ROOT" show -s --format=%s "$sha")"
done >"$OUT/stack-ownership.tsv"

# These tokens are the requested C1 stops: typed member names, refusal metadata,
# post-commit links effects, worker/drain machinery, and the six real verbs.
# Bound the source evidence to avoid a whole-tree blame sweep.
TOKENS='readPageTrustRows|aliasCanonicalRefs|searchKeyword|searchTitles|facts_drain|fact.?drain|post.?commit|effect.?link|links?.*effect|sync.?drain|put_page|remember|recall|engine_capability_missing'
rg -n -i --glob '*.{ts,rs}' "$TOKENS" \
  "$ROOT/src/core/ops" "$ROOT/src/core/persistence" "$ROOT/src/core/rust-engine" \
  "$ROOT/rust/crates/gbrain-store/src" "$ROOT/test/c1-carry-fresh-rust-mcp-lineage.test.ts" \
  "$ROOT/test/rust-remember-settles-e2e.slow.test.ts" "$ROOT/test/engine-parity/c1-carry-import-embeddings.test.ts" \
  | head -240 >"$OUT/candidates.txt" || true
: >"$OUT/file-line-ownership.tsv"
while IFS=: read -r file line _; do
  [[ -n ${file:-} && -n ${line:-} && -f $file ]] || continue
  rel=${file#"$ROOT/"}
  printf '%s:%s\t' "$rel" "$line" >>"$OUT/file-line-ownership.tsv"
  git -C "$ROOT" blame -L "$line,$line" --porcelain -- "$rel" | awk '/^[0-9a-f]{40} / {print $1; exit}' >>"$OUT/file-line-ownership.tsv" || true
done <"$OUT/candidates.txt"

# The relationship table is evidence, not a branch-name assumption. If the
# future part8/9 heads are available, record their exact SHAs too.
for ref in vorflux/c1-carry vorflux/c1-queue vorflux/c1-journal vorflux/part8 vorflux/part9 origin/vorflux/part8 origin/vorflux/part9; do
  if git -C "$ROOT" rev-parse -q --verify "$ref^{commit}" >/dev/null; then
    printf '%s\t%s\n' "$ref" "$(git -C "$ROOT" rev-parse "$ref")"
  fi
done >"$OUT/available-owner-refs.tsv"
git -C "$ROOT" status --porcelain=v1 >"$OUT/worktree-status.txt"
