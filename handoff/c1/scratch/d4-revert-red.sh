#!/bin/bash
# REVERT-RED variants for D4 in /var/tmp/wt-red (detached at 4d81c9fbab). Restores after each variant.
cd /var/tmp/wt-red
A=/var/tmp/addons/c1-merge-dfa5.node
R="GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A"
T=test/engine-parity/c1-carry-code-ref-savepoint.test.ts
F=src/core/code-reference-links.ts
restore() { git checkout -q HEAD -- src; git status --short src; }
run() {
  local tag=$1
  env -u DATABASE_URL $R bun test $T > /var/tmp/c1/d4/rr-$tag-pglite.txt 2>&1; echo "$tag pglite rc=$?"
  for p in 55432 55433; do
    env $R DATABASE_URL=postgresql://postgres@127.0.0.1:$p/gbrain_c1_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres bun test $T > /var/tmp/c1/d4/rr-$tag-$p.txt 2>&1; echo "$tag $p rc=$?"
  done
  for x in pglite 55432 55433; do echo "== $tag $x: $(grep -c '^(fail)' /var/tmp/c1/d4/rr-$tag-$x.txt) fail"; grep -E "^\(fail\)" /var/tmp/c1/d4/rr-$tag-$x.txt | cut -c1-150; done
}
# (a) call sites back to the shared statement (the fix's effect fully reverted)
git checkout -q 62ca4162da -- src/core/import-file.ts src/core/page-body/streamed-import.ts; git diff --stat HEAD -- src; run a; restore
# (b) no existence read: a missing endpoint reaches addLink
sed -i 's|    if (!(await exists(edge.from_slug)) \|\| !(await exists(edge.to_slug))) continue;||' $F; git diff --stat src; run b; restore
# (c) soft-deleted pages not counted
sed -i 's|includeDeleted: true|includeDeleted: false|' $F; git diff --stat src; run c; restore
# (d) source not threaded to addLink (default source)
sed -i 's|const sources = { fromSourceId: sourceId, toSourceId: sourceId, originSourceId: sourceId };|const sources = {};|' $F; git diff --stat src; run d; restore
git status --short; git log --oneline -1
