#!/bin/bash
# red-first for k2: HEAD src (all arms), HEAD src postgres-only, HEAD rust members only; then green. Never git stash.
set -u
cd /var/tmp/j14/wt-k; export PATH=$HOME/.bun/bin:$PATH
R=/var/tmp/j14/ev/k2/red; S=$R/save; T=test/engine-parity/c1-withdrawal-discovery.test.ts
SRC=$(git diff --name-only -- src); NEW=src/core/rust-engine/store-members/withdrawal-discovery.ts
RUST="src/core/rust-engine/members.ts src/core/rust-engine/member-access.ts src/core/rust-engine/store-members/chunk-queries.ts src/core/rust-engine/store-members/index.ts"
for f in $SRC $NEW; do mkdir -p $S/$(dirname $f); cp $f $S/$f; done
sha() { for f in $SRC $NEW; do sha256sum $f 2>/dev/null || echo "absent $f"; done; }
sha > $R/sha-before.txt
restore() { for f in $SRC $NEW; do cp $S/$f $f; done; }
run() { # name mode(all|pglite|postgres)
  case $2 in
    all) E="DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test_mut GBRAIN_TEST_RUST_ARM=1";;
    pglite) E="GBRAIN_TEST_RUST_ARM=0";;
    postgres) E="DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test_mut GBRAIN_TEST_BACKEND=postgres GBRAIN_TEST_RUST_ARM=0";;
  esac
  env -u DATABASE_URL $E GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.d938fc48.node TMPDIR=/var/tmp timeout 250 bun test $T > $R/$1.txt 2>&1
  echo "$1 rc=$? $(grep -E '^ [0-9]+ (pass|fail)' $R/$1.txt | tr '\n' ' ') arms=[$(grep -oE '^\[[a-z]+ arm\]' $R/$1.txt | tr '\n' ' ')]"
}
trap restore EXIT
# A: every src file at HEAD
for f in $SRC; do git show HEAD:$f > $f; done; rm -f $NEW
echo "A head-src sha: $(git diff --stat -- src | tail -1)"
run red-A-3arms all
run red-A-pglite pglite
run red-A-postgres postgres
restore
# B: only the Rust engine files at HEAD (SQL arms have the change)
for f in $RUST; do git show HEAD:$f > $f; done; rm -f $NEW
run red-B-rust-only-head all
restore
sha > $R/sha-after.txt; cmp $R/sha-before.txt $R/sha-after.txt && echo restored-identical
run green-3arms all
run green-pglite pglite
run green-postgres postgres
