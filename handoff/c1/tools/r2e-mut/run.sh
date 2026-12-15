#!/bin/bash
# 2c-1 single-site mutants. Each: apply one replacement, run one arm, record, revert.
export PATH=/var/tmp/bun144/bun-linux-x64:$PATH
cd /code/garrytan/gbrain
O=/var/tmp/c1/r2e/mut
T=test/engine-parity/c1-carry-entity-card-reads.test.ts
mut() { # name arm file old new tests...
  local n=$1 arm=$2 f=$3 old=$4 new=$5; shift 5
  python3 - "$f" "$old" "$new" <<'PY' || { echo "$n APPLY-FAIL"; return; }
import sys; p,o,n=sys.argv[1:]; s=open(p).read()
assert s.count(o)>=1, 'no match'; s=s.replace(o,n,1); open(p,'w').write(s)
PY
  C1_ADDON=/var/tmp/c1/addon-v1b.node timeout 900 bash /var/tmp/c1/arm.sh $arm $O/$n.log "$@" >/dev/null 2>&1
  git checkout -q -- "$f"
  echo "$n [$arm] $(grep -E '^ *[0-9]+ (pass|fail)' $O/$n.log | tr '\n' ' ') $(grep -cE '^\(fail\)' $O/$n.log) failing"
}
SQL=src/core/engine-sql/c1-entity-card-reads.ts
ST=src/core/rust-engine/store-members/c1-entity-card-reads.ts
EC=src/core/verbs/entity-card.ts
mut S1-count-mentions pglite $SQL "AND f.deleted_at IS NULL
        AND COALESCE(l.link_source, '') <> 'mentions'" "AND f.deleted_at IS NULL
        AND TRUE" $T
mut S2-edges-order pglite $SQL "ORDER BY l.id\`" "ORDER BY l.id DESC\`" $T
mut S3-facts-expired pglite $SQL "AND expired_at IS NULL\${visibility}" "\${visibility}" $T
mut R1-count-privacy rust $ST "brain.countInboundLinks(input)" "brain.countInboundLinks({ ...input, excludePrivate: null })" $T
mut R2-edges-order rust $ST "return rows.map(" "return rows.slice().reverse().map(" $T
mut R3-facts-privacy rust $ST "excludePrivate: excludePrivate ?? null," "excludePrivate: null," $T
mut R4-alias-order rust $ST "Buffer.compare(Buffer.from(a.alias_norm), Buffer.from(b.alias_norm))" "Buffer.compare(Buffer.from(b.alias_norm), Buffer.from(a.alias_norm))" test/engine-parity/alias-fanout-reads.test.ts
mut C1-loops-cap pglite $EC "readEntityOpenLoops(pageSlug, sourceId, OPEN_THREADS_CAP)" "readEntityOpenLoops(pageSlug, sourceId, 1)" test/entity-card-loops.test.ts
mut C2-aka-slug pglite $EC "readEntityAliasRows(sourceId, [slug])" "readEntityAliasRows(sourceId, [])" test/engine-parity/c1-carry-entity-card-rows.test.ts test/entity-card-name-variants.test.ts
git status --short | wc -l
